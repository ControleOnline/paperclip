/**
 * The subset of the Atlassian Document Format schema
 * (http://go.atlassian.com/adf-json-schema) that Paperclip emits in comments,
 * checked the way Jira Cloud checks it: an invalid body is a 400 INVALID_INPUT
 * on the whole comment (#112). Returns the problems found; empty means valid.
 */
const INLINE_TYPES = new Set(["text", "hardBreak"]);
const MARK_TYPES = new Set(["link", "strong", "em", "code", "strike"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkKeys(node: Record<string, unknown>, allowed: string[], path: string, problems: string[]): void {
  for (const key of Object.keys(node)) {
    if (!allowed.includes(key)) problems.push(`${path}: unexpected property "${key}"`);
  }
}

function checkInline(node: unknown, path: string, problems: string[]): void {
  if (!isObject(node) || typeof node.type !== "string") {
    problems.push(`${path}: not a node`);
    return;
  }
  if (!INLINE_TYPES.has(node.type)) {
    problems.push(`${path}: "${node.type}" is not allowed inside a paragraph`);
    return;
  }
  if (node.type === "hardBreak") {
    checkKeys(node, ["type", "attrs"], path, problems);
    return;
  }
  checkKeys(node, ["type", "text", "marks"], path, problems);
  if (typeof node.text !== "string" || node.text.length === 0) problems.push(`${path}: text must be a non-empty string`);
  if (node.marks !== undefined) {
    if (!Array.isArray(node.marks)) {
      problems.push(`${path}.marks: must be an array`);
      return;
    }
    node.marks.forEach((mark, i) => {
      const at = `${path}.marks[${i}]`;
      if (!isObject(mark) || typeof mark.type !== "string" || !MARK_TYPES.has(mark.type)) {
        problems.push(`${at}: unknown mark`);
        return;
      }
      if (mark.type === "link" && (!isObject(mark.attrs) || typeof mark.attrs.href !== "string" || mark.attrs.href.length === 0)) {
        problems.push(`${at}: link needs attrs.href`);
      }
    });
  }
}

export function adfCommentProblems(body: unknown): string[] {
  const problems: string[] = [];
  if (!isObject(body)) return ["body: not an object"];
  checkKeys(body, ["type", "version", "content"], "doc", problems);
  if (body.type !== "doc") problems.push(`doc: type must be "doc"`);
  if (body.version !== 1) problems.push("doc: version must be 1 on the root");
  if (!Array.isArray(body.content) || body.content.length === 0) {
    problems.push("doc: content must be a non-empty array");
    return problems;
  }
  body.content.forEach((block, i) => {
    const path = `doc.content[${i}]`;
    if (!isObject(block) || block.type !== "paragraph") {
      problems.push(`${path}: only paragraphs are emitted`);
      return;
    }
    checkKeys(block, ["type", "content", "attrs"], path, problems);
    if (!Array.isArray(block.content) || block.content.length === 0) {
      problems.push(`${path}: paragraph must not be empty`);
      return;
    }
    block.content.forEach((node, j) => checkInline(node, `${path}.content[${j}]`, problems));
  });
  return problems;
}
