import { REDACTED_EVENT_VALUE } from "../redaction.js";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function isRedactedPlain(binding: unknown): boolean {
  const record = asRecord(binding);
  return record?.type === "plain" && record.value === REDACTED_EVENT_VALUE;
}

/**
 * Agent reads redact plain env values, including the env of each model
 * fallback option, so a client that saves the runtimeConfig it read sends the
 * placeholder back. The agent's own adapterConfig.env already gets the stored
 * binding restored; this does the same for each fallback option, from the
 * stored option at the same index or else the agent's stored env. A
 * placeholder with nothing to restore is dropped: it never held a real value,
 * and persisting it is refused, which blocked every later model switch.
 */
export function restoreRedactedModelFallbackEnv(
  runtimeConfig: JsonRecord,
  existingRuntimeConfig: unknown,
  existingAdapterConfig: unknown,
): JsonRecord {
  const policy = asRecord(runtimeConfig.modelFallback);
  if (!policy || !Array.isArray(policy.options)) return runtimeConfig;
  const existingOptions = asRecord(asRecord(existingRuntimeConfig)?.modelFallback)?.options;
  const primaryEnv = asRecord(asRecord(existingAdapterConfig)?.env) ?? {};
  let changed = false;
  const options = policy.options.map((option: unknown, index: number) => {
    const optionRecord = asRecord(option);
    const adapterConfig = asRecord(optionRecord?.adapterConfig);
    const env = asRecord(adapterConfig?.env);
    if (!optionRecord || !adapterConfig || !env) return option;
    if (!Object.values(env).some(isRedactedPlain)) return option;
    const storedEnv = asRecord(asRecord(asRecord(Array.isArray(existingOptions) ? existingOptions[index] : null)?.adapterConfig)?.env) ?? {};
    const restored: JsonRecord = {};
    for (const [key, binding] of Object.entries(env)) {
      if (!isRedactedPlain(binding)) {
        restored[key] = binding;
        continue;
      }
      const source = [storedEnv[key], primaryEnv[key]].find((candidate) => candidate !== undefined && !isRedactedPlain(candidate));
      if (source !== undefined) restored[key] = source;
    }
    changed = true;
    return { ...optionRecord, adapterConfig: { ...adapterConfig, env: restored } };
  });
  return changed ? { ...runtimeConfig, modelFallback: { ...policy, options } } : runtimeConfig;
}
