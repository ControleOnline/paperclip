import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

export const PLUGIN_ID = "paperclip.github-issues";
export const SYNC_JOB_KEY = "github-issues-sync";
export const WEBHOOK_KEY = "github";

const PAPERCLIP_STATUS_ENUM = ["todo", "in_progress", "in_review", "done", "blocked", "cancelled"];

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.3.0",
  displayName: "GitHub Issues",
  description: "Imports GitHub issues as Paperclip issues, routes them to agents by label or project column, and writes results back under a policy.",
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
      displayName: "GitHub Issues sync",
      description: "Polls the selected repositories, imports new issues, applies changes, and reconciles linked issues.",
      schedule: "*/5 * * * *",
    },
  ],
  webhooks: [
    {
      endpointKey: WEBHOOK_KEY,
      displayName: "GitHub webhook",
      description: "Optional GitHub webhook (issues, issue_comment, projects_v2_item). Payloads are hints: the connector reads the issue back from the API.",
    },
  ],
  instanceConfigSchema: {
    type: "object",
    properties: {
      enabled: { type: "boolean", title: "Enabled", default: false },
      authMode: {
        type: "string",
        title: "Authentication",
        enum: ["token", "connection"],
        default: "token",
        description: "token uses a GitHub token stored as a company secret. connection uses the company's GitHub app connection; Paperclip refreshes its token.",
      },
      token: { type: "string", format: "secret-ref", title: "GitHub token", description: "Fine-grained token with Issues read/write (and Projects for project columns)." },
      connectionId: { type: "string", title: "GitHub connection ID", description: "connection auth only. Also select one of that connection's credentials in a secret field so the plugin is allowed to use it." },
      connectionCredential: { type: "string", format: "secret-ref", title: "GitHub connection credential (connection auth only)", description: "Select the connection's access token secret. It authorizes this plugin to use the connection; the token is always read fresh from the host." },
      apiBaseUrl: { type: "string", title: "GitHub API base URL", default: "https://api.github.com", description: "GitHub Enterprise Server: https://<host>/api/v3" },
      owner: { type: "string", title: "Organization or user", description: "Example: ControleOnline" },
      repositories: { type: "array", title: "Repositories", items: { type: "string" }, description: "Names under the owner. Empty means every repository of the owner." },
      labels: { type: "array", title: "Required labels", items: { type: "string" }, description: "An issue is a candidate only when it has all of these labels." },
      project: {
        type: "object",
        title: "GitHub Project (optional)",
        properties: {
          owner: { type: "string", title: "Project owner", description: "Defaults to the organization above." },
          ownerType: { type: "string", enum: ["organization", "user"], default: "organization" },
          number: { type: "number", title: "Project number" },
          statusField: { type: "string", title: "Column field", default: "Status" },
          columns: { type: "array", title: "Candidate columns", items: { type: "string" }, description: "Only issues in these columns are imported. Empty means any column." },
        },
      },
      webhookSecret: { type: "string", format: "secret-ref", title: "Webhook secret", description: "Optional. Verifies the X-Hub-Signature-256 header." },
      projectId: { type: "string", title: "Paperclip project ID" },
      goalId: { type: "string", title: "Paperclip goal ID" },
      paperclipBaseUrl: { type: "string", title: "Paperclip base URL for backlinks", description: "Example: https://paperclip.example.com/ABC" },
      importBody: {
        type: "string",
        title: "Issue body",
        enum: ["pointer", "full"],
        default: "pointer",
        description: "pointer: the issue only tells the agent to read the whole GitHub issue, comments included; the agent needs a GitHub reading tool. full: copies the body and comments into the issue.",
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
        description: "A new human comment in GitHub reopens an issue that is done or in review and wakes its assignee.",
      },
      allowAutoClose: { type: "boolean", default: false },
      wakeDebounceSeconds: { type: "number", default: 60 },
      reconcileBatchSize: { type: "number", default: 25 },
      pollOverlapMinutes: { type: "number", default: 5 },
      serviceAccountLogin: { type: "string", title: "GitHub login of the connector identity", description: "Optional. Found from the token when empty." },
      openStatuses: {
        type: "array",
        title: "Status that open a task",
        items: { type: "string" },
        description: "Project columns that create or activate the Paperclip task: assigned to the delivery agent, status todo, and woken. \"open\" means an open issue outside any project column. Example: Ready. Only these create tasks. Empty: the legacy state mapping, else \"open\" and the candidate columns.",
      },
      reopenStatuses: {
        type: "array",
        title: "Status that reopen a task",
        items: { type: "string" },
        description: "Project columns that reopen a task already done or in review, for a new round (see the reopen policy). Example: Deploy. They never create a task.",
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
          agentLabelPrefix: { type: "string", title: "Agent label prefix", default: "agent:", description: "A label like agent:<name, url key, or role> routes to that agent. Empty disables it." },
          rules: {
            type: "array",
            items: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["label", "project_column", "state", "user_mapping"] },
                match: {
                  type: "string",
                  title: "Label, project column, issue state (open, closed, reopened), or GitHub login",
                  description: "state: the GitHub issue state. reopened wins over label and column rules (only a comment command overrides it); open and closed apply when no column rule matches.",
                },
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
          transitions: {
            type: "array",
            title: "Paperclip status to labels and project column",
            items: {
              type: "object",
              properties: {
                paperclipStatus: { type: "string", enum: PAPERCLIP_STATUS_ENUM },
                addLabels: { type: "array", items: { type: "string" } },
                removeLabels: { type: "array", items: { type: "string" } },
                column: { type: "string", title: "Project column" },
              },
              required: ["paperclipStatus"],
            },
          },
        },
      },
    },
  },
};

export default manifest;
