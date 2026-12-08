import { describe, expect, it } from "vitest";
import { externalLinkLabel, safeExternalUrl } from "./external-link";

describe("issue external link (#69)", () => {
  it("names GitHub, Jira and Trello tasks", () => {
    expect(externalLinkLabel("https://github.com/ControleOnline/paperclip/issues/69")).toBe("GitHub ControleOnline/paperclip#69");
    expect(externalLinkLabel("https://frethical.atlassian.net/browse/FTC-1016")).toBe("Jira FTC-1016");
    expect(externalLinkLabel("https://trello.com/c/AbC123/42-some-card")).toBe("Trello AbC123");
    expect(externalLinkLabel("https://example.com/tasks/7")).toBe("example.com/tasks/7");
  });

  it("never opens a non-http link", () => {
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("")).toBeNull();
    expect(externalLinkLabel("not a url")).toBeNull();
  });
});
