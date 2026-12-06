# soltask

Zero-dependency Node.js (`>=22`) TypeScript CLI for task board management, workflow automation, and realtime Server-Sent Events (SSE) monitoring.

`soltask` provides 100% parity with the task-board web UI while staying fast, scriptable, and predictable:

- **Zero runtime dependencies** — uses only Node.js `>=22` built-ins (`fetch`, `node:util`, `node:fs`, `node:crypto`, `node:os`, `node:path`, `node:async_hooks`).
- **Direct, non-interactive execution** — mutating commands (`approve`, `reject`, `cancel`, `draft delete`, etc.) run immediately with no `y/n` confirmation prompts, making them safe for shell scripts and CI jobs. Pass `--dry-run` to preview any action without modifying server state.
- **Machine-readable output** — every command supports `--json` (and `watch` supports `--jsonl`), with deterministic exit codes (`0`..`5`) for automated workflows.
- **Hardened session custody** — Nostr secret keys (`nsec`) are never written to disk or printed; only the server-issued session cookie and unlock key (`X-Task-Board-Key`) are stored with strict POSIX permissions (`0600` in a `0700` directory) and origin binding.

---

## Requirements & Installation

- **Node.js `>=22`** (uses native `fetch`, `parseArgs`, and ESM).

### Install from npm

```sh
# Install globally
npm install -g soltask

# Or run on demand without global installation
npx soltask --help
```

### Bundled Agent Skill

The published npm package ships a tool-agnostic CLI skill at [`skills/soltask/SKILL.md`](skills/soltask/SKILL.md) with operating rules, command references, exit codes, and JSON contracts for automated workflows. On global installations, `soltask` automatically synchronizes this bundled skill into already-installed global coding-agent skill directories via `postinstall`, post-upgrade `self-update` hooks, and a fast cached pre-command check — without creating folders for uninstalled tools or overwriting user-managed symlinks. Run `soltask skill sync` at any time to preview (`--dry-run`), re-sync, or install into explicit directories (`--dir PATH`).

### Build from source

```sh
git clone https://github.com/dongitran/soltask.git
cd soltask
npm ci --ignore-scripts
npm run build
node dist/index.js --version
```

---

## Authentication & Security Model

### Signing in

`soltask login` exchanges a Nostr secret key (`nsec`) once against `POST /api/session` and stores only the server-issued session cookie and unlock key (`X-Task-Board-Key`). Prefer `--nsec-stdin` or `--nsec-file` so the key never appears in process argument listings:

```sh
# Recommended: pipe key on stdin and optionally persist a default community (-c)
printf '%s\n' "$SOLTASK_NSEC" | soltask login --server https://board.example.com -c team --nsec-stdin

# Read key from a local file with restricted permissions (0600 recommended on POSIX)
soltask login --server https://board.example.com --nsec-file ./nsec.key

# Pass directly via flag or SOLTASK_NSEC environment variable
soltask login --server https://board.example.com --nsec "<nsec>"
SOLTASK_NSEC="<nsec>" soltask login --server https://board.example.com

# Local development server on loopback
printf '%s\n' "$SOLTASK_NSEC" | soltask login --server http://127.0.0.1:8950 --nsec-stdin
```

### Checking session & sync health

```sh
# Verify active identity, pubkey, and community roles
soltask whoami

# Check Node version, config permissions, server URL, session validity, and community sync
soltask doctor --wait-live

# End session on the server and clear saved local credentials
soltask logout

# Clear only the saved local config without contacting the server
soltask logout --local
```

### Security guarantees

