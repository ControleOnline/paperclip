import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";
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
