# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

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
