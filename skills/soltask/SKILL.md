---
name: soltask
description: Use when authenticating, inspecting, triaging, creating, acting on, or streaming task board items, backlog drafts, metadata, templates, agents, local config, session diagnostics, CLI self-updates, or bundled skill synchronization with soltask.
---

# soltask

Zero-dependency Node.js (`>=22`) CLI for task board management, workflow automation, and realtime SSE monitoring.

## Core Operating Rules

1. **Branch on exit code (`0`–`5`) first; prefer `--json` (`--jsonl` for `watch`).** Data/JSON -> `stdout`; warnings, diagnostics, update notices -> `stderr`. Standard JSON errors emit `{ ok: false, error, message, exit_code, retryable, retry_after? }` (`doctor`, `self-update`, `skill sync`, and `--dry-run` preflight return command-specific `ok: false` envelopes).
2. **Mutations are non-interactive (no `y/n` prompts).** Preview with `--dry-run`. Pass `nsec` via `--nsec-stdin`, `--nsec-file PATH` (`0600`), or `SOLTASK_NSEC` (avoid argv `--nsec`). `config.json` (`0600` in `0700` dir, `<config>.lock`) never stores `nsec`; never print/commit it.
3. **Inspect before mutating.** Run `doctor --wait-live --json`, `whoami --json`, `inbox --json`, `communities --channels --json`, or `templates [ID] [--check] --json` to verify sync, roles, channels, and entries.
4. **Precedence, scope & transport:**
   - `--server` > `SOLTASK_SERVER` > saved; `--config` > `SOLTASK_CONFIG` > `$XDG_CONFIG_HOME/soltask/config.json` (`~/.config/soltask/config.json`; Windows: `%APPDATA%\soltask\config.json`); `-c/--community` > `SOLTASK_COMMUNITY` > saved.
   - Saved creds bind to `[scheme, host, port, basePath]`; rotated `Set-Cookie` saves atomically (`cookie_issued_at`). `config set/unset server` clears incompatible session/`community`. Env creds are not origin-bound.
   - Redirects (`redirect_refused`), `Origin`/`Sec-Fetch-*`, and config/dir symlinks are refused; non-loopback `http://` warns on `stderr`.
5. **Addressing, inputs & guards:**
   - `<REF>`: key (`TM-1`), 64-hex root, `>=8`-hex prefix, or `<community>:<ref>`. `<community>:<64-hex>` (or `-c` + 64-hex) calls `GET /api/tasks/:community/:root` directly (no scan; reaches archived closed tasks).
   - Leading-dash draft IDs parse safely; `--title` is single-line (`<=200`c); messages cap at `65,536` UTF-8 bytes; `--<x>*` below means mutually exclusive `--<x>|--<x>-file|--<x>-stdin`.
   - `--kind`: `brainstorm`, `canon`, `hackathons`, `implementation`, `bug`, `ask`, plus aliases `agent` (`#general`/`agent-lead`) and `plan` (`#plan`/`plan-agent`) sent as `ask`. `hackathons` needs one drafter (`@BA Agent` or `@Tech Agent`).
   - On `reason=decide`, non-`discovery` tasks without wildcard `forWho` (`remediation`/`incident`) route to `resolve`.
6. **Global options work anywhere:** `--server URL`, `--config PATH`, `-c/--community ID`, `--json`, `--dry-run`, `--wait-live`, `-V/--version`, `-h/--help` (`soltask help [cmd]`). Run `soltask <cmd> --help` for full options.
7. **Auto-updates & `self-update`:** Writable global installs (`npm`/`pnpm`/`yarn`/`bun`/`volta`) check every `60m` (15m/24h backoff), upgrade stable releases with `--ignore-scripts`, and re-exec once (`SOLTASK_SELF_UPDATE_REEXEC=1`). State: `<config-dir>/updates/soltask.json`. Registry: `SOLTASK_NPM_REGISTRY` > `npm_config_registry` > `$HOME/.npmrc` > `https://registry.npmjs.org` (HTTPS outside loopback). Skips on `CI`, `NO_UPDATE_NOTIFIER`, tests, `--help`/`--version`/`--dry-run`, `help`/`self-update`/`skill sync`, `local`/`npx`/`dlx`, or `SOLTASK_AUTO_UPDATE=off`.
8. **Skill auto-sync & `skill sync`:** Bundled `skills/soltask/SKILL.md` auto-syncs across 4 layers: global `postinstall`, `self-update` post-upgrade hook (reads new package), cached `O(1)` pre-command sync (`<config-dir>/updates/skill-sync.json`), and manual `skill sync [--dir PATH]...`. Syncs only existing global agent dirs (0 unsolicited dirs), preserves symlinks (`skipped-symlink`), keeps `stdout` pure, skips local/`npx`/`CI`/tests/`sudo`/`--dry-run` or `SOLTASK_SKILL_SYNC=off`. Explicit `--dir` skips auto-detection and leaves `skill-sync.json` untouched.

