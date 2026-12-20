import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const requireCache = () => createRequire(import.meta.url).cache;
const jsdomLoaded = () =>
  Object.keys(requireCache()).some((key) => /[\\/]node_modules[\\/]jsdom[\\/]/.test(key));

describe("lazy jsdom", () => {
  it("is not loaded by importing its consumers, only on first sanitization", async () => {
    // Importing the modules that use jsdom must not pull its ~650 modules into the heap.
    await import("../services/announcement-animation.js");
    await import("../services/chat-github-attachments.js");
    expect(jsdomLoaded()).toBe(false);

    const { validateAnnouncementAnimation } = await import("../services/announcement-animation.js");
    const html = "<html><body><div onclick='x()'>ok</div></body></html>";
    const sanitized = validateAnnouncementAnimation(Buffer.from(html));
    expect(sanitized).toContain("ok");
    expect(sanitized).not.toContain("onclick");
    expect(jsdomLoaded()).toBe(true);
  });

  it("returns the same module instance on every call", async () => {
    const { loadJsdom } = await import("../lazy-jsdom.js");
    expect(loadJsdom()).toBe(loadJsdom());
    expect(typeof loadJsdom().JSDOM).toBe("function");
  });
});