- **Zero `nsec` persistence:** `nsec` is read once during `login`, sent over `POST /api/session`, and never saved to config, printed to stdout/stderr, or echoed in errors. Passing `--nsec VALUE` directly on the command line emits a non-JSON warning on stderr because argv can be visible in shell history and process lists (`ps`).
- **Restricted config storage & cross-process locking (`0600` / `0700`):** Saved sessions are written atomically under an exclusive `<config>.lock` lockfile (`0600`) inside a `0700` directory (`$XDG_CONFIG_HOME/soltask/config.json` or `~/.config/soltask/config.json` on POSIX; `%APPDATA%\soltask\config.json` on Windows). Symlinks on the config file or its immediate parent directory are refused, and `doctor` resolves the config directory target on POSIX to verify ownership and non-group/world-writable permissions.
- **Automatic cookie rotation:** When the server rotates the session cookie via `Set-Cookie`, `soltask` atomically persists the renewed cookie under the config lock with monotonic freshness tracking (`cookie_issued_at`) so concurrent commands cannot clobber a newer cookie.
- **Origin & base-path binding:** Saved session credentials are bound to the exact `[scheme, host, port]` origin and normalized base path that issued them, and are never sent to a different `--server` or `SOLTASK_SERVER` origin or sibling base path. Changing or unsetting `server` via `soltask config set server` / `soltask config unset server` automatically clears saved session credentials and the saved default community.
- **No-redirect policy & bounded reads:** `soltask` uses `redirect: "manual"` and refuses HTTP redirects so credentials cannot leak across origins. Browser `Origin` and `Sec-Fetch-*` headers are never sent, requests enforce timeouts, and response reads are size-capped.
- **Cleartext HTTP warning:** Targeting a non-loopback `http://` server emits a warning to stderr; always prefer HTTPS outside loopback (`127.0.0.1`, `localhost`, `[::1]`).
- **Environment credential overrides:** For CI or ephemeral runs without a config file, supply either `SOLTASK_COOKIE` (`name=value`) together with `SOLTASK_UNLOCK_KEY`, or `SOLTASK_TOKEN` (Bearer mode). Explicit environment credentials are not origin-bound and apply to whichever `--server` or `SOLTASK_SERVER` the command targets.

```sh
export SOLTASK_SERVER="https://board.example.com"
export SOLTASK_COOKIE="task_board_session=<session-id>"
export SOLTASK_UNLOCK_KEY="<unlock-key>"
soltask overview --json
```

See [SECURITY.md](SECURITY.md) for the complete security policy and vulnerability reporting process.

---

## Global Options & Environment Variables

Global options are accepted either before or after the command name:

```sh
soltask [global options] <command> [command options]
```

| Option | Short | Description |
| --- | --- | --- |
| `--server URL` | | Server base URL (precedence: `--server` > `SOLTASK_SERVER` > saved config). |
| `--config PATH` | | Config file path (precedence: `--config` > `SOLTASK_CONFIG` > platform default). |
| `--community ID` | `-c` | Target community ID (precedence: `--community` > `SOLTASK_COMMUNITY` > saved config). |
| `--json` | | Emit machine-readable JSON (or JSONL for `watch`) on stdout. |
| `--dry-run` | | Preview request payloads and preflight checks without modifying server state. |
| `--wait-live` | | Poll cold/connecting communities until they report `live` before returning status or data. |
| `--version` | `-V` | Print the CLI version and exit (`0`). |
| `--help` | `-h` | Show general or command-specific help and exit (`0`). |

### Environment variables

| Variable | Purpose |
| --- | --- |
| `SOLTASK_SERVER` | Default server base URL (e.g. `https://board.example.com`). |
| `SOLTASK_CONFIG` | Override config file path (defaults to `$XDG_CONFIG_HOME/soltask/config.json` or `~/.config/soltask/config.json`; `%APPDATA%\soltask\config.json` on Windows). |
| `SOLTASK_COMMUNITY` | Default community ID (e.g. `team` or `ops`). |
| `SOLTASK_COOKIE` | Explicit session cookie (`name=value`); must be paired with `SOLTASK_UNLOCK_KEY`. |
| `SOLTASK_UNLOCK_KEY` | Explicit `X-Task-Board-Key` unlock key paired with `SOLTASK_COOKIE`. |
| `SOLTASK_TOKEN` | Optional Bearer token credential override when cookie + unlock env vars are unset. |
| `SOLTASK_NSEC` | Fallback Nostr secret key for `login` when no `--nsec-*` flag is provided. |
| `SOLTASK_SSE_IDLE_MS` | SSE read-idle watchdog timeout in milliseconds (default `60000`; reset on every chunk including keepalives; triggers reconnect and reconciliation on silent stalls). |
| `SOLTASK_DEBUG` | When set to a non-empty value, prints stack traces to stderr on unexpected runtime errors. |
| `SOLTASK_AUTO_UPDATE` | Automatic update policy: `on` (default for writable global installs), `notify` (stderr notice only), or `off` (disable). |
| `SOLTASK_UPDATE_INTERVAL_MINUTES` | Minutes between automatic registry checks (default `60`; `0` checks every run). |
| `SOLTASK_NPM_REGISTRY` | Override npm registry base URL (`https://`, or loopback `http://`; defaults to `npm_config_registry`, user `$HOME/.npmrc`, then `https://registry.npmjs.org`). |
| `SOLTASK_UPDATE_DEBUG` | When truthy, logs `[self-update]` diagnostics to stderr. |
| `SOLTASK_SELF_UPDATE_REEXEC` | Internal re-exec guard set to `1` after an automatic upgrade to prevent update loops. |
| `SOLTASK_SKILL_SYNC` | Automatic skill synchronization policy: `on` (default for global installs) or `off` (disables automatic sync across `postinstall`, upgrades, and pre-command checks; explicit `skill sync` always runs). |
| `SOLTASK_SKILL_SYNC_DEBUG` | When truthy, logs `[skill-sync]` diagnostics to stderr. |

