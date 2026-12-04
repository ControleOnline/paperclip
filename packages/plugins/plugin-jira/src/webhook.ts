import { createHmac, timingSafeEqual } from "node:crypto";

export interface WebhookHint {
  issueId: string;
  siteHost: string | null;
  eventType: string | null;
  eventId: string | null;
}

function header(headers: Record<string, string | string[]>, name: string): string | null {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  const value = key ? headers[key] : undefined;
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export function verifySignature(rawBody: string, headers: Record<string, string | string[]>, secret: string): boolean {
  const provided = header(headers, "x-hub-signature");
  if (!provided) return false;
  const [algo, hex] = provided.split("=", 2);
  if (algo !== "sha256" || !hex) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(hex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseWebhook(rawBody: string, parsed: unknown, headers: Record<string, string | string[]>): WebhookHint | null {
  let body = parsed;
  if (body === undefined) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      return null;
    }
  }
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  const issue = record.issue as { id?: unknown; self?: unknown } | undefined;
  if (!issue || (typeof issue.id !== "string" && typeof issue.id !== "number")) return null;
  let siteHost: string | null = null;
  if (typeof issue.self === "string") {
    try {
      siteHost = new URL(issue.self).host.toLowerCase();
    } catch {
      siteHost = null;
    }
  }
  return {
    issueId: String(issue.id),
    siteHost,
    eventType: typeof record.webhookEvent === "string" ? record.webhookEvent : null,
    eventId: header(headers, "x-atlassian-webhook-identifier"),
  };
}
