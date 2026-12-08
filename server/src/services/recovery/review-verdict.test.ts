import { describe, expect, it } from "vitest";
import { parseReviewVerdict } from "./review-verdict.js";

describe("parseReviewVerdict", () => {
  it.each([
    ["Veredito: aprovado", "approved"],
    ["**Veredito:** `rejeitado`", "rejected"],
    ["| Veredito | `aprovado` |", "approved"],
    ["Verdict: changes_requested", "rejected"],
    ["- Verdict: Approved", "approved"],
    ["Veredito: recusado — falta teste", "rejected"],
  ])("reads %s", (body, expected) => {
    expect(parseReviewVerdict(`Relatório\n\n${body}\n\nSHA: abc`)).toBe(expected);
  });

  it.each([
    ["no verdict line", "Tudo aprovado por mim."],
    ["template listing both options", "| Veredito | `aprovado` **ou** `rejeitado` |"],
    ["conflicting lines", "Veredito: aprovado\nVeredito: rejeitado"],
    ["empty", ""],
  ])("ignores %s", (_label, body) => {
    expect(parseReviewVerdict(body)).toBeNull();
  });
});