---

## Command Reference

Run `soltask help [command]` or `soltask <command> --help` to inspect options for any command.

### Authentication & Diagnostics

`auth` groups all session and diagnostic subcommands, and each subcommand is also available as a top-level alias (`login`, `logout`, `whoami`, `doctor`).

| Command | Usage | Key Options |
| --- | --- | --- |
| `auth` | `soltask auth <login\|logout\|whoami\|doctor>` | Subcommand group for authentication and diagnostics. |
| `login` (`auth login`) | `soltask login [--nsec-stdin \| --nsec-file PATH \| --nsec VALUE] [-c COMMUNITY]` | `--nsec-stdin`, `--nsec-file PATH` (resolved relative to cwd with descriptor-based POSIX mode check), `--nsec VALUE` (emits a non-JSON argv exposure warning on stderr); `-c` persists a verified default community (stale saved communities are cleared when switching server origins); supports `--dry-run`, `--json`. |
| `logout` (`auth logout`) | `soltask logout [--local]` | `--local` (clear local config without calling `DELETE /api/session`); supports `--dry-run`, `--json`. |
| `whoami` (`auth whoami`) | `soltask whoami` | Shows signed-in name, pubkey, server, and community roles. |
| `doctor` (`auth doctor`) | `soltask doctor [--wait-live]` | Checks Node version, config permissions, server URL, session auth (persisting rotated cookies), protocol version, and community sync health (fails when zero communities are configured). |

```sh
soltask auth login --server https://board.example.com -c team --nsec-stdin < ./nsec.key
soltask auth whoami --json
soltask auth doctor --wait-live
soltask auth logout --local
```

### Local Configuration

Manage non-sensitive defaults stored in your local `config.json` without exposing session secrets (`cookie_value`, `unlock`, or `token` are never printed):

| Subcommand | Usage | Key Notes |
| --- | --- | --- |
| `config` | `soltask config <show\|set\|unset>` | Subcommand group for inspecting and updating local CLI defaults. |
| `config show` | `soltask config show` | Displays `config_path`, `server`, `community`, `pubkey`, `auth_mode`, and `saved_at` in text or `--json` (never prints credentials). |
| `config set` | `soltask config set <community\|server> <VALUE>` | Sets default `community` (warns offline if outside saved login communities without making a network call) or normalized `server` URL (changing origin or base path clears saved session credentials and default `community`); supports `--dry-run` and `--json`. |
| `config unset` | `soltask config unset <community\|server>` | Removes the saved default `community` or `server` URL (unsetting `server` also clears saved session credentials and default `community`); supports `--dry-run` and `--json`. |

```sh
soltask config show
soltask config set community team
soltask config set server https://board.example.com
soltask config unset community
soltask config unset server
```

### Discovery & Inspection

Task references (`<TASK_REF>`) accepted by `show`, `meta`, `watch`, and all workflow action commands support task keys (`TM-1`), full 64-hex root IDs, unique `>=8`-char hex prefixes, and explicit community-scoped references (`<community>:<ref>`, e.g. `team:TM-1` or `team:<64-hex-root>`). Passing a 64-hex root ID with a known community fetches `GET /api/tasks/:community/:root` directly with zero full-board scans, and also reaches archived (>30-day) `done`/`canceled` tasks excluded from `/api/tasks`.

