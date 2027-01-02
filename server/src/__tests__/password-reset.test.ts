import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPasswordResetEmail,
  buildPasswordResetUrl,
  createSendResetPassword,
  deliverPasswordResetEmail,
  PASSWORD_RESET_TOKEN_TTL_SECONDS,
  resolvePasswordResetOrigin,
} from "../auth/password-reset.js";
import { buildMimeMessage, createSmtpMailer, parseSmtpConfig } from "../auth/smtp-mailer.js";

describe("password reset links (paperclip#169)", () => {
  it("points the link at the UI reset page with the token as a query param", () => {
    expect(buildPasswordResetUrl("https://board.example", "abc_123")).toBe(
      "https://board.example/auth/reset-password?token=abc_123",
    );
  });

  it("prefers the configured public URL over the Better Auth callback URL", () => {
    expect(
      resolvePasswordResetOrigin({
        publicUrl: "https://board.example/some/path",
        fallbackUrl: "http://internal:3100/api/auth/reset-password/x",
      }),
    ).toBe("https://board.example");
    expect(resolvePasswordResetOrigin({ publicUrl: "", fallbackUrl: "http://internal:3100/api/auth/x" })).toBe(
      "http://internal:3100",
    );
    expect(resolvePasswordResetOrigin({ publicUrl: "not a url", fallbackUrl: null })).toBeNull();
  });

  it("expires tokens after one hour", () => {
    expect(PASSWORD_RESET_TOKEN_TTL_SECONDS).toBe(3600);
  });

  it("builds an email that states single use and expiry", () => {
    const mail = buildPasswordResetEmail({ name: "Ana", resetUrl: "https://board.example/auth/reset-password?token=t" });
    expect(mail.subject).toBe("Reset your Paperclip password");
    expect(mail.text).toContain("Hi Ana,");
    expect(mail.text).toContain("https://board.example/auth/reset-password?token=t");
    expect(mail.text).toContain("expires in 1 hour");
  });

  it("reports not sent when no transport is configured", async () => {
    await expect(
      deliverPasswordResetEmail({ email: "a@example.com", resetUrl: "https://x/auth/reset-password?token=t" }, null),
    ).resolves.toBe(false);
  });

  it("reports not sent, without throwing, when the transport fails", async () => {
    const sender = vi.fn().mockRejectedValue(new Error("boom"));
    await expect(
      deliverPasswordResetEmail({ email: "a@example.com", resetUrl: "https://x/auth/reset-password?token=t" }, sender),
    ).resolves.toBe(false);
  });

  it("passes the recipient and the UI link to the transport", async () => {
    const sender = vi.fn().mockResolvedValue(undefined);
    await expect(
      deliverPasswordResetEmail({ email: "a@example.com", name: "A", resetUrl: "https://x/auth/reset-password?token=t" }, sender),
    ).resolves.toBe(true);
    expect(sender).toHaveBeenCalledWith(expect.objectContaining({ to: "a@example.com" }));
    expect(sender.mock.calls[0][0].text).toContain("https://x/auth/reset-password?token=t");
  });

  it("does nothing harmful in the Better Auth hook when SMTP is not configured", async () => {
    const hook = createSendResetPassword({ publicUrl: "https://board.example" });
    await expect(
      hook({ user: { email: "a@example.com" }, url: "https://board.example/api/auth/reset-password/t", token: "t" }),
    ).resolves.toBeUndefined();
  });
});

