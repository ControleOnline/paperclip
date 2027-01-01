import { describe, expect, it } from "vitest";
import { gatesComplete, ownerOf } from "../src/board-machine.js";
import { databaseFiles, databaseReviewStep, databaseStageView, isReleaseBranch, pullRequestIssues } from "../src/database-review.js";
import { resolveRoute } from "../src/routing.js";
import { API_REPO, cfg, GATES, item, NA } from "./board-machine-fixtures.js";
import { createEnv } from "./env.js";

// paperclip#416 / agents-brain-community#717: a database change goes through
// the DBA, after the Developer and before QA. No database, no DBA.
const names = (files: Parameters<typeof databaseFiles>[0]) => databaseFiles(files).map((f) => f.filename);

describe("database change detection", () => {
  it("finds migrations, Doctrine mapping and structure SQL", () => {
    expect(names([
      { filename: "migrations/Version20261231230000.php", status: "added" },
      { filename: "src/Entity/Invoice.php", patch: "@@ -1,2 +1,3 @@\n+    #[ORM\\Column(type: 'string')]\n+    private $code;" },
      { filename: "src/Entity/Device.php", patch: "@@ -1 +1 @@\n-    #[Column(name: 'alias', length: 50)]\n+    #[Column(name: 'alias', length: 100)]" },
      { filename: "src/Entity/Health.php", patch: "@@ -1,4 +1,4 @@\n #[ORM\\Index(\n     name: 'a',\n-    columns: ['people_id']\n+    columns: ['people_id', 'type']\n )]" },
      { filename: "src/Entity/Huge.php", status: "modified" },
      { filename: "src/Command/Install.php", patch: "@@ -1 +1 @@\n+        $db->executeStatement('ALTER TABLE device ADD x INT');" },
      { filename: "scripts/fix.sql", patch: "@@ -1 +1 @@\n+create unique index a on b (c);" },
    ])).toHaveLength(7);
  });

  it("leaves everything else out", () => {
    expect(names([
      { filename: "src/Entity/Invoice.php", patch: "@@ -1,3 +1,3 @@\n #[ORM\\Column(type: 'string')]\n-#[Groups(['a'])]\n+#[Groups(['a', 'b'])]\n private $code;" },
      { filename: "src/Service/A.php", patch: "@@ -1 +1 @@\n+// this service used to create table rows\n+$db->executeStatement('UPDATE device SET alias = 1');" },
      { filename: "tests/Database/RuleTest.php", patch: "@@ -1 +1 @@\n+CREATE TABLE product (id INT)" },
      { filename: "docs/patches/x/migrations/Version1.php", status: "added" },
      { filename: "README.md", patch: "+ALTER TABLE" },
      { filename: "src/Entity/Moved.php", status: "renamed" },
      { filename: "scripts/data.sql", patch: "@@ -1 +1 @@\n+INSERT INTO a VALUES (1);" },
    ])).toEqual([]);
  });

  it("resolves the issue by reference, short repository name or task branch", () => {
    const of = (text: string, head = "feature") => pullRequestIssues(text, head, "acme/api-health", "acme");
    expect(of("feat: reports (app#12)\nParte de app#12.")).toEqual([{ repository: "acme/app", number: 12 }]);
    expect(of("Closes #3")).toEqual([{ repository: "acme/api-health", number: 3 }]);
    expect(of("Refs acme/web#4")).toEqual([{ repository: "acme/web", number: 4 }]);
    expect(of("no reference", "task-9")).toEqual([{ repository: "acme/api-health", number: 9 }]);
    expect(of("no reference")).toEqual([]);
    expect(isReleaseBranch("rc/1.2.3-rc.1")).toBe(true);
    expect(isReleaseBranch("task-9")).toBe(false);
  });
});

describe("DBA stage in the pipeline", () => {
  const owner = (labels: string[]) => ownerOf(item(1, { labels }), cfg()).role;
  const agents = ["developer", "dba", "qa", "security", "devops", "cto", "sysadmin"].map((n) => ({ id: n, name: n, urlKey: n, role: n, status: "idle" }));
  const config = { routingRules: [{ kind: "repository", match: "ControleOnline/api-*", agentId: "developer", enabled: true }], agentLabelPrefix: "agent:", deliveryAgent: "developer", defaultAgentId: "developer", triageAgentId: "developer", admission: { exclusiveAgent: "sysadmin" } } as never;
  const route = (labels: string[]) => resolveRoute({ labels, assignees: [], envelope: { issueState: "open", projectColumn: "Working", repository: API_REPO } } as never, config, agents).agentId;

  it.each([
    [["agent:developer", "agent:dba"], "developer"],
    [["agent:dba"], "dba"],
    [["agent:qa", "agent:dba", "agent:developer:done"], "dba"],
    [["agent:dba:rejected", "agent:qa", "agent:developer:done"], "dba"],
    [["agent:dba:rejected", "agent:developer"], "developer"],
    [["agent:dba:accepted", "agent:qa", "agent:developer:done"], "qa"],
    [["agent:cto", "agent:dba"], "cto"],
    [["agent:qa", "agent:developer:done"], "qa"],
    [[...GATES, "agent:dba"], "dba"],
    [[...GATES, "agent:dba:accepted"], "devops"],
    [GATES, "devops"],
  ])("%j goes to %s in the board machine and in the router", (labels, role) => {
    expect(owner([NA, ...labels])).toBe(role);
    expect(route([NA, ...labels])).toBe(role);
  });

  it("holds the gates until the DBA accepts and asks for it again after a refusal", () => {
    expect(gatesComplete(GATES)).toBe(true);
    expect(gatesComplete([...GATES, "agent:dba"])).toBe(false);
    expect(gatesComplete([...GATES, "agent:dba:rejected"])).toBe(false);
    expect(gatesComplete([...GATES, "agent:dba:accepted"])).toBe(true);
    expect(ownerOf(item(1, { labels: [NA, "agent:dba:rejected"] }), cfg())).toMatchObject({ role: "developer", clear: ["agent:dba:rejected"], add: ["agent:dba"] });
    expect(databaseStageView(["bug", "agent:qa"])).toEqual(["bug", "agent:qa"]);
  });

  it("asks again only when the database part changes after the acceptance", () => {
    const accepted = ["agent:dba:accepted"];
    expect(databaseReviewStep([], "a", undefined).action).toBe("request");
    expect(databaseReviewStep(["agent:dba"], "b", { fingerprint: "a", accepted: false })).toEqual({ action: "none", record: { fingerprint: "b", accepted: false } });
    expect(databaseReviewStep(accepted, "c", { fingerprint: "b", accepted: false })).toEqual({ action: "none", record: { fingerprint: "c", accepted: true } });
    expect(databaseReviewStep(accepted, "c", { fingerprint: "c", accepted: true }).action).toBe("none");
    expect(databaseReviewStep(accepted, "d", { fingerprint: "c", accepted: true }).action).toBe("again");
    expect(databaseReviewStep(accepted, "a", undefined).action).toBe("again");
  });
});

