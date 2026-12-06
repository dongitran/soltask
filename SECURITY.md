# Security policy

## Supported versions

Only the latest release on [npm](https://www.npmjs.com/package/soltask) receives security fixes.

## Reporting a vulnerability

Please report security problems privately through GitHub's
[private vulnerability reporting](https://github.com/dongitran/soltask/security/advisories/new) for this repository.
Do not open a public issue for a vulnerability, and never include real secret keys (`nsec`), session cookies, unlock
keys, bearer tokens, or private server addresses in a report; a description, affected version, and a minimal
reproduction against a local server are enough.

## Scope

In scope: how `soltask` handles Nostr secret keys (`nsec`), session cookies, unlock keys, and bearer tokens; the
config files it reads and writes; what it sends over the network (HTTP and SSE); its published npm package contents;
and its CI/release workflows.

## Session custody and design notes

- **Zero `nsec` persistence.** During `login`, the secret key (`nsec`) is read from `--nsec-stdin`, `--nsec-file`,
  `--nsec`, or `SOLTASK_NSEC`, sent once to `POST /api/session`, and never written to disk, printed to stdout/stderr,
  or echoed in error messages. Passing `--nsec` on argv emits a non-JSON warning on stderr; prefer `--nsec-stdin` or
  `--nsec-file` so the key does not appear in process arguments.
- **Session storage (`0600` / `0700`) and cross-process locking.** The server issues a session cookie and a separate
  unlock key (`X-Task-Board-Key`). `soltask` serializes config mutations under an exclusive `<config>.lock` lockfile
  (`0600`) and saves the session atomically with file mode `0600` inside a `0700` directory
  (`$XDG_CONFIG_HOME/soltask/config.json` or `~/.config/soltask/config.json` on POSIX; `%APPDATA%\soltask\config.json`
  on Windows). When the server rotates a session cookie via `Set-Cookie`, `soltask` atomically refreshes the saved
  cookie in place with monotonic `cookie_issued_at` freshness tracking.
- **Origin binding.** Saved session credentials (cookie + unlock key, or saved bearer token) are bound to the exact
  `[scheme, host, port]` origin that issued them and are never sent to a different `--server` or `SOLTASK_SERVER`
  origin.
- **Environment overrides.** Credentials supplied explicitly via `SOLTASK_COOKIE` + `SOLTASK_UNLOCK_KEY`, or
  `SOLTASK_TOKEN`, are the caller's explicit choice for the current invocation and are sent to whichever server the
  command targets. Set them only for a server you trust.
- **Symlink refusal.** The config file and its parent directory are refused when they are symbolic links, and the
  config file is opened with `O_NOFOLLOW` and `O_NONBLOCK` where supported by the OS.
- **No-redirect policy and bounded reads.** `soltask` never follows HTTP redirects (`redirect: "manual"`), so
  credentials cannot be redirected to another origin. Requests strip/forbid browser `Origin` and `Sec-Fetch-*`
  headers, enforce request timeouts, and cap response body reads.
- **Cleartext HTTP warnings.** Sending `nsec` or session credentials to a non-loopback `http://` URL emits a clear
  warning on stderr; always prefer HTTPS outside loopback.
- **Automatic updates.** Registry lookups allow only `https://` URLs (plus loopback `http://` for local testing), cap
  responses (`256 KiB` dist-tags, `1 MiB` packument), enforce at most 3 manual redirects while rejecting `https:` ->
  `http:` downgrades and credentialed targets, and reject prereleases or downgrades. Global upgrades run without a
  shell from the OS temp directory with `--ignore-scripts`, `npm_config_ignore_scripts=true`, and stripped `SOLTASK_*`
  and unsafe `npm_config_*` env vars, using symlink-refusing `0600`/`0700` state and nonce-verified lockfiles with no
  privilege escalation.
- **Agent skill synchronization.** The package declares only `"postinstall": "node dist/postinstall.js"`, whose entire
  transitive import graph is verified to use only `node:*` built-ins and compiled files inside `dist/`. Automatic sync
  (`postinstall`, post-upgrade `self-update` hook, and cached pre-command check) fails open with zero stdout, targets
  only already-installed global coding-agent directories (never creating folders for uninstalled tools), refuses
  symlinks at every path segment from detection root through `SKILL.md` (`skipped-symlink`), writes files atomically,
  stores cache metadata in symlink-refusing `0600`/`0700` `<config-dir>/updates/skill-sync.json`, skips local installs,
  ephemeral runners, `CI`, test environments, `--dry-run`, and POSIX `sudo` root sessions, and can be disabled with
  `SOLTASK_SKILL_SYNC=off`.
- **Zero runtime dependencies.** `dependencies` is empty, leaving no transitive runtime supply chain to audit.

## Supply-chain and release protections

- **Trusted publishing.** Releases are published from GitHub Actions via npm trusted publishing (OIDC, no long-lived
  npm token) with provenance, from a verified tarball whose SHA-512 integrity digest is checked before publish.
- **Pinned workflows.** Every GitHub Actions step is pinned to a full 40-character commit SHA, sets top-level
  `permissions: {}`, disables git credential persistence (`persist-credentials: false`), and installs tooling with
  `npm ci --ignore-scripts`.
- **Automated security checks.** Workflows and Dependabot configuration are audited by `zizmor` and CodeQL (`actions`);
  source and scripts are scanned by CodeQL (`javascript-typescript` with `security-extended`); pull requests run
  dependency review and neutrality checks; a weekly workflow audits dependencies and verifies registry signatures.
- **Verifying a release.** After installing `soltask`, verify registry signatures and provenance attestations with
  `npm audit signatures`, and compare the package integrity digest against registry metadata with
  `npm view soltask dist.integrity`.