| Command | Usage | Key Options |
| --- | --- | --- |
| `communities` | `soltask communities [--channels]` | `--channels` (include per-channel visibility, `MY ROLE` when present, and startable entry agents; shows `RECONCILED` when `lastReconcileAt` is present). |
| `overview` | `soltask overview` | Shows `BACKLOG`, `QUEUED`, `WORKING`, `NEEDS`, `FOR ME`, `SHIPPING`, `DONE`, `CANCELED`, and `TOTAL` counts per community (and `open` count in `--json`). |
| `templates` | `soltask templates [TEMPLATE_ID] [--all] [--check]` | Offline by default. `--all` includes internal templates (`requirement`, `fixrun`, `discovery`, `remediation`, `incident`) and blurbs/outcomes; valid server-defined template slugs degrade gracefully; `--check` checks availability against server channels and live tasks (scoped to `-c`, `SOLTASK_COMMUNITY`, or saved `community` when set). |
| `list` | `soltask list [options]` | `--col COLS` (repeatable/CSV: `backlog`, `queued`, `working`, `needs`, `shipping`, `done`, `canceled`, `open`; `--col backlog` prints a note pointing to `draft list`), `--channel SELECTOR` (ID or `#slug`), `--template ID` (accepts built-in or server-defined template slugs), `--reason TYPE` (`approve`, `answer`, `publish`, `decide`, `nudge`, `retry`, `unblock`), `--priority LEVEL` (`low`, `normal`, `high`, `urgent`), `--risk LEVEL` (`LOW`, `MEDIUM`, `HIGH`), `--requester ME\|PUBKEY`, `--label` / `--labels` (all specified labels must match), `--q TEXT` (client-side search across title, key, labels, stage label, `#channel`, and participating/active agents), `--mine`, `--for-me`, `--compact`, `--limit N` (reports `returned`/`truncated` in `--json`), `--sort FIELD` (`last` default, `since`, `priority`, `key`). Explicit empty filter values fail with exit `2`. |
| `inbox` | `soltask inbox [--for-me] [--compact] [--limit N]` | Lists `needs` tasks grouped into **For you** and **Waiting on others** (including `WAITING ON` names, `[RISK]` badges, and quota-lock wait times; omits the redundant `COMMUNITY` column in single-community mode), sorted oldest-first with actionable `next_command` suggestions (prefixed with `-c <community>` in multi-community mode). `--for-me` shows only items waiting on you; `--compact` omits the `NEXT` column; `--limit N` preserves pre-limit `total` alongside `returned`, `total_for_me`, `total_waiting`, and `truncated`. |
| `show` | `soltask show <TASK_REF> [--tail N] [--full] [--raw]` | Resolves by key, 64-hex root (including archived tasks), unique `>=8`-char prefix, or `<community>:<ref>`. Displays `Root`, `Opened by` (when `requester` is null), `Budget`, `MRs`/`Pipelines`, `Participants`, `Liveness`, `Items`, `Approvals`, `Waiting on`, `Typing`, `Next`, `[CARD]` markers, and reaction targets/formatting (stripping monitor HTML comments unless `--raw`); `--json` always includes `total_events` and enriches events with `kind`, `is_reaction`, `card_tags` plus top-level `for_me`, `waiting_on`, `approvals_resolved`, and `next_command`. |
| `agents` | `soltask agents [--status S] [--channel C] [--kind K] [--q TEXT]` | Lists agents with live status (`down`, `working`, `idle`, `away`, `key`), channel membership, active tasks, and last checked revision (`never` for unchecked `acp` agents, `-` for non-`acp` keys). |
| `activity` | `soltask activity [--limit N] [--type TYPE] [--task REF]` | Shows recent thread activity merged chronologically across one or all communities (`--limit` default `30`, max `200`, reporting `returned`/`truncated` in `--json`; `--type` one of `all`, `cards`, `people`, `failures` using protocol form classification; `--task` accepts task key, root prefix, or `<community>:<ref>`). |

```sh
soltask communities --channels
soltask overview --wait-live
soltask templates brainstorm --check
soltask list -c team --col open --priority high,urgent --risk HIGH --requester me --sort priority
soltask list --labels backend,security --q "#brainstorm"
soltask inbox --for-me
soltask show team:TM-1 --tail 10 --full
soltask agents -c team --status idle,working --channel brainstorm
soltask activity --limit 20 --type cards --task TM-1
```

### Realtime Streaming

#### `watch`

```sh
soltask watch [TASK_REF] [--until CONDITIONS] [--col COLS] [--timeout SEC] [--jsonl] [--include-typing]
```

Streams realtime SSE updates from `GET /api/stream` with a configurable read-idle watchdog (`SOLTASK_SSE_IDLE_MS`, default 60s), `retry:` directive support, version-reset detection, duplicate-burst suppression, and stability-gated exponential backoff on reconnect.

- `TASK_REF` (optional): Scope stream to one task (by key, root, prefix, or `<community>:<ref>`). When combined with `--until`, `watch` checks the task's current state before opening `/api/stream` and reconciles on every reconnect to eliminate missed transition races. Multi-community board watches include `<community>:<key>` on task lines.
- `--until CONDITIONS` (repeatable/CSV): Exit `0` as soon as a task matches any condition (checked on initial connect/reconnect for both single-task and community-wide watches):
  - Column name or `col:<name>` (`backlog`, `queued`, `working`, `needs`, `shipping`, `done`, `canceled`)
  - Reason type or `reason:<type>` (`approve`, `answer`, `publish`, `decide`, `nudge`, `retry`, `unblock`)
  - `for-me` (task is waiting on you)
  - `stage:<id>` (e.g. `stage:card`, `stage:review`)
