const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const key = 'pass1234'; // exactly 8 characters: the minimum accepted password
let server, base, tmp, port;

async function startServer() {
  server = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(port), PANEL_CONFIG_FILE: path.join(tmp, 'panel-config.json') },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/api/health`)).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Server did not start');
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockbase-setup-test-'));
  port = 15000 + Math.floor(Math.random() * 1000);
  base = `http://127.0.0.1:${port}`;
  await startServer();
});

after(() => {
  server?.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('first-run setup accepts a simple 8-character password and stores it hashed', async () => {
  const status = await fetch(`${base}/api/setup-status`).then(response => response.json());
  assert.deepEqual(status, { setupRequired: true, passwordLogin: false, passkeyLogin: false });

  const tooShort = await fetch(`${base}/api/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'short' }),
  });
  assert.equal(tooShort.status, 400);
  assert.match((await tooShort.json()).error, /8 and 256/);

  const seven = await fetch(`${base}/api/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'seven77' }),
  });
  assert.equal(seven.status, 400, 'passwords shorter than 8 characters are rejected');

  const setup = await fetch(`${base}/api/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: key }),
  });
  assert.equal(setup.status, 201);
  const setupResult = await setup.json();
  assert.equal(setupResult.ok, true);
  assert.match(setupResult.token, /^s1\./, 'setup issues a session token');

  const configPath = path.join(tmp, 'panel-config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(config.version, 2);
  assert.match(config.password.salt, /^[a-f0-9]{32}$/);
  assert.match(config.password.verifier, /^[a-f0-9]{64}$/);
  assert.equal(config.password.verifier.includes(key), false, 'the raw password is not persisted');
  assert.deepEqual(config.passkeys, []);
  assert.ok(Buffer.from(config.userId, 'base64url').length >= 16);
  assert.match(config.sessionSecret, /^[a-f0-9]{64}$/);
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);

  const repeated = await fetch(`${base}/api/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'another-pass' }),
  });
  assert.equal(repeated.status, 409);
  assert.deepEqual(await fetch(`${base}/api/setup-status`).then(response => response.json()), { setupRequired: false, passwordLogin: true, passkeyLogin: false });
});

test('login exchanges the password for a session token and still accepts the raw key', async () => {
  const wrong = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'not-the-password' }),
  });
  assert.equal(wrong.status, 401);

  const login = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: key }),
  });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  assert.match(token, /^s1\./);

  const sessionAuth = await fetch(`${base}/api/databases`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(sessionAuth.status, 200, 'the session token authorizes API calls');

  // Legacy API access with the raw password as the bearer value keeps working.
  const rawAuth = await fetch(`${base}/api/databases`, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(rawAuth.status, 200);

  const badSession = await fetch(`${base}/api/databases`, { headers: { authorization: 'Bearer s1.9999999999.abc.def' } });
  assert.equal(badSession.status, 401);
  assert.match((await badSession.json()).error, /expired/i);

  // The session survives a restart because the signing secret is persisted.
  server.kill('SIGTERM');
  await new Promise(resolve => server.once('exit', resolve));
  await startServer();
  assert.deepEqual(await fetch(`${base}/api/setup-status`).then(response => response.json()), { setupRequired: false, passwordLogin: true, passkeyLogin: false });
  assert.equal((await fetch(`${base}/api/databases`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
  assert.equal((await fetch(`${base}/api/databases`, { headers: { authorization: `Bearer ${key}` } })).status, 200);
});

test('version 1 setup files keep their password working and upgrade in place', async () => {
  // Existing installs store { version: 1, salt, verifier }.
  const legacyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockbase-v1-test-'));
  const legacyFile = path.join(legacyTmp, 'panel-config.json');
  const salt = 'a'.repeat(32);
  const legacyKey = 'an-existing-access-key';
  const verifier = crypto.scryptSync(legacyKey, salt, 32).toString('hex');
  fs.writeFileSync(legacyFile, JSON.stringify({ version: 1, salt, verifier }) + '\n');

  const legacyPort = 15900 + Math.floor(Math.random() * 100);
  const legacyBase = `http://127.0.0.1:${legacyPort}`;
  let legacy = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, PORT: String(legacyPort), PANEL_CONFIG_FILE: legacyFile },
    stdio: 'ignore',
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`${legacyBase}/api/health`)).ok) break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const status = await fetch(`${legacyBase}/api/setup-status`).then(response => response.json());
    assert.deepEqual(status, { setupRequired: false, passwordLogin: true, passkeyLogin: false });

    // The old access key still signs in, and the file was upgraded to v2.
    const login = await fetch(`${legacyBase}/api/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: legacyKey }),
    });
    assert.equal(login.status, 200);
    const upgraded = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    assert.equal(upgraded.version, 2);
    assert.equal(upgraded.password.salt, salt);
    assert.equal(upgraded.password.verifier, verifier, 'the existing verifier is preserved');
    assert.deepEqual(upgraded.passkeys, []);

    // The upgraded file survives a restart.
    legacy.kill('SIGTERM');
    await new Promise(resolve => legacy.once('exit', resolve));
    legacy = spawn(process.execPath, ['server.js'], {
      env: { ...process.env, PORT: String(legacyPort), PANEL_CONFIG_FILE: legacyFile },
      stdio: 'ignore',
    });
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(`${legacyBase}/api/health`)).ok) break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const after = await fetch(`${legacyBase}/api/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: legacyKey }),
    });
    assert.equal(after.status, 200);
  } finally {
    legacy.kill('SIGTERM');
    fs.rmSync(legacyTmp, { recursive: true, force: true });
  }
});
