'use strict';
// backups.js — database backups with a selectable storage directory ("datastore").
//
// Backups are written to a directory on the VPS (default /srv/dockbase-backups).
// The panel container only mounts the Docker socket and its state volume, so it
// cannot see host paths itself: every file operation runs inside a short-lived
// helper container that bind-mounts the datastore at /backup. Data streams
//
//   database container (docker exec) → panel → helper container (docker run -i)
//
// and the mirror image for downloads/restores. Docker's daemon closes an
// exec's output pipe two seconds after the process exits, so a slow reader can
// silently lose the tail of a dump (verified against Engine 20.10–29 sources
// and reproduced live). To make that impossible:
//
//   * the dump script prints a random marker as its last bytes and waits for
//     the panel to acknowledge it before exiting, so the process cannot exit
//     while bytes are still in flight;
//   * the helper only publishes a file that ends with its own random trailer,
//     so an interrupted stream never becomes a "finished" backup;
//   * downloads ack the helper only after every byte reached the browser.
//
// Restore overwrites the current contents of the target database. Redis has no
// dump command: its restore stops the container, swaps dump.rdb (and removes
// the AOF files that would otherwise win on boot) through the helper, and
// starts the container again.

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DATASTORE = '/srv/dockbase-backups';
const DEFAULT_HELPER_IMAGE = 'alpine:3.20';
const JOB_TTL_MS = 15 * 60 * 1000;
// Managed backup files only: <container-name>-YYYYMMDD-HHMMSS.<ext>
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*-\d{8}-\d{6}\.(sql\.gz|dump|archive\.gz|rdb)$/;
const EXT_BY_TYPE = { mysql: 'sql.gz', mariadb: 'sql.gz', postgres: 'dump', mongodb: 'archive.gz', redis: 'rdb' };
const TYPE_BY_EXT = { 'sql.gz': 'mysql', dump: 'postgres', 'archive.gz': 'mongodb', rdb: 'redis' };
const DAILY_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const OWNER_RE = /^\d{1,10}:\d{1,10}$/;
const DATASTORE_RE = /^\/[A-Za-z0-9._+@ /-]*$/;

function intEnv(name, fallback, min, max) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function validDatastore(value) {
  if (typeof value !== 'string' || value.length < 2 || value.length > 400) return false;
  if (!DATASTORE_RE.test(value)) return false;
  if (value.includes('..') || value.includes(':')) return false;
  return true;
}
function normalizeDatastore(value) {
  const trimmed = String(value).trim().replace(/\/+$/, '');
  return trimmed.length > 1 ? trimmed : trimmed || '/';
}
function validDailyAt(value) { return typeof value === 'string' && DAILY_RE.test(value); }
function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function fileExtension(filename) { return filename.slice(filename.lastIndexOf('.') + 1); }
// "sql.gz" spans a dot: recover the full extension from the known list.
function fullExtension(filename) {
  for (const ext of ['sql.gz', 'archive.gz', 'dump', 'rdb']) if (filename.endsWith('.' + ext)) return ext;
  return fileExtension(filename);
}

