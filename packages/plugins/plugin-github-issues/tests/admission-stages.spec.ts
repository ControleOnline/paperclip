import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { createEnv } from "./env.js";

// Pipeline admission (#243): agents in admission.stages, highest priority first.
// An agent receives a new task only while no agent before it has an open task or
// a candidate waiting, so a task runs to the end before the next one starts.
const routing = {
  triageAgentId: "agent-triage",
  deliveryAgent: "Developer",
  rules: [{ kind: "label", match: "agent:qa", agentId: "agent-qa" }],
};
const BOARD = { runMode: "symphony_compatible", project: { number: 7 }, openStatuses: ["Ready"], routing };

async function ready(env: Awaited<ReturnType<typeof createEnv>>, number: number, title: string, labels: string[] = ["paperclip"]) {
  env.fake.addIssue({ number, title, labels });
  env.fake.setColumn(number, "Ready");
}

describe("pipeline admission (admission.stages)", () => {
  it("admits the later stage first and holds the earlier stage until it is free", async () => {
    const env = await createEnv({ ...BOARD, admission: { stages: ["QA", "Developer"] } });
    await ready(env, 1, "New feature");
    await ready(env, 2, "Waiting for QA", ["paperclip", "agent:qa"]);
    await env.sync();
    let titles = (await env.issues()).map((i) => i.title);
    expect(titles.some((t) => t.includes("Waiting for QA"))).toBe(true);
    expect(titles.some((t) => t.includes("New feature"))).toBe(false);

    const qa = (await env.issues()).find((i) => i.title.includes("Waiting for QA"))!;
    await env.updateIssue(qa.id, { status: "done" });
    await env.sync();
    titles = (await env.issues()).map((i) => i.title);
    expect(titles.some((t) => t.includes("New feature"))).toBe(true);
  });

  it("never holds an earlier-listed agent because a later one is busy", async () => {
    const env = await createEnv({ ...BOARD, admission: { stages: ["QA", "Developer"] } });
    await ready(env, 1, "Developer work");
    await env.sync();
    const [dev] = await env.issues();
    await env.updateIssue(dev!.id, { status: "in_progress" });
    await ready(env, 2, "QA work", ["paperclip", "agent:qa"]);
    await env.sync();
    expect((await env.issues()).some((i) => i.title.includes("QA work"))).toBe(true);
  });

  it("does not gate agents outside the list", async () => {
    const env = await createEnv({ ...BOARD, admission: { stages: ["QA"] } });
    await ready(env, 1, "QA work", ["paperclip", "agent:qa"]);
    await ready(env, 2, "Developer work");
    await env.sync();
    expect(await env.issues()).toHaveLength(2);
  });

  it("reads stages from the panel config", () => {
    expect(parseConfig({ admission: { stages: ["SysAdmin", "CTO", "DevOps"] } }).config.admission.stages).toEqual(["SysAdmin", "CTO", "DevOps"]);
  });
});