## Command Quick Reference

| Command | Key Flags / Notes |
| --- | --- |
| `auth` (`auth login`, `auth logout`, `auth whoami`, `auth doctor`) | Grouped auth/diagnostics; top-level aliases below |
| `login` / `logout` | `--nsec-stdin\|--nsec-file\|--nsec`, `-c`; `logout --local` |
| `whoami` / `doctor` | Profile/roles; Node, perms, auth, protocol, sync (`--wait-live`) |
| `config show`, `config set`, `config unset` | Non-secret defaults; `set/unset <community\|server>` |
| `help [cmd]` / `self-update` | Help; `self-update [--check]` inspects/upgrades global install |
| `skill` (`skill sync`) | `skill sync [--dir PATH]...` syncs bundled `SKILL.md` (`--dry-run`, `--json`, `--config`) |
| `communities` / `overview` | Sync + `--channels` (entries, `myRole`); column/draft counts |
| `templates [ID]` | Offline catalog; `--all` (internal), `--check` (live) |
| `list` | `--col` (`backlog..canceled,open`), `--channel`, `--template`, `--reason`, `--priority`, `--risk`, `--requester ME\|HEX`, `--label(s)`, `--q`, `--mine`, `--for-me`, `--compact`, `--limit N`, `--sort last\|since\|priority\|key` |
| `inbox` | `needs` (`for_me`/`waiting_on_others`) + `next_command`; `--for-me`, `--compact`, `--limit N` |
| `show <REF>` | Metadata + thread; `--tail N`, `--full`, `--raw` |
| `agents` / `activity` | `--status down\|working\|idle\|away\|key`, `--channel`, `--kind`, `--q`; `--limit` (`1-200`, def `30`), `--type all\|cards\|people\|failures`, `--task REF` |
| `watch [REF]` | `--until` (col/reason/`for-me`/`stage:<id>`), `--col`, `--timeout SEC`, `--jsonl`, `--include-typing` |
| `draft list`, `draft show <ID>` | `--q`, `--all`; all `draft <subcmd> <ID>` (`show\|update\|delete\|send\|retry`) accept 16c ID or `>=6`c prefix |
| `draft create`, `draft update <ID>`, `draft delete <ID>` | `--title`, `--body*`, `--id` (`create`), `--replace` (`update`) |
| `draft send <ID>`, `draft retry <ID>` | `send`: `--kind`, `--channel`, `--entry`, `--priority`, `--label(s)`, `--force`; `retry`: `--priority`, `--label(s)` |
| `meta <REF>` | `--priority`, `--labels CSV\|--clear-labels\|--add-label\|--remove-label` (<=10, <=40c) |
| `create` | `--title`, `--body*`, `--kind`, `--channel`, `--entry`, `--priority`, `--label(s)`, `--draft-id`, `--force` |
| `reply <REF>` / `answer <REF>` | `reply`: `--text*`, `--mention` (<=50), `--parent HEX`, `--answer`, `--force`; `answer`: `--text*`, `--to` |
| `approve <REF>` / `reject <REF>` | `--card HEX`, `--force`; `reject`: `--reason*` (`<=2,000`c) |
| `publish <REF>` / `decide <REF> <accepted\|rejected\|done>` | `publish`: `[--change*] [--to]`; `decide`: `--reason*` (`<=65,000`c), `--force` |
| `nudge <REF>` / `retry <REF>` / `unblock <REF>` | `nudge`/`retry`: `[--to] [--force]`; `unblock`: `--text* [--to]` |
| `resolve <REF>` / `cancel <REF>` | `resolve`: `✅` on root or kind-9 `--event HEX`, `--force`; `cancel`: `[--reason*]` |

## Core Workflows