function createBackupService({ docker, DB_TYPES, HttpError, json, SECURITY_HEADERS, configFile, readBody, safeName }) {
  const stateFile = path.join(path.dirname(configFile), 'backups.json');
  const helperImage = process.env.BACKUP_HELPER_IMAGE || DEFAULT_HELPER_IMAGE;
  const jobTimeoutMs = intEnv('BACKUP_TIMEOUT_MS', 30 * 60 * 1000, 1000, 6 * 60 * 60 * 1000);
  const tickMs = intEnv('BACKUP_TICK_MS', 30000, 500, 3600000);

  // --- Configuration --------------------------------------------------------
  // Kept out of panel-config.json so the auth file's fixed schema (and its
  // fail-closed startup) never has to change for backup settings.
  const config = { datastores: [DEFAULT_DATASTORE], defaultDatastore: DEFAULT_DATASTORE, schedules: {} };

  function loadConfig() {
    let stored;
    try { stored = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
    catch (error) {
      if (error && error.code === 'ENOENT') return;
      console.error(`Cannot read ${stateFile}: ${error.message}. Backup settings start from defaults.`);
      return;
    }
    if (!stored || stored.version !== 1) return;
    if (Array.isArray(stored.datastores)) {
      const list = [];
      for (const entry of stored.datastores) {
        const value = typeof entry === 'string' ? normalizeDatastore(entry) : '';
        if (validDatastore(value) && !list.includes(value)) list.push(value);
        if (list.length >= 32) break;
      }
      if (list.length) config.datastores = list;
    }
    const fallback = typeof stored.defaultDatastore === 'string' ? normalizeDatastore(stored.defaultDatastore) : '';
    config.defaultDatastore = validDatastore(fallback) && config.datastores.includes(fallback) ? fallback : config.datastores[0];
    config.schedules = {};
    if (stored.schedules && typeof stored.schedules === 'object') {
      for (const [name, raw] of Object.entries(stored.schedules)) {
        if (!raw || typeof raw !== 'object' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) || name.length > 40) continue;
        const schedule = { enabled: Boolean(raw.enabled), dailyAt: validDailyAt(raw.dailyAt) ? raw.dailyAt : '02:00', keep: Number.isInteger(raw.keep) && raw.keep >= 1 && raw.keep <= 365 ? raw.keep : null, datastore: null, lastRun: Number.isFinite(raw.lastRun) && raw.lastRun > 0 ? raw.lastRun : null };
        if (typeof raw.datastore === 'string') {
          const ds = normalizeDatastore(raw.datastore);
          if (validDatastore(ds)) schedule.datastore = ds;
        }
        config.schedules[name] = schedule;
      }
    }
  }
  function saveConfig() {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, datastores: config.datastores, defaultDatastore: config.defaultDatastore, schedules: config.schedules }, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(stateFile, 0o600); } catch { /* best effort on exotic filesystems */ }
  }
  loadConfig();

  function resolveDatastore(requested) {
    if (requested === undefined || requested === null || requested === '') {
      if (!config.datastores.length) throw new HttpError(400, 'No storage directory is configured yet. Add one first.');
      return config.defaultDatastore;
    }
    const value = normalizeDatastore(requested);
    if (!validDatastore(value)) throw new HttpError(400, 'Storage directory must be an absolute path without ".." or ":" characters.');
    if (!config.datastores.includes(value)) throw new HttpError(400, `Unknown storage directory "${value}". Add it first.`);
    return value;
  }

  // --- Jobs -----------------------------------------------------------------
  const jobs = new Map();
  const activeByName = new Set();

  function jobView(job) {
    return { id: job.id, kind: job.kind, name: job.name, status: job.status, bytes: job.bytes, file: job.file || null, datastore: job.datastore || null, error: job.error, startedAt: job.startedAt };
  }
  function pruneJobs() {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.status !== 'running' && job.finishedAt && now - job.finishedAt > JOB_TTL_MS) jobs.delete(id);
    }
  }
  function startJob(kind, name, work) {
    const job = { id: crypto.randomBytes(8).toString('hex'), kind, name, status: 'running', bytes: 0, file: null, datastore: null, error: null, startedAt: Date.now(), finishedAt: null };
    jobs.set(job.id, job);
    (async () => {
      try {
        const result = await work(job);
        Object.assign(job, result, { status: 'done' });
      } catch (error) {
        job.status = 'error';
        job.error = error && error.message ? String(error.message).slice(0, 800) : 'Unexpected error.';
        console.error(`Backup ${kind} for ${name} failed: ${job.error}`);
      } finally {
        job.finishedAt = Date.now();
        pruneJobs();
      }
    })();
    return job;
  }

  // --- Docker helpers -------------------------------------------------------
  async function inspectInstallation(name) {
    let raw;
    try { raw = await docker(['inspect', '--type', 'container', name]); }
    catch (error) {
      if (error instanceof HttpError && error.status === 404) throw new HttpError(404, 'Managed database not found.');
      throw error;
    }
    let info;
    try { info = JSON.parse(raw)[0]; } catch { throw new HttpError(502, 'Docker returned an unreadable container description.'); }
    if (!info || !info.Config) throw new HttpError(404, 'Managed database not found.');
    const labels = info.Config.Labels || {};
    if (labels['database-panel.managed'] !== 'true') throw new HttpError(404, 'Managed database not found.');
    const type = labels['database-panel.type'];
    if (!DB_TYPES[type]) throw new HttpError(400, 'This container does not carry a supported database type label.');
    const env = {};
    for (const pair of info.Config.Env || []) {
      const at = pair.indexOf('=');
      if (at > 0) env[pair.slice(0, at)] = pair.slice(at + 1);
    }
    const volumes = (info.Mounts || []).filter(mount => mount.Type === 'volume').map(mount => mount.Name);
    return { name, type, env, args: info.Config.Cmd || [], running: Boolean(info.State && info.State.Running), volumes, dataPath: DB_TYPES[type].dataPath };
  }

  function helperArgs(datastore, script, { stdin = false, extraMounts = [] } = {}) {
    const args = ['run', '--rm'];
    if (stdin) args.push('-i');
    args.push('-v', `${datastore}:/backup`);
    for (const mount of extraMounts) args.push('-v', mount);
    args.push('--entrypoint', 'sh', helperImage, '-c', script);
    return args;
  }

  // --- Shell scripts (sentinel comments double as test hooks) ---------------
  function writeScript(filename, trailer) {
    // The panel appends "\n<trailer>\n" after the dump bytes; the helper
    // refuses to publish a file without it and strips it afterwards, so a
    // stream cut short never becomes a plausible-looking backup.
    return `# dockbase-write
set -e
umask 077
trailer='${trailer}'
part="/backup/.part.$$"
fin="/backup/${filename}"
trap 'rm -f "$part" "$part.tmp"' EXIT
cat > "$part"
if ! tail -c $(( \${#trailer} + 2 )) "$part" | grep -qF "$trailer"; then
  echo 'The backup stream ended before it was complete; no file was written.' >&2
  exit 1
fi
size=$(wc -c < "$part")
head -c $(( size - \${#trailer} - 2 )) "$part" > "$part.tmp"
mv "$part.tmp" "$fin"
rm -f "$part"
trap - EXIT
`;
  }
  function readScript(filename, token) {
    return `# dockbase-read
set -e
cat "/backup/${filename}"
printf '%s' '${token}'
read -r _ || true
`;
  }
  const LIST_SCRIPT = `# dockbase-list
for f in /backup/*; do
  [ -f "$f" ] || continue
  b=\${f##*/}
  case "$b" in
    *-????????-??????.sql.gz|*-????????-??????.dump|*-????????-??????.archive.gz|*-????????-??????.rdb) ;;
    *) continue ;;
  esac
  set -- $(stat -c '%s %Y' "$f" 2>/dev/null)
  [ "$#" -eq 2 ] || continue
  printf '%s|%s|%s\\n' "$b" "$1" "$2"
done`;
  function deleteScript(filename) {
    return `# dockbase-delete
rm -f "/backup/${filename}"`;
  }
  const MKDIR_SCRIPT = `# dockbase-mkdir
mkdir -p /backup
test -w /backup
echo ok`;
  function redisRestoreScript(filename, owner) {
    // A container launched with --appendonly yes loads the AOF set and
    // ignores dump.rdb, so the snapshot is installed both ways: as dump.rdb
    // (for appendonly-off setups) and as the base file of a fresh multi-part
    // AOF (manifest + base + empty incr), which is what an appendonly-on
    // server boots from.
    return `# dockbase-redis-restore
set -e
umask 077
part="/data/.restore.$$"
trap 'rm -f "$part"; rm -rf /data/appendonlydir' EXIT
cp "/backup/${filename}" "$part"
chown ${owner} "$part"
mv "$part" /data/dump.rdb
rm -rf /data/appendonly.aof /data/appendonlydir
mkdir -p /data/appendonlydir
chown ${owner} /data/appendonlydir
cp "/backup/${filename}" /data/appendonlydir/appendonly.aof.1.base.rdb
: > /data/appendonlydir/appendonly.aof.1.incr.aof
printf 'file appendonly.aof.1.base.rdb seq 1 type b\\nfile appendonly.aof.1.incr.aof seq 1 type i\\n' > /data/appendonlydir/appendonly.aof.manifest
chown ${owner} /data/appendonlydir/appendonly.aof.1.base.rdb /data/appendonlydir/appendonly.aof.1.incr.aof /data/appendonlydir/appendonly.aof.manifest
trap - EXIT
`;
  }

  function dumpScript(type, token, env) {
    const marker = `printf '%s' '${token}'\nread -r _ || true\n`;
    if (type === 'mysql' || type === 'mariadb') {
      const dbVar = type === 'mysql' ? 'MYSQL_DATABASE' : 'MARIADB_DATABASE';
      return `set -e
D=""
for c in mysqldump mariadb-dump; do command -v "$c" >/dev/null 2>&1 && D="$c" && break; done
if [ -z "$D" ]; then echo "Neither mysqldump nor mariadb-dump is available in this database container." >&2; exit 127; fi
if [ -z "\${${dbVar}}" ]; then echo "${dbVar} is not set on this container." >&2; exit 1; fi
GTID=""
if "$D" --help 2>/dev/null | grep -q -- "--set-gtid-purged"; then GTID="--set-gtid-purged=OFF"; fi
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkfifo "$dir/f"
( set +e; "$D" --single-transaction --quick --routines --events --triggers --hex-blob --no-tablespaces $GTID --databases "\${${dbVar}}" > "$dir/f"; echo $? > "$dir/rc" ) &
gzip -c < "$dir/f"
wait
rc=$(cat "$dir/rc" 2>/dev/null || echo 1)
if [ "$rc" != 0 ]; then echo "mysqldump failed with exit code $rc." >&2; exit 1; fi
${marker}`;
    }
    if (type === 'postgres') {
      return `set -e
if [ -z "$POSTGRES_DB" ]; then echo "POSTGRES_DB is not set on this container." >&2; exit 1; fi
pg_dump -U "\${POSTGRES_USER:-postgres}" -Fc "$POSTGRES_DB"
${marker}`;
    }
    if (type === 'mongodb') {
      return `set -e
if [ -z "$MONGO_INITDB_DATABASE" ]; then echo "MONGO_INITDB_DATABASE is not set on this container." >&2; exit 1; fi
mongodump --quiet --archive --gzip --db "$MONGO_INITDB_DATABASE" -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin
${marker}`;
    }
    if (type === 'redis') {
      // redis-cli only strips the replication EOF marker with ftruncate,
      // which cannot work when writing to stdout, so the dump goes to a
      // file first and is then streamed from there.
      return `set -e
d="/tmp/dockbase-rdb.$$"
trap 'rm -f "$d"' EXIT
redis-cli --rdb "$d"
cat "$d"
rm -f "$d"
trap - EXIT
${marker}`;
    }
    throw new HttpError(400, 'This database type cannot be backed up.');
  }
  function restoreScript(type) {
    if (type === 'mysql' || type === 'mariadb') {
      // gunzip runs as the first element of a foreground pipeline so it
      // inherits the exec stream: a background subshell would get /dev/null
      // as its standard input. Its exit code is captured separately so a
      // torn gzip stream is reported even when the client accepts the SQL
      // prefix.
      return `# dockbase restore
set -e
C=$(command -v mysql || command -v mariadb)
if [ -z "$C" ]; then echo "No mysql client is available in this database container." >&2; exit 127; fi
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
client_rc=0
( set +e; gunzip -c; echo $? > "$dir/rc" ) | "$C" -uroot || client_rc=$?
rc=$(cat "$dir/rc" 2>/dev/null || echo 1)
if [ "$rc" != 0 ]; then echo "The backup file could not be decompressed (gzip exit $rc)." >&2; exit 1; fi
if [ "$client_rc" != 0 ]; then echo "The restore command failed (exit $client_rc)." >&2; exit "$client_rc"; fi
`;
    }
    if (type === 'postgres') {
      return `# dockbase restore
set -e
pg_restore -U "\${POSTGRES_USER:-postgres}" -d "$POSTGRES_DB" --clean --if-exists --no-owner
`;
    }
    if (type === 'mongodb') {
      return `# dockbase restore
set -e
mongorestore --quiet --archive --gzip --drop -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin
`;
    }
    throw new HttpError(400, 'This database type cannot be restored.');
  }
  function execEnv(info) {
    const env = [];
    const push = (key, value) => { if (value !== undefined && value !== '') env.push(`${key}=${value}`); };
    if (info.type === 'mysql') { push('MYSQL_PWD', info.env.MYSQL_ROOT_PASSWORD); push('MYSQL_DATABASE', info.env.MYSQL_DATABASE); }
    else if (info.type === 'mariadb') { push('MYSQL_PWD', info.env.MARIADB_ROOT_PASSWORD); push('MARIADB_DATABASE', info.env.MARIADB_DATABASE); }
    else if (info.type === 'postgres') { push('POSTGRES_USER', info.env.POSTGRES_USER); push('POSTGRES_DB', info.env.POSTGRES_DB); }
    else if (info.type === 'mongodb') { push('MONGO_INITDB_ROOT_USERNAME', info.env.MONGO_INITDB_ROOT_USERNAME); push('MONGO_INITDB_ROOT_PASSWORD', info.env.MONGO_INITDB_ROOT_PASSWORD); push('MONGO_INITDB_DATABASE', info.env.MONGO_INITDB_DATABASE); }
    else if (info.type === 'redis') {
      const at = info.args.indexOf('--requirepass');
      if (at >= 0 && info.args[at + 1]) push('REDISCLI_AUTH', info.args[at + 1]);
    }
    return env;
  }

  // --- Streaming pumps ------------------------------------------------------
  // exec → helper (backup). Returns both exit codes plus stream diagnostics.
  function pumpBackup({ execArgs, helperArgs: hArgs, token, trailer, onBytes, timeoutMs }) {
    return new Promise(resolve => {
      const tokenBuf = Buffer.from(token, 'utf8');
      const exec = spawn('docker', execArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
      const helper = spawn('docker', hArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
      const state = { sawToken: false, bytes: 0, execErr: '', helperErr: '', spawnErr: null, timedOut: false, execClosed: false, helperClosed: false, execCode: null, helperCode: null, settled: false, aborted: false };
      let pending = Buffer.alloc(0);
      const finish = () => {
        if (state.settled || !state.execClosed || !state.helperClosed) return;
        state.settled = true;
        clearTimeout(timer);
        resolve(state);
      };
      const markExec = code => { if (state.execClosed) return; state.execClosed = true; state.execCode = code; finish(); };
      const markHelper = code => { if (state.helperClosed) return; state.helperClosed = true; state.helperCode = code; finish(); };
      const abortExec = () => { if (!state.execClosed && !state.aborted) { state.aborted = true; try { exec.kill('SIGKILL'); } catch {} } };
      const failHelper = () => { if (!state.helperClosed) { try { helper.stdin.destroy(); } catch {} try { helper.kill('SIGKILL'); } catch {} } };
      const timer = setTimeout(() => { state.timedOut = true; abortExec(); failHelper(); }, timeoutMs);

      exec.stdout.on('data', chunk => {
        if (state.sawToken || state.aborted) return;
        pending = Buffer.concat([pending, chunk]);
        const at = pending.indexOf(tokenBuf);
        if (at >= 0) {
          state.sawToken = true;
          const data = pending.subarray(0, at);
          pending = Buffer.alloc(0);
          if (data.length) { state.bytes += data.length; if (onBytes) onBytes(state.bytes); helper.stdin.write(data); }
          helper.stdin.write('\n' + trailer + '\n');
          helper.stdin.end();
          try { exec.stdin.write('ack\n'); exec.stdin.end(); } catch {}
        } else if (pending.length >= tokenBuf.length) {
          const keep = tokenBuf.length - 1;
          const data = pending.subarray(0, pending.length - keep);
          pending = pending.subarray(pending.length - keep);
          if (data.length) {
            state.bytes += data.length;
            if (onBytes) onBytes(state.bytes);
            if (!helper.stdin.write(data)) { exec.stdout.pause(); helper.stdin.once('drain', () => exec.stdout.resume()); }
          }
        }
      });
      exec.on('close', code => { markExec(code); if (!state.sawToken) failHelper(); });
      helper.on('close', code => { markHelper(code); if (!state.sawToken) abortExec(); });
      exec.on('error', error => { state.spawnErr = state.spawnErr || error; markExec(-1); });
      helper.on('error', error => { state.spawnErr = state.spawnErr || error; markHelper(-1); });
      exec.stdout.on('error', () => {});
      helper.stdout.on('data', () => {}); // helpers print nothing on success
      helper.stdout.on('error', () => {});
      exec.stderr.on('data', chunk => { state.execErr = (state.execErr + chunk).slice(0, 8192); });
      helper.stderr.on('data', chunk => { state.helperErr = (state.helperErr + chunk).slice(0, 8192); });
      exec.stdin.on('error', () => {});
      helper.stdin.on('error', () => {});
    });
  }

  // helper → sink (download or restore source). The helper waits for an
  // acknowledgement of the random token before it exits, so its output can
  // never be truncated by Docker's two-second stream close. The returned
  // promise carries .abort() (kill the helper) and .state (live view).
  function pumpFromHelper({ helperArgs: hArgs, token, timeoutMs, sink, onToken, onMissing }) {
    const tokenBuf = Buffer.from(token, 'utf8');
    const helper = spawn('docker', hArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    const state = { sawToken: false, bytes: 0, helperErr: '', spawnErr: null, timedOut: false, closed: false, helperCode: null, settled: false, aborted: false };
    let pending = Buffer.alloc(0);
    let abortFn = () => {};
    const promise = new Promise(resolve => {
      const finish = () => {
        if (state.settled || !state.closed) return;
        state.settled = true;
        clearTimeout(timer);
        resolve(state);
      };
      abortFn = () => { if (!state.closed && !state.aborted) { state.aborted = true; try { helper.kill('SIGKILL'); } catch {} } };
      const timer = setTimeout(() => { state.timedOut = true; abortFn(); }, timeoutMs);

      helper.stdout.on('data', chunk => {
        if (state.sawToken || state.aborted) return;
        pending = Buffer.concat([pending, chunk]);
        const at = pending.indexOf(tokenBuf);
        if (at >= 0) {
          state.sawToken = true;
          const data = pending.subarray(0, at);
          pending = Buffer.alloc(0);
          if (data.length) { state.bytes += data.length; if (!sink.write(data)) { helper.stdout.pause(); sink.once('drain', () => helper.stdout.resume()); } }
          try { helper.stdin.write('ack\n'); helper.stdin.end(); } catch {}
          if (onToken) onToken();
        } else if (pending.length >= tokenBuf.length) {
          const keep = tokenBuf.length - 1;
          const data = pending.subarray(0, pending.length - keep);
          pending = pending.subarray(pending.length - keep);
          if (data.length) { state.bytes += data.length; if (!sink.write(data)) { helper.stdout.pause(); sink.once('drain', () => helper.stdout.resume()); } }
        }
      });
      helper.on('close', code => {
        if (!state.sawToken && onMissing && state.bytes === 0 && !state.aborted && !state.timedOut) onMissing(code, state);
        state.closed = true; state.helperCode = code; finish();
      });
      helper.on('error', error => { state.spawnErr = state.spawnErr || error; state.closed = true; state.helperCode = -1; finish(); });
      helper.stdout.on('error', () => {});
      helper.stderr.on('data', chunk => { state.helperErr = (state.helperErr + chunk).slice(0, 8192); });
      helper.stdin.on('error', () => {});
    });
    promise.abort = () => abortFn();
    promise.state = state;
    return promise;
  }

  // --- Backup / restore operations -----------------------------------------
  async function performBackup(job, name, datastore) {
    const info = await inspectInstallation(name);
    if (!info.running) throw new HttpError(409, 'The container is not running. Start it before creating a backup.');
    const ext = EXT_BY_TYPE[info.type];
    if (!ext) throw new HttpError(400, 'This database type cannot be backed up.');
    const filename = `${name}-${stamp()}.${ext}`;
    const token = crypto.randomBytes(32).toString('hex');
    const trailer = crypto.randomBytes(32).toString('hex');
    const execArgs = ['exec', '-i'];
    for (const pair of execEnv(info)) execArgs.push('-e', pair);
    execArgs.push(name, 'sh', '-c', dumpScript(info.type, token, info.env));
    const result = await pumpBackup({
      execArgs,
      helperArgs: helperArgs(datastore, writeScript(filename, trailer), { stdin: true }),
      token,
      trailer,
      onBytes: bytes => { job.bytes = bytes; },
      timeoutMs: jobTimeoutMs,
    });
    if (result.spawnErr) throw new HttpError(502, result.spawnErr.code === 'ENOENT' ? 'Docker is not installed or is not on PATH.' : `Could not start Docker: ${result.spawnErr.message}`);
    if (result.timedOut) throw new HttpError(502, 'The backup timed out. Check the database container and try again.');
    const execFailed = result.execCode !== 0;
    const helperFailed = result.helperCode !== 0;
    const execDetail = (result.execErr || '').trim().slice(0, 400);
    const helperDetail = (result.helperErr || '').trim().slice(0, 400);
    if (execFailed && execDetail) throw new Error(`The database dump failed (exit ${result.execCode}). ${execDetail}`);
    if (helperFailed && helperDetail) throw new Error(`The backup file could not be written to the storage directory. ${helperDetail}`);
    if (!result.sawToken) throw new Error('The dump stream ended without its completion marker, so no backup file was written.');
    if (execFailed) throw new Error(`The database dump failed (exit ${result.execCode}).`);
    if (helperFailed) throw new Error('The backup file could not be written to the storage directory.');
    return { file: filename, datastore, bytes: result.bytes };
  }

  async function performRestore(job, name, datastore, filename) {
    const info = await inspectInstallation(name);
    const ext = fullExtension(filename);
    if (EXT_BY_TYPE[info.type] !== ext) {
      throw new HttpError(400, `"${filename}" is not a ${info.type} backup and cannot be restored into ${name}.`);
    }
    if (!info.running) throw new HttpError(409, 'The container is not running. Start it before restoring a backup.');
    if (info.type === 'redis') return performRedisRestore(info, datastore, filename);
    const token = crypto.randomBytes(32).toString('hex');
    const execArgs = ['exec', '-i'];
    for (const pair of execEnv(info)) execArgs.push('-e', pair);
    execArgs.push(name, 'sh', '-c', restoreScript(info.type));
    const exec = spawn('docker', execArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
    let execCode = null;
    let execErr = '';
    let execTimedOut = false;
    const execClosed = new Promise(resolve => {
      exec.on('close', code => { execCode = code; resolve(); });
      exec.on('error', error => { execErr = execErr || error.message; execCode = -1; resolve(); });
    });
    exec.stderr.on('data', chunk => { execErr = (execErr + chunk).slice(0, 8192); });
    exec.stdin.on('error', () => {});
    const execTimer = setTimeout(() => { execTimedOut = true; try { exec.kill('SIGKILL'); } catch {} }, jobTimeoutMs);
    const pump = pumpFromHelper({
      helperArgs: helperArgs(datastore, readScript(filename, token), { stdin: true }),
      token,
      timeoutMs: jobTimeoutMs,
      sink: exec.stdin,
      onToken: () => { try { exec.stdin.end(); } catch {} },
      onMissing: () => { if (!pump.state.sawToken) { try { exec.kill('SIGKILL'); } catch {} } },
    });
    // Either side can die first: a failed restore command stops the pump, and
    // a dead helper must not leave the restore command waiting on stdin.
    exec.on('close', () => { if (!pump.state.sawToken) pump.abort(); });
    const result = await pump;
    if (!result.sawToken) { try { exec.kill('SIGKILL'); } catch {} }
    await execClosed;
    clearTimeout(execTimer);
    if (result.spawnErr) throw new HttpError(502, result.spawnErr.code === 'ENOENT' ? 'Docker is not installed or is not on PATH.' : `Could not start Docker: ${result.spawnErr.message}`);
    if (result.timedOut) throw new HttpError(502, 'Timed out while reading the backup file from the storage directory.');
    if (execTimedOut) throw new HttpError(502, 'The restore command timed out.');
    const execFailed = execCode !== 0;
    const execDetail = execErr.trim().slice(0, 400);
    if (execFailed && execDetail) throw new Error(`The restore command failed (exit ${execCode}). ${execDetail}`);
    if (!result.sawToken) {
      const helperDetail = result.helperErr.trim().slice(0, 400);
      throw new Error(`The backup file could not be read from the storage directory.${helperDetail ? ' ' + helperDetail : ''}`);
    }
    if (execFailed) throw new Error(`The restore command failed (exit ${execCode}).`);
    if (result.helperCode !== 0) throw new Error('The backup file could not be read from the storage directory.');
    return { file: filename, datastore, bytes: result.bytes };
  }

  async function performRedisRestore(info, datastore, filename) {
    // The running container tells us the owner of /data; the swap happens
    // while it is stopped, and appendonly files are removed after dump.rdb is
    // in place because Redis boots from the AOF when both exist.
    let owner;
    try { owner = (await docker(['exec', info.name, 'stat', '-c', '%u:%g', info.dataPath])).trim(); }
    catch (error) {
      if (error instanceof HttpError && /not running/i.test(error.message)) throw new HttpError(409, 'The container is not running. Start it before restoring a Redis backup.');
      throw error;
    }
    if (!OWNER_RE.test(owner)) throw new HttpError(502, `Docker returned an unexpected owner for ${info.dataPath}.`);
    const volume = info.volumes.includes(`${info.name}-data`) ? `${info.name}-data` : info.volumes[0];
    if (!volume) throw new HttpError(409, 'No data volume is attached to this container.');
    let stopped = false;
    try {
      await docker(['stop', '--time', '10', info.name], 60000);
      stopped = true;
      await docker(helperArgs(datastore, redisRestoreScript(filename, owner), { extraMounts: [`${volume}:${info.dataPath}`] }), 120000);
    } finally {
      if (stopped) {
        try { await docker(['start', info.name], 60000); }
        catch (error) { throw new HttpError(502, `The backup file was written but the container did not start again: ${error.message}`); }
      }
    }
    return { file: filename, datastore, bytes: 0 };
  }

  async function beginBackup(name, datastore, { scheduled = false, keep = null } = {}) {
    if (activeByName.has(name)) throw new HttpError(409, `A backup or restore for "${name}" is already in progress.`);
    activeByName.add(name);
    let job;
    try {
      const resolved = resolveDatastore(datastore);
      await inspectInstallation(name); // fail with 404/400 before a job exists
      job = startJob('backup', name, async active => {
        active.datastore = resolved;
        try {
          const result = await performBackup(active, name, resolved);
          if (scheduled && keep) await pruneOldBackups(name, resolved, keep);
          return result;
        } finally {
          activeByName.delete(name);
        }
      });
    } catch (error) {
      activeByName.delete(name);
      throw error;
    }
    return job;
  }
  async function beginRestore(name, datastore, filename) {
    if (!FILE_RE.test(filename)) throw new HttpError(400, 'Invalid backup file name.');
    if (activeByName.has(name)) throw new HttpError(409, `A backup or restore for "${name}" is already in progress.`);
    activeByName.add(name);
    let job;
    try {
      const resolved = resolveDatastore(datastore);
      const info = await inspectInstallation(name);
      if (EXT_BY_TYPE[info.type] !== fullExtension(filename)) {
        throw new HttpError(400, `"${filename}" is not a ${info.type} backup and cannot be restored into ${name}.`);
      }
      job = startJob('restore', name, async active => {
        active.datastore = resolved;
        try { return await performRestore(active, name, resolved, filename); }
        finally { activeByName.delete(name); }
      });
    } catch (error) {
      activeByName.delete(name);
      throw error;
    }
    return job;
  }

  async function listBackups(datastore) {
    const output = await docker(helperArgs(datastore, LIST_SCRIPT), 120000);
    const backups = [];
    for (const line of output ? output.split('\n') : []) {
      const third = line.lastIndexOf('|');
      if (third < 0) continue;
      const second = line.lastIndexOf('|', third - 1);
      if (second < 0) continue;
      const name = line.slice(0, second);
      const size = Number(line.slice(second + 1, third));
      const mtime = Number(line.slice(third + 1));
      if (!FILE_RE.test(name) || !Number.isSafeInteger(size) || size < 0 || !Number.isFinite(mtime)) continue;
      backups.push({ name, size, modifiedAt: mtime });
    }
    backups.sort((a, b) => b.modifiedAt - a.modifiedAt || (a.name < b.name ? 1 : -1));
    return backups;
  }

  async function pruneOldBackups(name, datastore, keep) {
    const files = await listBackups(datastore);
    const mine = files.filter(file => file.name.startsWith(`${name}-`)).sort((a, b) => (a.name < b.name ? 1 : -1)); // timestamp in the name sorts oldest last
    const excess = mine.slice(keep);
    let pruned = 0;
    for (const file of excess) {
      try { await docker(helperArgs(datastore, deleteScript(file.name))); pruned += 1; }
      catch (error) { console.error(`Could not prune old backup ${file.name}: ${error.message}`); }
    }
    return pruned;
  }

  // --- Scheduler ------------------------------------------------------------
  let tickTimer = null;
  let ticking = false;
  function dueTimestamp(dailyAt, now) {
    const [hours, minutes] = dailyAt.split(':').map(Number);
    const due = new Date(now);
    due.setHours(hours, minutes, 0, 0);
    return due.getTime();
  }
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const now = Date.now();
      for (const [name, schedule] of Object.entries(config.schedules)) {
        if (!schedule.enabled || !validDailyAt(schedule.dailyAt)) continue;
        const due = dueTimestamp(schedule.dailyAt, now);
        if (now < due) continue;
        if (schedule.lastRun && schedule.lastRun >= due) continue;
        if (activeByName.has(name)) continue; // a manual run is in flight: retry next tick
        const claim = () => { schedule.lastRun = now; try { saveConfig(); } catch (error) { console.error(`Could not save backup schedule state: ${error.message}`); } };
        try {
          await beginBackup(name, schedule.datastore || config.defaultDatastore, { scheduled: true, keep: schedule.keep });
          claim();
        } catch (error) {
          // Claim anything except a transient conflict, so a stopped or missing
          // container is reported once instead of on every tick.
          claim();
          console.error(`Scheduled backup for ${name} did not start: ${error.message}`);
        }
      }
    } catch (error) {
      console.error(`Backup scheduler error: ${error.message}`);
    } finally {
      ticking = false;
    }
  }
  function startScheduler() {
    if (tickTimer) return;
    tickTimer = setInterval(tick, tickMs);
  }
  function stopScheduler() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  // --- HTTP -----------------------------------------------------------------
  function scheduleView(name, schedule) {
    return { name, enabled: Boolean(schedule.enabled), dailyAt: schedule.dailyAt, keep: schedule.keep, datastore: schedule.datastore || null, lastRun: schedule.lastRun || null };
  }

  async function download(req, res, datastore, filename) {
    if (!FILE_RE.test(filename)) throw new HttpError(400, 'Invalid backup file name.');
    const token = crypto.randomBytes(32).toString('hex');
    let missing = false;
    const ensureHeaders = () => {
      if (!res.headersSent) {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename="${filename}"`,
          'cache-control': 'no-store',
        });
      }
    };
    const sink = {
      write: chunk => { ensureHeaders(); return res.write(chunk); },
      once: (event, callback) => res.once(event, callback),
    };
    const pump = pumpFromHelper({
      helperArgs: helperArgs(datastore, readScript(filename, token), { stdin: true }),
      token,
      timeoutMs: jobTimeoutMs,
      sink,
      onToken: () => { ensureHeaders(); if (!res.writableEnded) res.end(); },
      onMissing: () => { missing = true; },
    });
    // A browser that walks away must not keep the helper container reading.
    res.on('close', () => { if (!res.writableEnded) pump.abort(); });
    const result = await pump;
    if (result.spawnErr) {
      if (!res.headersSent) throw new HttpError(502, result.spawnErr.code === 'ENOENT' ? 'Docker is not installed or is not on PATH.' : `Could not start Docker: ${result.spawnErr.message}`);
      res.destroy();
      return;
    }
    if (!res.headersSent) {
      if (result.timedOut) throw new HttpError(502, 'Reading the backup file timed out.');
      if (missing || (!result.sawToken && result.bytes === 0)) {
        const detail = result.helperErr.trim();
        throw new HttpError(404, `Backup file not found.${detail ? ' ' + detail.slice(0, 300) : ''}`);
      }
      throw new HttpError(502, 'The backup file could not be read completely.');
    }
    // Headers are already on the wire: never deliver a silently truncated file.
    if (!result.sawToken || result.timedOut || result.helperCode !== 0) res.destroy();
    else if (!res.writableEnded) res.end();
  }

  async function handle(req, res, pathname) {
    const url = new URL(req.url, 'http://localhost');
    const query = url.searchParams;

    if (pathname === '/api/backups') {
      if (req.method === 'GET') {
        json(res, 200, {
          datastores: [...config.datastores],
          default: config.defaultDatastore,
          schedules: Object.entries(config.schedules).map(([name, schedule]) => scheduleView(name, schedule)),
        });
        return true;
      }
      if (req.method === 'POST') {
        const input = await readBody(req);
        const name = safeName(input.name ?? '', 'Container name');
        const job = await beginBackup(name, input.datastore);
        json(res, 202, jobView(job));
        return true;
      }
      if (req.method === 'DELETE') {
        const datastore = resolveDatastore(query.get('datastore'));
        const filename = query.get('file') || '';
        if (!FILE_RE.test(filename)) throw new HttpError(400, 'Invalid backup file name.');
        await docker(helperArgs(datastore, deleteScript(filename)));
        json(res, 200, { ok: true });
        return true;
      }
      return false;
    }
    if (pathname === '/api/backups/restore' && req.method === 'POST') {
      const input = await readBody(req);
      const name = safeName(input.name ?? '', 'Container name');
      const filename = typeof input.file === 'string' ? input.file : '';
      const job = await beginRestore(name, input.datastore, filename);
      json(res, 202, jobView(job));
      return true;
    }
    if (pathname === '/api/backups/list' && req.method === 'GET') {
      const datastore = resolveDatastore(query.get('datastore'));
      const backups = await listBackups(datastore);
      json(res, 200, { datastore, backups });
      return true;
    }
    if (pathname === '/api/backups/download' && req.method === 'GET') {
      const datastore = resolveDatastore(query.get('datastore'));
      const filename = query.get('file') || '';
      await download(req, res, datastore, filename);
      return true;
    }
    if (pathname === '/api/backups/datastores') {
      if (req.method === 'GET') {
        json(res, 200, { datastores: [...config.datastores], default: config.defaultDatastore });
        return true;
      }
      if (req.method === 'POST') {
        const input = await readBody(req);
        const value = typeof input.path === 'string' ? normalizeDatastore(input.path) : '';
        if (!validDatastore(value)) throw new HttpError(400, 'Storage directory must be an absolute path without ".." or ":" characters.');
        if (config.datastores.includes(value)) throw new HttpError(409, `"${value}" is already a storage directory.`);
        if (config.datastores.length >= 32) throw new HttpError(400, 'At most 32 storage directories can be configured.');
        // Prove the directory exists (the bind mount creates it) and is writable.
        try { await docker(helperArgs(value, MKDIR_SCRIPT), 120000); }
        catch (error) { throw new HttpError(502, `Could not prepare "${value}": ${error.message}`); }
        config.datastores.push(value);
        if (!config.defaultDatastore) config.defaultDatastore = value;
        saveConfig();
        json(res, 201, { datastores: [...config.datastores], default: config.defaultDatastore });
        return true;
      }
      if (req.method === 'DELETE') {
        const value = normalizeDatastore(query.get('path') || '');
        if (!validDatastore(value) || !config.datastores.includes(value)) throw new HttpError(404, 'Storage directory not found.');
        config.datastores = config.datastores.filter(entry => entry !== value);
        if (config.defaultDatastore === value) config.defaultDatastore = config.datastores[0] || '';
        for (const schedule of Object.values(config.schedules)) if (schedule.datastore === value) schedule.datastore = null;
        saveConfig();
        json(res, 200, { datastores: [...config.datastores], default: config.defaultDatastore, removed: value });
        return true;
      }
      return false;
    }
    if (pathname.startsWith('/api/backups/jobs/')) {
      const id = pathname.slice('/api/backups/jobs/'.length);
      if (!/^[a-f0-9]{16}$/.test(id)) throw new HttpError(404, 'Backup job not found.');
      const job = jobs.get(id);
      if (!job) throw new HttpError(404, 'Backup job not found.');
      if (req.method === 'GET') { json(res, 200, jobView(job)); return true; }
      if (req.method === 'DELETE') { jobs.delete(id); json(res, 200, { ok: true }); return true; }
      return false;
    }
    if (pathname === '/api/backups/schedules' && req.method === 'GET') {
      pruneJobs();
      json(res, 200, { schedules: Object.entries(config.schedules).map(([name, schedule]) => scheduleView(name, schedule)) });
      return true;
    }
    if (pathname.startsWith('/api/backups/schedules/') && req.method === 'POST') {
      const name = safeName(pathname.slice('/api/backups/schedules/'.length), 'Container name');
      const input = await readBody(req);
      await inspectInstallation(name); // 404 for anything not managed
      const current = config.schedules[name] || { enabled: false, dailyAt: '02:00', keep: null, datastore: null, lastRun: null };
      const schedule = { ...current };
      if (input.enabled !== undefined) schedule.enabled = Boolean(input.enabled);
      if (input.dailyAt !== undefined) {
        if (!validDailyAt(input.dailyAt)) throw new HttpError(400, 'Daily time must be formatted as HH:MM (for example 02:00).');
        schedule.dailyAt = input.dailyAt;
        if (schedule.enabled) schedule.lastRun = null; // a new time is due again
      }
      if (input.keep !== undefined && input.keep !== null) {
        const keep = Number(input.keep);
        if (!Number.isInteger(keep) || keep < 1 || keep > 365) throw new HttpError(400, 'Keep must be a whole number of backups between 1 and 365.');
        schedule.keep = keep;
      }
      if (input.datastore !== undefined && input.datastore !== null && input.datastore !== '') {
        schedule.datastore = resolveDatastore(input.datastore);
      }
      config.schedules[name] = schedule;
      saveConfig();
      json(res, 200, { schedule: scheduleView(name, schedule) });
      return true;
    }
    return false;
  }

  return { handle, startScheduler, stopScheduler, _internal: { config, stateFile }, _scripts: { writeScript, readScript, dumpScript, restoreScript, redisRestoreScript, LIST_SCRIPT, deleteScript, MKDIR_SCRIPT, helperArgs } };
}

module.exports = { createBackupService, DEFAULT_DATASTORE, FILE_RE, EXT_BY_TYPE };