- `--col COLS` (repeatable/CSV): Filter displayed task updates by column (including `open`).
- `--timeout SEC`: Stop after `SEC` seconds (up to `2,147,483`s), bounding startup resolution and `--wait-live` as well as streaming. Exits `0` for plain streaming tails (no `--until`), or exits `5` when `--until` did not match before the deadline.
- `--jsonl` (or `--json`): Emit newline-delimited JSON event frames (`status`, `task`, `typing`, `stopped`, `timeout`), including `exit_code` and `message` on stop/timeout frames.
- `--include-typing`: Include typing indicator events (omitted by default), lazily resolving agent names and channel slugs on the first typing event.

If a watched target task moves to `canceled` while waiting on `--until` (and `canceled` is not in `--until`), `watch` prints the update and exits `5`.

```sh
# Wait for a task to need approval or finish, emitting JSONL frames
soltask watch TM-1 --until approve,done --timeout 300 --jsonl

# Tail all open updates in the team community for 60 seconds
soltask watch -c team --col open --timeout 60

# Include typing indicators while debugging a live thread
soltask watch TM-1 --include-typing --timeout 30
```

### Backlog Drafts

Manage local-backlog drafts stored on the server before promoting them into live tasks.

| Subcommand | Usage | Key Options |
| --- | --- | --- |
| `draft list` | `soltask draft list [--q TEXT] [--all]` | `--q TEXT` filters ID, community, or body; `--all` ignores configured default community. |
| `draft show` | `soltask draft show <DRAFT_ID>` | Accepts full 16-char ID or unique `>=6`-char prefix. |
| `draft create` | `soltask draft create [--title TEXT] [--body TEXT \| --body-file PATH \| --body-stdin] [--id ID]` | `--id` sets an explicit 16-char base64url ID; supports `--dry-run`. |
| `draft update` | `soltask draft update <DRAFT_ID> [--title TEXT] [--body TEXT \| --body-file PATH \| --body-stdin] [--replace]` | `--replace` overwrites the entire markdown body verbatim; refuses drafts pending delivery (`exit 4`); supports `--dry-run`. |
| `draft delete` | `soltask draft delete <DRAFT_ID>` | Deletes directly without prompting; refuses drafts pending delivery (`exit 4`); supports `--dry-run`. |
| `draft send` | `soltask draft send <DRAFT_ID> [--kind K] [--channel C] [--entry A] [--priority P] [--labels L] [--label L] [--force]` | Accepts `--kind` values including CLI aliases `agent` (`#general`/`agent-lead`) and `plan` (`#plan`/`plan-agent`, mapped to `ask` on the wire). Runs full task preflight (unified `preflight_failed` code and `--dry-run` envelope), refuses `--kind`/`--channel`/`--entry` overrides on pending-delivery drafts (`exit 4`), creates the task, and safely applies initial priority/labels. `--force` bypasses soft blockers such as an offline entry agent; supports `--dry-run`. |
| `draft retry` | `soltask draft retry <DRAFT_ID> [--priority P] [--labels L] [--label L]` | Retries sending a draft stuck in pending-delivery state (`exit 4` if not pending delivery) and optionally applies priority and labels; supports `--dry-run`. |

```sh
soltask draft create -c team --title "Cache invalidation plan" --body-file ./proposal.md
soltask draft list -c team
soltask draft show draft_0000000001
soltask draft update draft_0000000001 --title "Cache invalidation RFC"
soltask draft send draft_0000000001 --kind brainstorm --priority high --label backend --label rfc
soltask draft retry draft_0000000002 --priority high --label retry
soltask draft delete draft_0000000003
```

### Task Metadata

#### `meta`

```sh
soltask meta <TASK_REF> [--priority P] [--labels L | --clear-labels | --add-label L | --remove-label L]
```

Reads a task's priority and labels when called with no update flags, or updates them via `PUT /api/tasks/:community/:root/meta`:

- `--priority P`: One of `low`, `normal`, `high`, `urgent`.
- `--labels L` (repeatable/CSV): Replace all labels (up to 10 labels, max 40 chars each).
- `--clear-labels`: Remove all labels.
- `--add-label L` (repeatable/CSV): Append labels to the existing list (cannot combine with `--labels` or `--clear-labels`).
- `--remove-label L` (repeatable/CSV): Remove matching labels from the existing list (cannot combine with `--labels` or `--clear-labels`).

```sh
# Inspect current metadata
soltask meta TM-1

# Set priority and add/remove labels incrementally
soltask meta TM-1 --priority urgent --add-label release --remove-label wip

# Replace all labels or clear them
soltask meta TM-1 --labels backend,security
soltask meta TM-1 --clear-labels
```

