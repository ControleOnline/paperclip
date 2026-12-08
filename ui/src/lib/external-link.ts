/**
 * ControleOnline fork (#69): the issue's link to the task in the tool it came
 * from. Only http(s) links are opened; the label names the tool and the task.
 */
export function safeExternalUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function externalLinkLabel(value: string | null | undefined): string | null {
  const safe = safeExternalUrl(value);
  if (!safe) return null;
  const url = new URL(safe);
  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);
  if (host === "github.com" && parts.length >= 4 && (parts[2] === "issues" || parts[2] === "pull")) {
    return `GitHub ${parts[0]}/${parts[1]}#${parts[3]}`;
  }
  if (host.endsWith(".atlassian.net")) {
    const key = parts[0] === "browse" ? parts[1] : new URLSearchParams(url.search).get("selectedIssue");
    if (key) return `Jira ${key}`;
  }
  if (host === "trello.com" && parts[0] === "c" && parts[1]) return `Trello ${parts[1]}`;
  return `${host}${url.pathname === "/" ? "" : url.pathname}`;
}
