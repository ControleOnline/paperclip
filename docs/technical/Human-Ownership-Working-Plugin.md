# Human Ownership in Working — plugin-github-issues

**Audience:** Developers and operators of the Paperclip GitHub Issues plugin.  
**Origin:** [ControleOnline/paperclip#190](https://github.com/ControleOnline/paperclip/issues/190) (published, dual-gated, design-ux accepted).  
**Related PRs:** [#194](https://github.com/ControleOnline/paperclip/pull/194), [#240](https://github.com/ControleOnline/paperclip/pull/240), [#265](https://github.com/ControleOnline/paperclip/pull/265).

## Overview

The `plugin-github-issues` connector enforces a hard rule: a GitHub issue that is in a human-work status (by default `Working`) **and** has a human assignee belongs to that person. The orchestrator must not import, assign, wake, or continue working on it until the person explicitly hands it back.

This prevents the Paperclip from capturing tasks that humans are already executing.

## Key rules

| Condition | Behavior |
| --- | --- |
| Status in `humanWorkStatuses` (default: Working) + human assignee | Do **not** import / do **not** wake. If already linked and the orchestrator was working, release to backlog with one audit comment. |
| Orchestrator itself moves the issue to Working (`#171`) | Recorded as `agentHandOn` (column + humans seen **before** the move). Not treated as human capture. |
| Person assigned **after** the hand-on | Treated as human ownership → release. |
| Explicit reassignment to an agent login inside Working, or move out of human columns | Recorded handback; task returns to `todo` and is woken (if it was parked in backlog). |
| Comment / label / reopen while human owns it | Does **not** wake or reopen. |

`agentLogins` (production: `"luizkim"`) identifies the service-account login used by agents so it is never counted as a human.

## Flow

```mermaid
flowchart TD
  A[Inbound sync / webhook] --> B{Column in humanWorkStatuses?}
  B -->|No| C[Normal routing / import]
  B -->|Yes| D{Human assignee present?}
  D -->|No| C
  D -->|Yes| E{Own hand-on snapshot matches?}
  E -->|Yes, human already known| F[Keep running — own hand-on]
  E -->|No, new human or foreign Working| G[Release to backlog + audit comment]
  G --> H[Wait for explicit handback]
  H --> I[Post audit note + move to todo + wake]
```

Summary: Working + human is never captured; only an explicit, audited handback resumes the orchestrator.

## Implementation notes

- Logic lives in `packages/plugins/plugin-github-issues/src/human-ownership.ts`.
- Link fields (optional, backward-compatible):
  - `agentHandOn: { column, humans[] }`
  - `humanRelease: { login, at, column, previousStatus }`
  - `seenHumans: string[]` (snapshot used by the hand-on)
- `recordSeenHumans` runs on every inbound pass.
- `stampHandOn` is called by the outbound when the orchestrator moves the column.
- `linkedHumanOwner` decides whether a linked task is currently owned by a human.
- `releaseToHuman` / `resumeFromHuman` perform the state change and comments.

Regression tests in `tests/human-working.spec.ts` cover:
- Working + human not imported (including webhook race)
- Comment / label / reopen do not wake
- Finished task not reopened while human holds it
- Explicit transfer resumes with one audit note
- Multiple assignees (any human keeps ownership)
- Own hand-on is preserved; later human still takes the task
- Snapshot of humans at hand-on time (QA fix)

## Configuration

```ts
humanWorkStatuses: ["working"]   // default
agentLogins: ["luizkim"]          // production service account
admission: { exclusiveAgent: "SysAdmin", maxOpenPerAgent: 2, priority: ["agent:sysadmin", "critical", "p0", "governanca"] }
```

Flow labels are English only ([#454](https://github.com/ControleOnline/paperclip/issues/454)): e.g. `agent:design-ux:not-applicable`, `critical`, `server-down`, `incident`, `current-block`. A Portuguese flow label (e.g. `agent:design-ux:design-nao-aplicavel`, `critico`, `servidor-fora`) is a deviation: the plugin reads it as the English label (no gate is lost) and replaces it on the GitHub issue once (map in `src/english-labels.ts`).

## Related

- [Agent Runtime Guide](../agents-runtime.md)
- Issue [#190](https://github.com/ControleOnline/paperclip/issues/190)
- Plugin source: `packages/plugins/plugin-github-issues/`
