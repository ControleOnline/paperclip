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
| `routing.rules` | `state_lane 10007 → <developer agent id>`, `label needs-qa → <qa agent id>`. A `state_lane` rule is re-applied when the Jira status changes: `state_lane Review → <developer id>`, `state_lane Ready for production → <devops id>` |
| issue link | every imported issue gets the Jira task as its external link (opens in a new tab) |
| `projectId`, `goalId` | Paperclip target |
| `acceptanceCriteriaField` | `customfield_10050` |
| `syncMode` | `import_only` (default, no Jira writes) or `bidirectional` |
| `runMode` | `symphony_compatible` (default: create as `todo`, wake, reopen) |
| `reopenPolicy` | `reopen` (default) or `follow_up` |
| `importBody` | `pointer` (default): the issue body only says "read the whole Jira task, comments included, and execute it within your scope". `full`: the legacy copy of the description and of up to `maxImportedComments` comments |
| `reopenOnExternalComment` | `true` by default: a new human comment reopens an issue that is `in_review` or `done` (to `todo`) and wakes the assignee |
| `writeBack.transitions` | `in_review → Testing`, `done → 41` (transition id, transition name, or target status) |
| `writeBack.allowPaperclipClosure` | `false` by default: `done` posts a comment only |
| `writeBack.protectedStatuses` | Jira statuses (name or ID) never transitioned out of, checked against the live status right before each transition; the skip is logged. Empty by default |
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

### Pointer body and comments

With `importBody: pointer` the Jira task stays the source of truth. The Paperclip issue only points at it:

> Leia a task ABC-123 inteira no Jira (https://your-site.atlassian.net/browse/ABC-123), **incluindo todos os comentários**, e execute conforme o seu escopo.

Prerequisite: every agent that receives these issues needs a Jira reading tool (the Jira MCP connector or API access) and reads the task at the start of each run.

- A reopen (a status of `reopenStatuses`, or a new human comment while the issue is `in_review` or `done`) posts only
  "A task ABC-123 foi **rejeitada**. Leia os motivos em <link of the comment, else of the task> e dê atenção a todos os comentários da task antes de executar conforme o seu escopo.", moves the issue to `todo`, and wakes the assignee.
- A new human comment on open work posts a pointer to it and wakes the assignee (`wakeOnExternalComment`).
- Comments never get copied. The connector's own comments, app (bot) accounts, comments with a sync marker, and `/paperclip` commands are ignored.
- Upgrading from the full body: an issue whose description nobody edited in Paperclip gets the pointer at its next sync;
  an edited description is kept. In pointer mode a Paperclip edit of the description never opens a field conflict.

### Delivery and reviewer agents

Saving the settings applies `routing.deliveryAgent` and `routing.reviewerAgent` to imported issues that are open and not started (`backlog` or `todo`, no run).
An issue moves to the delivery agent only while it still has the agent that the default route or the triage fallback gave it. Rule-routed and hand-assigned issues keep their assignee.
To respect one active issue per agent, the connector wakes at most one moved issue per agent, and only when that agent has no issue in progress.

### Unavailable agents in the settings

Every route, including the triage fallback, skips an agent that is missing, `terminated`, `paused`, or `pending_approval`.
On every sync and every settings save, the connector health lists each setting (`deliveryAgent`, `reviewerAgent`, `defaultAgentId`, `triageAgentId`, enabled rules) that references such an agent.
When no available agent is left for a task, the import fails with a `config_invalid` error that names the unavailable agents, instead of assigning the task to an agent that can never run it.

### Deploy jobs (no agent, no AI)

Two scheduled jobs run recurring deploys mechanically, so no agent routine is needed. Each company turns them on in
the **Deploy HLG job** and **Deploy PROD job** sections. The host ticks both jobs every 5 minutes (UTC); each company
runs its own cron `schedule` in its own `timezone`, once per slot (a slot is recorded before it runs, so a failed run
is not retried by the next tick; it shows as failed in the job history). **Run now** on a job runs it at once.

The Git clone in `repoPath` lives on the Paperclip host and must fetch and push without a prompt.

**`jira-deploy-hlg`** (default `0 12 * * *`, `Aprovado Dev` → `Em Staging`, branch `staging`):

1. Lists the Jira tasks in `sourceStatus` (plus `scopeJql`); a task Jira cannot move to `targetStatus` is skipped.
2. `git fetch --prune`, then works in a throwaway worktree on `<remote>/<targetBranch>`.
3. For each task branch (`branchPattern`; `{key}` = `TMS-12`, `{number}` = `12`):
   - skipped when missing, already merged, or carrying history of `forbiddenBaseBranches` (`dev`, `master`,
     `release/*`) that is not yet in the target;
   - `git merge --no-ff` with `Merge branch '<branch>' into <target>`;
   - a conflict only in `composer.lock` (policy `prefer-target-and-update`) keeps the target's lock and runs
     `composer update <packages the task changed> --no-install`; any other conflict skips the task.
4. One `git push <remote> HEAD:<target>` (never forced). Then each merged task gets the comment and the transition.

**`jira-deploy-prod`** (default `0 19 * * *`, `Aprovado Staging` → `Concluído`, branch `master`):

1. Picks the highest branch matching `releasePattern` that is not yet an ancestor of the production branch.
   None: nothing to do. The job never creates a release.
2. Refuses a release that does not fast-forward production; otherwise `git push <remote> <release>:<target>`.
3. Runs `sshCommands` on `sshTarget` in order (`BatchMode`, known host key required), then checks `validateUrl`
   against `validateStatuses` (default 200/302).
4. Each task in `sourceStatus` whose branch, or canonical merge, is in the release gets the comment and the transition.

Any git, SSH, or HTTP error aborts the round before Jira is touched; comments and transitions only follow a confirmed
success.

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
