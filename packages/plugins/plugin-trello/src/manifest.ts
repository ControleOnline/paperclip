import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

export const PLUGIN_ID = "paperclip.trello";
export const SYNC_JOB_KEY = "trello-sync";

const PAPERCLIP_STATUS_ENUM = ["backlog", "todo", "in_progress", "in_review", "done", "blocked", "cancelled"];

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Trello",
  description: "Imports Trello cards as Paperclip issues when they enter the configured lists, routes them to agents, and moves the cards as the work progresses.",
  author: "Paperclip contributors",
  categories: ["connector"],
  capabilities: [
    "companies.read",
    "agents.read",
    "issues.read",
    "issues.create",
    "issues.update",
    "issues.wakeup",
    "issue.comments.read",
    "issue.comments.create",
    "plugin.state.read",
    "plugin.state.write",
    "events.subscribe",
    "jobs.schedule",
    "http.outbound",
    "secrets.read-ref",
    "activity.log.write",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  jobs: [
    {
      jobKey: SYNC_JOB_KEY,
      displayName: "Trello sync",
      description: "Polls the board, opens tasks for cards in the open lists, reopens finished tasks for cards in the reopen lists, and imports new comments.",
      schedule: "*/5 * * * *",
    },
  ],
  instanceConfigSchema: {
    type: "object",
    properties: {
      enabled: { type: "boolean", title: "Enabled", default: false },
      apiKey: {
        type: "string",
        format: "secret-ref",
        title: "Trello API key",
        description: "Select the company secret that holds the Trello API key (from the Power-Up admin page).",
      },
      apiToken: {
        type: "string",
        format: "secret-ref",
        title: "Trello API token",
        description: "Select the company secret that holds a Trello token authorized for that key, with read and write access to the board.",
      },
      board: {
        type: "string",
        title: "Trello board",
        description: "Board URL (https://trello.com/b/<shortLink>/<name>), short link, or board ID.",
      },
      openStatuses: {
        type: "array",
        title: "Status that open a task",
        description: "Trello lists (names or IDs) that create or activate the Paperclip task: routed (delivery agent by default), status todo, and woken. Only these create tasks.",
        items: { type: "string" },
        default: ["Ready"],
      },
      reopenStatuses: {
        type: "array",
        title: "Status that reopen a task",
        description: "Trello lists (names or IDs) that reopen a task already done or in review, for a new round (see the reopen policy). They never create a task.",
        items: { type: "string" },
        default: ["Deploy"],
      },
      projectId: { type: "string", title: "Paperclip project ID" },
      goalId: { type: "string", title: "Paperclip goal ID" },
      paperclipBaseUrl: { type: "string", title: "Paperclip base URL for backlinks", description: "Example: https://paperclip.example.com/ABC" },
      importBody: {
        type: "string",
        title: "Issue body",
        enum: ["pointer", "full"],
        default: "pointer",
        description: "pointer: the issue only tells the agent to read the whole Trello card, comments included; the agent needs a Trello reading tool. full: copies the description and comments into the issue.",
      },
      maxImportedComments: { type: "number", title: "Comments copied into the issue (full body only)", default: 20 },
      syncMode: {
        type: "string",
        title: "Sync mode",
        enum: ["import_only", "bidirectional"],
        default: "bidirectional",
        description: "import_only never writes to Trello. bidirectional moves cards and posts comments.",
      },
      reopenPolicy: { type: "string", enum: ["reopen", "follow_up"], default: "reopen" },
      wakeOnExternalComment: { type: "boolean", default: true },
      reopenOnExternalComment: {
        type: "boolean",
        title: "Reopen on a new comment",
        default: true,
        description: "A new human comment on the card reopens an issue that is done or in review and wakes its assignee.",
      },
      wakeDebounceSeconds: { type: "number", default: 60 },
      reconcileBatchSize: { type: "number", default: 25, description: "Linked cards missing from the board checked per poll." },
      pollOverlapMinutes: { type: "number", default: 5 },
      routing: {
        type: "object",
        title: "Routing",
        properties: {
          deliveryAgent: {
            type: "string",
            format: "agent-ref",
            title: "Delivery agent",
            description: "The agent that receives cards no routing rule sends elsewhere. Empty: the legacy default agent ID, else the agent named Developer.",
          },
          reviewerAgent: {
            type: "string",
            format: "agent-ref",
            title: "Reviewer agent (optional)",
            description: "The agent that reviews imported tasks. It becomes the task's review stage and never executes the task.",
          },
          triageAgentId: { type: "string", format: "agent-ref", title: "Triage agent ID (required)" },
          defaultAgentId: { type: "string", format: "agent-ref", title: "Default agent ID (legacy; the delivery agent wins)" },
          rules: {
            type: "array",
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["label", "list", "member"] },
                match: { type: "string", title: "Label name, list name or ID, or Trello username or member ID" },
                agentId: { type: "string" },
                enabled: { type: "boolean", default: true },
              },
              required: ["kind", "match", "agentId"],
            },
          },
        },
      },
      writeBack: {
        type: "object",
        title: "Write-back policy",
        properties: {
          postBacklink: { type: "boolean", default: true },
          postProgressComments: { type: "boolean", default: true },
          postResultComment: { type: "boolean", default: true },
          moveCards: { type: "boolean", default: true },
          lists: {
            type: "array",
            title: "Paperclip status to Trello list",
            items: {
              type: "object",
              properties: {
                paperclipStatus: { type: "string", enum: PAPERCLIP_STATUS_ENUM },
                list: { type: "string", title: "Trello list name or ID" },
              },
              required: ["paperclipStatus", "list"],
            },
          },
        },
      },
    },
  },
};

export default manifest;
