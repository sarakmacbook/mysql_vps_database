# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Backups in the web UI** with a selectable storage directory (datastore): run a backup now (also from each database card on Overview), choose among VPS directories (default `/srv/dockbase-backups`, added through `POST /api/backups/datastores`), then list, download, restore and delete backup files from the new **Backups** page. MySQL/MariaDB/PostgreSQL/MongoDB dumps use the image's own tools; Redis snapshots use `redis-cli --rdb`. Because the panel container cannot see host paths, a short-lived helper container bind-mounts the chosen directory. Both ends of the stream use random marker/trailer handshakes so Docker's two-second exec-stream close can never silently truncate a backup: the dump process only exits after the panel acknowledges the final marker, and a file is published only when its completion trailer arrived intact (incomplete streams are discarded).
- Per-database **backup schedules**: a daily run time on the server clock plus optional "keep N" cleanup that deletes the oldest backups of that database after each scheduled run (manual runs are never auto-deleted). Schedules and the storage-directory list persist in `state/backups.json` next to the panel setup file.
- New endpoints: `GET/POST/DELETE /api/backups`, `GET /api/backups/list`, `GET /api/backups/download`, `POST /api/backups/restore`, `GET/DELETE /api/backups/jobs/:id`, `GET/POST/DELETE /api/backups/datastores`, `GET /api/backups/schedules`, and `POST /api/backups/schedules/:name`.
- Passkey (WebAuthn) setup and sign-in: register platform authenticators and security keys from the new **Security** page (also offered right after first-run setup) and sign in without the password. Server-side verification is dependency-free — a minimal CBOR/COSE decoder plus signature checks (ES256/ES384/ES512, RS256/RS384/RS512, EdDSA), RP ID and origin validation, single-use challenges, and signature counter clone detection. Only public keys are stored, in the panel setup file. Browsers require HTTPS (or localhost) for passkeys; `PANEL_RP_ID` and `PANEL_ORIGINS` can pin the relying-party ID and accepted origins behind reverse proxies.
- `POST /api/login` exchanges the password for an HMAC-signed session token (7-day expiry, signed with a secret persisted in the panel setup file), and passkey sign-in issues the same tokens — the browser no longer keeps the raw password after sign-in. The raw password remains accepted as a `Bearer` value for API compatibility, and `PANEL_TOKEN` keeps its existing behavior.
- New endpoints: `/api/login`, `/api/passkey/login/options`, `/api/passkey/login/verify`, `/api/passkey/register/options`, `/api/passkey/register/verify`, `GET /api/passkeys`, and `DELETE /api/passkeys/:id`. `/api/setup-status` now also reports `passwordLogin` and `passkeyLogin`, and `/api/setup` returns a session token.
- Deploys now answer immediately instead of holding the response open for the whole image pull: `POST /api/installations` returns `201` with the credentials when Docker finishes quickly (unchanged contract for scripts) or `202 {"status":"starting"}` while a slow pull runs, and the result is delivered by polling `GET /api/installations/:name/deploy` and acknowledged with `DELETE /api/installations/:name/deploy` (which drops the credentials from memory; unclaimed results expire after 15 minutes). The web UI polls automatically and recovers the result if the connection drops mid-request.

### Changed

- First-run setup now accepts simple passwords of 8 characters or more (previously an access key of at least 16 characters). Existing stored access keys keep working as passwords.
- The panel setup file moved to version 2 (`password`, `userId`, `sessionSecret`, `passkeys`); version 1 files are recognized and upgraded in place. A corrupt or unreadable setup file still fails closed at startup.

- Database ports are now documented and labeled as open to the public; the guidance to restrict them to trusted IPs in the VPS firewall was removed from the README, SECURITY.md, installer output, and deploy dialog.

### Fixed

- Redis deploys now reject a database value other than 0–15 (for example `0hb`), which previously produced a connection URL that clients could not use.
- When the connection drops during a deploy, the panel now retries recovering the result for about 20 seconds and explains what to check, instead of showing the browser's bare "Load failed".
- Fixed database deploys failing in the browser with Safari's "Load failed" (or Chrome's "Failed to fetch") and losing the generated credentials: a first deploy has to pull the image, which can take minutes, and browsers abort fetches that see no response for ~60 seconds — the container was actually created but the response with the credentials never arrived. Deploys now return within seconds and deliver the result by polling (see above), so the credentials survive slow pulls and dropped connections. Idle connections are also kept alive longer (Node's 5-second default made Safari reuse dead sockets, which surfaced as the same error on the next request).
- Fixed the panel container dying before Node starts (`Restarting (255)` / `exec /usr/local/bin/node: operation not permitted`) on Ubuntu 16.04–20.04 Docker hosts. The installer now probes the started panel and, if the first start never becomes healthy, automatically retries once with compatibility security profiles (`seccomp=unconfined`, `apparmor=unconfined` where AppArmor exists, `no-new-privileges` dropped); `compose.yaml` carries the same profiles for manual installs. The panel image is also pinned to `node:22-alpine3.20`, whose older Alpine/musl baseline Docker 20.10-era runtimes can start, instead of following the floating tag into ever-newer baselines.
- The installer now trusts Docker's APT repository key with `apt-key` on apt versions older than 1.4 (Ubuntu 16.04 ships apt 1.2). Previously it chose the `signed-by` keyring whenever `gpg` could dearmor the key, which apt 1.2 rejects, so the Docker upgrade that makes Ubuntu 16.04 eligible (Docker's frozen xenial repo carries a 20.10-series engine) failed with a misleading "does not publish packages anymore" warning.
- Fixed a stale installer error telling users to install Docker 17.03 when the required minimum is 20.10.

