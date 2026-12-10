import { describe, expect, it } from "vitest";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { restoreRedactedModelFallbackEnv } from "../services/model-fallback-redacted-env.js";

const redacted = { type: "plain", value: REDACTED_EVENT_VALUE };
const ref = { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111", version: "latest" };

function runtimeWithOptionEnv(env: Record<string, unknown>) {
  return {
    heartbeat: { enabled: false },
    modelFallback: {
      options: [
        { model: "fast-model" },
        { model: "other-model", adapterType: "claude_local", adapterConfig: { model: "other-model", env } },
      ],
    },
  };
}

describe("restoreRedactedModelFallbackEnv", () => {
  it("restores a placeholder from the stored option at the same index", () => {
    const stored = runtimeWithOptionEnv({ MODEL_NAME: { type: "plain", value: "stored-option" } });
    const next = restoreRedactedModelFallbackEnv(
      runtimeWithOptionEnv({ MODEL_NAME: redacted, TOKEN: ref }),
      stored,
      { env: { MODEL_NAME: { type: "plain", value: "primary" } } },
    );
    expect((next.modelFallback as any).options[1].adapterConfig.env).toEqual({
      MODEL_NAME: { type: "plain", value: "stored-option" },
      TOKEN: ref,
    });
    expect((next.modelFallback as any).options[0]).toEqual({ model: "fast-model" });
    expect(next.heartbeat).toEqual({ enabled: false });
  });

  it("repairs a stored placeholder from the agent's own env, or drops it", () => {
    const corrupted = runtimeWithOptionEnv({ MODEL_NAME: redacted, ORPHAN: redacted, EMPTY: { type: "plain", value: "" } });
    const next = restoreRedactedModelFallbackEnv(corrupted, corrupted, {
      env: { MODEL_NAME: { type: "plain", value: "primary" } },
    });
    expect((next.modelFallback as any).options[1].adapterConfig.env).toEqual({
      MODEL_NAME: { type: "plain", value: "primary" },
      EMPTY: { type: "plain", value: "" },
    });
  });

  it("leaves configs without placeholders untouched", () => {
    const clean = runtimeWithOptionEnv({ TOKEN: ref });
    expect(restoreRedactedModelFallbackEnv(clean, null, null)).toBe(clean);
    const noPolicy = { heartbeat: { enabled: true } };
    expect(restoreRedactedModelFallbackEnv(noPolicy, null, null)).toBe(noPolicy);
  });
});
