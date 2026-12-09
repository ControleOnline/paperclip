import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  companySecretBindings,
  companySecretProviderConfigs,
  companySecretVersions,
  companySecrets,
  createDb,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { agentService } from "../services/agents.ts";
import { secretService } from "../services/secrets.js";
import { applyModelFallbackAfterFailure, restorePrimaryModelIfDue } from "../services/model-fallback.js";
import { backfillModelFallbackSecretBindings } from "../services/agent-secret-bindings.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres agent secret binding tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("agent service secret binding sync", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const secretsTmpDir = path.join(os.tmpdir(), `paperclip-agent-secret-bindings-${randomUUID()}`);

  beforeAll(async () => {
    mkdirSync(secretsTmpDir, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsTmpDir, "master.key");
    const started = await startEmbeddedPostgresTestDatabase("agent-secret-bindings");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(principalPermissionGrants);
    await db.delete(companySecretBindings);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(companySecretProviderConfigs);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
    if (previousKeyFile === undefined) {
      delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    } else {
      process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    }
    rmSync(secretsTmpDir, { recursive: true, force: true });
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  it("creates agent secret bindings when a new agent persists secret_ref env", async () => {
    const companyId = await seedCompany();
    const secrets = secretService(db);
    const secret = await secrets.create(companyId, {
      name: `anthropic-${randomUUID()}`,
      provider: "local_encrypted",
      value: "sk-ant-123",
    });

    const created = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Claude Novita",
      role: "engineer",
      status: "pending_approval",
      adapterType: "claude_local",
      adapterConfig: {
        env: {
          ANTHROPIC_API_KEY: { type: "secret_ref", secretId: secret.id, version: "latest" },
        },
      },
      runtimeConfig: {},
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    });

    const bindings = await db
      .select()
      .from(companySecretBindings)
      .where(and(
        eq(companySecretBindings.companyId, companyId),
        eq(companySecretBindings.targetType, "agent"),
        eq(companySecretBindings.targetId, created.id),
      ));

    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      secretId: secret.id,
      configPath: "env.ANTHROPIC_API_KEY",
      versionSelector: "latest",
      required: true,
    });
    expect(await db.select().from(activityLog).where(eq(activityLog.companyId, companyId)))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({
          action: "secret.binding.created",
          entityType: "agent",
          entityId: created.id,
          details: expect.objectContaining({ configPath: "env.ANTHROPIC_API_KEY" }),
        }),
      ]));
  });

  it("stores approved class-3 env lease metadata on agent secret bindings", async () => {
    const companyId = await seedCompany();
    const secrets = secretService(db);
    const secret = await secrets.create(companyId, {
      name: `slack-${randomUUID()}`,
      provider: "local_encrypted",
      value: "slack-test-token",
    });

    const created = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Slack Briefing",
      role: "briefing",
      adapterType: "codex_local",
      adapterConfig: {
        env: {
          SLACK_BOT_TOKEN: {
            type: "secret_ref",
            secretId: secret.id,
            version: "latest",
            projectionClass: "class_3_static_lease",
            projectionAllowlistKey: "slack.bot_token",
          },
        },
      },
      runtimeConfig: {},
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    });

    const bindings = await db
      .select()
      .from(companySecretBindings)
      .where(and(
        eq(companySecretBindings.companyId, companyId),
        eq(companySecretBindings.targetType, "agent"),
        eq(companySecretBindings.targetId, created.id),
      ));

    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      secretId: secret.id,
      configPath: "env.SLACK_BOT_TOKEN",
      projectionClass: "class_3_static_lease",
      projectionAllowlistKey: "slack.bot_token",
    });
  });

  it("rejects class-3 env lease bindings outside the enumerated allowlist", async () => {
    const companyId = await seedCompany();
    const secrets = secretService(db);
    const secret = await secrets.create(companyId, {
      name: `github-${randomUUID()}`,
      provider: "local_encrypted",
      value: "github-test-token",
    });

    await expect(
      createAgentLifecycle(db).requestHire(companyId, {
        name: "Unlisted Static Lease",
        role: "engineer",
        adapterType: "codex_local",
        adapterConfig: {
          env: {
            GITHUB_TOKEN: {
              type: "secret_ref",
              secretId: secret.id,
              version: "latest",
              projectionClass: "class_3_static_lease",
              projectionAllowlistKey: "github.token",
            },
          },
        },
        runtimeConfig: {},
        spentMonthlyCents: 0,
        lastHeartbeatAt: null,
      }),
    ).rejects.toMatchObject({
      status: 422,
      details: { code: "class_3_static_lease_not_allowed" },
    });

    const persistedAgents = await db
      .select()
      .from(agents)
      .where(eq(agents.companyId, companyId));
    expect(persistedAgents).toHaveLength(0);
  });

  it("converts Hermes gateway apiKey strings into persisted secret refs", async () => {
    const companyId = await seedCompany();
    const literalApiKey = `hermes-key-${randomUUID()}`;

    const created = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Hermes Gateway",
      role: "engineer",
      status: "idle",
      adapterType: "hermes_gateway",
      adapterConfig: {
        apiBaseUrl: "https://hermes.example",
        apiKey: literalApiKey,
      },
      runtimeConfig: {},
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    });

    const persistedRows = await db
      .select()
      .from(agents)
      .where(eq(agents.id, created.id));
    const persistedConfig = persistedRows[0]?.adapterConfig as Record<string, unknown>;
    expect(JSON.stringify(persistedConfig)).not.toContain(literalApiKey);
    expect(persistedConfig.apiKey).toMatchObject({
      type: "secret_ref",
      version: "latest",
    });

    const secretId = (persistedConfig.apiKey as { secretId: string }).secretId;
    const bindings = await db
      .select()
      .from(companySecretBindings)
      .where(and(
        eq(companySecretBindings.companyId, companyId),
        eq(companySecretBindings.targetType, "agent"),
        eq(companySecretBindings.targetId, created.id),
      ));
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      secretId,
      configPath: "apiKey",
      versionSelector: "latest",
      required: true,
    });

    const resolved = await secretService(db).resolveAdapterConfigForRuntime(
      companyId,
      persistedConfig,
      {
        consumerType: "agent",
        consumerId: created.id,
      },
      { adapterType: "hermes_gateway" },
    );
    expect(resolved.config.apiKey).toBe(literalApiKey);
    expect(JSON.stringify(persistedConfig)).not.toContain(literalApiKey);
  });

  it("replaces agent secret bindings when adapterConfig env changes", async () => {
    const companyId = await seedCompany();
    const secrets = secretService(db);
    const oldSecret = await secrets.create(companyId, {
      name: `old-${randomUUID()}`,
      provider: "local_encrypted",
      value: "old-value",
    });
    const nextSecret = await secrets.create(companyId, {
      name: `next-${randomUUID()}`,
      provider: "local_encrypted",
      value: "next-value",
    });

    const created = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Binding Swapper",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {
        env: {
          OLD_KEY: { type: "secret_ref", secretId: oldSecret.id, version: "latest" },
        },
      },
      runtimeConfig: {},
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    });

    await agentService(db).update(created.id, {
      adapterConfig: {
        env: {
          NEW_KEY: { type: "secret_ref", secretId: nextSecret.id, version: "latest" },
        },
      },
    });

    const bindings = await db
      .select()
      .from(companySecretBindings)
      .where(and(
        eq(companySecretBindings.companyId, companyId),
        eq(companySecretBindings.targetType, "agent"),
        eq(companySecretBindings.targetId, created.id),
      ));

    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      secretId: nextSecret.id,
      configPath: "env.NEW_KEY",
    });
  });

  it("backfills missing secret bindings when a legacy pending agent is approved", async () => {
    const companyId = await seedCompany();
    const secrets = secretService(db);
    const secret = await secrets.create(companyId, {
      name: `legacy-${randomUUID()}`,
      provider: "local_encrypted",
      value: "legacy-value",
    });
    const agentId = randomUUID();

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Legacy Pending Agent",
      role: "engineer",
      status: "pending_approval",
      adapterType: "claude_local",
      adapterConfig: {
        env: {
          ANTHROPIC_API_KEY: { type: "secret_ref", secretId: secret.id, version: "latest" },
        },
      },
      runtimeConfig: {},
      permissions: {},
    });

    const beforeBindings = await db
      .select()
      .from(companySecretBindings)
      .where(eq(companySecretBindings.targetId, agentId));
    expect(beforeBindings).toHaveLength(0);

    const approved = await createAgentLifecycle(db).approveHire(agentId);

    expect(approved).toMatchObject({
      activated: true,
      agent: {
        id: agentId,
        status: "paused",
        lifecycleState: "preparing",
      },
    });

    const afterBindings = await db
      .select()
      .from(companySecretBindings)
      .where(and(
        eq(companySecretBindings.companyId, companyId),
        eq(companySecretBindings.targetType, "agent"),
        eq(companySecretBindings.targetId, agentId),
      ));

    expect(afterBindings).toHaveLength(1);
    expect(afterBindings[0]).toMatchObject({
      secretId: secret.id,
      configPath: "env.ANTHROPIC_API_KEY",
    });
  });

  it("rolls back create when binding sync fails", async () => {
    const companyId = await seedCompany();
    const missingSecretId = randomUUID();

    await expect(
      createAgentLifecycle(db).requestHire(companyId, {
        name: "Broken Create",
        role: "engineer",
        adapterType: "claude_local",
        adapterConfig: {
          env: {
            ANTHROPIC_API_KEY: { type: "secret_ref", secretId: missingSecretId, version: "latest" },
          },
        },
        runtimeConfig: {},
        spentMonthlyCents: 0,
        lastHeartbeatAt: null,
      }),
    ).rejects.toBeTruthy();

    const persistedAgents = await db
      .select()
      .from(agents)
      .where(eq(agents.companyId, companyId));
    expect(persistedAgents).toHaveLength(0);
  });

  it("rolls back adapterConfig updates when binding sync fails", async () => {
    const companyId = await seedCompany();
    const secrets = secretService(db);
    const validSecret = await secrets.create(companyId, {
      name: `valid-${randomUUID()}`,
      provider: "local_encrypted",
      value: "valid-value",
    });
    const created = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Transactional Update",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {
        env: {
          API_KEY: { type: "secret_ref", secretId: validSecret.id, version: "latest" },
        },
      },
      runtimeConfig: {},
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    });

    await expect(
      agentService(db).update(created.id, {
        adapterConfig: {
          env: {
            API_KEY: { type: "secret_ref", secretId: randomUUID(), version: "latest" },
          },
        },
      }),
    ).rejects.toBeTruthy();

    const reloaded = await agentService(db).getById(created.id);
    expect(reloaded?.adapterConfig).toMatchObject({
      env: {
        API_KEY: { type: "secret_ref", secretId: validSecret.id, version: "latest" },
      },
    });

    const bindings = await db
      .select()
      .from(companySecretBindings)
      .where(and(
        eq(companySecretBindings.companyId, companyId),
        eq(companySecretBindings.targetType, "agent"),
        eq(companySecretBindings.targetId, created.id),
      ));
    expect(bindings).toHaveLength(1);
    expect(bindings[0]?.secretId).toBe(validSecret.id);
  });

  it("keeps pending approval status when activation binding sync fails", async () => {
    const companyId = await seedCompany();
    const agentId = randomUUID();

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Broken Pending Agent",
      role: "engineer",
      status: "pending_approval",
      adapterType: "claude_local",
      adapterConfig: {
        env: {
          ANTHROPIC_API_KEY: { type: "secret_ref", secretId: randomUUID(), version: "latest" },
        },
      },
      runtimeConfig: {},
      permissions: {},
    });

    await expect(createAgentLifecycle(db).approveHire(agentId)).rejects.toBeTruthy();

    const reloaded = await agentService(db).getById(agentId);
    expect(reloaded?.status).toBe("pending_approval");
  });

  it("binds a model fallback option's secret_ref and resolves it at runtime once the option is active (#84)", async () => {
    const companyId = await seedCompany();
    const secrets = secretService(db);
    const secret = await secrets.create(companyId, {
      name: `openrouter-${randomUUID()}`,
      provider: "local_encrypted",
      value: "sk-or-test",
    });
    const created = await createAgentLifecycle(db).requestHire(companyId, {
      name: "QA",
      role: "qa",
      adapterType: "claude_local",
      adapterConfig: { model: "claude-sonnet-4-5", cwd: "/work" },
      runtimeConfig: {},
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    });
    const optionPath = "runtimeConfig.modelFallback.options[0].adapterConfig.env.ANTHROPIC_AUTH_TOKEN";

    // The board saves a fallback option: claude_local through OpenRouter.
    await agentService(db).update(created.id, {
      runtimeConfig: {
        modelFallback: {
          restoreAfterMinutes: 30,
          options: [{
            adapterType: "claude_local",
            model: "anthropic/claude-haiku-4.5",
            adapterConfig: {
              env: {
                ANTHROPIC_BASE_URL: { type: "plain", value: "https://openrouter.ai/api" },
                ANTHROPIC_AUTH_TOKEN: { type: "secret_ref", secretId: secret.id },
              },
            },
          }],
        },
      },
    });
    const usage = async () => (await secrets.listBindingReferences(companyId, secret.id))
      .map((binding) => ({ targetId: binding.targetId, configPath: binding.configPath })).sort((a, b) => a.configPath.localeCompare(b.configPath));
    expect(await usage()).toEqual([{ targetId: created.id, configPath: optionPath }]);
    const saved = await agentService(db).getById(created.id);
    expect((saved!.runtimeConfig as any).modelFallback.options[0].adapterConfig.env.ANTHROPIC_AUTH_TOKEN)
      .toMatchObject({ type: "secret_ref", secretId: secret.id, version: "latest" });

    // The primary model runs out of allowance: the option becomes active.
    const t0 = new Date("2026-12-08T12:00:00Z");
    const load = async () => (await db.select().from(agents).where(eq(agents.id, created.id)))[0]!;
    const switched = await applyModelFallbackAfterFailure(db, {
      agent: await load(), runId: randomUUID(), errorCode: "provider_quota", errorFamily: "provider_quota",
      errorMessage: "Your credit balance is too low to access the API", now: t0,
    });
    expect(switched?.label).toBe("claude_local/anthropic/claude-haiku-4.5");
    expect(await usage()).toEqual([
      { targetId: created.id, configPath: "env.ANTHROPIC_AUTH_TOKEN" },
      { targetId: created.id, configPath: optionPath },
    ]);
    const active = await load();
    const resolved = await secrets.resolveAdapterConfigForRuntime(companyId, active.adapterConfig as Record<string, unknown>, {
      consumerType: "agent", consumerId: created.id, actorType: "agent", actorId: created.id,
    });
    expect((resolved.config.env as Record<string, unknown>).ANTHROPIC_AUTH_TOKEN).toBe("sk-or-test");

    // Back on the primary model: the active binding goes, the option's stays.
    expect(await restorePrimaryModelIfDue(db, await load(), new Date(t0.getTime() + 31 * 60_000))).toBe(true);
    expect(await usage()).toEqual([{ targetId: created.id, configPath: optionPath }]);
  });

  it("keeps a model fallback option's binding when the adapterConfig alone changes (#84)", async () => {
    const companyId = await seedCompany();
    const secrets = secretService(db);
    const secret = await secrets.create(companyId, { name: `openrouter-${randomUUID()}`, provider: "local_encrypted", value: "sk-or" });
    const created = await createAgentLifecycle(db).requestHire(companyId, {
      name: "Security",
      role: "security",
      adapterType: "claude_local",
      adapterConfig: { model: "claude-sonnet-4-5" },
      runtimeConfig: { modelFallback: { options: [{ adapterConfig: { env: { ANTHROPIC_AUTH_TOKEN: { type: "secret_ref", secretId: secret.id } } } }] } },
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    });
    await agentService(db).update(created.id, { adapterConfig: { model: "claude-opus-4-5" } });
    expect((await secrets.listBindingReferences(companyId, secret.id)).map((binding) => binding.configPath))
      .toEqual(["runtimeConfig.modelFallback.options[0].adapterConfig.env.ANTHROPIC_AUTH_TOKEN"]);
  });

  it("backfills the bindings of agents saved with a fallback secret_ref before the fix (#84)", async () => {
    const companyId = await seedCompany();
    const otherCompanyId = await seedCompany();
    const secrets = secretService(db);
    const secret = await secrets.create(companyId, { name: `openrouter-${randomUUID()}`, provider: "local_encrypted", value: "sk-or" });
    const foreign = await secrets.create(otherCompanyId, { name: `foreign-${randomUUID()}`, provider: "local_encrypted", value: "x" });
    const agentIds = [randomUUID(), randomUUID()];
    for (const [index, id] of agentIds.entries()) {
      await db.insert(agents).values({
        id, companyId, name: `Agent ${index}`, role: "qa", adapterType: "claude_local", adapterConfig: {}, permissions: {},
        runtimeConfig: { modelFallback: { options: [{ adapterType: "claude_local", adapterConfig: { env: {
          ANTHROPIC_AUTH_TOKEN: { type: "secret_ref", secretId: secret.id, version: "latest" },
          FOREIGN: { type: "secret_ref", secretId: foreign.id, version: "latest" },
        } } }] } },
      });
    }

    expect(await backfillModelFallbackSecretBindings(db)).toEqual({ agents: 2, inserted: 2 });
    expect(await backfillModelFallbackSecretBindings(db)).toEqual({ agents: 0, inserted: 0 });
    const usage = await secrets.listBindingReferences(companyId, secret.id);
    expect(usage.map((binding) => binding.targetId).sort()).toEqual([...agentIds].sort());
    expect(usage.every((binding) => binding.configPath === "runtimeConfig.modelFallback.options[0].adapterConfig.env.ANTHROPIC_AUTH_TOKEN")).toBe(true);
    expect(await secrets.listBindingReferences(otherCompanyId, foreign.id)).toEqual([]);
  });
});
