import { describe, expect, it } from "vitest";
import { adfPlainText, adfToMarkdown, textToAdf, type AdfNode } from "../src/adf.js";
import { adfCommentProblems } from "./adf-schema.js";

const t = (text: string, marks?: AdfNode["marks"]): AdfNode => ({ type: "text", text, ...(marks ? { marks } : {}) });
const p = (...content: AdfNode[]): AdfNode => ({ type: "paragraph", content });
const docOf = (...content: AdfNode[]) => ({ type: "doc", version: 1, content });

describe("adfToMarkdown", () => {
  it("converts headings, marks, and links", () => {
    const result = adfToMarkdown(docOf(
      { type: "heading", attrs: { level: 2 }, content: [t("Scope")] },
      p(t("Make it "), t("bold", [{ type: "strong" }]), t(", "), t("italic", [{ type: "em" }]), t(", "), t("code", [{ type: "code" }]), t(" and "), t("docs", [{ type: "link", attrs: { href: "https://x.test/d" } }])),
      p(t("gone", [{ type: "strike" }])),
    ));
    expect(result.markdown).toBe("## Scope\n\nMake it **bold**, *italic*, `code` and [docs](https://x.test/d)\n\n~~gone~~");
    expect(result.lossyNodes).toEqual([]);
  });

  it("converts nested bullet and ordered lists", () => {
    const item = (...content: AdfNode[]): AdfNode => ({ type: "listItem", content });
    const result = adfToMarkdown(docOf(
      { type: "bulletList", content: [item(p(t("one")), { type: "orderedList", content: [item(p(t("a"))), item(p(t("b")))] }), item(p(t("two")))] },
      { type: "orderedList", attrs: { order: 3 }, content: [item(p(t("three"))), item(p(t("four")))] },
    ));
    expect(result.markdown).toBe("- one\n  1. a\n  2. b\n- two\n\n3. three\n4. four");
  });

  it("converts code blocks, quotes, rules, panels, and task lists", () => {
    const result = adfToMarkdown(docOf(
      { type: "codeBlock", attrs: { language: "php" }, content: [t("echo 1;\necho 2;")] },
      { type: "blockquote", content: [p(t("quoted"))] },
      { type: "rule" },
      { type: "panel", attrs: { panelType: "warning" }, content: [p(t("careful"))] },
      { type: "taskList", content: [
        { type: "taskItem", attrs: { state: "DONE" }, content: [t("done item")] },
        { type: "taskItem", attrs: { state: "TODO" }, content: [t("open item")] },
      ] },
    ));
    expect(result.markdown).toBe("```php\necho 1;\necho 2;\n```\n\n> quoted\n\n---\n\n> **WARNING:** careful\n\n- [x] done item\n- [ ] open item");
  });

  it("converts tables to GitHub markdown tables", () => {
    const cell = (text: string): AdfNode => ({ type: "tableCell", content: [p(t(text))] });
    const row = (...cells: AdfNode[]): AdfNode => ({ type: "tableRow", content: cells });
    const result = adfToMarkdown(docOf({ type: "table", content: [row(cell("Field"), cell("Rule")), row(cell("CNPJ"), cell("a|b"))] }));
    expect(result.markdown).toBe("| Field | Rule |\n| --- | --- |\n| CNPJ | a\\|b |");
  });

  it("turns mentions into plain names and neutralizes raw @ syntax", () => {
    const result = adfToMarkdown(docOf(p({ type: "mention", attrs: { id: "abc", text: "@Maria Silva" } }, t(" please check, ping @dev-team"))));
    expect(result.markdown).toBe("Maria Silva please check, ping @​dev-team");
    expect(result.markdown).not.toMatch(/(^|\s)@[a-z]/i);
  });

  it("records lossy nodes for media and unknown content", () => {
    const result = adfToMarkdown(docOf(
      { type: "mediaSingle", content: [{ type: "media", attrs: { type: "file", id: "m1", alt: "screen.png" } }] },
      { type: "mysteryNode", content: [p(t("kept text"))] },
      { type: "extension", attrs: { extensionKey: "x" } },
    ));
    expect(result.markdown).toBe("[attachment: screen.png]\n\nkept text");
    expect(result.lossyNodes).toEqual(["extension", "media", "mysteryNode"]);
  });

  it("handles inline cards, emoji, status, dates, and hard breaks", () => {
    const result = adfToMarkdown(docOf(p(
      { type: "inlineCard", attrs: { url: "https://x.test/1" } },
      { type: "hardBreak" },
      { type: "emoji", attrs: { shortName: ":ok:", text: "👍" } },
      t(" "),
      { type: "status", attrs: { text: "BLOCKED" } },
      t(" "),
      { type: "date", attrs: { timestamp: "1764547200000" } },
    )));
    expect(result.markdown).toBe("<https://x.test/1>  \n👍 [BLOCKED] 2025-12-01");
  });

  it("accepts plain strings and empty input", () => {
    expect(adfToMarkdown("plain @text")).toEqual({ markdown: "plain @​text", lossyNodes: [] });
    expect(adfToMarkdown(null)).toEqual({ markdown: "", lossyNodes: [] });
  });

  it("builds ADF for outbound comments with links and line breaks", () => {
    const adf = textToAdf("Line one\nsee https://x.test/a\n\nSecond paragraph");
    expect(adf.content).toHaveLength(2);
    expect(adf.content?.[0]?.content?.some((n) => n.marks?.[0]?.type === "link")).toBe(true);
    expect(adfPlainText(adf)).toContain("Second paragraph");
  });
});

describe("textToAdf output against the ADF schema (#112)", () => {
  it("puts version 1 on the doc root, never under attrs", () => {
    const adf = textToAdf("Moved to review.\n\nPaperclip issue CON-1\n[pc-jira-sync:x]") as unknown as Record<string, unknown>;
    expect(adf.type).toBe("doc");
    expect(adf.version).toBe(1);
    expect(adf.attrs).toBeUndefined();
    expect(adfCommentProblems(adf)).toEqual([]);
  });

  it.each([
    ["plain text", "done"],
    ["links and line breaks", "Line one\nsee https://x.test/a\n\nSecond paragraph"],
    ["whitespace-only lines inside and between paragraphs", "a\n   \nb\n\n \t \n\nc"],
    ["only blank lines", "\n\n\n   \n\n"],
    ["empty string", ""],
    ["control characters only", "\u0001\u0002"],
    ["a line that is only a URL", "https://x.test/only"],
    ["CRLF line endings", "one\r\ntwo\r\n\r\nthree"],
    ["a body over the size limit", `${"x".repeat(40_000)}\n\nfooter`],
  ])("emits a valid document for %s", (_label, text) => {
    const adf = textToAdf(text);
    expect(adfCommentProblems(adf)).toEqual([]);
    for (const block of adf.content ?? []) expect(block.content?.length ?? 0).toBeGreaterThan(0);
  });

  it("the schema check rejects the old shape Jira refused", () => {
    const old = { type: "doc", attrs: { version: 1 }, content: [{ type: "paragraph", content: [] }] };
    expect(adfCommentProblems(old)).toEqual(expect.arrayContaining([
      'doc: unexpected property "attrs"',
      "doc: version must be 1 on the root",
      "doc.content[0]: paragraph must not be empty",
    ]));
  });
});