### Task Creation & Workflow Actions

All action commands support `--dry-run` and `--json`. Commands that accept body, text, or reason content support mutually exclusive inline (`--body` / `--text` / `--reason`), file (`*-file PATH`), and stdin (`*-stdin`) sources.

| Command | Usage | Key Options & Notes |
| --- | --- | --- |
| `create` | `soltask create [--title TEXT] [--body TEXT \| --body-file PATH \| --body-stdin] [--kind K] [--channel C] [--entry A] [--priority P] [--labels L] [--label L] [--draft-id ID] [--force]` | `--kind`: `brainstorm`, `canon`, `hackathons`, `implementation`, `bug`, `ask`, plus CLI aliases `agent` (`#general`/`agent-lead`) and `plan` (`#plan`/`plan-agent`) mapped to `ask` on the wire. Runs preflight checks (single-line title, 65,536-byte UTF-8 message limit, channel/entry resolution, hackathon drafter mention `@BA Agent` or `@Tech Agent`, offline agent guard) before creating the task, optionally applying priority/labels (emitting structured `meta_update_failed` recovery info on partial failure) and deleting `--draft-id`. |
| `reply` | `soltask reply <TASK_REF> (--text TEXT \| --text-file PATH \| --text-stdin) [--mention AGENT]... [--parent EVENT_ID] [--answer] [--force]` | Posts a message to a task thread (validated against the 65,536-byte UTF-8 limit; `--dry-run` prints composed `Text:` and `Mentions:`). `--mention` accepts agent IDs, display names, or 64-hex pubkeys (repeatable/CSV, max 50); `--parent` verifies the 64-hex parent event belongs to the thread; `--answer` requires an open `answer` reason (`wrong_task_reason`) unless `--force` is passed. |
| `answer` | `soltask answer <TASK_REF> (--text TEXT \| --text-file PATH \| --text-stdin) [--to AGENT]` | Answers an agent question (`reason=answer`), mentioning the asking agent (`--dry-run` prints composed `Text:` and `Mentions:`). Pass `--to AGENT` to override when no open `answer` reason exists (otherwise exits `4`). |
| `approve` | `soltask approve <TASK_REF> [--card EVENT_ID] [--force]` | Approves the task's open approval card immediately (no prompt) and reports risk level and post-approval counts. Guards against missing/closed cards, duplicate approvals, and non-eligible approvers (`no_open_card`, `card_not_open`, `already_approved`, `not_for_me`, exit `4`) unless `--force` is passed. |
| `reject` | `soltask reject <TASK_REF> (--reason TEXT \| --reason-file PATH \| --reason-stdin) [--card EVENT_ID] [--force]` | Rejects an open approval card immediately with a required reason (max 2,000 chars); permits prior approvers on HIGH-risk cards to reject, and guards against missing/closed cards or non-eligible approvers unless `--force` is passed. |
| `publish` | `soltask publish <TASK_REF> [--change TEXT \| --change-file PATH \| --change-stdin] [--to AGENT]` | Sends `@Agent publish` at the publish stage, or requests a revision with `--change`, `--change-file`, or `--change-stdin`. Pass `--to AGENT` to override when no open `publish` reason exists. |
| `decide` | `soltask decide <TASK_REF> <accepted\|rejected\|done> (--reason TEXT \| --reason-file PATH \| --reason-stdin) [--force]` | Records a discovery/proposal decision (`accepted`, `rejected`, or `done`) with a required reason (max 65,000 chars / 65,536 UTF-8 bytes). Exits `4` (`task_already_closed`) on `done`/`canceled` tasks unless `--force` is passed. |
| `nudge` | `soltask nudge <TASK_REF> [--to AGENT] [--force]` | Nudges a stalled thread to continue (preserving quota-bypass wording when the open `nudge` reason includes `blocked`/`until`). Pass `--to AGENT` or `--force` for open threads; nudging a `done`/`canceled` task requires both `--to AGENT` and `--force` (`task_already_closed`). |
| `retry` | `soltask retry <TASK_REF> [--to AGENT] [--force]` | Asks an agent to retry its last turn. Refuses with exit `4` (`quota_locked`, including `until` and `retry_after` in JSON) if the task is within an active quota lock window unless `--force` is passed. |
| `unblock` | `soltask unblock <TASK_REF> (--text TEXT \| --text-file PATH \| --text-stdin) [--to AGENT]` | Posts an unblock update mentioning the blocked agent (`reason=unblock`, or `--to AGENT`). Refuses `@mention`ing machine agents (`machine_not_mentionable`, exit `4`) unless an explicit `--to <AGENT>` is provided. |
| `resolve` | `soltask resolve <TASK_REF> [--event EVENT_ID] [--force]` | Marks a task thread root (or an explicit kind-9 `--event`) as resolved (`✅` reaction), matching `remediation`, `incident`, and `ask` workflows. Exits `4` (`task_already_closed` / `no_resolve_target`) if the task is already `done` or `canceled` unless `--force` is passed. |
| `cancel` | `soltask cancel <TASK_REF> [--reason TEXT \| --reason-file PATH \| --reason-stdin]` | Cancels an open task immediately (no prompt) with an optional reason. Exits `4` (`task_already_closed`) if already `done` or `canceled`; `--dry-run` pre-checks requester, community owner, and channel admin eligibility when available. |

