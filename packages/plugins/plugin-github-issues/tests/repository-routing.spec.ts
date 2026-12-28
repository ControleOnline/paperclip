import { describe, expect, it } from "vitest";
import { routingFingerprint } from "../src/routing.js";
import { COMPANY, createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// #168: a repository rule sends every issue of that repository to one agent,
// before labels, columns and design-first; only the exclusive agent's own label
// still wins. Admission priority also matches the repository.
const GOV = "acme/gov";
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Developer",
  rules: [
    { kind: "label", match: "bug", agentId: "agent-dev" },
    { kind: "repository", match: GOV, agentId: "agent-triage" },
  ],
};
const BOARD = { runMode: "symphony_compatible", repositories: ["app", "gov"], project: { number: 7 }, openStatuses: ["Ready"], routing };

async function ready(env: Awaited<ReturnType<typeof createEnv>>, number: number, title: string, labels: string[], repo?: string) {
  env.fake.addIssue({ number, title, labels, repo });
  env.fake.setColumn(number, "Ready", repo ?? REPO);
}

describe("repository routing (#168)", () => {
  it("routes an issue of the repository to its agent even when a label rule matches", async () => {
    const env = await createEnv(BOARD);
    await ready(env, 1, "Governance rule", ["paperclip", "bug"], GOV);
    await ready(env, 2, "Product bug", ["paperclip", "bug"]);
    await env.sync();
    const issues = await env.issues();
    expect(issues.find((i) => i.title.includes("Governance"))!.assigneeAgentId).toBe("agent-triage");
    expect(issues.find((i) => i.title.includes("Product"))!.assigneeAgentId).toBe("agent-dev");
  });

  it("keeps the exclusive agent's own label ahead of the repository rule", async () => {
    const env = await createEnv({ ...BOARD, admission: { exclusiveAgent: "QA" } });
    await ready(env, 3, "Server down", ["paperclip", "agent:qa"], GOV);
    await env.sync();
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-qa");
  });

  // #224: the repository rule picks the first owner; a stage label then routes
  // the issue through the delivery pipeline.
  it("routes an issue of the repository with a stage label to that stage's agent", async () => {
    const env = await createEnv(BOARD);
    await ready(env, 6, "Governance delivered", ["paperclip", "agent:developer:done", "agent:qa"], GOV);
    await ready(env, 7, "Governance new", ["paperclip", "agent:developer:done"], GOV);
    await env.sync();
    const issues = await env.issues();
    expect(issues.find((i) => i.title.includes("delivered"))!.assigneeAgentId).toBe("agent-qa");
    expect(issues.find((i) => i.title.includes("new"))!.assigneeAgentId).toBe("agent-triage");
  });

  // agents-brain-community#668 / CON-1689: QA rejection puts agent:developer
  // back. In a repository owned by another agent the owner plays Developer,
  // so the task returns to the owner, never to the product Developer agent.
  it("returns a rejected governance issue with agent:developer to the repository owner", async () => {
    const env = await createEnv(BOARD);
    await ready(env, 21, "Governance rejected", ["paperclip", "agent:developer", "agent:developer:done", "agent:qa:rejected"], GOV);
    await ready(env, 22, "Product rework", ["paperclip", "agent:developer", "agent:qa:rejected"]);
    await env.sync();
    const issues = await env.issues();
    expect(issues.find((i) => i.title.includes("Governance"))!.assigneeAgentId).toBe("agent-triage");
    expect(issues.find((i) => i.title.includes("Product"))!.assigneeAgentId).toBe("agent-dev");
  });

  it("hands an issue of the repository to QA when its owner applies agent:qa", async () => {
    const env = await createEnv(BOARD);
    await ready(env, 8, "Governance task", ["paperclip"], GOV);
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-triage");
    await env.updateIssue(issue.id, { status: "blocked" });
    env.clock.advance(3_600_000);
    env.fake.touch(8, { labels: ["paperclip", "agent:qa"] }, GOV);
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.status).toBe("todo");
  });

  // #236: an issue that already carried the stage label when it was last
  // synced under the old (repository) decision kept that decision's
  // fingerprint. A later code/config change must re-route it even though
  // labels, column and assignees — all the fingerprint covers — did not move.
  it("re-routes with an unchanged fingerprint when the decision changed", async () => {
    const env = await createEnv(BOARD);
    await ready(env, 9, "Governance already labelled", ["paperclip"], GOV);
    await env.sync();
    const issue = (await env.issues())[0]!;
    expect(issue.assigneeAgentId).toBe("agent-triage");
    await env.updateIssue(issue.id, { status: "blocked" });
    // Simulate the old-code era: the stage label is applied and synced under
    // the repository decision, so the stored fingerprint already covers the
    // new labels while routing still points at the repository agent.
    env.fake.touch(9, { labels: ["paperclip", "agent:qa"] }, GOV);
    const rows = await env.harness.ctx.entities.list({
      entityType: "github-issue-link",
      scopeKind: "company",
      scopeId: COMPANY,
      limit: 10,
    });
    const row = rows.find((r) => (r.data as { externalKey?: string }).externalKey?.includes("#9"));
    expect(row).toBeTruthy();
    const data = row!.data as { routing: { agentId: string; ruleKind: string; fingerprint: string } };
    data.routing.fingerprint = routingFingerprint(
      { labels: ["paperclip", "agent:qa"], envelope: { projectColumn: "Ready" }, assignees: [] } as never,
      false,
    );
    await env.harness.ctx.entities.upsert({
      entityType: row!.entityType,
      scopeKind: "company",
      scopeId: COMPANY,
      externalId: row!.externalId ?? undefined,
      title: row!.title ?? undefined,
      status: row!.status ?? undefined,
      data: row!.data,
    });
    env.clock.advance(3_600_000);
    await env.sync();
    const after = (await env.issues())[0]!;
    expect(after.assigneeAgentId).toBe("agent-qa");
    expect(after.status).toBe("todo");
  });

  it("admits the repository's issues first when the priority names it", async () => {
    const env = await createEnv({ ...BOARD, routing: { ...routing, rules: [] }, admission: { maxOpenPerAgent: 1, priority: [GOV] } });
    await ready(env, 4, "Feature", ["paperclip"]);
    await ready(env, 5, "Rule", ["paperclip"], GOV);
    await env.sync();
    const issues = await env.issues();
    expect(issues).toHaveLength(1);
    expect(issues[0]!.title).toContain("Rule");
  });
});
