# Host Command Guard — local agent sessions

**Audience:** Operators of a Paperclip instance and developers changing the
`claude-local` adapter.  
**Origin:** [ControleOnline/paperclip#228](https://github.com/ControleOnline/paperclip/issues/228)
(published in production, `agent:devops:production`, `agent:design-ux:accepted`).  
**Implementation:** [PR #301](https://github.com/ControleOnline/paperclip/pull/301),
merge `faac1afcfb` on `controleonline`; installed on the orchestrator host on
2026-12-23.  
**Baseline rule:** the ecosystem forbids dependency installs, builds,
typecheck, lint and test suites on the orchestrator host — validation runs in
CI. The guard is the control-plane enforcement of that rule for local Claude
sessions.

## Overview

Local agent runs share the orchestrator host, which is small and shared. A
single `tsc` or `pnpm typecheck` from one session can exhaust its memory
(swap) and stall every other agent. A text rule in the agent instructions was
not enough, so the `claude-local` adapter attaches a pre-tool shell guard that
refuses those commands before they run and points the agent to CI.

The guard is **not** a security boundary. It protects host availability
against accidental heavy commands; the code documents the ways around it.
Treat it as a capacity guardrail, not as sandboxing.

## What is refused

Any Bash tool command in a local Claude run whose command word sits at a
command boundary (start of line, or after `;`, `&`, `|`, `(`, backtick or a
newline), optionally preceded by `VAR=value` assignments and wrappers such as
`sudo`, `env`, `timeout 600`, `npx`, `bunx`, `xargs`, `exec`, `time`, `nice`,
`nohup` or `command`, and an optional path (`./node_modules/.bin/vitest`,
`vendor/bin/phpunit`):

| Category | Examples |
| --- | --- |
| Dependency installs | `npm install`, `npm ci`, `pnpm i`, `yarn`, `yarn install`, `composer install` |
| Package scripts | `pnpm build`, `pnpm --filter <pkg> test`, `npm run build:prod`, `pnpm run lint` |
| Build tooling | `turbo run build`, `turbo typecheck` |
| Direct tools | `tsc`, `vue-tsc`, `vitest`, `jest`, `phpunit`, `eslint` (incl. `npx tsc --noEmit`) |

A refusal prints one fixed message to stderr and exits with code **126**:

> `[paperclip] Command refused on the orchestrator host: dependency installs, builds, typecheck, lint and test suites run in CI. Push the branch and read the CI result instead.`

Commands that merely mention those words pass, for example
`git commit -m "fix build"`, `cat build.log`, `ls dist/build`,
`grep -rn tsc src`, `pnpm add lodash`, `pnpm --version`,
`composer require vendor/pkg` and `gh run view <id>`.

## Flow

```mermaid
flowchart TD
  A[Local claude-local run<br/>CLI lane or ACP lane] --> B{Instance setting<br/>hostCommandGuard}
  B -->|off, explicitly| C[Run without guard]
  B -->|on, absent, or unreadable| D[Server sets<br/>PAPERCLIP_HOST_COMMAND_GUARD=on]
  D --> E[Adapter installs guard script<br/>and sets CLAUDE_CODE_SHELL_PREFIX]
  E --> F{Bash command matches<br/>blocked pattern?}
  F -->|Yes| G[Refuse: exit 126<br/>message points to CI]
  F -->|No| H[Chain to previous prefix<br/>or exec shell -c]
  I[Remote / sandbox target] --> C
```

Summary: every local Claude Bash call passes through the guard script first;
blocked commands are refused with exit 126, everything else runs normally.

## How it is wired

1. **Instance setting (server-side, fail closed).** `hostCommandGuard` lives in
   the instance general settings (`packages/shared/src/types/instance.ts`).
   Absent or `true` means on. On every local run, the heartbeat
   (`server/src/services/heartbeat.ts`) reads the setting and writes
   `PAPERCLIP_HOST_COMMAND_GUARD=on|off` into the run env, **overwriting** any
   value from agent config — an agent cannot turn the guard off by itself. If
   the settings read fails, the guard stays on.
2. **Adapter check.** `isHostCommandGuardEnabled` treats anything other than
   an explicit `0` / `false` / `off` / `no` (trimmed, case-insensitive) as on.
3. **Application points.** `prepareLocalHostCommandGuard` is called from the
   CLI lane (`execute.ts`, when the execution target is not remote) and from
   the ACP lane (`acp.ts`, when the target kind is not `remote`). Remote and
   sandbox targets keep their own isolation and are not guarded. Other local
   adapters do not consume `CLAUDE_CODE_SHELL_PREFIX` and are outside this
   mechanism.
4. **Guard script.** The adapter installs a POSIX shell script and points
   `CLAUDE_CODE_SHELL_PREFIX` at it, so Claude Code runs
   `<prefix> "<full command string>"` for every Bash tool call in both lanes.
   The script matches the command with `grep -E` against
   `HOST_COMMAND_GUARD_PATTERN` — a pattern that is valid both as POSIX ERE
   and as a JavaScript `RegExp`, so the unit tests exercise the same rule the
   script enforces. On a match it prints the refusal message and exits 126;
   otherwise it chains to a previously configured shell prefix
   (`PAPERCLIP_HOST_GUARD_NEXT_PREFIX`) or execs the selected shell.
5. **Installation.** The script lives under
   `<instance>/runtime/claude-host-guard/host-command-guard-<hash>.sh`
   (SHA-256 of the content, first 16 hex chars), directory and file mode
   `0700`, written atomically (temp file + rename) and idempotently. A changed
   script gets a new name, so a running session never sees a half-written
   file. If installation fails, the run continues without the guard and logs a
   warning — availability of the run wins over enforcement.

When the guard is installed, the run log gets one line:
`[paperclip] Host command guard active: build, typecheck, lint, test and install commands are refused; validation runs in CI.`

## Configuration

| Where | What |
| --- | --- |
| Board UI: **Instance › General** | Toggle "Block builds and tests in local agent sessions" (`hostCommandGuard`). On by default; turn off only on hosts sized for builds. Can be hidden with `hiddenSettings` key `instance.general.hostCommandGuard`. |
| Instance settings API (`hostCommandGuard?: boolean`) | Same setting, managed by board/instance admins through the general-settings endpoint. |
| Run env `PAPERCLIP_HOST_COMMAND_GUARD` | Reserved key set by the server from the setting on every local run; agent-supplied values are overwritten. |

Expected side effect: because the env enters the ACP session fingerprint,
warm ACP sessions restart once when the guard state changes.

## Known limits

Documented in `host-command-guard.ts` and accepted for this guard's purpose:

- Commands nested in a quoted string (`bash -c "pnpm build"`), reached via
  other runners (`make test`, `node node_modules/.bin/tsc`, aliases, scripts),
  or separated by tabs or backslash-newline are **not** detected.
- A boundary character inside quotes still counts, so
  `git commit -m "a; pnpm build"` is refused (false positive).
- Harmless invocations such as `tsc --version` are refused too.
- `pnpm add` / `yarn add` are allowed on purpose (they are not full installs);
  bare `yarn` installs and is refused.
- If `grep` is missing on the host, the guard lets the command through.

## Operations

- **Confirm it is active:** look for the "Host command guard active" line in
  the run log, or check `PAPERCLIP_HOST_COMMAND_GUARD=on` in the run env.
- **A command was refused:** exit code 126 with the fixed message above; push
  the branch and read the CI result instead of retrying locally.
- **Turn it off:** Instance › General toggle, only on hosts sized for builds.
  Remote and sandbox runs are unaffected either way.
- **Rollback of the feature itself:** revert PR #301 (merge `faac1afcfb`); the
  prior payload is the previous orchestrator install.

## Tests

`packages/adapters/claude-local/src/server/host-command-guard.test.ts` covers
the blocked/allowed command lists, the enabled parsing (on unless explicitly
off), prefix chaining (including clearing a stale chain value), the installed
script refusing with exit 126 and running allowed commands, idempotent
installation under a content-hash name with mode `0700`, and the disabled
path installing nothing.

## Related

- [Human Ownership in Working](Human-Ownership-Working-Plugin.md) — sibling
  guardrail: the orchestrator must not capture human-owned `Working` tasks.
- Issue [#228](https://github.com/ControleOnline/paperclip/issues/228) and
  [PR #301](https://github.com/ControleOnline/paperclip/pull/301).
- Source: `packages/adapters/claude-local/src/server/host-command-guard.ts`
  (called from `execute.ts` and `acp.ts`), `server/src/services/heartbeat.ts`,
  `ui/src/pages/InstanceGeneralSettings.tsx`.
