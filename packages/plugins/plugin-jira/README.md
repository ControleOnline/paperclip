# Jira connector for Paperclip

A Paperclip plugin that makes Jira Cloud a task source. It follows the
[External Task Protocol](https://github.com/paperclipai/paperclip/blob/master/docs/specs/external-task-protocol.md)
(Draft v1, profile A.2 Jira).

What it does:

- Polls a JQL query every 5 minutes. Each Jira task gets exactly one Paperclip issue (link key: site + Jira issue id).
- Copies the full scope into the issue: description (ADF to Markdown), acceptance criteria field, attachments as links, linked Jira issues, blockers, and recent comments. External content is marked as untrusted input.
- Routes each task to an agent: comment command, custom field, label (`pc:agent/<name>` or configured), status lane, Jira user mapping, default route, triage fallback.
- Imports new Jira comments once, with provenance. Echoes of its own comments are dropped.
- Reacts to Jira state changes: wakes the assignee when a task becomes active, reopens (or creates a follow-up for) finished work when Jira sends it back, opens conflicts instead of closing active work.
- Optional write-back under a policy: backlink, result comment, progress comments, and status projection through mapped transitions.

Compatible with Paperclip `2026.1117.x` (`@paperclipai/plugin-sdk@2026.1117.0`).

## Install

```bash
npm install
npm run build
paperclipai plugin install /absolute/path/to/paperclip-plugin-jira
```

`dist/worker.js` is self-contained. For a remote instance, copy `package.json` and `dist/` to a folder
the server can read and install that path. Use the npm package form once it is published.

## Configure

Open the plugin settings for the company (`/settings/plugins/paperclip.jira`).

Authentication (`authMode`):

- `oauth_connection` (default): set `oauthAccessToken` to the existing company secret that holds the
  Jira connection access token (for example "Jira for the organization OAuth access token"). Nobody
  types a token. Calls go to `https://api.atlassian.com/ex/jira/{cloudId}`. The connector finds
  `cloudId` from the token when it is empty. It never uses the refresh token.
- `basic`: `email` plus `apiToken` (a secret reference).

Main fields:

| Field | Example |
| --- | --- |
| `enabled` | `true` |
| `siteUrl` | `https://your-site.atlassian.net` |
| `jql` | `project = ABC AND status = 10007 AND assignee = <accountId>` |
| `openStatuses` (Status that open a task) | `10007` or `Pronto`. Statuses (name or ID) that create or activate the task: delivery agent, todo, woken. Only these create tasks. Empty: the legacy `stateMapping` (migrated on load: its `active` entries), else Jira's In Progress category |
| `reopenStatuses` (Status that reopen a task) | `Review`. Statuses that reopen a task already done or in review. Any other status changes nothing; the Done category is terminal |
| `routing.deliveryAgent` | agent picked in the settings panel (name, URL key, or ID also work) that receives tasks no rule routes; empty: legacy `routing.defaultAgentId`, else the agent named `Developer` |
| `routing.reviewerAgent` | optional; agent picked in the settings panel (for example `Manager`). It becomes the issue's review stage and does not execute the task |
| `routing.triageAgentId` | required; receives tasks that match no rule |
| `routing.rules` | `state_lane 10007 → <developer agent id>`, `label needs-qa → <qa agent id>` |
| `projectId`, `goalId` | Paperclip target |
| `acceptanceCriteriaField` | `customfield_10050` |
| `syncMode` | `import_only` (default, no Jira writes) or `bidirectional` |
| `runMode` | `symphony_compatible` (default: create as `todo`, wake, reopen) |
| `reopenPolicy` | `reopen` (default) or `follow_up` |
| `writeBack.transitions` | `in_review → Testing`, `done → 41` (transition id, transition name, or target status) |
| `writeBack.allowPaperclipClosure` | `false` by default: `done` posts a comment only |
| `paperclipBaseUrl` | needed for backlinks |
| `webhookSecret` | optional; verifies `X-Hub-Signature` |

Statuses without a mapping use the Jira status category (To Do = backlog, In Progress = active,
Done = terminal). Map the status that means "ready for the agent" to `active`.

Webhook (optional): `POST /api/plugins/paperclip.jira/webhooks/jira`. Payloads are hints; the
connector reads the task back from the API. Polling stays on as a backstop.

Comment commands in Jira (any user who can comment on the task): `/paperclip assign <agent>`,
`/paperclip status`, `/paperclip pause`, `/paperclip resume`.

Actions: `sync-now`, `pause-link`, `resume-link`, `resolve-conflict` (`keep_external`, `dismiss`, `unlink`).
Data: `health`, `links`, `issue-link`.

### Delivery and reviewer agents

Saving the settings applies `routing.deliveryAgent` and `routing.reviewerAgent` to imported issues that are open and not started (`backlog` or `todo`, no run).
An issue moves to the delivery agent only while it still has the agent that the default route or the triage fallback gave it. Rule-routed and hand-assigned issues keep their assignee.
To respect one active issue per agent, the connector wakes at most one moved issue per agent, and only when that agent has no issue in progress.

## Known limits

- OAuth token freshness: the host refreshes the Jira connection token only when that connection is
  used. If nobody uses it for longer than the token lifetime, polls fail with `provider_auth` until the
  host refreshes it. The plugin SDK has no call that asks the host for a fresh connection token.
- The Jira connection in the catalog is the Atlassian MCP server (`mcp.atlassian.com`). Its token must
  be accepted by the Jira REST API on `api.atlassian.com`. Check this on your site before you rely on it;
  use `basic` if it is not.
- Attachments are links to Jira. Agents need a Jira login to open them. The SDK has no attachment upload.
- No issue-scoped run stop in the SDK. When Jira deactivates a task, the active run finishes
  (`issue_run_stop_unsupported` in health). The connector does not claim full Symphony conformance.
- No UI yet (health/link surfaces are data endpoints). No Paperclip-to-Jira field writes, so
  `keep_paperclip` conflict resolution is not offered.
- Dedupe step 2 (backlink on the Jira side) is not checked; steps 1 and 3 are.

## Development

```bash
npm test
npm run typecheck
npm run build
```

Tests use an in-memory Jira fake and the SDK test harness. They never call Jira.
