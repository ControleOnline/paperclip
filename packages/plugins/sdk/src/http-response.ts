/** HTTP statuses whose Response must have a null body. */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export interface SerializedHttpResponse {
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: string | null;
}

/**
 * Rebuilds a fetch Response from the host's serialized result. The Response
 * constructor throws on a body with a null-body status (101, 204, 205, 304),
 * and the host serializes an empty body as "", so those statuses get null.
 */
export function responseFromHost(result: SerializedHttpResponse): Response {
  const body = NULL_BODY_STATUSES.has(result.status) ? null : (result.body ?? null);
  return new Response(body, {
    status: result.status,
    statusText: result.statusText,
    headers: result.headers,
  });
}
