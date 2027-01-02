import net from "node:net";
import tls from "node:tls";

/**
 * Minimal SMTP sender for transactional auth mail (password reset).
 *
 * Configured with PAPERCLIP_SMTP_URL:
 *   smtps://user:pass@host:465  implicit TLS (recommended)
 *   smtp://host:25              plain, only for a local relay on loopback
 * and PAPERCLIP_EMAIL_FROM for the sender address.
 *
 * We keep this dependency-free on purpose: the server only needs to send one
 * short plain-text message, and the credentials must never reach logs.
 */
export interface SmtpConfig {
  secure: boolean;
  host: string;
  port: number;
  username: string | null;
  password: string | null;
  from: string;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export type MailSender = (message: MailMessage) => Promise<void>;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function parseSmtpConfig(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  const raw = env.PAPERCLIP_SMTP_URL?.trim();
  const from = env.PAPERCLIP_EMAIL_FROM?.trim();
  if (!raw || !from) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const secure = url.protocol === "smtps:";
  if (!secure && url.protocol !== "smtp:") return null;
  // Plain SMTP would send the password and the reset link in clear text.
  if (!secure && !LOOPBACK_HOSTS.has(url.hostname)) return null;
  return {
    secure,
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port ? Number(url.port) : secure ? 465 : 25,
    username: url.username ? decodeURIComponent(url.username) : null,
    password: url.password ? decodeURIComponent(url.password) : null,
    from,
  };
}

function assertHeaderSafe(value: string, field: string) {
  if (/[\r\n]/.test(value)) throw new Error(`Invalid ${field}: line breaks are not allowed`);
}

function addressOnly(value: string) {
  const match = /<([^>]+)>/.exec(value);
  return (match ? match[1] : value).trim();
}

export function buildMimeMessage(from: string, message: MailMessage, date = new Date()): string {
  assertHeaderSafe(from, "sender");
  assertHeaderSafe(message.to, "recipient");
  assertHeaderSafe(message.subject, "subject");
  const subject = /^[\x20-\x7e]*$/.test(message.subject)
    ? message.subject
    : `=?UTF-8?B?${Buffer.from(message.subject, "utf8").toString("base64")}?=`;
  const body = Buffer.from(message.text.replace(/\r?\n/g, "\r\n"), "utf8")
    .toString("base64")
    .replace(/.{1,76}/g, "$&\r\n");
  return [
    `From: ${from}`,
    `To: ${message.to}`,
    `Subject: ${subject}`,
    `Date: ${date.toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n");
}

class SmtpSession {
  private buffer = "";
  private waiters: Array<(line: { code: number; text: string }) => void> = [];
  private failure: Error | null = null;

  private readonly socket: net.Socket;

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.drain();
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("SMTP connection closed")));
  }

  private fail(error: Error) {
    if (!this.failure) this.failure = error;
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) waiter({ code: 0, text: error.message });
  }

  private drain() {
    // A reply ends on a line whose 4th char is a space ("250 OK"), after any "250-..." lines.
    for (;;) {
      const lines = this.buffer.split("\r\n");
      const endIndex = lines.findIndex((line, index) => index < lines.length - 1 && /^\d{3}( |$)/.test(line));
      if (endIndex < 0) return;
      const replyLines = lines.slice(0, endIndex + 1);
      this.buffer = lines.slice(endIndex + 1).join("\r\n");
      const last = replyLines[replyLines.length - 1];
      const waiter = this.waiters.shift();
      waiter?.({ code: Number(last.slice(0, 3)), text: replyLines.join("\n") });
    }
  }

  reply(): Promise<{ code: number; text: string }> {
    if (this.failure) return Promise.resolve({ code: 0, text: this.failure.message });
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.drain();
    });
  }

  async command(line: string | null, expected: number[], label: string) {
    if (line !== null) this.socket.write(`${line}\r\n`);
    const result = await this.reply();
    // Never echo the command itself: AUTH lines carry credentials.
    if (!expected.includes(result.code)) throw new Error(`SMTP ${label} failed with code ${result.code || "none"}`);
    return result;
  }
}

function connect(config: SmtpConfig, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = config.secure
      ? tls.connect({ host: config.host, port: config.port, servername: config.host })
      : net.connect({ host: config.host, port: config.port });
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error("SMTP timeout")));
    socket.once(config.secure ? "secureConnect" : "connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

export function createSmtpMailer(config: SmtpConfig, options: { timeoutMs?: number } = {}): MailSender {
  return async (message) => {
    const socket = await connect(config, options.timeoutMs ?? 15_000);
    const session = new SmtpSession(socket);
    try {
      await session.command(null, [220], "greeting");
      await session.command("EHLO paperclip", [250], "EHLO");
      if (config.username && config.password) {
        await session.command("AUTH LOGIN", [334], "AUTH");
        await session.command(Buffer.from(config.username).toString("base64"), [334], "AUTH user");
        await session.command(Buffer.from(config.password).toString("base64"), [235], "AUTH password");
      }
      await session.command(`MAIL FROM:<${addressOnly(config.from)}>`, [250], "MAIL FROM");
      await session.command(`RCPT TO:<${addressOnly(message.to)}>`, [250, 251], "RCPT TO");
      await session.command("DATA", [354], "DATA");
      const mime = buildMimeMessage(config.from, message).replace(/^\./gm, "..");
      await session.command(`${mime}\r\n.`, [250], "message");
      await session.command("QUIT", [221], "QUIT").catch(() => undefined);
    } finally {
      socket.end();
    }
  };
}
