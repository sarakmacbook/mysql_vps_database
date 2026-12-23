# Dockbase — self-hosted database panel

[![CI](https://github.com/sarakmacbook/mysql_vps_database/actions/workflows/ci.yml/badge.svg)](https://github.com/sarakmacbook/mysql_vps_database/actions/workflows/ci.yml)

Launch MySQL, PostgreSQL, MariaDB, MongoDB, or Redis from one web panel. Dockbase runs each database as a persistent Docker container, generates strong credentials, and gives you a ready-to-copy connection URL.

## Quick start

### Full panel: one-command VPS install (recommended)

On a fresh **Ubuntu or Debian VPS**, copy and run this single command:

```sh
curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps_database/main/install.py | sudo python3 -
```

No Git clone, npm install, or separate Docker Compose setup is needed. The installer sets up Docker if necessary, builds and starts Dockbase, and prints the panel URL.

1. Open **`http://YOUR_SERVER_IP:3000`** on a trusted network.
2. Create your password (8 characters or more) in the first-run setup screen, then add a passkey if you want passwordless sign-in.
3. Select a database, adjust its settings if needed, and click **Deploy**.

To use another panel port, add `--port 8080` after the `-` and open `http://YOUR_SERVER_IP:8080` instead.

> **Security:** Dockbase controls the host Docker daemon. Restrict panel ports with your firewall, and put the panel behind HTTPS before exposing it beyond a trusted network.

### Hosted UI preview: one-click Render deploy

To try the panel interface without setting up a VPS:

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https%3A%2F%2Fgithub.com%2Fsarakmacbook%2Fmysql_vps)

Click **Deploy to Render**, review the Blueprint, and approve it. Render generates a `PANEL_TOKEN`; after deployment, copy its value from the service's **Environment** page and use it to sign in at the service URL.

> **Preview only:** Render and Railway do not expose a host Docker socket. A hosted preview can display the UI and engine catalog, but it cannot deploy or manage database containers. Use the VPS command above for a fully functional panel.

## Connection URLs

After a database is deployed, Dockbase displays a connection URL such as:

```text
mysql://user:password@db-host:3306/p2p
```

## Panel features

- **First-run setup** with a scrypt-hashed password (8 characters or more) stored in a persistent Docker volume (mode `0600`), or a `PANEL_TOKEN` from the environment.
- **Passkey sign-in (WebAuthn):** register platform authenticators (fingerprint, face) and security keys from the Security page and sign in without the password. Ceremonies are verified server-side with signature counter clone detection; passkeys require HTTPS (or localhost).
- **Session tokens:** signing in exchanges the password for an HMAC-signed session token (7-day expiry) so the raw password is not kept in the browser.
- **Start, stop and restart** managed containers from the installations list; the list auto-refreshes while containers are in a transitional state.
- **Backups from the web UI:** run a backup now, schedule daily runs with optional cleanup, then download, restore or delete the files from the **Backups** page. The storage directory is a path on the VPS that you choose (default `/srv/dockbase-backups`); a short-lived helper container writes there, so the files outlive panel uninstalls.
- **Security defaults:** Content-Security-Policy and other security headers on every response, `no-store` API responses, and per-IP rate limiting on the setup and authentication paths.
- **Resilient deploys:** long image pulls never break the request — the panel answers immediately, delivers the generated credentials by polling, and recovers them even if the browser connection drops mid-deploy.
- **Persistent data:** every engine gets a labeled named volume; removing a container never deletes its data.
- **Sensible failure modes:** Docker errors surface as `502` with the daemon's message, name/port conflicts as `409`, and invalid input as `400` before Docker is ever called.

## Supported engines

| Engine | Image | Default port | Connection URL |
| --- | --- | ---: | --- |
| MySQL | `mysql:8.4` | 3306 | `mysql://user:password@host:3306/database` |
| PostgreSQL | `postgres:17-alpine` | 5432 | `postgresql://user:password@host:5432/database` |
| MariaDB | `mariadb:11` | 3306 | `mysql://user:password@host:3306/database` |
| MongoDB | `mongo:8` | 27017 | `mongodb://user:password@host:27017/database?authSource=admin` |
| Redis | `redis:7-alpine` | 6379 | `redis://:password@host:6379/0` |

Each database gets a named Docker volume and `unless-stopped` restart policy. The volume is labeled `database-panel.managed=true`. Removing a container from the panel deliberately keeps its volume and data; failed deploys also keep their volumes as a precaution, and `uninstall.sh` erases both. Because a kept volume still holds the original data and credentials, deploying again with the same container name is refused (`409`) instead of silently reusing it with a new password that would not work — choose a different name, or delete the old volume first with `docker volume rm <name>-data` (this permanently deletes the old data).

## VPS installer details

The installer supports **Ubuntu 16.04 or newer** and **Debian 9 or newer**, but Dockbase requires Docker Engine **20.10 or newer**. The installer upgrades older engines when the release offers one (Docker's frozen Ubuntu 16.04 repository still carries a 20.10-series engine) and probes the started panel before reporting success. On Ubuntu 16.04–20.04 hosts whose stock seccomp/AppArmor profiles would otherwise kill the panel before Node starts (`Restarting (255)`), the installer automatically retries once with compatibility security profiles, so an upgrade does not leave a restart loop behind. If the engine requirement or that startup probe still cannot be met, installation stops with an actionable error; use a currently supported Ubuntu or Debian release in that case.

```sh
curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps_database/main/install.py | sudo python3 -
```

Python 3's standard library is sufficient; no pip packages are required. The Python entry point runs the same Linux installer, preserving its Docker setup and OS compatibility behavior. To choose a different port or install directory, pass options after `-`:

```sh
curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps_database/main/install.py | sudo python3 - --port 8080 --install-dir /opt/dockbase
```

The shell installer is also available directly (no Python required):

```sh
curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps_database/main/install.sh | sudo bash
# Optional: add --port and/or --install-dir after bash -s --
curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps_database/main/install.sh | sudo bash -s -- --port 8080 --install-dir /opt/dockbase
```

If you already have this repository checked out on the VPS, run `sudo python3 install.py` from its directory. This installs on an Ubuntu/Debian VPS. **It does not install Docker inside Railway or Render**; those platforms do not expose the Docker socket this panel needs.

The installer prints the panel URL when it finishes. Open it on a trusted network and create your password in the first-run setup screen. Setup is available only until the first password (or passkey) exists, and the verifier is saved in a persistent Docker volume. If you selected port `8080`, open `http://YOUR_SERVER_IP:8080`.

The install directory is `/opt/dockbase`. Re-running the installer updates an existing panel: `sudo python3 /opt/dockbase/install.py` (or `sudo /opt/dockbase/install.sh`). The installer uses `docker build` and `docker run` whether or not Docker Compose is installed. It recognizes a `dockbase-panel` container by its `dockbase.managed` label, its Docker Compose `panel` service, or by it running the `dockbase-panel:latest` image — so a panel built before labels existed is still updated automatically, with no extra flag. An existing panel is replaced using the same named config volume, preserving the panel password and passkeys; database containers and their volumes are left untouched. `compose.yaml` remains available for existing manual Compose installations. The container mounts `/var/run/docker.sock` so it can provision database containers on the host.

If installation reports that a container named `dockbase-panel` exists but cannot verify it belongs to Dockbase, it will not delete it automatically. This happens when the container is not one of ours — it lacks the managed label and is not running our `dockbase-panel:latest` image (for example, an unrelated container that happens to use the same name). First inspect it with `sudo docker inspect dockbase-panel`. If it is an old Dockbase panel and you want the installer to replace it, use the explicit opt-in. This removes only that container (not any Docker volumes or other containers) and reuses the `dockbase-panel-config` volume if present. Any files stored only in the old container's writable layer will be lost, so inspect it and back up anything important before proceeding:

```sh
sudo python3 /opt/dockbase/install.py --replace-existing-panel
# or
sudo /opt/dockbase/install.sh --replace-existing-panel
```

For a one-command install/update, add `--replace-existing-panel` to the installer arguments, for example: `curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps_database/main/install.sh | sudo bash -s -- --replace-existing-panel`. Do not use this option if you are unsure what the existing container is; rename or remove an unrelated container yourself only after inspecting it.

If the installer or panel reports a Docker daemon error such as `Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?` or `connect: no such file or directory`, Docker is not running or its socket is not accessible:

- **Ubuntu/Debian VPS (systemd):** run `sudo systemctl enable --now docker.socket docker` (if masked, first run `sudo systemctl unmask docker.service docker.socket`). If it still fails, inspect `sudo systemctl status docker --no-pager` and `sudo journalctl -u docker -n 50 --no-pager`.
- **Non-systemd environments:** run `sudo service docker start`.
- **Verify:** confirm `sudo docker info` succeeds, then re-run the installer.
- **Panel container running:** confirm `/var/run/docker.sock` is mounted as a Unix socket (not a stray directory) with `ls -l /var/run/docker.sock`. If Docker was restarted with `live-restore` enabled, restart the panel container with `sudo docker restart dockbase-panel`.
- **Hosted previews (Render/Railway):** these platforms do not expose a host Docker socket; deploy on an Ubuntu/Debian VPS for a fully functional panel.

### Troubleshooting a VPS or Oracle Cloud installation

A container in `Restarting` state cannot serve the panel. The installer prints the container's output and state automatically when startup fails; you can also check them yourself. Exit code 255 alone does not identify its cause: it means Docker lost track of how the container exited (a container runtime/shim failure), not that the panel application returned an error. The panel image starts Node directly rather than using the base image's shell entrypoint. If logs say `exec /usr/local/bin/node: operation not permitted` (or `permission denied`), the Node process itself cannot be started by the host container runtime. Rebuilding the panel alone usually will not fix that: check Docker/containerd and host filesystem/runtime logs, and ensure `/var/lib/docker` is not on a `noexec` mount. The installer already retries once with compatibility security profiles (`seccomp=unconfined`, `apparmor=unconfined` where AppArmor exists, and `no-new-privileges` dropped) for Ubuntu 16.04–20.04 hosts whose stock profiles cause this, and manual Compose installs carry the same profiles in `compose.yaml`. The panel mounts the host Docker socket (root-equivalent), so those profiles add no real protection for the panel container itself. If the panel still cannot start after that retry, the host Docker/containerd/kernel is too old for current images: upgrade Docker Engine/containerd or, preferably, move to a supported Ubuntu LTS and reinstall. Get diagnostics with `sudo docker version`, `sudo docker info`, `uname -a`, `df -h`, `findmnt -no TARGET,OPTIONS /var/lib/docker`, `sudo journalctl -u docker -n 100 --no-pager`, and `sudo journalctl -u containerd -n 100 --no-pager`. Do not delete Docker volumes while troubleshooting; they contain the panel credentials and database data. For the separate `docker-entrypoint.sh: operation not permitted` error, update the panel image by rerunning the installer; that wrapper is bypassed in the current image:

```sh
curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps_database/main/install.sh | sudo bash
```

```sh
sudo docker ps -a --filter name=dockbase-panel
sudo docker logs --tail 100 dockbase-panel
sudo docker inspect --format 'status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} error={{.State.Error}}' dockbase-panel
sudo docker port dockbase-panel
df -h && free -m
sudo journalctl -u docker -n 50 --no-pager
sudo journalctl -u containerd -n 50 --no-pager
```

If the container is running, test the published port on the VPS (replace `5445` with your chosen port):

```sh
curl -v --max-time 5 http://127.0.0.1:5445/api/health
```

If the local health check succeeds but your browser cannot connect, check Ubuntu's firewall and the Oracle Cloud VCN security list or network security group for an ingress TCP rule for the selected port. Restrict the source to your trusted IPs. A cloud firewall rule will not fix a restarting container. Configure HTTPS before exposing the panel beyond a trusted network. Do not remove the `dockbase-panel-config` or database volumes to troubleshoot: they contain your panel credentials and database data. Review logs before sharing them and redact any secrets.

Existing installs keep their configured `PANEL_TOKEN` for compatibility. If you no longer have that key and want to use first-run setup instead, remove the `PANEL_TOKEN=...` line from `/opt/dockbase/.env` and rerun the installer. Only do this while the panel is reachable by trusted users; the first visitor to setup can claim the panel.

If a deploy fails with a network error in the browser (for example Safari's *"Load failed"* or Chrome's *"Failed to fetch"*), the request may have been aborted while the image was still pulling. Current versions avoid this by returning immediately and polling for the result (see [How deploy results are delivered](#how-deploy-results-are-delivered)); if you see it on an older panel, [upgrade](#upgrading-dockbase). If the connection dropped mid-deploy, the panel recovers the result automatically — and if the worst happens, the container may still have been created: check the Overview list, remove it, and deploy again for fresh credentials.

### Older releases (Ubuntu 16.04, 18.04, 20.04; Debian 9/10)

The installer adapts to end-of-life and older releases:

- **Docker:** it first tries the official `get.docker.com` script. If that refuses the release, it adds Docker's APT repository for the release codename. The panel requires Docker Engine **20.10 or newer**; older engines are upgraded when possible, and installation stops with an actionable error if the requirement is not met. On Ubuntu 16.04 (apt 1.2, which predates `signed-by` repository options) the repository key is trusted with `apt-key` instead, which is what makes Docker's frozen xenial repository — carrying a 20.10-series engine — usable there.
- **APT:** if `apt-get update` fails (expired release files), Ubuntu sources are switched to `old-releases.ubuntu.com`, with a `*.dockbase-backup` copy of each file kept next to it.
- **Runtime compatibility:** the panel image is pinned to `node:22-alpine3.20` (an older Alpine/musl baseline that Docker 20.10-era runtimes can start), starts Node directly instead of the base image's shell entrypoint, and the installer probes the started container. If the first start never becomes healthy — the `Restarting (255)` loop older Ubuntu hosts hit when their stock seccomp/AppArmor profiles reject syscalls current images use — the installer removes that container and retries once with `seccomp=unconfined`/`apparmor=unconfined` (and without `no-new-privileges`). `compose.yaml` carries the same unconfined profiles for manual installs. Volumes are preserved across the retry.
- **No Compose needed:** the installer runs the single panel container directly with Docker.
- **Volume labels:** volumes use `docker volume create --label` rather than the newer `--mount ...,volume-label=` option. This keeps volume management compatible across supported Docker Engines; engines older than 20.10 are rejected for runtime compatibility.

Ubuntu 16.04, 18.04, and 20.04 standard support has ended, so treat these paths as best-effort, not a guarantee of upstream package availability. Ubuntu 16.04 only needs an OS upgrade if Docker's xenial repository (20.10-series, frozen in 2021) or its kernel cannot run current images at all — the installer now reaches that frozen 20.10 engine and retries with compatibility profiles before giving up, and says so if even that fails. Note the panel starting does not guarantee every database engine will: images such as `mysql:8.4` and `mongo:8` expect much newer kernels than Ubuntu 16.04's, while the Alpine-based engines (`postgres:17-alpine`, `redis:7-alpine`) are the most likely to run there. Do not delete Docker volumes while upgrading; they may contain existing database and panel data.

## Upgrading Dockbase

To upgrade an existing installation to the latest version, re-run the same one-command installer. It downloads the current panel code, rebuilds the `dockbase-panel:latest` image, and replaces only the panel container:

```sh
curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps_database/main/install.py | sudo python3 -
```

If `/opt/dockbase` still holds the previous install, `sudo /opt/dockbase/install.sh` (or `sudo python3 /opt/dockbase/install.py`) does the same without re-downloading the installer. Use `--port`/`--install-dir` again if you used them originally.

What an upgrade preserves:

- The panel setup file in the `dockbase-panel-config` Docker volume — your password, passkeys, and session signing secret. You stay signed in and do not need to redo first-run setup.
- `/opt/dockbase/.env` with your `PANEL_PORT`, `PANEL_TOKEN`, and any other variables.
- Every database container and its data volume. The installer never touches database workloads.

What changes: the panel image is rebuilt from the current code and the panel container is replaced. After the upgrade, reload the panel in your browser (a hard refresh may be needed to pick up new UI files). If the panel does not come up, inspect `sudo docker logs --tail 100 dockbase-panel`.

Other install styles:

- **Manual Compose installs:** `cd /opt/dockbase && sudo docker compose build && sudo docker compose up -d` (or `docker-compose` on older hosts).
- **Source checkouts:** `git pull`, then restart the process (`npm start` or your process manager).

Upgrading is idempotent: running the installer again is safe and simply rebuilds and replaces the panel container.

## Complete uninstall

`uninstall.sh` reverses the installer and **permanently erases every database and all of its data**:

```sh
sudo /opt/dockbase/uninstall.sh
```

It asks for confirmation, then removes the panel container and image (found by name or its `dockbase.managed` label, so both the Compose and `docker run` install paths are covered), all database containers created by the panel, their data volumes, cached database images, and the `/opt/dockbase` directory (including the panel password). Run it straight from GitHub if the directory is already gone:

```sh
curl -fsSL https://raw.githubusercontent.com/sarakmacbook/mysql_vps_database/main/uninstall.sh | sudo bash
```

Options:

| Option | Effect |
| --- | --- |
| `-y`, `--yes` | Skip the confirmation prompt (required when stdin is not a terminal) |
| `--purge-docker` | Also remove Docker Engine and `/var/lib/docker` — every other container, image, and volume on the server is destroyed |
| `--keep-docker` | Never ask about Docker, even if the installer originally added it |
| `-d DIR`, `--install-dir DIR` | Uninstall from a directory other than `/opt/dockbase` |
| `--force` | Skip the safety check that the directory looks like Dockbase |

Docker is only offered for removal when `install.sh` installed it. If Docker and the `/var/lib/docker` directory are removed, the panel is gone along with all of its data; anything else on the server that relied on Docker is erased too, so take backups first.

For local development, install Node.js 20+ and Docker Engine, then run `npm start`. Open `http://YOUR_SERVER:3000` and create a password in the first-run setup screen. The password must be at least 8 characters; its verifier is saved under `state/` (ignored by Git). After setup you can add a passkey from the Security page (passkeys need HTTPS or localhost). To skip setup and configure a password manually, use `PANEL_TOKEN='use-a-long-random-secret-here' PORT=3000 npm start`.

The panel is privileged: it controls Docker and can create or remove containers. Put it behind HTTPS and a trusted network/reverse proxy, and keep the panel password private. During first-run setup, restrict access to a trusted network so an unintended visitor cannot claim the initial setup.

## Sign-in: passwords and passkeys

The panel supports two ways to sign in:

- **Password.** First-run setup creates a password of at least 8 characters. Its scrypt verifier (with a per-install salt) is stored with mode `0600` in `state/panel-config.json` inside the `dockbase-panel-config` volume. Signing in exchanges the password for an HMAC-signed session token that expires after 7 days; the browser keeps only that token, never the password. For API use the raw password still works as `Authorization: Bearer <password>`, and `PANEL_TOKEN` keeps its existing behavior.
- **Passkeys (WebAuthn).** From **Security → Add a passkey**, register a platform authenticator (fingerprint, face, PIN) or a security key; the panel offers one right after first-run setup too. On the sign-in screen choose **Sign in with a passkey**. Verification happens server-side: challenge/response, origin and RP ID checks, attestation parsing (CBOR/COSE, no dependencies), and signature counter clone detection. Removing the last passkey simply returns the panel to password sign-in.

Passkey notes:

- Browsers only expose WebAuthn in a **secure context**: use HTTPS (recommended, via a reverse proxy) or `localhost` for development. Password sign-in keeps working over plain HTTP on a trusted network.
- The relying-party ID is derived from the hostname you use to open the panel, or from `PANEL_RP_ID` when set. Register and sign in from the same hostname — a passkey registered on `panel.example.com` will not verify when the panel is opened by IP.
- `PANEL_ORIGINS` (comma-separated exact origins such as `https://panel.example.com`) pins accepted client-data origins when the panel sits behind a proxy that rewrites `Host`.
- Only passkey public keys are stored on the server, in the same panel setup file as the password verifier. The private key never leaves your device.

## Backups

The **Backups** page runs database backups from the panel and manages where they are stored.

- **Storage directories (datastores).** Backups are written to a directory on the VPS — `/srv/dockbase-backups` by default. Add more directories (another disk, a mount point) with **Add directory** and switch between them in the selector; the list persists in `state/backups.json` inside the `dockbase-panel-config` volume. The panel container cannot see host paths itself, so every file operation runs in a short-lived helper container that bind-mounts the directory (Alpine by default; override with `BACKUP_HELPER_IMAGE`).
- **Formats.** MySQL/MariaDB: gzipped `mysqldump`/`mariadb-dump` with routines, events, triggers and a single transaction. PostgreSQL: `pg_dump -Fc`. MongoDB: `mongodump --archive --gzip`. Redis: an RDB snapshot from `redis-cli --rdb`.
- **Runs.** *Back up now* — and the **Backup** button on each running database — streams a dump and shows live byte progress. Only one backup or restore per database runs at a time.
- **Schedules.** Per database: a daily run time (server clock) and an optional *keep N* value; after a scheduled run the oldest backups of that database beyond N are deleted. Manual runs are never auto-deleted.
- **Download, restore, delete.** Restore overwrites the current contents of the target database (Redis restores stop the container briefly, install the snapshot as `dump.rdb` *and* as the base file of a fresh multi-part AOF, so a container launched with `--appendonly yes` boots straight from the restored data).
- **Safety.** Both ends of the stream use random marker handshakes: Docker closes an exec's output pipe two seconds after the process exits, which can silently truncate a slow download — the dump process therefore never exits until the panel acknowledges the final marker, and a file is only published when its completion trailer arrived intact. Files are written `0600`, and `uninstall.sh` never deletes them: they live outside Docker and outside the install directory.

## Panel API reference

Every endpoint except `/api/health`, `/api/setup-status`, `/api/setup`, `/api/login`, and the two `/api/passkey/login/*` endpoints requires authentication — the password, a session token, or `PANEL_TOKEN` as the Bearer value:

```sh
curl -H "Authorization: Bearer <password-or-session-token>" http://HOST:3000/api/databases
```

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Liveness probe (no auth) |
| GET | `/api/setup-status` | Whether first-run setup is required and which sign-in methods are configured (no auth) |
| POST | `/api/setup` | Claim the panel with the first password (8+ characters); available only until one exists (rate limited). Returns a session token |
| POST | `/api/login` | Exchange the password for a session token (rate limited) |
| POST | `/api/passkey/login/options` | Begin passkey sign-in; returns a WebAuthn challenge (no auth, rate limited) |
| POST | `/api/passkey/login/verify` | Complete passkey sign-in; returns a session token (no auth, rate limited) |
| POST | `/api/passkey/register/options` | Begin registering a passkey (auth required) |
| POST | `/api/passkey/register/verify` | Complete passkey registration (auth required) |
| GET | `/api/passkeys` | List registered passkeys (auth required) |
| DELETE | `/api/passkeys/:id` | Remove a passkey (auth required) |
| GET | `/api/databases` | Engine catalog |
| GET | `/api/installations` | List managed containers |
| POST | `/api/installations` | Deploy an engine — `{"type":"mysql","name":"p2p","port":3306}` (all fields optional except `type`). Returns `201` with the credentials when Docker finishes quickly, or `202 {"name":…,"status":"starting"}` while a slow image pull runs (see below) |
| GET | `/api/installations/:name/deploy` | Poll a running deploy: `{"status":"starting"}`, `{"status":"done","result":{…credentials…}}`, or `{"status":"error","error":…}` |
| DELETE | `/api/installations/:name/deploy` | Acknowledge delivery of a deploy result; drops the credentials from the server's memory |
| POST | `/api/installations/:name/start` | Start a managed container |
| POST | `/api/installations/:name/stop` | Stop a managed container |
| POST | `/api/installations/:name/restart` | Restart a managed container |
| DELETE | `/api/installations/:name` | Remove the container; its volume and data are kept |
| GET | `/api/backups` | Storage directories, the default directory, and backup schedules |
| POST | `/api/backups` | Start a backup — `{"name":"mysql-p2p","datastore":"/srv/dockbase-backups"}` (`datastore` optional, defaults to the default directory). Returns `202` with a job id |
| GET | `/api/backups/list?datastore=…` | List backup files in a storage directory (`name`, `size`, `modifiedAt`) |
| GET | `/api/backups/download?datastore=…&file=…` | Stream one backup file as an attachment |
| DELETE | `/api/backups?datastore=…&file=…` | Delete a backup file |
| POST | `/api/backups/restore` | Restore a backup — `{"name":…,"file":…,"datastore":…}`. Returns `202` with a job id. **Overwrites current data** |
| GET | `/api/backups/jobs/:id` | Poll a backup/restore job: `{"status":"running"\|"done"\|"error", "bytes":…, "file":…}` |
| DELETE | `/api/backups/jobs/:id` | Acknowledge a finished job; drops it from memory (15 minutes) |
| GET | `/api/backups/datastores` | List storage directories |
| POST | `/api/backups/datastores` | Add a storage directory — `{"path":"/srv/backups"}` (created and checked for writability) |
| DELETE | `/api/backups/datastores?path=…` | Remove a directory from the list; its files are kept |
| GET | `/api/backups/schedules` | List backup schedules |
| POST | `/api/backups/schedules/:name` | Save a schedule — `{"enabled":true,"dailyAt":"02:00","keep":7,"datastore":…}` |

Lifecycle and delete actions apply only to containers labeled `database-panel.managed=true`.

Error codes: `400` invalid input · `401` invalid password, session, or passkey · `404` unknown route or unmanaged container · `409` Docker name/port conflict, a leftover data volume from a removed container, an already registered passkey, or a backup/restore already in progress · `413` request body too large · `429` rate limited (check `Retry-After`) · `502` Docker daemon or timeout error.

### How deploy results are delivered

A first deploy must pull the image, which can take minutes. Holding the HTTP response open for that long makes browsers abort the request (Safari reports *"Load failed"* after about 60 seconds) and the generated credentials would be lost with it. Instead:

1. `POST /api/installations` validates the request, starts the deploy in the background, and answers immediately: `201` with the credentials when Docker finishes within a short window (the classic contract, used by scripts), or `202 {"status":"starting"}` while the image pulls.
2. Poll `GET /api/installations/:name/deploy` every few seconds until `"status":"done"` — the response's `result` carries the same fields as a `201` body, credentials included. `"status":"error"` carries the failure message.
3. `DELETE /api/installations/:name/deploy` acknowledges that the result was delivered; the server then drops the credentials from memory. Results that are never picked up expire after 15 minutes.

The web UI follows this flow automatically (and recovers the result if the connection drops mid-request). Re-posting a deploy whose result is still awaiting pickup returns the stored result instead of deploying again.

## Railway and Render configuration

This repository includes a Railway Dockerfile configuration (`railway.json`) and a Render Blueprint (`render.yaml`). Both use `/api/health` as the service health check.

- **Render:** use the [one-click deploy button](#hosted-ui-preview-one-click-render-deploy) above. The Blueprint generates `PANEL_TOKEN` automatically.
- **Railway:** create a project from this GitHub repository, add a strong `PANEL_TOKEN` to the service variables, and generate a public domain in **Settings → Networking**. Open that URL and sign in with the token.

Both hosted options are **UI previews only**: without the host Docker socket, Deploy and installation-management actions report that Docker is unavailable. For a fully functional panel, use the [VPS installer](#full-panel-one-command-vps-install-recommended).

If you want a managed PostgreSQL database on Railway or Render, create a PostgreSQL service using that platform's dashboard instead. That database is managed by the platform and is separate from this panel; this app does not provision or display a managed service's connection details. Keep database credentials private and use the platform's private/internal connection URL where possible.

## Network and data notes

- Database ports are published on all host interfaces and are open to the public so clients can connect using the displayed host and port.
- The host field changes the connection URL shown in the UI; it does not configure DNS or the firewall. Enter the IP address or DNS name clients should use.
- Generated connection URLs are shown immediately after install and kept in the current browser tab’s session storage for convenience. They are never written to disk by the panel: the server holds a deploy result in memory only until your browser acknowledges receipt (or for 15 minutes at most). Copy and store them securely.
- Credentials are applied as Docker environment variables during initialization. For MySQL/MariaDB the application user gets the displayed password, while the database root user gets a separate random password that is not shown.
- Persisted data lives in named Docker volumes (`<container-name>-data`) labeled `database-panel.managed=true`. Use the panel's [Backups](#backups) page to dump each database into a directory on the server; those files are plain files on the host, are written `0600`, and are not removed by `uninstall.sh`.
- The panel does not terminate TLS itself. Put it behind HTTPS (a reverse proxy or the installer's trusted-network expectation) so the password, session tokens, and connection URLs are never sent over plaintext HTTP.

## Tests

```sh
npm test
```

The suite runs on GitHub Actions (`.github/workflows/ci.yml`) for Node 20 and 22 on every push and pull request to `main`.
