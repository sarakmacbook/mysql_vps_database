const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const key = 'test-panel-key';
let server, base, tmp, calls;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockbase-test-'));
  calls = path.join(tmp, 'calls.log');
  const volumes = path.join(tmp, 'volumes.log');
  const containers = path.join(tmp, 'containers.log');
  const fakeDocker = path.join(tmp, 'docker');
  fs.writeFileSync(fakeDocker, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
case "$1" in
  run)
    prev=""
    for arg in "$@"; do
      if [[ "$prev" == "--name" ]]; then echo "$arg" >> ${JSON.stringify(containers)}; fi
      prev="$arg"
    done
    echo 0123456789abcdef
    ;;
  inspect)
    if grep -qx "\${!#}" ${JSON.stringify(containers)} 2>/dev/null; then echo true; else echo "Error: No such container: \${!#}" >&2; exit 1; fi
    ;;
  rm)
    grep -vx "\${!#}" ${JSON.stringify(containers)} > ${JSON.stringify(containers)}.tmp 2>/dev/null || true
    mv ${JSON.stringify(containers)}.tmp ${JSON.stringify(containers)}
    ;;
  volume)
    case "$2" in
      create)
        name="\${!#}"
        if ! grep -qx "$name" ${JSON.stringify(volumes)} 2>/dev/null; then
          echo "$name" >> ${JSON.stringify(volumes)}
          for arg in "$@"; do case "$arg" in database-panel.deploy-id=*) echo "\${arg#*=}" > ${JSON.stringify(tmp)}/"$name".owner ;; esac; done
          if [[ "$name" == "race-test-data" ]]; then echo another-deploy > ${JSON.stringify(tmp)}/"$name".owner; fi
        fi
        ;;
      inspect)
        name="\${!#}"
        if grep -qx "$name" ${JSON.stringify(volumes)} 2>/dev/null; then
          if [[ "$3" == "--format" ]]; then cat ${JSON.stringify(tmp)}/"$name".owner; else echo "[]"; fi
        else echo "Error: No such volume: $name" >&2; exit 1; fi
        ;;
      rm) grep -vx "$3" ${JSON.stringify(volumes)} > ${JSON.stringify(volumes)}.tmp 2>/dev/null || true; mv ${JSON.stringify(volumes)}.tmp ${JSON.stringify(volumes)} ;;
    esac
    ;;
  *) exit 0 ;;
esac
`);
  fs.chmodSync(fakeDocker, 0o755);

  const port = 14000 + Math.floor(Math.random() * 1000);
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(port), PANEL_TOKEN: key, PATH: `${tmp}:${process.env.PATH}` },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Server did not start');
});

after(() => {
  server?.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('deployment labels its data volume so it can be uninstalled completely', async () => {
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const response = await fetch(`${base}/api/installations`, { method: 'POST', headers, body: JSON.stringify({ type: 'mysql', name: 'mysql-test', host: 'db.example.com' }) });
  assert.equal(response.status, 201);
  const result = await response.json();
  assert.match(result.connectionString, /^mysql:\/\//);

  const lines = fs.readFileSync(calls, 'utf8').split('\n');
  const volume = lines.find(line => line.startsWith('volume create '));
  const run = lines.find(line => line.startsWith('run '));
  assert.ok(volume, 'docker volume create was invoked');
  assert.ok(run, 'docker run was invoked');
  // Volume labels come from `docker volume create` so old Docker versions (no volume-label mount option) also work.
  assert.match(volume, /--label database-panel\.managed=true/);
  assert.match(volume, /--label database-panel\.type=mysql/);
  assert.match(volume, /mysql-test-data$/);
  assert.match(run, /--label database-panel\.managed=true/);
  assert.match(run, /--volume mysql-test-data:\/var\/lib\/mysql/);
  assert.doesNotMatch(run, /--mount/);
  // A client that received the deploy result acknowledges delivery, which
  // clears the in-memory pickup record (later deploys of this name then see
  // only the leftover volume, not the previous result).
  await fetch(`${base}/api/installations/mysql-test/deploy`, { method: 'DELETE', headers: { authorization: `Bearer ${key}` } });
});

test('removing a database only deletes the container and keeps its volume', async () => {
  const response = await fetch(`${base}/api/installations/mysql-test`, { method: 'DELETE', headers: { authorization: `Bearer ${key}` } });
  assert.equal(response.status, 200);
  const commands = fs.readFileSync(calls, 'utf8');
  assert.match(commands, /^rm -f mysql-test$/m);
  assert.doesNotMatch(commands, /volume rm/);
});

test('redeploying over a leftover data volume is refused and the volume is preserved', async () => {
  // The volume from the removed mysql-test container still exists, so a
  // redeploy would reuse old data and credentials. The panel must refuse
  // (409) instead of showing a new password that does not work, and must
  // not delete the volume.
  const response = await fetch(`${base}/api/installations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'mysql', name: 'mysql-test' }),
  });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /already exists/);
  const commands = fs.readFileSync(calls, 'utf8');
  assert.doesNotMatch(commands, /volume rm mysql-test-data/);
  const volumes = fs.readFileSync(path.join(tmp, 'volumes.log'), 'utf8');
  assert.match(volumes, /^mysql-test-data$/m);
});

test('MySQL and MariaDB reject the reserved root username before Docker is called', async () => {
  for (const type of ['mysql', 'mariadb']) {
    const response = await fetch(`${base}/api/installations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type, name: `${type}-root-test`, username: 'root' }),
    });
    assert.equal(response.status, 400, type);
    assert.match((await response.json()).error, /reserved/);
  }
  const commands = fs.readFileSync(calls, 'utf8');
  assert.doesNotMatch(commands, /root-test/);
});

test('empty-string fields are rejected instead of silently falling back to defaults', async () => {
  const response = await fetch(`${base}/api/installations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'mysql', name: '' }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Container name/);
});


test('a volume created concurrently by another deploy is not used or deleted', async () => {
  const response = await fetch(`${base}/api/installations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'mysql', name: 'race-test' }),
  });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /concurrently/);
  const commands = fs.readFileSync(calls, 'utf8');
  assert.doesNotMatch(commands, /^run .*--name race-test /m);
  assert.doesNotMatch(commands, /^volume rm race-test-data/m);
});
