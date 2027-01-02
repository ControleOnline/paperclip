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
- Routes each issue to an agent: comment command, `routing.rules` (`label`, `project_column`, `state`, `user_mapping`),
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
- `app`: signs in as a GitHub App installed on the owner. Set `appId` (numeric App ID) and `appPrivateKey` (company secret
  holding the App's `.pem` private key); `appInstallationId` is optional and is looked up from the owner when empty. The
  plugin signs a short-lived RS256 JWT, exchanges it for an installation token, keeps that token until five minutes before
  it expires and then renews it. Requests run on the App's own rate limit, not a user's, and comments appear as
  `<app-slug>[bot]` (used for echo detection without calling `GET /user`). The App needs Issues (read/write), Metadata
  (read) and, for project columns, organization Projects (read/write).

GitHub rate limits: the board (status, labels, parent of every card) is read through the REST Projects v2 API
(`GET /orgs/<owner>/projectsV2/<n>/items`, core budget), once per sync. A webhook never pages the board: it reads only
its card's column with one GraphQL `nodes` query (1 point; the REST board only when GraphQL is refused), and it runs the
backlog promotion (which needs the whole board) only for `projects_v2_item` and `issues` events, at most once every 5
minutes per company. GraphQL is
used for column moves and a few reads REST does not offer (who set a status, the status history, the sub-issue walk);
those reads stop when fewer than 500 GraphQL points are left, so the points go to column moves. When GitHub refuses a
call (primary or secondary limit, or GraphQL `RATE_LIMITED`), the connector waits the time GitHub gave before calling
that resource again, and a secondary limit is no longer taken for rejected credentials. The sync log
(`github issues sync finished`, field `githubUsage`) and the health show what the connector spent since the last sync,
per resource and per operation, and the remaining GitHub reported.

| Field | Example |
| --- | --- |
| `owner` | `ControleOnline` |
| `repositories` | `["paperclip", "app-community"]` (empty = every repository of the owner) |
| `labels` | `["paperclip"]` |
| `project` | `{ "number": 3, "columns": ["Ready"], "autoAddLabelled": true }` — with `autoAddLabelled`, an open issue outside the project that carries a routing label (label rule or `agent:` label) is added to the project in the first open status and imported in the same sync; issues already in the project are never moved by this, and unlabelled issues are not added |
| `backlogPromotion` | `{ "enabled": true, "firstRepositories": ["acme/governance"] }` — when every watched column (`watchStatuses`, default Ready and Working; In Review does not count) is empty and no agent is running, one package moves from `fromStatus` (Backlog) to `toStatus` (Ready), with a comment on each card. A package is a GitHub sub-issue tree (parent + all sub-issues, any size); picking a sub-issue brings its parent and siblings. Only members whose card is in `fromStatus` move: members outside the board, in another column or closed stay where they are (the rule never adds cards to the board). `firstRepositories` rank first, then `admission.priority`, then the oldest issue. With a governance board, the columns come from the `backlog`, `queue`, `in_progress` and `review` semantics and the board's `backlogPromotion` block. `completeAdmitted` (default `true`, paperclip#385): on any board load, an open sub-issue an agent opened (App/bot, `agentLogins` or the connector account) that sits in `fromStatus` under an open parent in Ready, Working or In Review moves to `toStatus`, with its first stage label when it has none (`agent:design-ux` for UI without an accepted prototype, `agent:developer` otherwise); a sub-issue a person opened stays untouched (R10). A parent task left `in_review` in Ready/Working returns to `todo` with a wake once all its sub-issues are closed |
| `openStatuses` (Status that open a task) | `Ready`. Project columns (or `open`: an open issue outside any column) that create or activate the task: delivery agent, todo, woken. Only these create tasks. Empty: the legacy `stateMapping` (migrated on load: its `active` entries), else `open` and the candidate columns |
| `reopenStatuses` (Status that reopen a task) | `Deploy`. Columns that reopen a task already done or in review. Any other column changes nothing; a closed issue is terminal |
| `routing.deliveryAgent` | agent picked in the settings panel (name, URL key, or ID also work) that receives tasks no rule routes; empty: legacy `routing.defaultAgentId`, else the agent named `Developer` |
| `routing.reviewerAgent` | optional; agent picked in the settings panel (for example `Manager`). It becomes the issue's review stage and does not execute the task |
| `routing.triageAgentId` | required; receives issues that match no rule |
| `routing.rules` | `label bug → <developer id>`, `project_column QA → <qa id>`, `state reopened → <developer id>` (a reopened issue goes back to it, ahead of labels and columns; `open`/`closed` apply when no column rule matches). A rule is re-applied when the column or state changes, so `project_column Ready for production → <devops id>` hands the task to DevOps |
| issue link | every imported issue gets the GitHub issue as its external link (opens in a new tab) |
| `routing.agentLabelPrefix` | `agent:` (default) |
| `syncMode` | `import_only` (default, no GitHub writes) or `bidirectional` |
| `importBody` | `pointer` (default): the issue body only says "read the whole GitHub issue, comments included, and execute it within your scope". `full`: the legacy copy of the body and of up to `maxImportedComments` comments |
| `reopenOnExternalComment` | `true` by default: a new human comment reopens an issue that is `in_review` or `done` (to `todo`) and wakes the assignee |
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

### Pointer body and comments

With `importBody: pointer` the GitHub issue stays the source of truth. The Paperclip issue only points at it:

> Leia a task owner/repo#123 inteira no GitHub (https://github.com/owner/repo/issues/123), **incluindo todos os comentários**, e execute conforme o seu escopo.

Prerequisite: every agent that receives these issues needs a GitHub reading tool (`gh`, the GitHub MCP connector, or API access) and reads the issue at the start of each run.

- A reopen (a column of `reopenStatuses`, the issue reopened in GitHub, or a new human comment while the issue is `in_review` or `done`) posts only
  "A task owner/repo#123 foi **rejeitada**. Leia os motivos em <link of the comment, else of the issue> e dê atenção a todos os comentários da task antes de executar conforme o seu escopo.", moves the issue to `todo`, and wakes the assignee.
- A new human comment on open work posts a pointer to it and wakes the assignee (`wakeOnExternalComment`).
- Comments never get copied. The connector's own comments, bot accounts (`type: Bot` or a `[bot]` login), comments with a sync marker, and `/paperclip` commands are ignored.
- Upgrading from the full body: an issue whose description nobody edited in Paperclip gets the pointer at its next sync;
  an edited description is kept. In pointer mode a Paperclip edit of the description never opens a field conflict.

### Delivery and reviewer agents

Saving the settings applies `routing.deliveryAgent` and `routing.reviewerAgent` to imported issues that are open and not started (`backlog` or `todo`, no run).
An issue moves to the delivery agent only while it still has the agent that the default route or the triage fallback gave it. Rule-routed and hand-assigned issues keep their assignee.
To respect one active issue per agent, the connector wakes at most one moved issue per agent, and only when that agent has no issue in progress.

## DBA stage for database changes

Each sync reads the pull requests updated since the last one in `databaseReview.repositories` (default `*/api-*`). A file under `migrations/`, a changed Doctrine mapping or structure SQL (`CREATE`, `ALTER`, `DROP`...) puts `agent:dba` on the issue the pull request references (`Closes #1`, `owner/repo#1`, `repo#1` or the `task-<n>` branch).

- Order: Developer, DBA, QA, Security, DevOps. The DBA waits for a live `agent:developer`; QA, Security and DevOps wait for the DBA.
- `agent:dba` or `agent:dba:rejected` keeps the delivery gates incomplete. `agent:dba:accepted` releases them. A task without these labels has no DBA gate.
- A database file changed after the acceptance asks for the review again. The remembered version is the one seen by the first sync after the acceptance.
- Issues in Backlog or Blocked are labelled when they leave the column. Release branches (`rc/*`) are skipped.
- It needs `project.autoAddLabelled`, a write-capable sync mode and an agent named `DBA`. Add `DBA` to `admission.stages` (after Security) to give it a place in the queue.

## Queue watchdog

After each scheduled sync the connector checks, by rule, whether the queue stalled
or a task's status differs between Paperclip and GitHub (`watchdog`, section
"What goes back to GitHub"). The hours are set per instance:

| Field | Default | Alert |
| --- | --- | --- |
| `staleTodoHours` | 4 | a `todo` task without assignee for longer than N hours (0 = off) |
| `idleQueueHours` | 2 | no agent ran for N hours while tasks wait in `todo`, `in_progress`, `blocked` or `in_review` (0 = off) |
| `statusDrift` | `fix` | a linked task whose status never reached GitHub, whose write-back failed, or whose GitHub issue is closed while the task is open. `fix` writes the missed status (or reads GitHub back) and alerts only what is left; `alert` only alerts; `off` skips the check |

Each kind keeps one alert task assigned to `alertUserId`, so it shows in that board
member's inbox. It is reopened while the condition lasts and marked done when it
clears. Without `alertUserId` the alerts stay in the connector health warnings.

## Packages of sibling issues

A package is a native GitHub sub-issue tree: a parent issue and its children
(ControleOnline paperclip#311). Issues created one by one, per repository, enter
loose, as packages of one. When a loose issue (no parent, not a parent) enters an
open column, to be imported or promoted, the connector looks for its evident
siblings among the open issues of the sync (`packages`, section "What to import"):

| Kind | Rule | What happens |
| --- | --- | --- |
| `title` | the same normalized title (case, accents, punctuation) in different repositories | grouped |
| `series` | the same `[x n/N]` marker in one repository | grouped |
| `batch` | `batchMinSize` (3) or more issues one author opened within `batchWindowMinutes` (5) | alert only: one author opens unrelated issues in a row all the time |

| Field | Default | Meaning |
| --- | --- | --- |
| `grouping` | `create` | `create`: create the parent (in `parentRepository`, else the repository of the oldest sibling) and attach the siblings as sub-issues, then import them; recorded in the activity log. `alert`: the loose siblings wait, not imported, and the Manager gets an alert. `off`: nothing. Without outbound sync, `create` acts as `alert` |
| `maxParentsPerPass` | 5 | parents created per sync; the rest wait for the next one |
| `alertAgentId` | empty | the agent (the Manager) that receives the alerts; empty = connector health warnings only |
| `executeAsOne` | `false` | the parent's task lists every open child and carries the package to one agent in one pass; the children get no task of their own. It changes how many tasks admission counts, so it stays off until the owner orders otherwise |

The loose-siblings alert is one task, updated while siblings wait and done when
none do. A batch alert is one task per batch, closed by the Manager. Queue,
admission and parallelism rules do not change.

## Known limits

- GitHub has no remote-link API: the backlink is a comment.
- Issue dependencies (`blocked by`) are not imported as Paperclip relations. They
  only order admission (paperclip#384): an open issue that blocks another, by the
  native `blocked_by` relation, as a sub-issue of it, or by an agent's mark in the
  body or comments (`Depende de owner/repo#N`, `Bloqueado por`, `Blocked by`,
  `Depends on`, `on hold until`, `no production before`, `aguardando`), takes
  the best `admission.priority` rank of what it blocks. When the blocked issue
  already waits to ship (gates complete or In Review), the blocker goes ahead of
  every other card of its stage, and a mark found on that issue also creates the
  native `blocked_by` on GitHub (once per pair, at most 10 per poll).
- No issue-scoped run stop in the SDK. When GitHub deactivates an issue, the active run finishes (`issue_run_stop_unsupported` in health).
- No UI yet (health and links are data endpoints).

## Development

```bash
pnpm --filter @paperclipai/plugin-github-issues test
pnpm --filter @paperclipai/plugin-github-issues typecheck
pnpm --filter @paperclipai/plugin-github-issues build
```

Tests use an in-memory GitHub fake and the SDK test harness. They never call GitHub.
