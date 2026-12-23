const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Backups stream dump data database container → panel → helper container, and
// the helper only publishes a file that ends with its random trailer. The fake
// docker below speaks that protocol end to end: the exec side prints a fixed
// payload plus the panel's random marker and waits for the acknowledgement;
// the run side verifies the trailer before publishing, and serves reads with
// the same marker handshake. The payload therefore round-trips byte for byte
// through backup, download and restore.

const key = 'test-panel-key';
let server, base, tmp, calls, datastore;

const PAYLOAD = 'FAKE-DUMP-CONTENT';

function fakeDocker() {
  return `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
script=""; mount=""; prev=""
for a in "$@"; do
  case "$prev" in
    -c) script="$a" ;;
    -v) mount="$a" ;;
  esac
  prev="$a"
done
case "$1" in
  inspect)
    name="\${!#}"
    case "$name" in
      mysql-test|slow-test)
        printf '%s' '[{"Config":{"Labels":{"database-panel.managed":"true","database-panel.type":"mysql"},"Env":["MYSQL_ROOT_PASSWORD=rootpw","MYSQL_DATABASE=p2p","MYSQL_USER=p2p","MYSQL_PASSWORD=app"],"Args":[]},"State":{"Running":true},"Mounts":[{"Type":"volume","Name":"mysql-test-data"}]}]' ;;
      *)
        echo "Error: No such container: $name" >&2
        exit 1 ;;
    esac ;;
  exec)
    cname=""
    prev=""
    for a in "$@"; do
      if [[ "$a" == "sh" ]]; then cname="$prev"; fi
      prev="$a"
    done
    case "$script" in
      *'# dockbase restore'*)
        cat > "$(dirname "$0")/restore-$cname.out"
        exit 0 ;;
      *)
        token=$(printf '%s' "$script" | sed -n "s/.*printf '%s' '\\([0-9a-f]\\{64\\}\\)'.*/\\1/p" | head -n1)
        if [[ -z "$token" ]]; then echo 'fake docker: no marker in dump script' >&2; exit 1; fi
        case "$cname" in slow-*) sleep 2 ;; esac
        printf '${PAYLOAD}'
        printf '%s' "$token"
        read -r _ || exit 1
        exit 0 ;;
    esac ;;
  run)
    host="\${mount%%:*}"
    case "$script" in
      *'# dockbase-write'*)
        mkdir -p "$host" || exit 1
        trailer=$(printf '%s' "$script" | sed -n "s/^trailer='\\([0-9a-f]*\\)'.*/\\1/p")
        fname=$(printf '%s' "$script" | sed -n 's|.*fin="/backup/\\([^"]*\\)".*|\\1|p')
        part="$host/.part.$$"
        cat > "$part"
        if tail -c $(( \${#trailer} + 2 )) "$part" | grep -qF "$trailer"; then
          size=$(wc -c < "$part")
          head -c $(( size - \${#trailer} - 2 )) "$part" > "$part.tmp" && mv "$part.tmp" "$host/$fname" && rm -f "$part" && exit 0
        fi
        rm -f "$part"
        echo 'fake helper: incomplete stream' >&2
        exit 1 ;;
      *'# dockbase-read'*)
        fname=$(printf '%s' "$script" | sed -n 's|.*cat "/backup/\\([^"]*\\)".*|\\1|p')
        token=$(printf '%s' "$script" | sed -n "s/.*printf '%s' '\\([0-9a-f]*\\)'.*/\\1/p")
        if [[ ! -f "$host/$fname" ]]; then echo "cat: can't open '$fname': No such file or directory" >&2; exit 1; fi
        cat "$host/$fname"
        printf '%s' "$token"
        read -r _ || true
        exit 0 ;;
      *'# dockbase-list'*)
        mkdir -p "$host"
        for f in "$host"/*; do
          [[ -f "$f" ]] || continue
          b=\${f##*/}
          case "$b" in
            *-????????-??????.sql.gz|*-????????-??????.dump|*-????????-??????.archive.gz|*-????????-??????.rdb) ;;
            *) continue ;;
          esac
          set -- $(stat -c '%s %Y' "$f" 2>/dev/null)
          [[ "$#" -eq 2 ]] || continue
          printf '%s|%s|%s\\n' "$b" "$1" "$2"
        done
        exit 0 ;;
      *'# dockbase-delete'*)
        fname=$(printf '%s' "$script" | sed -n 's|.*rm -f "/backup/\\([^"]*\\)".*|\\1|p')
        rm -f "$host/$fname"
        exit 0 ;;
      *'# dockbase-mkdir'*)
        mkdir -p "$host" && test -w "$host" && echo ok && exit 0 ;;
      *)
        echo "fake docker: unexpected run script: $script" >&2
        exit 1 ;;
    esac ;;
  *)
    exit 0 ;;
esac
`;
}

