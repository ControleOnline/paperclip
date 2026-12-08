# GitHub Issues connector for Paperclip

A Paperclip plugin (`paperclip.github-issues`) that makes GitHub Issues a task source. It follows the
[External Task Protocol](../../../docs/specs/external-task-protocol.md) (Draft v1, provider key `github_issues`)
in the same shape as the Jira connector (`packages/plugins/plugin-jira`).

What it does:

- Polls the selected repositories of one organization or user every 5 minutes, with an `updated_at`
  cursor (`since` + overlap). Each GitHub issue gets exactly one Paperclip issue (link key: host + GitHub issue id).
  Pull requests are ignored.
- Candidates: open issues that carry every label in `labels` and, when a GitHub Project is configured with
  `project.columns`, sit in one of those columns (Projects v2 single-select field, `Status` by default).
- Copies the issue body and recent comments into the Paperclip issue, marked as untrusted input. `@mentions` are neutralized.
- Routes each issue to an agent: comment command, `routing.rules` (`label`, `project_column`, `user_mapping`),
  `agent:<name|url key|role>` labels, default route, triage fallback.
- Imports new GitHub comments once, with provenance. Its own comments are dropped (token login or the hidden sync marker).
- Reacts to GitHub changes: wakes the assignee when an issue becomes active, reopens (or creates a follow-up for)
  finished work when GitHub reopens it, opens a conflict instead of closing active work.
- Optional write-back under a policy: backlink comment, progress and result comments, label changes and project column
  moves per Paperclip status, and closing the issue only with `allowPaperclipClosure`.
- Webhook with verified `X-Hub-Signature-256`, scheduled reconciliation of linked issues, health data.

## Configure

Open the plugin settings for the company (`/settings/plugins/paperclip.github-issues`).

Authentication (`authMode`):

- `token` (default): `token` is a company secret with a fine-grained token (Issues read/write; Projects read/write
  when you use project columns).
- `connection`: `connectionId` is the company's shared GitHub app connection. Select one of that connection's credential
  secrets in `connectionCredential`: that binding is what allows the plugin to use the connection. The token is read through
  `ctx.connections.getAccessToken`, so the host refreshes it when it expires and the refresh token never reaches the plugin.

| Field | Example |
| --- | --- |
| `owner` | `ControleOnline` |
| `repositories` | `["paperclip", "app-community"]` (empty = every repository of the owner) |
| `labels` | `["paperclip"]` |
| `project` | `{ "number": 3, "columns": ["Ready"] }` |
| `openStatuses` (Status that open a task) | `Ready`. Project columns (or `open`: an open issue outside any column) that create or activate the task: delivery agent, todo, woken. Only these create tasks. Empty: the legacy `stateMapping` (migrated on load: its `active` entries), else `open` and the candidate columns |
| `reopenStatuses` (Status that reopen a task) | `Deploy`. Columns that reopen a task already done or in review. Any other column changes nothing; a closed issue is terminal |
| `routing.deliveryAgent` | agent picked in the settings panel (name, URL key, or ID also work) that receives tasks no rule routes; empty: legacy `routing.defaultAgentId`, else the agent named `Developer` |
| `routing.reviewerAgent` | optional; agent picked in the settings panel (for example `Manager`). It becomes the issue's review stage and does not execute the task |
| `routing.triageAgentId` | required; receives issues that match no rule |
| `routing.rules` | `label bug → <developer id>`, `project_column QA → <qa id>` |
| `routing.agentLabelPrefix` | `agent:` (default) |
| `syncMode` | `import_only` (default, no GitHub writes) or `bidirectional` |
| `writeBack.transitions` | `in_review → addLabels [review], removeLabels [in-progress], column "In review"` |
| `writeBack.allowPaperclipClosure` | `false` by default: `done` posts a comment only |
| `paperclipBaseUrl` | needed for backlinks |
| `webhookSecret` | optional; verifies `X-Hub-Signature-256` |

Webhook (optional): `POST /api/plugins/paperclip.github-issues/webhooks/github` with the `issues`, `issue_comment`
and `projects_v2_item` events. Payloads are hints; the connector reads the issue back from the API. Polling stays on as a backstop.
Project column moves do not change an issue's `updated_at`, so with `project.columns` every poll lists the open candidates.

Comment commands in GitHub: `/paperclip assign <agent>`, `/paperclip status`, `/paperclip pause`, `/paperclip resume`.

Actions: `sync-now`, `pause-link`, `resume-link`, `resolve-conflict` (`keep_external`, `dismiss`, `unlink`).
Data: `health`, `links`, `issue-link`.

### Delivery and reviewer agents

Saving the settings applies `routing.deliveryAgent` and `routing.reviewerAgent` to imported issues that are open and not started (`backlog` or `todo`, no run).
An issue moves to the delivery agent only while it still has the agent that the default route or the triage fallback gave it. Rule-routed and hand-assigned issues keep their assignee.
To respect one active issue per agent, the connector wakes at most one moved issue per agent, and only when that agent has no issue in progress.

## Known limits

- GitHub has no remote-link API: the backlink is a comment.
- Issue dependencies (`blocked by`) are not imported yet.
- No issue-scoped run stop in the SDK. When GitHub deactivates an issue, the active run finishes (`issue_run_stop_unsupported` in health).
- No UI yet (health and links are data endpoints).

## Development

```bash
pnpm --filter @paperclipai/plugin-github-issues test
pnpm --filter @paperclipai/plugin-github-issues typecheck
pnpm --filter @paperclipai/plugin-github-issues build
```

Tests use an in-memory GitHub fake and the SDK test harness. They never call GitHub.
