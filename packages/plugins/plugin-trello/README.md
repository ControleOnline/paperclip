# Trello connector for Paperclip

A Paperclip plugin that makes a Trello board a task source. It follows the same
[External Task Protocol](https://github.com/paperclipai/paperclip/blob/master/docs/specs/external-task-protocol.md)
patterns as the Jira and GitHub Issues connectors.

What it does:

- One board per company configuration. Trello lists act as statuses.
- **Statuses that open a task** (`openStatuses`, default `Ready`): a card in one of these lists gets exactly one
  Paperclip issue (created as `todo`, routed, and its agent woken). A card that comes back to one of these lists
  activates its issue again: a finished one (`done`, `cancelled`, `in_review`) is reopened, and a `backlog` one becomes `todo`, handed to the delivery agent while it still holds a default route.
- **Statuses that reopen a task** (`reopenStatuses`, default `Deploy`): a card that enters one of these lists
  reopens its finished issue (`done` or `in_review`) for a new round. The latest Trello comment is
  copied as the reason. A list routing rule (for example `Deploy → DevOps agent`) hands the new round to that agent.
  These lists never create tasks and leave active tasks alone.
- Every imported card gets the Trello card as the issue external link (opens in a new tab).
- Moves to any other list are reported on the issue and change nothing.
- Card ↔ issue links are kept in plugin state (entity `trello-card-link`, link key: board + card id).
- Copies the card into the issue: description (Markdown), labels, members, due date, attachments as links, and
  recent comments. External content is marked as untrusted input.
- Imports new card comments once, with provenance. Echoes of its own comments are dropped.
- Write-back (`syncMode: bidirectional`, the default): moves the card to the list mapped to the Paperclip status,
  posts progress and result comments, and attaches a backlink to the Paperclip issue. The connector's own moves are
  recorded on the link, so they never reopen anything.
- Archived, deleted, or moved-away cards are reported once on the issue; the issue is not changed.
- A sync run that fails for any company fails the job run (after every company was tried), so the run history shows it.

## Install

```bash
pnpm --filter @paperclipai/plugin-trello build
paperclipai plugin install /absolute/path/to/packages/plugins/plugin-trello
```

`dist/worker.js` is self-contained. For a remote instance, copy `package.json` and `dist/` to a folder the server
can read and install that path.

## Configure

1. In Trello, get an API key from the Power-Up admin page and generate a token for it with read and write access
   (the token belongs to the Trello member the connector acts as; that member must be on the board).
2. In Paperclip, store both as company secrets.
3. Open the plugin settings for the company (`/settings/plugins/paperclip.trello`) and select those secrets.
   The key and token are never typed into the configuration; plain text values are rejected.

```json
{
  "enabled": true,
  "apiKey": { "type": "secret_ref", "secretId": "<secret id of the Trello API key>" },
  "apiToken": { "type": "secret_ref", "secretId": "<secret id of the Trello token>" },
  "board": "https://trello.com/b/<shortLink>/<name>",
  "openStatuses": ["Ready"],
  "reopenStatuses": ["Deploy"],
  "projectId": "<Paperclip project id>",
  "goalId": null,
  "paperclipBaseUrl": "https://paperclip.example.com/ABC",
  "syncMode": "bidirectional",
  "reopenPolicy": "reopen",
  "routing": {
    "deliveryAgent": "Developer",
    "reviewerAgent": null,
    "triageAgentId": "<agent id>",
    "rules": [{ "kind": "list", "match": "Deploy", "agentId": "<DevOps agent id>" }]
  },
  "writeBack": {
    "moveCards": true,
    "postBacklink": true,
    "postProgressComments": true,
    "postResultComment": true,
    "lists": [
      { "paperclipStatus": "in_progress", "list": "Doing" },
      { "paperclipStatus": "in_review", "list": "Review" },
      { "paperclipStatus": "done", "list": "Done" }
    ]
  }
}
```

| Field | Notes |
| --- | --- |
| `board` | Board URL, short link, or board ID |
| `openStatuses`, `reopenStatuses` | List names (any case) or list IDs |
| `routing.rules[].kind` | `label` (label name), `list` (list name or ID), `member` (Trello username or member ID). A `pc:agent/<name>` label also routes |
| `routing.deliveryAgent` | Receives cards no rule routes; empty: legacy `routing.defaultAgentId`, else the agent named `Developer` |
| `routing.triageAgentId` | Required; last resort when no other agent resolves |
| `writeBack.lists` | Paperclip status → Trello list (name or ID) |
| `syncMode` | `bidirectional` (default) or `import_only` (never writes to Trello) |
| `reopenPolicy` | `reopen` (default) or `follow_up` (new issue, link retargeted) |
| `importBody` | `pointer` (default): the issue body only says "read the whole card, comments included, and execute it within your scope". `full`: the legacy copy of the description and of up to `maxImportedComments` comments |
| `reopenOnExternalComment` | `true` by default: a new comment on the card reopens an issue that is `in_review` or `done` (to `todo`) and wakes the assignee |
| `maxImportedComments`, `wakeOnExternalComment`, `wakeDebounceSeconds`, `reconcileBatchSize`, `pollOverlapMinutes` | Tuning |

Suggested board: `Backlog`, `Ready`, `Doing`, `Review`, `Deploy`, `Done`.

### Pointer body and comments

With `importBody: pointer` the card stays the source of truth. The Paperclip issue only points at it:

> Leia a task #123 inteira no Trello (https://trello.com/c/<shortLink>/123), **incluindo todos os comentários**, e execute conforme o seu escopo.

Prerequisite: every agent that receives these issues needs a Trello reading tool (a Trello MCP connector or API access) and reads the card at the start of each run.

- A reopen (a list of `reopenStatuses`, an open list for finished work, or a new comment while the issue is `in_review` or `done`) posts only
  "A task #123 foi **rejeitada**. Leia os motivos em <link of the comment, else of the card> e dê atenção a todos os comentários da task antes de executar conforme o seu escopo.", moves the issue to `todo`, and wakes the assignee.
- A new comment on open work posts a pointer to it and wakes the assignee (`wakeOnExternalComment`).
- Comments never get copied. The connector's own comments (they carry a sync marker) are ignored.
- Upgrading from the full body: an issue whose description nobody edited in Paperclip gets the pointer at its next sync;
  an edited description is kept.

## Polling and rate limits

The `trello-sync` job polls every 5 minutes: board lists, open cards, and board comments since the last poll
(3 requests), plus one request per new import and per linked card that left the board. Trello allows 100 requests
per 10 seconds per token; the client keeps every token under 90 per 10 seconds, shared by all companies that use
it, and waits out `429` answers (`Retry-After`) before giving up. Credentials go in the `Authorization` header,
never in the URL. Webhooks are not used.

Actions: `sync-now` (`full: true` rereads all board comments), `pause-link`, `resume-link`, `unlink` (by `cardId`).
Data: `health`, `links`, `issue-link`.

`health.routingTargetWarnings` lists configured routing targets (rules, delivery, default, triage and reviewer
agents) that cannot take work because the agent is missing, paused, terminated or pending approval. Each poll
also adds them to `health.warnings` as `routing: …`. When a card has no usable target, the `config_invalid`
error names every target it tried and why it was skipped.

## Development

```bash
pnpm test
pnpm typecheck
pnpm build
```

Tests use an in-memory Trello fake and the SDK test harness. They never call Trello.