```sh
# Create a brainstorm task directly
soltask create -c team --kind brainstorm --title "Explore caching strategy" --body "Compare TTL vs event-driven invalidation." --priority high --label backend

# Preview before creating
soltask create -c team --kind hackathons --title "Ship retry queue" --body "Draft with @Tech Agent." --dry-run

# Thread and gate actions
soltask reply TM-1 --text "Added benchmark numbers." --mention brainstorm-lead
soltask answer TM-1 --text "Use option B for regional failover."
soltask approve TM-1
soltask reject TM-1 --reason "Missing rollback plan in the diff."
soltask publish TM-2
soltask publish TM-2 --change "Update the alert threshold to 5 minutes."
soltask decide TM-4 accepted --reason "Clear operational win with minimal risk."
soltask nudge TM-1 --force
soltask retry TM-1 --force
soltask unblock TM-1 --text "Provisioned the staging credentials."
soltask resolve TM-1
soltask cancel TM-2 --reason "Superseded by TM-5."
```

### Updates & Self-Update

Globally installed `soltask` binaries (`npm`, `pnpm`, `yarn`, `bun`, or `volta`) automatically check for a newer stable release at most once every 60 minutes before running normal commands, upgrade with `--ignore-scripts`, and re-execute the requested command. Update notices and debug output go strictly to stderr so `--json`/`--jsonl` stdout stays clean. Automatic updates are skipped on `--help`, `--version`, `--dry-run`, `self-update`, `skill sync`, `CI`, `NO_UPDATE_NOTIFIER`, `NODE_ENV=test`, `VITEST`, local checkouts, `npx`/`dlx`, and when `SOLTASK_AUTO_UPDATE=off`. State and lock files live under `<config-dir>/updates/` (`~/.config/soltask/updates/soltask.json` on POSIX; `%APPDATA%\soltask\updates\soltask.json` on Windows) and are never created when disabled or in `--check`/`--dry-run` mode.

| Command | Usage | Key Options |
| --- | --- | --- |
| `self-update` | `soltask self-update [--check]` | `--check` inspects installed vs latest version and install location without writing state or upgrading; supports `--dry-run`, `--json`, and `--config`. Exits `0` on success/up-to-date/skipped and `1` on check or install failure. |

```sh
soltask self-update --check --json
soltask self-update --dry-run
soltask self-update
```

### Agent Skill Sync

Global installations automatically keep the bundled `skills/soltask/SKILL.md` synchronized across four layers so it stays current even when package managers block install scripts:

1. **`postinstall` (`node dist/postinstall.js`):** Runs on global installs with zero external dependencies, populating only already-installed global coding-agent directories and exiting `0` silently on local installs, `npx`/`dlx`, `CI`, tests, `--dry-run`, `sudo` root sessions, or `SOLTASK_SKILL_SYNC=off`.
2. **Post-upgrade hook (`self-update`):** After automatic or manual `self-update` installs a new version (with `--ignore-scripts`), `soltask` reads the newly installed package's `skills/soltask/SKILL.md` and syncs it immediately.
3. **Cached pre-command sync:** On the first normal CLI command of a global install whose cache is missing or stale (for example after `--ignore-scripts` or a `sudo` global install), `soltask` syncs once and records version + SHA-256 in `<config-dir>/updates/skill-sync.json` (`~/.config/soltask/updates/skill-sync.json` on POSIX; `%APPDATA%\soltask\updates\skill-sync.json` on Windows). Subsequent runs hit the `O(1)` cache silently; notices and debug output go strictly to stderr so `--json`/`--jsonl` stdout stays pure.
4. **Manual command (`soltask skill sync`):** Synchronizes on demand, previews changes with `--dry-run`, or installs into explicit directories with repeatable `--dir PATH` (skipping auto-detection and leaving `skill-sync.json` untouched). Existing symlinks at the skills directory, `soltask` folder, or `SKILL.md` are preserved (`skipped-symlink`) rather than overwritten.

