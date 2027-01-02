export interface AdfNode {
  type: string;
  text?: string;
  content?: AdfNode[];
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
}

export interface AdfConversion {
  markdown: string;
  lossyNodes: string[];
}

interface Ctx {
  lossy: Set<string>;
  listDepth: number;
}

function isNode(value: unknown): value is AdfNode {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

function attr(node: AdfNode, key: string): string {
  const value = node.attrs?.[key];
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

export function neutralizeMentions(text: string): string {
  return text.replace(/(^|[^\w`])@(?=[\w.-])/g, "$1@​");
}

function escapeInline(text: string): string {
  return text.replace(/([\\*_`[\]])/g, "\\$1");
}

function applyMarks(text: string, node: AdfNode): string {
  let out = text;
  const marks = node.marks ?? [];
  const hasCode = marks.some((m) => m.type === "code");
  if (!hasCode) out = escapeInline(out);
  for (const mark of marks) {
    switch (mark.type) {
      case "code":
        out = `\`${out.replace(/`/g, "'")}\``;
        break;
      case "strong":
        out = `**${out}**`;
        break;
      case "em":
        out = `*${out}*`;
        break;
      case "strike":
        out = `~~${out}~~`;
        break;
      case "link": {
        const href = typeof mark.attrs?.href === "string" ? mark.attrs.href : "";
        if (href) out = `[${out}](${href})`;
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function inline(nodes: AdfNode[] | undefined, ctx: Ctx): string {
  return (nodes ?? []).map((n) => inlineNode(n, ctx)).join("");
}

function inlineNode(node: AdfNode, ctx: Ctx): string {
  switch (node.type) {
    case "text":
      return applyMarks(node.text ?? "", node);
    case "hardBreak":
      return "  \n";
    case "mention": {
      const name = attr(node, "text").replace(/^@/, "") || "user";
      return name;
    }
    case "emoji":
      return attr(node, "text") || attr(node, "shortName");
    case "inlineCard": {
      const url = attr(node, "url");
      return url ? `<${url}>` : "";
    }
    case "status":
      return `[${attr(node, "text")}]`;
    case "date": {
      const ts = Number(attr(node, "timestamp"));
      return Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString().slice(0, 10) : "";
    }
    case "placeholder":
      return "";
    default:
      ctx.lossy.add(node.type);
      return node.content ? inline(node.content, ctx) : (node.text ?? "");
  }
}

function indent(text: string, prefix: string): string {
  return text.split("\n").map((line) => (line.length > 0 ? prefix + line : line)).join("\n");
}

function listItem(node: AdfNode, marker: string, ctx: Ctx): string {
  const inner = blocks(node.content, { ...ctx, listDepth: ctx.listDepth + 1 }, "\n");
  const pad = " ".repeat(marker.length + 1);
  const lines = inner.split("\n");
  const first = `${marker} ${lines[0] ?? ""}`;
  const rest = lines.slice(1).map((l) => (l.length > 0 ? pad + l : l));
  return [first, ...rest].join("\n");
}

function table(node: AdfNode, ctx: Ctx): string {
  const rows = (node.content ?? []).filter((r) => r.type === "tableRow");
  if (rows.length === 0) return "";
  const cells = rows.map((row) => (row.content ?? []).map((cell) =>
    blocks(cell.content, ctx, " ").replace(/\n+/g, " ").replace(/\|/g, "\\|").trim(),
  ));
  const width = Math.max(...cells.map((r) => r.length));
  const pad = (r: string[]) => [...r, ...Array(width - r.length).fill("")];
  const header = pad(cells[0] ?? []);
  const lines = [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`];
  for (const row of cells.slice(1)) lines.push(`| ${pad(row).join(" | ")} |`);
  return lines.join("\n");
}

function media(node: AdfNode, ctx: Ctx): string {
  const items = node.type === "media" ? [node] : (node.content ?? []).filter((c) => c.type === "media" || c.type === "mediaInline");
  const names = items.map((m) => attr(m, "alt") || attr(m, "id") || "file");
  if (items.some((m) => attr(m, "type") !== "external")) ctx.lossy.add("media");
  return names.map((n) => `[attachment: ${n}]`).join("\n");
}

function block(node: AdfNode, ctx: Ctx): string {
  switch (node.type) {
    case "paragraph":
      return inline(node.content, ctx);
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 1)));
      return `${"#".repeat(level)} ${inline(node.content, ctx)}`;
    }
    case "bulletList":
      return (node.content ?? []).map((item) => listItem(item, "-", ctx)).join("\n");
    case "orderedList": {
      const start = Number(node.attrs?.order ?? 1) || 1;
      return (node.content ?? []).map((item, i) => listItem(item, `${start + i}.`, ctx)).join("\n");
    }
    case "taskList":
      return (node.content ?? []).map((item) => {
        const done = attr(item, "state") === "DONE";
        return `- [${done ? "x" : " "}] ${inline(item.content, ctx)}`;
      }).join("\n");
    case "listItem":
      return blocks(node.content, ctx, "\n");
    case "codeBlock": {
      const lang = attr(node, "language");
      const code = (node.content ?? []).map((n) => n.text ?? "").join("");
      return `\`\`\`${lang}\n${code}\n\`\`\``;
    }
    case "blockquote":
      return indent(blocks(node.content, ctx, "\n\n"), "> ");
    case "panel": {
      const kind = attr(node, "panelType") || "info";
      return indent(`**${kind.toUpperCase()}:** ${blocks(node.content, ctx, "\n\n")}`, "> ");
    }
    case "rule":
      return "---";
    case "table":
      return table(node, ctx);
    case "mediaSingle":
    case "mediaGroup":
    case "media":
      return media(node, ctx);
    case "expand":
    case "nestedExpand": {
      const title = attr(node, "title");
      const body = blocks(node.content, ctx, "\n\n");
      return title ? `**${escapeInline(title)}**\n\n${body}` : body;
    }
    case "blockCard":
    case "embedCard": {
      const url = attr(node, "url");
      return url ? `<${url}>` : "";
    }
    case "decisionList":
      return (node.content ?? []).map((item) => `- Decision: ${inline(item.content, ctx)}`).join("\n");
    case "layoutSection":
    case "layoutColumn":
    case "bodiedExtension":
      return blocks(node.content, ctx, "\n\n");
    case "extension":
    case "inlineExtension":
      ctx.lossy.add(node.type);
      return "";
    default:
      if (node.text !== undefined || isInlineType(node.type)) return inlineNode(node, ctx);
      ctx.lossy.add(node.type);
      return node.content ? blocks(node.content, ctx, "\n\n") : "";
  }
}

function isInlineType(type: string): boolean {
  return ["text", "hardBreak", "mention", "emoji", "inlineCard", "status", "date", "placeholder"].includes(type);
}

function blocks(nodes: AdfNode[] | undefined, ctx: Ctx, sep: string): string {
  return (nodes ?? [])
    .map((n) => block(n, ctx))
    .filter((s) => s.length > 0)
    .join(sep);
}

export function adfToMarkdown(input: unknown): AdfConversion {
  if (input === null || input === undefined) return { markdown: "", lossyNodes: [] };
  if (typeof input === "string") return { markdown: neutralizeMentions(input.trim()), lossyNodes: [] };
  if (!isNode(input)) return { markdown: "", lossyNodes: ["unknown"] };
  const ctx: Ctx = { lossy: new Set(), listDepth: 0 };
  const root = input.type === "doc" ? input.content : [input];
  const markdown = blocks(root, ctx, "\n\n").replace(/\n{3,}/g, "\n\n").trim();
  return { markdown: neutralizeMentions(markdown), lossyNodes: [...ctx.lossy].sort() };
}

/** Jira rejects a comment over 32 767 characters; keep a margin for the ADF marks. */
export const ADF_COMMENT_MAX_CHARS = 30_000;
const TRUNCATED_NOTE = "\n\n(truncated by Paperclip)";

/**
 * ControleOnline fork (#82): the text as Jira accepts it in a comment: no
 * control characters (other than tab and newline), line endings as \n, never
 * empty and within the size limit (the end, where the sync marker is, kept).
 */
export function sanitizeCommentText(text: string): string {
  // eslint-disable-next-line no-control-regex
  let clean = text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  if (clean.length > ADF_COMMENT_MAX_CHARS) {
    // The last paragraph (the footer with the sync marker) is kept when short.
    const footerAt = clean.lastIndexOf("\n\n");
    const tail = footerAt >= 0 && clean.length - footerAt <= 1000 ? clean.slice(footerAt) : "";
    const head = clean.slice(0, ADF_COMMENT_MAX_CHARS - tail.length - TRUNCATED_NOTE.length);
    clean = `${head}${TRUNCATED_NOTE}${tail}`;
  }
  return clean.trim().length > 0 ? clean : "(empty)";
}

/**
 * Bumped whenever the ADF that textToAdf emits changes shape. A comment Jira
 * rejected is recorded with the format it was sent in, so a format fix posts
 * it once more instead of leaving it lost (#112).
 */
export const ADF_COMMENT_FORMAT = 2;

/**
 * ControleOnline fork (#112): Jira Cloud wants `version: 1` on the doc root
 * (not under `attrs`) and rejects the whole comment with 400 INVALID_INPUT
 * otherwise. Paragraphs are never empty and text nodes never empty,
 * since Jira refuses those too.
 */
export function textToAdf(text: string): AdfNode & { version: 1 } {
  const paragraphs = sanitizeCommentText(text).split(/\n{2,}/).map((p) => p.trim()).filter((p) => p.length > 0);
  const content: AdfNode[] = [];
  for (const p of paragraphs) {
    const inline: AdfNode[] = [];
    p.split("\n").forEach((line, i) => {
      if (i > 0) inline.push({ type: "hardBreak" });
      if (line.length > 0) inline.push(...linkify(line));
    });
    if (inline.some((n) => n.type === "text")) content.push({ type: "paragraph", content: inline });
  }
  if (content.length === 0) content.push({ type: "paragraph", content: [{ type: "text", text: "(empty)" }] });
  return { type: "doc", version: 1, content };
}

function linkify(line: string): AdfNode[] {
  const out: AdfNode[] = [];
  const re = /https?:\/\/[^\s)>\]]+/g;
  let last = 0;
  for (const match of line.matchAll(re)) {
    const at = match.index ?? 0;
    if (at > last) out.push({ type: "text", text: line.slice(last, at) });
    out.push({ type: "text", text: match[0], marks: [{ type: "link", attrs: { href: match[0] } }] });
    last = at + match[0].length;
  }
  if (last < line.length) out.push({ type: "text", text: line.slice(last) });
  return out;
}

export function adfPlainText(input: unknown): string {
  if (typeof input === "string") return input;
  if (!isNode(input)) return "";
  const parts: string[] = [];
  const walk = (n: AdfNode) => {
    if (n.text) parts.push(n.text);
    if (n.type === "mention") parts.push(attr(n, "text"));
    for (const c of n.content ?? []) walk(c);
    if (n.type === "paragraph" || n.type === "heading") parts.push("\n");
  };
  walk(input);
  return parts.join("").trim();
}
