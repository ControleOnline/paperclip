import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, authUsers, companies, companyMemberships, createDb, issues } from "@paperclipai/db";
import { createIssueSchema, updateIssueSchema } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../telemetry.js", () => ({ getTelemetryClient: () => ({ track: vi.fn() }) }));

import { issueService } from "../services/issues.ts";

describe("issue external link validation (ControleOnline #69)", () => {
  it("accepts an http(s) link, clears on empty and rejects other schemes", () => {
    const url = "https://frethical.atlassian.net/browse/FTC-1016";
    expect(createIssueSchema.parse({ title: "t", status: "todo", externalUrl: url }).externalUrl).toBe(url);
    expect(updateIssueSchema.parse({ externalUrl: "" }).externalUrl).toBeNull();
    expect(updateIssueSchema.parse({ externalUrl: null }).externalUrl).toBeNull();
    expect(updateIssueSchema.safeParse({ externalUrl: "javascript:alert(1)" }).success).toBe(false);
    expect(updateIssueSchema.safeParse({ externalUrl: "not a url" }).success).toBe(false);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("issue external link (ControleOnline #69)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-external-url-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => { await tempDb?.cleanup(); });

  it("stores the link on create, returns it on read and list, and updates or clears it", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Links", issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "links-owner",
    });
    await db.insert(authUsers).values({ id: "links-owner", name: "Owner", email: "links-owner@example.test", createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "links-owner", status: "active", membershipRole: "owner" });
    const service = issueService(db);

    const url = "https://github.com/ControleOnline/paperclip/issues/69";
    const created = await service.create(companyId, { title: "Linked", externalUrl: url, createdByUserId: "links-owner" } as never);
    expect(created.externalUrl).toBe(url);
    expect((await service.getById(created.id))?.externalUrl).toBe(url);
    expect((await service.list(companyId)).find((row) => row.id === created.id)?.externalUrl).toBe(url);

    const trello = "https://trello.com/c/abc123";
    expect((await service.update(created.id, { externalUrl: trello } as never))?.externalUrl).toBe(trello);
    expect((await service.update(created.id, { externalUrl: null } as never))?.externalUrl).toBeNull();
  }, 60_000);
});