```sh
# 1. Auth & triage
printf '%s\n' "$SOLTASK_NSEC" | soltask login --server https://board.example.com -c team --nsec-stdin --json
soltask doctor --wait-live --json && soltask inbox --for-me --wait-live --json
soltask show TM-1 --tail 10 --json && soltask approve TM-1 --dry-run --json && soltask approve TM-1 --json

# 2. Create (or draft create -> draft send) & watch
soltask create -c team --kind brainstorm --title "Cache design" --body-file ./brief.md --priority high --label backend --json
soltask watch TM-1 --until approve,done --timeout 600 --jsonl
```

## Exit Codes & JSON Contracts

| Exit | Meaning | Causes & Action |
| --- | --- | --- |
| `0` | Success | OK, `--dry-run` ready, `--help`/`--version`, plain `watch --timeout`. Parse `stdout`. |
| `1` | Runtime | Network/timeout, `404`/`5xx`, `redirect_refused`, config I/O, `doctor`/`self-update`/`skill sync` fail. Check `retryable`. |
| `2` | Validation | Bad flags, `400`/`422`, ambiguous ref, `preflight_failed` (`blockers[]`). |
| `3` | Auth/scope | `401`/`403`, missing server, origin/base-path mismatch. Run `doctor`/`config show`; re-login. |
| `4` | Conflict | `409`/`428`, card/approver/reason guards, `quota_locked` (`until`/`retry_after`), `task_already_closed`, `machine_not_mentionable`, `draft_pending_delivery`. |
| `5` | Watch stop | `watch --until` timeout (`watch_timeout`), `SIGINT`/`SIGTERM` (`interrupted`), or `task_canceled`. |

- Most read commands omit `ok` (`whoami`, `list`, `inbox`, `show`, `config show`, `draft list/show`, `meta` read); branch on exit code first.
- `watch --jsonl` emits `event: task|status|typing|stopped|timeout` (`stopped`/`timeout` add `ok: false`, `error`, `message`, `exit_code`).

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `SOLTASK_SERVER` / `SOLTASK_CONFIG` / `SOLTASK_COMMUNITY` | Default server URL, config path, community ID |
| `SOLTASK_COOKIE` / `SOLTASK_UNLOCK_KEY` / `SOLTASK_TOKEN` | Env session (`name=value` + `X-Task-Board-Key`, or Bearer) |
| `SOLTASK_NSEC` / `SOLTASK_SSE_IDLE_MS` / `SOLTASK_DEBUG` | Login `nsec`; SSE idle ms (`60000`); stderr stacks |
| `SOLTASK_AUTO_UPDATE` / `SOLTASK_UPDATE_INTERVAL_MINUTES` | Policy (`on`\|`notify`\|`off`); interval min (`60`, `0` always) |
| `SOLTASK_NPM_REGISTRY` / `SOLTASK_UPDATE_DEBUG` / `SOLTASK_SELF_UPDATE_REEXEC` | Registry URL; `[self-update]` debug; `1` re-exec guard |
| `SOLTASK_SKILL_SYNC` / `SOLTASK_SKILL_SYNC_DEBUG` | Auto skill sync (`on`\|`off`); `[skill-sync]` stderr debug |

## Subtle Traps

- **Partial metadata (`create`/`draft send`/`draft retry`):** On `meta_update_failed` (`created: true`, `key`, `root`) or exit `0` with `key: null` (`meta_applied: false`), the task exists — never re-run; run `soltask meta <KEY|<community>:<root>> ...`.
- **Env creds + `logout`:** Env creds or mismatched scope keep saved config (`config_cleared: false`).
- **Machine agents:** `unblock` rejects `kind=machine` (`machine_not_mentionable`, exit `4`); use `resolve` (`remediation`/`incident`), `reply`, or `--to <LLM_AGENT>`.
- **Backlog vs drafts:** `list`/`watch --col backlog` exclude drafts; use `draft list`.
- **`--force` on `create`/`draft send`:** Bypasses offline entry only; structural blockers (hackathon drafter, `implementation`) still fail.
- **Manual `self-update`:** Bypasses `SOLTASK_AUTO_UPDATE=off`, `CI`, and cache (still skips `local`/`npx`, notifies if read-only); use `--check`/`--dry-run` to inspect.
- **Manual `skill sync`:** Ignores `CI`, `SOLTASK_SKILL_SYNC=off`, and `skill-sync.json` backoff; pass repeatable `--dir PATH` to sync explicit directories without modifying `skill-sync.json`.
