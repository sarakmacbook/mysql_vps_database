const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A first deploy pulls the image, which can take minutes. The panel must not
// hold the HTTP response open for that long: browsers abort silent requests
// (Safari: "Load failed" after ~60s) and lose the generated credentials with
// the response. Deploys therefore answer with 202 and deliver the result via
// polling, with a delivery acknowledgement that clears it from memory.

const key = 'test-panel-key';
let server, base, tmp, port, calls;

function fakeDocker() {
  return `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
case "$1" in
  run)
    name=""
    prev=""
    for arg in "$@"; do
      if [[ "$prev" == "--name" ]]; then name="$arg"; fi
      prev="$arg"
    done
    case "$name" in
      slow-*) sleep 2 ;;
      failing-*)
        sleep 2
        echo 'docker: Error response from daemon: driver failed programming external connectivity on endpoint failing-test: Bind for 0.0.0.0:3306 failed: port is already allocated.' >&2
        exit 1 ;;
    esac
    echo 0123456789abcdef
    ;;
  inspect)
    echo 'Error: No such container' >&2
    exit 1
    ;;
  volume)
    case "$2" in
      create)
        for arg in "$@"; do case "$arg" in database-panel.deploy-id=*) echo "\${arg#*=}" > ${JSON.stringify(tmp)}/owner ;; esac; done
        ;;
      inspect)
        if [[ "$3" == "--format" ]]; then cat ${JSON.stringify(tmp)}/owner; else echo 'Error: No such volume' >&2; exit 1; fi
        ;;
    esac
    ;;
  *) exit 0 ;;
esac
`;
}

async function api(pathname, { token = key, ...options } = {}) {
  const headers = { 'content-type': 'application/json', ...(options.headers || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${pathname}`, { ...options, headers });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const runCount = () => fs.readFileSync(calls, 'utf8').split('\n').filter(line => line.startsWith('run ')).length;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockbase-deploy-test-'));
  calls = path.join(tmp, 'calls.log');
  fs.writeFileSync(calls, '');
  const fake = path.join(tmp, 'docker');
  fs.writeFileSync(fake, fakeDocker());
  fs.chmodSync(fake, 0o755);

  port = 22000 + Math.floor(Math.random() * 1000);
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['server.js'], {
    env: {
      ...process.env,
      PORT: String(port),
      PANEL_TOKEN: key,
      PANEL_CONFIG_FILE: path.join(tmp, 'panel-config.json'),
      DEPLOY_SYNC_WINDOW_MS: '500',
      PATH: `${tmp}:${process.env.PATH}`,
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) return; } catch {}
    await sleep(100);
  }
  throw new Error('Server did not start');
});

after(() => {
  server?.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fast deploys still answer in-band with 201 and the credentials', async () => {
  const response = await api('/api/installations', { method: 'POST', body: JSON.stringify({ type: 'mysql', name: 'fast-test' }) });
  assert.equal(response.status, 201);
  assert.ok(response.body.password);
  assert.match(response.body.connectionString, /^mysql:\/\//);
  await api('/api/installations/fast-test/deploy', { method: 'DELETE' });
});

test('slow deploys answer with 202 and deliver the credentials by polling', async () => {
  const started = Date.now();
  const response = await api('/api/installations', { method: 'POST', body: JSON.stringify({ type: 'mysql', name: 'slow-test' }) });
  assert.equal(response.status, 202);
  assert.deepEqual(response.body, { name: 'slow-test', type: 'mysql', status: 'starting' });
  assert.ok(Date.now() - started < 1500, 'the response arrives within the sync window instead of waiting for Docker');

  // A second deploy for a name that is still in progress is refused.
  const again = await api('/api/installations', { method: 'POST', body: JSON.stringify({ type: 'mysql', name: 'slow-test' }) });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /already in progress/);

  const inFlight = await api('/api/installations/slow-test/deploy');
  assert.equal(inFlight.status, 200);
  assert.equal(inFlight.body.status, 'starting');

  let done = null;
  for (let i = 0; i < 40 && !done; i++) {
    await sleep(250);
    const status = await api('/api/installations/slow-test/deploy');
    if (status.body.status === 'done') done = status.body;
    else assert.equal(status.body.status, 'starting');
  }
  assert.ok(done, 'the deploy finished and the result is available');
  assert.equal(done.result.name, 'slow-test');
  assert.ok(done.result.password, 'the generated password is delivered');
  assert.ok(done.result.connectionString.includes(done.result.password));

  // Re-posting while the result awaits pickup returns it without redeploying.
  const runsBefore = runCount();
  const pickup = await api('/api/installations', { method: 'POST', body: JSON.stringify({ type: 'mysql', name: 'slow-test' }) });
  assert.equal(pickup.status, 201);
  assert.deepEqual(pickup.body, done.result);
  assert.equal(runCount(), runsBefore, 'pickup does not invoke Docker again');

  // The delivery acknowledgement clears the result from the server.
  const ack = await api('/api/installations/slow-test/deploy', { method: 'DELETE' });
  assert.equal(ack.status, 200);
  assert.equal((await api('/api/installations/slow-test/deploy')).status, 404);
});

test('a slow deploy that fails reports its error through polling', async () => {
  const response = await api('/api/installations', { method: 'POST', body: JSON.stringify({ type: 'mysql', name: 'failing-test' }) });
  assert.equal(response.status, 202);

  let failure = null;
  for (let i = 0; i < 40 && !failure; i++) {
    await sleep(250);
    const status = await api('/api/installations/failing-test/deploy');
    if (status.body.status === 'error') failure = status.body;
    else assert.equal(status.body.status, 'starting');
  }
  assert.ok(failure, 'the deploy settled on an error');
  assert.match(failure.error, /already allocated/);
  assert.equal((await api('/api/installations/failing-test/deploy')).body.status, 'error', 'errors stay available for pickup too');
  await api('/api/installations/failing-test/deploy', { method: 'DELETE' });
});

test('deploy status requires authentication and rejects unknown names', async () => {
  assert.equal((await api('/api/installations/slow-test/deploy', { token: '' })).status, 401);
  assert.equal((await api('/api/installations/unknown-test/deploy')).status, 404);
  assert.equal((await api('/api/installations/unsafe%20name/deploy')).status, 400);
});
