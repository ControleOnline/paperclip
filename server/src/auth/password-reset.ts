import { randomBytes, randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { authVerifications } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { createSmtpMailer, parseSmtpConfig, type MailSender } from "./smtp-mailer.js";

/** Reset links work once and expire after one hour (same as Better Auth's default). */
export const PASSWORD_RESET_TOKEN_TTL_SECONDS = 60 * 60;

/** UI route that reads `?token=` and posts it to Better Auth's /reset-password. */
export const PASSWORD_RESET_UI_PATH = "/auth/reset-password";

export function resolvePasswordResetOrigin(input: {
  publicUrl?: string | null;
  fallbackUrl?: string | null;
}): string | null {
  for (const candidate of [input.publicUrl, input.fallbackUrl]) {
    if (!candidate) continue;
    try {
      return new URL(candidate).origin;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

export function buildPasswordResetUrl(origin: string, token: string): string {
  const url = new URL(PASSWORD_RESET_UI_PATH, origin);
  url.searchParams.set("token", token);
  return url.toString();
}

export function buildPasswordResetEmail(input: { name?: string | null; resetUrl: string }) {
  const greeting = input.name?.trim() ? `Hi ${input.name.trim()},` : "Hi,";
  return {
    subject: "Reset your Paperclip password",
    text: [
      greeting,
      "",
      "We received a request to reset the password for your Paperclip account.",
      "Open this link to choose a new password:",
      "",
      input.resetUrl,
      "",
      "The link works once and expires in 1 hour.",
      "If you did not ask for this, you can ignore this email; your password stays the same.",
    ].join("\n"),
  };
}

let cachedSender: { key: string; sender: MailSender | null } | null = null;

/** The configured mail sender, or null when no SMTP transport is set up. */
export function resolveMailSender(env: NodeJS.ProcessEnv = process.env): MailSender | null {
  const key = `${env.PAPERCLIP_SMTP_URL ?? ""}|${env.PAPERCLIP_EMAIL_FROM ?? ""}`;
  if (cachedSender?.key === key) return cachedSender.sender;
  const config = parseSmtpConfig(env);
  const sender = config ? createSmtpMailer(config) : null;
  cachedSender = { key, sender };
  return sender;
}

/**
 * Deliver a reset link. Returns false when there is no transport or the send
 * failed; the link and token are never logged.
 */
export async function deliverPasswordResetEmail(
  input: { email: string; name?: string | null; resetUrl: string },
  sender: MailSender | null = resolveMailSender(),
): Promise<boolean> {
  if (!sender) {
    logger.warn("Password reset email not sent: PAPERCLIP_SMTP_URL / PAPERCLIP_EMAIL_FROM are not configured");
    return false;
  }
  try {
    await sender({ to: input.email, ...buildPasswordResetEmail(input) });
    return true;
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : String(error) }, "Password reset email delivery failed");
    return false;
  }
}

/**
 * Better Auth `emailAndPassword.sendResetPassword` hook. Better Auth already
 * stored the single-use token; we only turn it into a UI link and mail it.
 */
export function createSendResetPassword(options: { publicUrl?: string | null }) {
  return async (data: { user: { email: string; name?: string | null }; url: string; token: string }) => {
    const origin = resolvePasswordResetOrigin({ publicUrl: options.publicUrl, fallbackUrl: data.url });
    if (!origin) {
      logger.warn("Password reset email not sent: no public URL to build the reset link");
      return;
    }
    await deliverPasswordResetEmail({
      email: data.user.email,
      name: data.user.name,
      resetUrl: buildPasswordResetUrl(origin, data.token),
    });
  };
}

/**
 * Issue a reset token for an existing user on behalf of an admin. It uses the
 * same verification row format Better Auth's /reset-password consumes
 * (`reset-password:<token>` → user id), so the token is single-use and expires.
 */
export async function issuePasswordResetToken(db: Db, userId: string, now = new Date()) {
  const token = randomBytes(24).toString("base64url");
  const expiresAt = new Date(now.getTime() + PASSWORD_RESET_TOKEN_TTL_SECONDS * 1000);
  await db.insert(authVerifications).values({
    id: randomUUID(),
    identifier: `reset-password:${token}`,
    value: userId,
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });
  return { token, expiresAt };
}
