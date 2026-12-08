import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

export const PLUGIN_ID = "paperclip.jira";
export const SYNC_JOB_KEY = "jira-sync";
export const WEBHOOK_KEY = "jira";

const PAPERCLIP_STATUS_ENUM = ["todo", "in_progress", "in_review", "done", "blocked", "cancelled"];

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.3.0",
  displayName: "Jira",
  description: "Imports Jira Cloud tasks as Paperclip issues, routes them to agents, and writes results back under a policy.",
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
    "webhooks.receive",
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
      displayName: "Jira sync",
      description: "Polls the configured JQL, imports new tasks, applies changes, and reconciles linked tasks.",
      schedule: "*/5 * * * *",
    },
  ],
  webhooks: [
    {
      endpointKey: WEBHOOK_KEY,
      displayName: "Jira webhook",
      description: "Optional Jira Cloud webhook. Payloads are hints: the connector reads the task back from the API.",
    },
  ],
  instanceConfigSchema: {
    type: "object",
    properties: {
      enabled: { type: "boolean", title: "Enabled", default: false },
      siteUrl: { type: "string", title: "Jira site URL", description: "Example: https://your-site.atlassian.net" },
      authMode: {
        type: "string",
        title: "Authentication",
        enum: ["oauth_connection", "basic"],
        default: "oauth_connection",
        description: "oauth_connection uses the access token of the company's existing Jira connection. basic uses an email and API token.",
      },
      oauthAccessToken: {
        type: "string",
        format: "secret-ref",
        title: "Jira connection OAuth access token",
        description: "Select the existing company secret that holds the Jira connection access token. Paperclip rotates this secret when it refreshes the connection.",
      },
      cloudId: { type: "string", title: "Atlassian cloud ID", description: "Optional. The connector finds it from the token when empty." },
      email: { type: "string", title: "Jira account email (basic auth only)" },
      apiToken: { type: "string", format: "secret-ref", title: "Jira API token (basic auth only)" },
      webhookSecret: { type: "string", format: "secret-ref", title: "Webhook secret", description: "Optional. Verifies the X-Hub-Signature header of Jira webhooks." },
      jql: { type: "string", title: "Candidate JQL", description: "Example: project = ABC AND status = 10007 AND assignee = <accountId>" },
      projectId: { type: "string", title: "Paperclip project ID" },
      goalId: { type: "string", title: "Paperclip goal ID" },
      paperclipBaseUrl: { type: "string", title: "Paperclip base URL for backlinks", description: "Example: https://paperclip.example.com/ABC" },
      acceptanceCriteriaField: { type: "string", title: "Acceptance criteria custom field", description: "Example: customfield_10050" },
      importBody: {
        type: "string",
        title: "Issue body",
        enum: ["pointer", "full"],
        default: "pointer",
        description: "pointer: the issue only tells the agent to read the whole Jira task, comments included; the agent needs a Jira reading tool. full: copies the description and comments into the issue.",
      },
      maxImportedComments: { type: "number", title: "Comments copied into the issue (full body only)", default: 20 },
      syncMode: { type: "string", enum: ["import_only", "export_only", "bidirectional", "observer", "disabled"], default: "import_only" },
      runMode: { type: "string", enum: ["paperclip_controlled", "symphony_compatible", "external_observer"], default: "symphony_compatible" },
      reopenPolicy: { type: "string", enum: ["reopen", "follow_up"], default: "reopen" },
      wakeOnExternalComment: { type: "boolean", default: true },
      reopenOnExternalComment: {
        type: "boolean",
        title: "Reopen on a new comment",
        default: true,
        description: "A new human comment in Jira reopens an issue that is done or in review and wakes its assignee.",
      },
      allowAutoClose: { type: "boolean", default: false },
      wakeDebounceSeconds: { type: "number", default: 60 },
      reconcileBatchSize: { type: "number", default: 25 },
      pollOverlapMinutes: { type: "number", default: 5 },
      serviceAccountId: { type: "string", title: "Jira account ID of the connector identity", description: "Optional. Found from the token when empty." },
      openStatuses: {
        type: "array",
        title: "Status that open a task",
        items: { type: "string" },
        description: "Jira statuses (name or ID) that create or activate the Paperclip task: assigned to the delivery agent, status todo, and woken. Only these create tasks. Empty: the legacy state mapping, else the statuses of Jira's In Progress category.",
      },
      reopenStatuses: {
        type: "array",
        title: "Status that reopen a task",
        items: { type: "string" },
        description: "Jira statuses (name or ID) that reopen a task already done or in review, for a new round (see the reopen policy). They never create a task.",
      },
      routing: {
        type: "object",
        title: "Routing",
        properties: {
          deliveryAgent: {
            type: "string",
            format: "agent-ref",
            title: "Delivery agent",
            description: "The agent that receives imported tasks no routing rule sends elsewhere. Empty: the legacy default agent ID, else the agent named Developer.",
          },
          reviewerAgent: {
            type: "string",
            format: "agent-ref",
            title: "Reviewer agent (optional)",
            description: "The agent that reviews imported tasks, for example Manager. It becomes the task's review stage and never executes the task.",
          },
          triageAgentId: { type: "string", format: "agent-ref", title: "Triage agent ID (required)" },
          defaultAgentId: { type: "string", format: "agent-ref", title: "Default agent ID (legacy; the delivery agent wins)" },
          rules: {
            type: "array",
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["custom_field", "label", "state_lane", "user_mapping"] },
                match: { type: "string", title: "Label, status, Jira account ID, or field value" },
                field: { type: "string", title: "Custom field ID (custom_field only)" },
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
          projectStatus: { type: "boolean", default: true },
          allowPaperclipClosure: { type: "boolean", default: false },
          protectedStatuses: {
            type: "array",
            title: "Protected statuses",
            items: { type: "string" },
            description: "Jira statuses (name or ID) the connector never moves a task out of, such as approved ones. Checked against the task's current Jira status right before each transition; a protected task is left as is and the skip is logged.",
          },
          transitions: {
            type: "array",
            title: "Paperclip status to Jira transition",
            items: {
              type: "object",
              properties: {
                paperclipStatus: { type: "string", enum: PAPERCLIP_STATUS_ENUM },
                transition: { type: "string", title: "Transition ID, transition name, or target status name" },
              },
              required: ["paperclipStatus", "transition"],
            },
          },
        },
      },
    },
  },
};

export default manifest;