| Command | Usage | Key Options |
| --- | --- | --- |
| `skill` | `soltask skill <sync>` | Subcommand group for managing the bundled agent skill. |
| `skill sync` | `soltask skill sync [--dir PATH]...` | `--dir PATH` (repeatable explicit skills directory; skips auto-detection and preserves `skill-sync.json`); supports `--dry-run`, `--json`, and `--config`. Exits `0` on success (or 0 detected targets), `1` on partial/runtime sync errors, and `2` on invalid `--dir`. |

```sh
soltask skill sync --dry-run --json
soltask skill sync
soltask skill sync --dir ./.agents/skills --json
```

---

## Exit Codes

Every command returns a deterministic exit code so scripts can branch reliably without scraping text:

| Code | Meaning | Typical Causes |
| --- | --- | --- |
| `0` | Success | Command completed, `--dry-run` preflight passed, `--help`/`--version` printed, or timed `watch` tail finished. |
| `1` | Runtime / network / server error | Network failure, timeout, HTTP `404`/`5xx`, config read/write/symlink refusal, `doctor` health check failure, `self-update` check/install failure, or `skill sync` target write error. |
| `2` | Validation / usage error | Unknown command or option, invalid flag combination or choice, HTTP `400`/`422`, ambiguous reference, or task preflight blockers. |
| `3` | Authentication error | Missing/expired/invalid credentials (HTTP `401`/`403`), missing server URL, or origin mismatch with saved config. |
| `4` | Conflict / state guard | HTTP `409`/`428`, no open approval card, active quota-lock window on `retry` without `--force`, pending-delivery draft edit/delete, or task already `done`/`canceled`. |
| `5` | Watch stopped | `watch --until` timed out, received `SIGINT`/`SIGTERM`, or the watched target task was canceled while waiting for another condition. |

When `--json` is passed on an error, `soltask` emits a structured JSON object on stdout containing `{ "ok": false, "error": "...", "message": "...", "exit_code": <N> }` with specific machine-readable codes on conflict and lookup guards (`not_found`, `no_open_card`, `card_not_open`, `already_approved`, `not_for_me`, `wrong_task_reason`, `quota_locked` with `until`/`retry_after`, `task_already_closed`, `machine_not_mentionable`, `no_resolve_target`, `preflight_failed`).

---

## Automation Recipes

### 1. Create a task, wait for approval, inspect, approve, and wait for completion

```sh
set -euo pipefail

# Create task and extract key
KEY=$(soltask create -c team --kind brainstorm \
  --title "Evaluate session cache design" \
  --body "Compare in-memory and shared store tradeoffs." \
  --priority high --label backend --json | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0, "utf8")); console.log(d.key);')

# Wait until the task needs attention or finishes
soltask watch "$KEY" --until needs,done --timeout 900 --jsonl

# Inspect the last 5 thread events
soltask show "$KEY" --tail 5 --json

# Approve the open card directly and wait for completion
soltask approve "$KEY" --json
soltask watch "$KEY" --until done --timeout 600 --jsonl
```

### 2. Triage tasks waiting on you

```sh
# Print open items waiting on you as structured JSON
soltask inbox --for-me --wait-live --json

# Extract keys and suggested next commands
soltask inbox --for-me --json | node -e '
  const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  for (const item of data.for_me) {
    console.log(`${item.key}\t${item.reason?.type ?? "-"}\t${item.next_command ?? "-"}`);
  }
'
```

### 3. Draft, refine, preflight, and promote from backlog

```sh
DRAFT_ID=$(soltask draft create -c team \
  --title "Add health endpoint probe" \
  --body-file ./notes.md --json | node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0, "utf8")).id)')

soltask draft update "$DRAFT_ID" --title "Add readiness and liveness probes"

# Verify preflight without sending
soltask draft send "$DRAFT_ID" --kind brainstorm --priority high --label ops --dry-run

# Promote to a live task with priority and labels
soltask draft send "$DRAFT_ID" --kind brainstorm --priority high --label ops --json
```

---

## Development, Verification & Security

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for ground rules, wire vocabulary conventions, and pull request expectations, and [SECURITY.md](SECURITY.md) for security policy and release verification details.

Run the full local verification suite before opening a pull request:

```sh
npm run typecheck
npm run lint
npm run test:ci
npm run verify:package
npm run neutrality -- --structural-only --history
npm run neutrality -- --tarball --structural-only
```

## License

[MIT](LICENSE)
