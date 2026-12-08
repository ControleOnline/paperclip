import { describe, expect, it } from "vitest";

import { responseFromHost } from "../src/http-response.js";

describe("responseFromHost (#57)", () => {
  for (const status of [204, 205, 304]) {
    it(`builds a ${status} response with a null body instead of throwing`, async () => {
      const response = responseFromHost({ status, statusText: "", headers: { "x-test": "1" }, body: "" });
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
      expect(response.headers.get("x-test")).toBe("1");
      await expect(response.text()).resolves.toBe("");
    });
  }

  it("keeps the body of other statuses", async () => {
    const response = responseFromHost({ status: 200, statusText: "OK", headers: { "content-type": "application/json" }, body: '{"ok":true}' });
    expect(response.ok).toBe(true);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it("keeps an error body", async () => {
    const response = responseFromHost({ status: 400, statusText: "Bad Request", headers: {}, body: "invalid" });
    expect(response.status).toBe(400);
    await expect(response.text()).resolves.toBe("invalid");
  });
});