describe("SMTP config", () => {
  it("accepts smtps with credentials", () => {
    expect(
      parseSmtpConfig({ PAPERCLIP_SMTP_URL: "smtps://user%40x:p%40ss@mail.example:465", PAPERCLIP_EMAIL_FROM: "Paperclip <no-reply@x>" }),
    ).toEqual({
      secure: true,
      host: "mail.example",
      port: 465,
      username: "user@x",
      password: "p@ss",
      from: "Paperclip <no-reply@x>",
    });
  });

  it("refuses plain smtp to a remote host and missing sender", () => {
    expect(parseSmtpConfig({ PAPERCLIP_SMTP_URL: "smtp://mail.example:25", PAPERCLIP_EMAIL_FROM: "a@x" })).toBeNull();
    expect(parseSmtpConfig({ PAPERCLIP_SMTP_URL: "smtps://mail.example" })).toBeNull();
    expect(parseSmtpConfig({ PAPERCLIP_SMTP_URL: "https://mail.example", PAPERCLIP_EMAIL_FROM: "a@x" })).toBeNull();
  });

  it("allows plain smtp to a loopback relay", () => {
    expect(parseSmtpConfig({ PAPERCLIP_SMTP_URL: "smtp://127.0.0.1:2525", PAPERCLIP_EMAIL_FROM: "a@x" })).toMatchObject({
      secure: false,
      host: "127.0.0.1",
      port: 2525,
      username: null,
    });
  });

  it("rejects header injection", () => {
    expect(() => buildMimeMessage("a@x", { to: "b@x\r\nBcc: c@x", subject: "s", text: "t" })).toThrow();
  });
});

describe("SMTP conversation", () => {
  let server: net.Server | null = null;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });

  it("authenticates, sends one message and quits", async () => {
    const received: string[] = [];
    server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      let inData = false;
      let pending = "";
      socket.write("220 fake ready\r\n");
      socket.on("data", (chunk: string) => {
        pending += chunk;
        let index: number;
        while ((index = pending.indexOf("\r\n")) >= 0) {
          const line = pending.slice(0, index);
          pending = pending.slice(index + 2);
          if (inData) {
            if (line === ".") {
              inData = false;
              socket.write("250 queued\r\n");
            } else {
              received.push(line);
            }
            continue;
          }
          received.push(`CMD ${line}`);
          if (line.startsWith("EHLO")) socket.write("250-fake\r\n250 AUTH LOGIN\r\n");
          else if (line === "AUTH LOGIN") socket.write("334 VXNlcm5hbWU6\r\n");
          else if (line === Buffer.from("user").toString("base64")) socket.write("334 UGFzc3dvcmQ6\r\n");
          else if (line === Buffer.from("secret").toString("base64")) socket.write("235 ok\r\n");
          else if (line.startsWith("MAIL FROM") || line.startsWith("RCPT TO")) socket.write("250 ok\r\n");
          else if (line === "DATA") {
            inData = true;
            socket.write("354 go\r\n");
          } else if (line === "QUIT") {
            socket.write("221 bye\r\n");
            socket.end();
          }
        }
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    const send = createSmtpMailer({
      secure: false,
      host: "127.0.0.1",
      port,
      username: "user",
      password: "secret",
      from: "Paperclip <no-reply@example.com>",
    });
    await send({ to: "ana@example.com", subject: "Reset your Paperclip password", text: "hello" });
    expect(received).toContain("CMD MAIL FROM:<no-reply@example.com>");
    expect(received).toContain("CMD RCPT TO:<ana@example.com>");
    expect(received).toContain("Subject: Reset your Paperclip password");
    expect(received).toContain("CMD QUIT");
  });

  it("fails without echoing credentials when the server rejects auth", async () => {
    server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.write("220 fake\r\n");
      socket.on("data", (chunk: string) => {
        if (chunk.startsWith("EHLO")) socket.write("250 ok\r\n");
        else if (chunk.startsWith("AUTH")) socket.write("334 x\r\n");
        else socket.write("535 nope\r\n");
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    const send = createSmtpMailer({ secure: false, host: "127.0.0.1", port, username: "user", password: "secret", from: "a@x" });
    const error = await send({ to: "b@x", subject: "s", text: "t" }).catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("535");
    expect((error as Error).message).not.toContain("secret");
    expect((error as Error).message).not.toContain(Buffer.from("secret").toString("base64"));
  });
});