describe("sync labels database changes", () => {
  const config = {
    syncMode: "bidirectional",
    labels: [],
    repositories: [],
    project: { owner: "acme", number: 7, columns: ["Ready", "Working"], autoAddLabelled: true },
    openStatuses: ["Ready"],
    routing: { triageAgentId: "agent-triage", deliveryAgent: "Developer" },
    databaseReview: { repositories: ["*/app"] },
  };
  const DBA = [{ id: "agent-dba", name: "DBA", urlKey: "dba", role: "general", status: "idle" }];
  const files = (sha: string) => [{ filename: "migrations/Version1.php", status: "added", sha }];

  it("adds agent:dba in place of agent:qa, explains it once and gives the task to the DBA", async () => {
    const env = await createEnv(config, DBA);
    const issue = env.fake.addIssue({ number: 1, title: "New table", labels: ["agent:qa", "agent:developer:done"] });
    env.fake.columns.set(issue.node_id, "Ready");
    env.fake.addIssue({ number: 2, title: "feat: table (#1)", pullRequest: true, files: files("a") });
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).labels).toEqual(["agent:developer:done", "agent:dba"]);
    await env.sync();
    expect(env.fake.postedComments(1).filter((c) => c.body.includes("migrations/Version1.php"))).toHaveLength(1);
    expect((await env.issues())[0]!.assigneeAgentId).toBe("agent-dba");
  });

  it("asks again when the migration changes after the acceptance", async () => {
    const env = await createEnv(config, DBA);
    const issue = env.fake.addIssue({ number: 1, title: "New table", labels: ["agent:dba"] });
    env.fake.columns.set(issue.node_id, "Ready");
    env.fake.addIssue({ number: 2, title: "feat: table (#1)", pullRequest: true, files: files("a") });
    await env.sync();
    env.fake.touch(1, { labels: ["agent:dba:accepted", "agent:qa"] });
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).labels).toEqual(["agent:dba:accepted", "agent:qa"]);
    env.clock.advance(3_600_000);
    await env.sync();
    env.fake.touch(2, { files: files("b") });
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).labels).toEqual(["agent:dba"]);
  });

  it("waits while the issue is in Backlog and labels it when it leaves", async () => {
    const env = await createEnv(config, DBA);
    const issue = env.fake.addIssue({ number: 1, title: "New table", labels: [] });
    env.fake.columns.set(issue.node_id, "Backlog");
    env.fake.addIssue({ number: 2, title: "feat: table (#1)", pullRequest: true, files: files("a") });
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).labels).toEqual([]);
    env.clock.advance(86_400_000);
    env.fake.columns.set(issue.node_id, "Ready");
    await env.sync();
    expect(env.fake.byNumber("acme/app", 1).labels).toContain("agent:dba");
  });

  it("does nothing without a database change, for a release branch, in another repository or without an available DBA agent", async () => {
    const plain = await createEnv(config, DBA);
    plain.fake.addIssue({ number: 1, title: "No table", labels: ["agent:qa"] });
    plain.fake.addIssue({ number: 2, title: "feat (#1)", pullRequest: true, files: [{ filename: "src/Service/A.php", patch: "+a" }] });
    plain.fake.addIssue({ number: 3, title: "release (#1)", pullRequest: true, head: "rc/1.0.0-rc.1", files: files("a") });
    await plain.sync();
    expect(plain.fake.byNumber("acme/app", 1).labels).toEqual(["agent:qa"]);

    for (const [override, agents] of [[{ databaseReview: { repositories: ["*/api-*"] } }, DBA], [{}, []], [{}, [{ ...DBA[0]!, status: "pending_approval" }]]] as const) {
      const env = await createEnv({ ...config, ...override }, [...agents]);
      env.fake.addIssue({ number: 1, title: "Table", labels: ["agent:qa"] });
      env.fake.addIssue({ number: 2, title: "feat (#1)", pullRequest: true, files: files("a") });
      await env.sync();
      expect(env.fake.byNumber("acme/app", 1).labels).toEqual(["agent:qa"]);
    }
  });
});