async function api(pathname, { token = key, ...options } = {}) {
  const headers = { 'content-type': 'application/json', ...(options.headers || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${pathname}`, { ...options, headers });
  return { status: response.status, body: await response.json().catch(() => ({})), headers: response.headers };
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForJob(id, timeoutMs = 10000) {
  const started = Date.now();
  for (;;) {
    const response = await api(`/api/backups/jobs/${id}`);
    if (response.status === 200 && response.body.status !== 'running') return response.body;
    if (Date.now() - started > timeoutMs) throw new Error(`job ${id} did not settle: ${JSON.stringify(response.body)}`);
    await sleep(120);
  }
}
async function waitFor(predicate, timeoutMs = 8000, label = 'condition') {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(200);
  }
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockbase-backup-test-'));
  calls = path.join(tmp, 'calls.log');
  fs.writeFileSync(calls, '');
  datastore = path.join(tmp, 'datastore');
  const fake = path.join(tmp, 'docker');
  fs.writeFileSync(fake, fakeDocker());
  fs.chmodSync(fake, 0o755);

  const port = 23000 + Math.floor(Math.random() * 1000);
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.js'], {
    env: {
      ...process.env,
      PORT: String(port),
      PANEL_TOKEN: key,
      PANEL_CONFIG_FILE: path.join(tmp, 'panel-config.json'),
      BACKUP_TICK_MS: '500',
      PATH: `${tmp}:${process.env.PATH}`,
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
    await sleep(100);
  }
});

after(() => {
  server?.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('backup endpoints require authentication', async () => {
  assert.equal((await api('/api/backups', { token: '' })).status, 401);
  assert.equal((await api('/api/backups', { token: '', method: 'POST', body: JSON.stringify({ name: 'mysql-test' }) })).status, 401);
  assert.equal((await api('/api/backups/list', { token: '' })).status, 401);
  assert.equal((await api('/api/backups/download?file=x', { token: '' })).status, 401);
  const authed = await api('/api/backups');
  assert.equal(authed.status, 200);
  assert.equal(authed.headers.get('x-content-type-options'), 'nosniff');
});

test('the default VPS storage directory is offered and more can be added', async () => {
  const overview = await api('/api/backups');
  assert.deepEqual(overview.body.datastores, ['/srv/dockbase-backups']);
  assert.equal(overview.body.default, '/srv/dockbase-backups');

  assert.equal((await api('/api/backups/datastores', { method: 'POST', body: JSON.stringify({ path: 'relative/path' }) })).status, 400);
  assert.equal((await api('/api/backups/datastores', { method: 'POST', body: JSON.stringify({ path: '/srv/../etc' }) })).status, 400);
  assert.equal((await api('/api/backups/datastores', { method: 'POST', body: JSON.stringify({ path: 'http://evil' }) })).status, 400);
  assert.equal((await api('/api/backups/datastores', { method: 'POST', body: JSON.stringify({ path: '/srv/a:b' }) })).status, 400);

  const added = await api('/api/backups/datastores', { method: 'POST', body: JSON.stringify({ path: datastore }) });
  assert.equal(added.status, 201);
  assert.ok(added.body.datastores.includes(datastore));
  assert.equal((await api('/api/backups/datastores', { method: 'POST', body: JSON.stringify({ path: datastore }) })).status, 409);
});

test('creates a backup through the marker/trailer protocol', async () => {
  const started = await api('/api/backups', { method: 'POST', body: JSON.stringify({ name: 'mysql-test', datastore }) });
  assert.equal(started.status, 202);
  assert.equal(started.body.status, 'running');
  assert.equal(started.body.kind, 'backup');

  const job = await waitForJob(started.body.id);
  assert.equal(job.status, 'done', job.error || '');
  assert.match(job.file, /^mysql-test-\d{8}-\d{6}\.sql\.gz$/);
  assert.equal(job.bytes, PAYLOAD.length);
  assert.equal(job.datastore, datastore);

  // The published file is exactly the payload: marker stripped by the panel,
  // trailer stripped by the helper.
  const stored = fs.readFileSync(path.join(datastore, job.file), 'utf8');
  assert.equal(stored, PAYLOAD);
  assert.ok(!stored.includes(job.id), 'no protocol bytes leak into the file');

  // Delivery acknowledgement drops the job from memory.
  assert.equal((await api(`/api/backups/jobs/${job.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await api(`/api/backups/jobs/${job.id}`)).status, 404);
});