- The panel image now runs Node directly instead of the Node base image's shell `docker-entrypoint.sh`. This avoids `exec /usr/local/bin/docker-entrypoint.sh: operation not permitted` startup failures on older Docker runtimes, including affected Ubuntu 18.04 installations.
- When the panel container fails to start, the installer now prints the container's own output (`docker logs --tail 100 dockbase-panel`) automatically instead of only suggesting the command. For restart loops reporting exit code 255 with an empty runtime error, this output is the only place the startup error appears: Docker records 255 when the container runtime loses the process's exit status (containerd publishes `ExitStatus: 255` when the shim disconnects or a start fails, and the daemon stores 255 when no exit status is available), so the installer also explains that 255 is a container runtime/shim failure rather than an application error and points at host resources (`df -h`, `free -m`) and the `docker`/`containerd` journals.
- Re-installing is now idempotent: a container named `dockbase-panel` is recognized as a Dockbase panel when it carries the `dockbase.managed` label, was started by Docker Compose (service `panel`), runs the project's own `dockbase-panel:latest` image, or mounts the dedicated `dockbase-panel-config` state volume. The image and volume checks keep re-installing idempotent even when a panel has lost its label or Docker no longer reports its image name, so running the installer again updates it without needing `--replace-existing-panel`. The previous image-only check used a literal `case` pattern that could never match; the pattern was also corrected to use a single (not doubled) backslash so the `|` is treated as a literal pipe rather than breaking the match.
- Added an explicit `--replace-existing-panel` recovery option for an unrecognized container named `dockbase-panel`; the installer continues to refuse silent replacement by default and preserves Docker volumes when opted in.

- Deploying a database whose data volume already exists (kept from a removed container) is now refused with `409` and guidance, instead of silently reusing the old data and credentials while showing a new password that does not work.
- Failed deploys preserve their data volumes, and concurrent volume creation is checked before use to avoid deleting or reusing another deployment’s data.
- MySQL and MariaDB now reject the reserved `root` username with `400` before Docker is called, instead of deploying a container the image refuses to start.
- Empty-string deploy fields (name, database, username, host, port) are now rejected with `400` instead of silently falling back to defaults.
- `docker run` (image pulls) is now bounded by a 10-minute timeout with a matching request timeout, so first-time pulls on slow connections no longer fail with a generic timeout.

## [1.1.0] - 2026-11-24

### Added

- Panel UI for **start / stop / restart** of managed database containers, with color-coded status tags and auto-refresh while containers are in a transitional state.
- `POST /api/installations/:name/start|stop|restart` API endpoints, restricted to containers carrying the `database-panel.managed=true` label.
- Modal accessibility: focus on open, Escape-to-close, focus restore.
- GitHub Actions CI running the test suite on Node 20 and 22 for pushes and pull requests to `main`.
- `SECURITY.md` with responsible-disclosure guidance and a deployment baseline (HTTPS, trusted network, restricted database ports, strong panel key).
- Tests for security headers, HEAD requests, 413/400 body handling, container lifecycle actions, auth rate limiting, corrupt-config fail-closed startup, and Docker port-conflict → HTTP 409 mapping.

### Changed

- API responses now carry a Content-Security-Policy, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and `Cross-Origin-Opener-Policy`; API responses are `no-store`.
- Rate limiting: `/api/setup` at 5 attempts/min per IP; failed authenticated `/api/*` requests at 30/min per IP with 429 + `Retry-After`.
- Docker errors are mapped to meaningful statuses: 400 invalid input, 404 unknown container/route, 409 name/port conflicts, 502 daemon/timeout errors.
- Docker output capped at 1 MB; command timeouts now reliably terminate the child process.
- A corrupt or unreadable `state/panel-config.json` fails closed (exit 1) with an actionable message instead of an uncaught exception.
- Graceful shutdown on `SIGTERM`/`SIGINT`; HTTP server timeouts set; `PORT` validated at startup.
- Dockerfile `HEALTHCHECK` probing `/api/health`.

### Fixed

- Oversized request bodies no longer destroy the socket mid-request; clients receive a proper 413.
- Malformed JSON bodies now return 400 instead of hanging the connection.

## [1.0.0]

Initial release: one-command VPS installer, five supported engines (MySQL, PostgreSQL, MariaDB, MongoDB, Redis), persistent labeled volumes, first-run setup with scrypt-hashed access key, and a web panel for catalog browsing and deployment.
