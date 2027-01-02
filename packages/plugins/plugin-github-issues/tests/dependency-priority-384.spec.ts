import { describe, expect, it } from "vitest";
import { WAITING_RANK, addEdge, inheritedRanks, parseDependencyRefs, type BlockingEdges } from "../src/dependency-priority.js";
import { createEnv } from "./env.js";
import { REPO } from "./fake-github.js";

// paperclip#384: a dependency inherits the admission priority of what it
// unblocks. Reproduces ui-login#85 (p0, gates complete, RC frozen, In Review)
// waiting on api-platform-users#108 (agent:developer in Ready, no priority).
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Developer",
  rules: [{ kind: "label", match: "agent:qa", agentId: "agent-qa" }],
};
const BOARD = { runMode: "symphony_compatible", project: { number: 7 }, openStatuses: ["Ready"], routing };
const GATES = ["agent:developer:done", "agent:qa:accepted", "agent:security:accepted", "agent:design-ux:accepted"];

async function ready(env: Awaited<ReturnType<typeof createEnv>>, number: number, title: string, labels: string[] = ["paperclip"]) {
  env.fake.addIssue({ number, title, labels });
  env.fake.setColumn(number, "Ready");
}

async function waitingToShip(env: Awaited<ReturnType<typeof createEnv>>, number: number, title: string) {
  env.fake.addIssue({ number, title, labels: ["paperclip", "p0", ...GATES] });
  env.fake.setColumn(number, "In review");
}

const titles = async (env: Awaited<ReturnType<typeof createEnv>>) => (await env.issues()).map((i) => i.title);

describe("dependency priority (paperclip#384)", () => {
  it("admits the blocker of a waiting p0 before the cards without priority, and links it natively", async () => {
    const env = await createEnv({ ...BOARD, admission: { maxOpenPerAgent: 1, priority: ["p0", "critical"] } });
    await ready(env, 1, "Feature A");
    await ready(env, 2, "Feature B");
    await ready(env, 3, "Users API: organization selection");
    await waitingToShip(env, 4, "Login consent");
    env.fake.addComment(4, "devops-bot", `**DevOps: not published this round**\n\n- Blocker unchanged: no production before ${REPO}#3. Production stays on hold until it ships.`);
    await env.sync();

    const admitted = await titles(env);
    expect(admitted.some((t) => t.includes("Users API"))).toBe(true);
    expect(admitted.some((t) => t.includes("Feature A") || t.includes("Feature B"))).toBe(false);

    const dependent = env.fake.byNumber(REPO, 4);
    const blocker = env.fake.byNumber(REPO, 3);
    expect(env.fake.blockedBy.get(dependent.id)).toEqual([blocker.id]);

    // The relation is written once: the next pass finds it natively.
    await env.sync();
    const posts = env.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/dependencies/blocked_by"));
    expect(posts).toHaveLength(1);
  });

  it("follows a native blocked_by relation without any comment", async () => {
    const env = await createEnv({ ...BOARD, admission: { maxOpenPerAgent: 1, priority: ["p0"] } });
    await ready(env, 1, "Feature A");
    await ready(env, 2, "Integration endpoints");
    await waitingToShip(env, 3, "PPC screen");
    env.fake.blockedBy.set(env.fake.byNumber(REPO, 3).id, [env.fake.byNumber(REPO, 2).id]);
    await env.sync();

    const admitted = await titles(env);
    expect(admitted.some((t) => t.includes("Integration endpoints"))).toBe(true);
    expect(admitted.some((t) => t.includes("Feature A"))).toBe(false);
    expect(env.fake.requests.some((r) => r.method === "POST" && r.url.endsWith("/dependencies/blocked_by"))).toBe(false);
  });

  it("leaves the order alone when nothing waits on the card", async () => {
    const env = await createEnv({ ...BOARD, admission: { maxOpenPerAgent: 1, priority: ["p0"] } });
    await ready(env, 1, "Feature A");
    await ready(env, 2, "Feature B");
    await env.sync();
    const admitted = await titles(env);
    expect(admitted).toHaveLength(1);
    expect(admitted[0]).toContain("Feature A");
  });
});

describe("inheritedRanks", () => {
  it("hands down the lowest rank, transitively, and WAITING_RANK from a waiting dependent", () => {
    const edges: BlockingEdges = new Map();
    addEdge(edges, "a#1", "a#2"); // #1 blocks #2
    addEdge(edges, "a#0", "a#1"); // #0 blocks #1
    addEdge(edges, "a#5", "a#9"); // #5 blocks the waiting #9
    const ranks = inheritedRanks(
      [
        { key: "a#0", rank: 3, waiting: false },
        { key: "a#1", rank: 3, waiting: false },
        { key: "a#2", rank: 0, waiting: false },
        { key: "a#5", rank: 3, waiting: false },
        { key: "a#9", rank: 0, waiting: true },
      ],
      edges,
    );
    expect(ranks.get("a#1")).toBe(0);
    expect(ranks.get("a#0")).toBe(0);
    expect(ranks.get("a#5")).toBe(WAITING_RANK);
    expect(ranks.get("a#2")).toBe(0);
  });

  it("never raises a rank and survives a cycle", () => {
    const edges: BlockingEdges = new Map();
    addEdge(edges, "a#1", "a#2");
    addEdge(edges, "a#2", "a#1");
    const ranks = inheritedRanks([{ key: "a#1", rank: 0, waiting: false }, { key: "a#2", rank: 2, waiting: false }], edges);
    expect(ranks.get("a#1")).toBe(0);
    expect(ranks.get("a#2")).toBe(0);
  });
});

describe("parseDependencyRefs", () => {
  it("reads the agents' marks in Portuguese and English", () => {
    const text = [
      "Depende de acme/users#108",
      "- Blocker unchanged: Security's release condition (no production before acme/users#108).",
      "Bloqueado por https://github.com/acme/integration/issues/483",
      "Production stays on hold until acme/api#7 ships",
    ].join("\n");
    expect(parseDependencyRefs(text, "acme").map((r) => `${r.repository}#${r.number}`)).toEqual(["acme/users#108", "acme/integration#483", "acme/api#7"]);
  });

  it("ignores a plain mention and other owners", () => {
    expect(parseDependencyRefs("See acme/users#108 for context", "acme")).toEqual([]);
    expect(parseDependencyRefs("Depends on other/repo#1", "acme")).toEqual([]);
    expect(parseDependencyRefs(null, "acme")).toEqual([]);
  });
});