test('lists the stored file with its size', async () => {
  const listed = await api(`/api/backups/list?datastore=${encodeURIComponent(datastore)}`);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.backups.length, 1);
  assert.equal(listed.body.backups[0].size, PAYLOAD.length);
  assert.match(listed.body.backups[0].name, /^mysql-test-\d{8}-\d{6}\.sql\.gz$/);
  assert.ok(listed.body.backups[0].modifiedAt > 0);
});

test('downloads the exact file bytes', async () => {
  const listed = await api(`/api/backups/list?datastore=${encodeURIComponent(datastore)}`);
  const file = listed.body.backups[0].name;
  const response = await fetch(`${base}/api/backups/download?datastore=${encodeURIComponent(datastore)}&file=${encodeURIComponent(file)}`, {
    headers: { authorization: `Bearer ${key}` },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), new RegExp(`filename="${file}"`));
  assert.equal(await response.text(), PAYLOAD);

  const missing = await fetch(`${base}/api/backups/download?datastore=${encodeURIComponent(datastore)}&file=${encodeURIComponent('mysql-test-20260101-000000.sql.gz')}`, {
    headers: { authorization: `Bearer ${key}` },
  });
  assert.equal(missing.status, 404);
  assert.equal((await api(`/api/backups/download?datastore=${encodeURIComponent(datastore)}&file=${encodeURIComponent('../../etc/passwd')}`)).status, 400);
});

test('restores a backup into the database', async () => {
  const listed = await api(`/api/backups/list?datastore=${encodeURIComponent(datastore)}`);
  const file = listed.body.backups[0].name;
  const started = await api('/api/backups/restore', { method: 'POST', body: JSON.stringify({ name: 'mysql-test', datastore, file }) });
  assert.equal(started.status, 202);
  const job = await waitForJob(started.body.id);
  assert.equal(job.status, 'done', job.error || '');
  assert.equal(job.kind, 'restore');

  // The restore exec received the exact file contents on stdin.
  const restored = fs.readFileSync(path.join(tmp, 'restore-mysql-test.out'), 'utf8');
  assert.equal(restored, PAYLOAD);
});

test('refuses restores that do not match the engine type or name rules', async () => {
  const listed = await api(`/api/backups/list?datastore=${encodeURIComponent(datastore)}`);
  const file = listed.body.backups[0].name;
  // .dump is a PostgreSQL backup: MySQL must reject it before Docker runs.
  const wrongType = await api('/api/backups/restore', { method: 'POST', body: JSON.stringify({ name: 'mysql-test', datastore, file: 'mysql-test-20260101-000000.dump' }) });
  assert.equal(wrongType.status, 400);
  assert.match(wrongType.body.error, /not a mysql backup/);
  const traversal = await api('/api/backups/restore', { method: 'POST', body: JSON.stringify({ name: 'mysql-test', datastore, file: '../../etc/passwd' }) });
  assert.equal(traversal.status, 400);
  const unmanaged = await api('/api/backups/restore', { method: 'POST', body: JSON.stringify({ name: 'mysql-test', datastore, file }) });
  assert.equal(unmanaged.status, 202, 'sanity: the valid restore still starts');
  await waitForJob(unmanaged.body.id);
});

