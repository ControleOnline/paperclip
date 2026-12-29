import { describe, expect, it } from "vitest";
import { createEnv } from "./env.js";

// CON-1807 (api-platform-integration#455): the card was published, R12 moved it
// to Done, and DevOps handed it to the documenter with a stage label. Routing
// skipped every Done card, so the task stayed in_review with DevOps and the
// documenter never took it. Documentation runs in Done (#685).
const COLUMNS = ["Ready", "Working", "In Review", "Deploy", "Done"];
const DOC = { id: "agent-doc", name: "Technical Documenter", urlKey: "technical-documenter", role: "general", status: "idle" };

async function publishedInDone(labels: string[]) {
  const env = await createEnv({
    syncMode: "bidirectional",
    labels: [],
    runMode: "symphony_compatible",
    openStatuses: ["Ready", "Working"],
    project: { number: 7, columns: COLUMNS },
    routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer", rules: [] },
    writeBack: { postBacklink: false, projectStatus: true, allowPaperclipClosure: false, transitions: [] },
  }, [DOC]);
  env.fake.addIssue({ number: 1, title: "Task", labels: ["agent:qa"] });
  env.fake.setColumn(1, "Working");
  await env.sync();
  const issue = (await env.issues())[0]!;
  await env.updateIssue(issue.id, { status: "in_review", assigneeAgentId: "agent-dev", executionRunId: null, checkoutRunId: null });
  env.fake.setColumn(1, "Done");
  env.fake.touch(1, { labels: labels.map((name) => ({ name })) } as never);
  await env.sync();
  await env.sync();
  const out = (await env.issues()).find((i) => i.id === issue.id)!;
  console.log("DEBUG1807", JSON.stringify({ status: out.status, assignee: out.assigneeAgentId, comments: (await env.comments(issue.id)).map((c: any) => c.body), entities: await (env.harness as any).ctx.entities?.list?.({}) }, null, 1));
  return out;
}

describe("a published card in Done goes to the documenter (CON-1807)", () => {
  it("hands the documenter stage label to the documenter", async () => {
    const after = await publishedInDone(["agent:technical-documenter", "agent:devops:production", "agent:devops:done"]);
    expect(after.assigneeAgentId).toBe("agent-doc");
  });

  it("does not route other stage labels in Done", async () => {
    const after = await publishedInDone(["agent:qa", "agent:devops:production"]);
    expect(after.assigneeAgentId).toBe("agent-dev");
  });

  it("does not route a documenter label without production", async () => {
    const after = await publishedInDone(["agent:technical-documenter"]);
    expect(after.assigneeAgentId).toBe("agent-dev");
  });
});
