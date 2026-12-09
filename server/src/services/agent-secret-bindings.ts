import { and, eq, inArray, like } from "drizzle-orm";
import { agents, companySecretBindings, companySecrets, type Db } from "@paperclipai/db";
import { envBindingSchema, type SecretProjectionClass, type SecretVersionSelector } from "@paperclipai/shared";

interface AgentSecretBindingSyncService {
  syncSecretRefsForTarget?: (
    companyId: string,
    target: { targetType: "agent"; targetId: string },
    refs: Array<{
      secretId: string;
      configPath: string;
      versionSelector?: SecretVersionSelector;
      required?: boolean;
      label?: string | null;
      projectionClass?: SecretProjectionClass;
      projectionAllowlistKey?: string | null;
    }>,
    options?: { replaceAll?: boolean },
  ) => Promise<unknown>;
  syncEnvBindingsForTarget?: (
    companyId: string,
    target: { targetType: "agent"; targetId: string; pathPrefix?: string },
    envValue: unknown,
  ) => Promise<unknown>;
  syncUserSecretDeclarationsForTarget?: (
    companyId: string,
    target: { targetType: "agent"; targetId: string; pathPrefix?: string },
    refs: Array<{
      definitionKey: string;
      configPath: string;
      envKey: string;
      versionSelector?: SecretVersionSelector;
      required?: boolean;
      allowMissingOverride?: boolean;
      label?: string | null;
    }>,
    options?: { replaceAll?: boolean },
  ) => Promise<unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function collectSecretRefs(adapterConfig: unknown): Array<{
  secretId: string;
  configPath: string;
  versionSelector?: SecretVersionSelector;
  projectionClass?: SecretProjectionClass;
  projectionAllowlistKey?: string | null;
}> {
  const config = asRecord(adapterConfig);
  if (!config) return [];
  const refs: Array<{
    secretId: string;
    configPath: string;
    versionSelector?: SecretVersionSelector;
    projectionClass?: SecretProjectionClass;
    projectionAllowlistKey?: string | null;
  }> = [];

  const envValue = asRecord(config.env);
  for (const [key, rawBinding] of Object.entries(envValue ?? {})) {
    const parsed = envBindingSchema.safeParse(rawBinding);
    if (!parsed.success) continue;
    const binding = parsed.data;
    if (typeof binding !== "object" || binding === null || binding.type !== "secret_ref") continue;
    refs.push({
      secretId: binding.secretId,
      configPath: `env.${key}`,
      versionSelector: binding.version ?? "latest",
      projectionClass: binding.projectionClass,
      projectionAllowlistKey: binding.projectionAllowlistKey ?? null,
    });
  }

  for (const [key, rawBinding] of Object.entries(config)) {
    if (key === "env") continue;
    const parsed = envBindingSchema.safeParse(rawBinding);
    if (!parsed.success) continue;
    const binding = parsed.data;
    if (typeof binding !== "object" || binding === null || binding.type !== "secret_ref") continue;
    refs.push({
      secretId: binding.secretId,
      configPath: key,
      versionSelector: binding.version ?? "latest",
      projectionClass: binding.projectionClass,
      projectionAllowlistKey: binding.projectionAllowlistKey ?? null,
    });
  }

  return refs;
}

/**
 * ControleOnline fork (#84): the adapterConfig of each
 * `runtimeConfig.modelFallback` option, with the config path prefix that
 * names the option (`runtimeConfig.modelFallback.options[1].adapterConfig`).
 */
export function modelFallbackOptionAdapterConfigs(runtimeConfig: unknown): Array<{ index: number; pathPrefix: string; adapterConfig: Record<string, unknown> }> {
  const options = asRecord(asRecord(runtimeConfig)?.modelFallback)?.options;
  if (!Array.isArray(options)) return [];
  return options.flatMap((option, index) => {
    const adapterConfig = asRecord(asRecord(option)?.adapterConfig);
    return adapterConfig ? [{ index, pathPrefix: `runtimeConfig.modelFallback.options[${index}].adapterConfig`, adapterConfig }] : [];
  });
}

/**
 * The secret refs an agent's configuration holds: its adapterConfig (bound at
 * `env.X` / `X`) and each model fallback option (#84), bound at the option's
 * path so the secret's usage lists the agent before the option is ever used.
 * When the fallback makes an option active, its refs move into adapterConfig
 * and get the `env.X` binding the run resolves.
 */
export function collectAgentSecretRefs(adapterConfig: unknown, runtimeConfig?: unknown): ReturnType<typeof collectSecretRefs> {
  const refs = collectSecretRefs(adapterConfig);
  for (const option of modelFallbackOptionAdapterConfigs(runtimeConfig)) {
    for (const ref of collectSecretRefs(option.adapterConfig)) refs.push({ ...ref, configPath: `${option.pathPrefix}.${ref.configPath}` });
  }
  return refs;
}

export function collectUserSecretRefs(adapterConfig: unknown): Array<{
  definitionKey: string;
  configPath: string;
  envKey: string;
  versionSelector?: SecretVersionSelector;
  required?: boolean;
  allowMissingOverride?: boolean;
}> {
  const config = asRecord(adapterConfig);
  if (!config) return [];
  const refs: Array<{
    definitionKey: string;
    configPath: string;
    envKey: string;
    versionSelector?: SecretVersionSelector;
    required?: boolean;
    allowMissingOverride?: boolean;
  }> = [];

  const envValue = asRecord(config.env);
  for (const [key, rawBinding] of Object.entries(envValue ?? {})) {
    const parsed = envBindingSchema.safeParse(rawBinding);
    if (!parsed.success) continue;
    const binding = parsed.data;
    if (typeof binding !== "object" || binding === null || binding.type !== "user_secret_ref") continue;
    refs.push({
      definitionKey: binding.key,
      configPath: `env.${key}`,
      envKey: key,
      versionSelector: binding.version ?? "latest",
      required: binding.required ?? true,
      allowMissingOverride: binding.allowMissingOverride ?? false,
    });
  }

  for (const [key, rawBinding] of Object.entries(config)) {
    if (key === "env") continue;
    const parsed = envBindingSchema.safeParse(rawBinding);
    if (!parsed.success) continue;
    const binding = parsed.data;
    if (typeof binding !== "object" || binding === null || binding.type !== "user_secret_ref") continue;
    refs.push({
      definitionKey: binding.key,
      configPath: key,
      envKey: key,
      versionSelector: binding.version ?? "latest",
      required: binding.required ?? true,
      allowMissingOverride: binding.allowMissingOverride ?? false,
    });
  }

  return refs;
}

export async function syncAgentAdapterEnvBindings(input: {
  secretsSvc: AgentSecretBindingSyncService;
  companyId: string;
  agentId: string;
  adapterConfig: unknown;
  runtimeConfig?: unknown;
}) {
  if (input.secretsSvc.syncSecretRefsForTarget) {
    await input.secretsSvc.syncSecretRefsForTarget(
      input.companyId,
      { targetType: "agent", targetId: input.agentId },
      collectAgentSecretRefs(input.adapterConfig, input.runtimeConfig),
      { replaceAll: true },
    );
    await input.secretsSvc.syncUserSecretDeclarationsForTarget?.(
      input.companyId,
      { targetType: "agent", targetId: input.agentId },
      collectUserSecretRefs(input.adapterConfig),
      { replaceAll: true },
    );
    return;
  }
  const envValue = asRecord(asRecord(input.adapterConfig)?.env);
  await input.secretsSvc.syncEnvBindingsForTarget?.(
    input.companyId,
    { targetType: "agent", targetId: input.agentId },
    envValue,
  );
}

/**
 * ControleOnline fork (#84): agents saved before the model fallback options'
 * secret refs were bound have no binding for them. At startup, insert the
 * missing option bindings (secrets of the agent's own company only). It never
 * removes a binding and is idempotent.
 */
export async function backfillModelFallbackSecretBindings(db: Db): Promise<{ agents: number; inserted: number }> {
  const rows = await db.select({ id: agents.id, companyId: agents.companyId, runtimeConfig: agents.runtimeConfig }).from(agents);
  let inserted = 0;
  const touched = new Set<string>();
  for (const agent of rows) {
    const refs = collectAgentSecretRefs(null, agent.runtimeConfig);
    if (refs.length === 0) continue;
    const existing = new Set((await db.select({ configPath: companySecretBindings.configPath }).from(companySecretBindings).where(and(
      eq(companySecretBindings.companyId, agent.companyId),
      eq(companySecretBindings.targetType, "agent"),
      eq(companySecretBindings.targetId, agent.id),
      like(companySecretBindings.configPath, "runtimeConfig.modelFallback.%"),
    ))).map((row) => row.configPath));
    const missing = refs.filter((ref) => !existing.has(ref.configPath));
    if (missing.length === 0) continue;
    const ownSecrets = new Set((await db.select({ id: companySecrets.id }).from(companySecrets).where(and(
      eq(companySecrets.companyId, agent.companyId),
      inArray(companySecrets.id, [...new Set(missing.map((ref) => ref.secretId))]),
    ))).map((row) => row.id));
    const values = missing.filter((ref) => ownSecrets.has(ref.secretId)).map((ref) => ({
      companyId: agent.companyId,
      secretId: ref.secretId,
      targetType: "agent" as const,
      targetId: agent.id,
      configPath: ref.configPath,
      versionSelector: String(ref.versionSelector ?? "latest"),
      required: true,
      projectionClass: ref.projectionClass ?? "unclassified",
      projectionAllowlistKey: ref.projectionAllowlistKey ?? null,
    }));
    if (values.length === 0) continue;
    const result = await db.insert(companySecretBindings).values(values).onConflictDoNothing().returning({ id: companySecretBindings.id });
    inserted += result.length;
    if (result.length > 0) touched.add(agent.id);
  }
  return { agents: touched.size, inserted };
}