test('deletes a backup file from the storage directory', async () => {
  const listed = await api(`/api/backups/list?datastore=${encodeURIComponent(datastore)}`);
  const file = listed.body.backups[0].name;
  const deleted = await api(`/api/backups?datastore=${encodeURIComponent(datastore)}&file=${encodeURIComponent(file)}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  assert.ok(!fs.existsSync(path.join(datastore, file)));
  assert.equal((await api(`/api/backups?datastore=${encodeURIComponent(datastore)}&file=${encodeURIComponent(file)}`, { method: 'DELETE' })).status, 200, 'deleting again is idempotent');
  assert.equal((await api(`/api/backups?datastore=${encodeURIComponent(datastore)}&file=${encodeURIComponent('../escape.sql.gz')}`, { method: 'DELETE' })).status, 400);
  const after = await api(`/api/backups/list?datastore=${encodeURIComponent(datastore)}`);
  assert.equal(after.body.backups.length, 0);
});

test('rejects unknown installations and overlapping runs', async () => {
  assert.equal((await api('/api/backups', { method: 'POST', body: JSON.stringify({ name: 'nope' }) })).status, 404);
  assert.equal((await api('/api/backups', { method: 'POST', body: JSON.stringify({ name: '../evil' }) })).status, 400);

  const first = await api('/api/backups', { method: 'POST', body: JSON.stringify({ name: 'slow-test', datastore }) });
  assert.equal(first.status, 202);
  const conflict = await api('/api/backups', { method: 'POST', body: JSON.stringify({ name: 'slow-test', datastore }) });
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.error, /already in progress/);

  const job = await waitForJob(first.body.id);
  assert.equal(job.status, 'done', job.error || '');
  assert.match(job.file, /^slow-test-/);
});

test('a schedule runs automatically, prunes to “keep”, and does not repeat', async () => {
  // Seed an older backup so the keep=1 cleanup has something to delete.
  const older = path.join(datastore, 'mysql-test-20200101-000000.sql.gz');
  fs.writeFileSync(older, 'OLD');

  const saved = await api('/api/backups/schedules/mysql-test', {
    method: 'POST',
    body: JSON.stringify({ enabled: true, dailyAt: '00:00', keep: 1, datastore }),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.schedule.enabled, true);
  assert.equal(saved.body.schedule.dailyAt, '00:00');
  assert.equal(saved.body.schedule.keep, 1);

  // dailyAt 00:00 is always already due, so the 500 ms tick fires the backup.
  await waitFor(async () => {
    const listed = await api(`/api/backups/list?datastore=${encodeURIComponent(datastore)}`);
    return listed.body.backups.some(entry => /^mysql-test-\d{8}-\d{6}\.sql\.gz$/.test(entry.name) && entry.name !== older.replace(datastore + path.sep, ''));
  }, 8000, 'the scheduled backup to appear');

  await waitFor(async () => !fs.existsSync(older), 8000, 'the old backup to be pruned');

  const schedules = await api('/api/backups/schedules');
  const schedule = schedules.body.schedules.find(entry => entry.name === 'mysql-test');
  assert.ok(schedule.lastRun > 0, 'the run is recorded');

  // Several more ticks must not create a second backup for the same day.
  const before = fs.readdirSync(datastore).filter(name => name.startsWith('mysql-test-')).length;
  await sleep(1600);
  const after = fs.readdirSync(datastore).filter(name => name.startsWith('mysql-test-')).length;
  assert.equal(after, before, 'the schedule runs once per day');
  assert.equal(before, 1, 'only the newest mysql-test backup is kept');
});

test('schedule settings are validated', async () => {
  assert.equal((await api('/api/backups/schedules/mysql-test', { method: 'POST', body: JSON.stringify({ dailyAt: '25:00' }) })).status, 400);
  assert.equal((await api('/api/backups/schedules/mysql-test', { method: 'POST', body: JSON.stringify({ keep: 0 }) })).status, 400);
  assert.equal((await api('/api/backups/schedules/mysql-test', { method: 'POST', body: JSON.stringify({ keep: 999 }) })).status, 400);
  assert.equal((await api('/api/backups/schedules/ghost-test', { method: 'POST', body: JSON.stringify({ enabled: true }) })).status, 404);
  assert.equal((await api('/api/backups/schedules/mysql-test', { method: 'POST', body: JSON.stringify({ enabled: false }) })).status, 200);
  const schedules = await api('/api/backups/schedules');
  assert.equal(schedules.body.schedules.find(entry => entry.name === 'mysql-test').enabled, false);
});

test('removing a storage directory keeps its files on disk', async () => {
  const before = fs.readdirSync(datastore);
  assert.ok(before.length > 0, 'files exist before removal');
  const removed = await api(`/api/backups/datastores?path=${encodeURIComponent(datastore)}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.ok(!removed.body.datastores.includes(datastore));
  assert.deepEqual(fs.readdirSync(datastore), before, 'the files were not touched');

  const listed = await api(`/api/backups/list?datastore=${encodeURIComponent(datastore)}`);
  assert.equal(listed.status, 400, 'the directory is no longer configured');
  const backup = await api('/api/backups', { method: 'POST', body: JSON.stringify({ name: 'mysql-test', datastore }) });
  assert.equal(backup.status, 400);
  assert.equal((await api(`/api/backups/datastores?path=${encodeURIComponent(datastore)}`, { method: 'DELETE' })).status, 404);
});
