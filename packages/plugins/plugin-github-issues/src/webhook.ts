import { createHmac, timingSafeEqual } from "node:crypto";

export interface WebhookHint {
  eventType: string | null;
  deliveryId: string | null;
  ownerLogin: string | null;
  repository: string | null;
  number: number | null;
  nodeId: string | null;
}

function header(headers: Record<string, string | string[]>, name: string): string | null {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  const value = key ? headers[key] : undefined;
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export function verifySignature(rawBody: string, headers: Record<string, string | string[]>, secret: string): boolean {
  const provided = header(headers, "x-hub-signature-256");
  if (!provided) return false;
  const [algo, hex] = provided.split("=", 2);
  if (algo !== "sha256" || !hex || !/^[0-9a-f]+$/i.test(hex)) return false;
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
  const eventType = header(headers, "x-github-event");
  const deliveryId = header(headers, "x-github-delivery");
  const issue = record.issue as { number?: unknown; pull_request?: unknown } | undefined;
  const repository = record.repository as { full_name?: unknown; owner?: { login?: unknown } } | undefined;
  if (issue && typeof issue.number === "number" && typeof repository?.full_name === "string") {
    if (issue.pull_request) return null;
    return {
      eventType,
      deliveryId,
      ownerLogin: typeof repository.owner?.login === "string" ? repository.owner.login : repository.full_name.split("/")[0] ?? null,
      repository: repository.full_name,
      number: issue.number,
      nodeId: null,
    };
  }
  const item = record.projects_v2_item as { content_node_id?: unknown; content_type?: unknown } | undefined;
  if (item && item.content_type === "Issue" && typeof item.content_node_id === "string") {
    const org = record.organization as { login?: unknown } | undefined;
    return {
      eventType,
      deliveryId,
      ownerLogin: typeof org?.login === "string" ? org.login : null,
      repository: null,
      number: null,
      nodeId: item.content_node_id,
    };
  }
  return null;
}
