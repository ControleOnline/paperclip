import { describe, expect, it } from "vitest";
import { collectAgentSecretRefs, modelFallbackOptionAdapterConfigs } from "../services/agent-secret-bindings.js";

describe("model fallback option secret refs (#84)", () => {
  const runtimeConfig = {
    modelFallback: {
      options: [
        { model: "gemini-flash-lite-latest" },
        {
          adapterType: "claude_local",
          model: "anthropic/claude-haiku-4.5",
          adapterConfig: {
            env: {
              ANTHROPIC_BASE_URL: { type: "plain", value: "https://openrouter.ai/api" },
              ANTHROPIC_AUTH_TOKEN: { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111", version: "latest" },
            },
          },
        },
      ],
    },
  };

  it("names each option by its index", () => {
    expect(modelFallbackOptionAdapterConfigs(runtimeConfig).map((option) => option.pathPrefix))
      .toEqual(["runtimeConfig.modelFallback.options[1].adapterConfig"]);
    expect(modelFallbackOptionAdapterConfigs({})).toEqual([]);
    expect(modelFallbackOptionAdapterConfigs({ modelFallback: { options: "x" } })).toEqual([]);
  });

  it("collects the adapterConfig refs and each option's refs at the option path", () => {
    const refs = collectAgentSecretRefs(
      { env: { GITHUB_TOKEN: { type: "secret_ref", secretId: "22222222-2222-4222-8222-222222222222" } } },
      runtimeConfig,
    );
    expect(refs.map((ref) => [ref.secretId, ref.configPath])).toEqual([
      ["22222222-2222-4222-8222-222222222222", "env.GITHUB_TOKEN"],
      ["11111111-1111-4111-8111-111111111111", "runtimeConfig.modelFallback.options[1].adapterConfig.env.ANTHROPIC_AUTH_TOKEN"],
    ]);
  });
});
