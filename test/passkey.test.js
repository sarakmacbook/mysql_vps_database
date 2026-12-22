const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A software "authenticator": builds the same CBOR/COSE structures and
// signatures a real passkey would, so the server's WebAuthn verification can
// be exercised end to end without browser hardware.

// --- Minimal CBOR encoder (test counterpart of the server's decoder) --------
function cborHead(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  return Buffer.from([(major << 5) | 26, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}
function cborEncode(value) {
  if (Number.isInteger(value)) return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([cborHead(4, value.length), ...value.map(cborEncode)]);
  if (value instanceof Map) {
    return Buffer.concat([cborHead(5, value.size), ...[...value.entries()].flatMap(([k, v]) => [cborEncode(k), cborEncode(v)])]);
  }
  if (value === false) return Buffer.from([0xf4]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === null) return Buffer.from([0xf6]);
  throw new Error('unsupported CBOR value');
}

// --- The fake passkey ------------------------------------------------------
const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const coseKey = (() => {
  const jwk = keyPair.publicKey.export({ format: 'jwk' });
  return cborEncode(new Map([
    [1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(jwk.x, 'base64url')],
    [-3, Buffer.from(jwk.y, 'base64url')],
  ]));
})();
const credentialId = crypto.randomBytes(32);

function counterBuf(counter) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(counter);
  return buf;
}
function registrationAuthData(rpId, counter, credId = credentialId) {
  const credLen = Buffer.alloc(2);
  credLen.writeUInt16BE(credId.length);
  return Buffer.concat([
    crypto.createHash('sha256').update(rpId).digest(),
    Buffer.from([0x45]), // UP | UV | AT
    counterBuf(counter),
    Buffer.alloc(16), credLen, credId, coseKey,
  ]);
}
function assertionAuthData(rpId, counter, { badRpId = false } = {}) {
  return Buffer.concat([
    crypto.createHash('sha256').update(badRpId ? 'evil.example' : rpId).digest(),
    Buffer.from([0x05]), // UP | UV
    counterBuf(counter),
  ]);
}
function clientDataJSON(type, challenge, origin) {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
}
function attestationObject(authData, fmt = 'none') {
  return cborEncode(new Map([['fmt', fmt], ['attStmt', new Map()], ['authData', authData]]));
}

// --- Server fixture --------------------------------------------------------
const key = 'pass1234';
let server, base, tmp, port, userId;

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
async function api(pathname, { token, ...options } = {}) {
  const headers = { 'content-type': 'application/json', ...(options.headers || {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${pathname}`, { ...options, headers });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockbase-passkey-test-'));
  port = 21000 + Math.floor(Math.random() * 1000);
  base = `http://127.0.0.1:${port}`;
  await startServer();
  // First-run setup with the legacy `token` field name (alias of `password`).
  const setup = await api('/api/setup', { method: 'POST', body: JSON.stringify({ token: key }) });
  assert.equal(setup.status, 201);
  userId = (await api('/api/passkey/register/options', { token: setup.body.token, method: 'POST' })).body.user.id;
});
after(() => {
  server?.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
});

let sessionToken;
let registerCount = 0;

async function registerPasskey({ fmt = 'none', name = 'Test passkey', credId = credentialId } = {}) {
  const options = await api('/api/passkey/register/options', { token: sessionToken, method: 'POST' });
  assert.equal(options.status, 200);
  const origin = base;
  const clientData = clientDataJSON('webauthn.create', options.body.challenge, origin);
  return api('/api/passkey/register/verify', {
    token: sessionToken,
    method: 'POST',
    body: JSON.stringify({
      id: credId.toString('base64url'),
      rawId: credId.toString('base64url'),
      type: 'public-key',
      response: {
        clientDataJSON: clientData.toString('base64url'),
        attestationObject: attestationObject(registrationAuthData(options.body.rp?.id || '127.0.0.1', registerCount++, credId), fmt).toString('base64url'),
        transports: ['internal'],
      },
      name,
    }),
  });
}

async function loginWithPasskey({ counter, userHandle = true, badRpId = false, tamper = false, origin = base, replay } = {}) {
  let challenge;
  if (replay) {
    challenge = replay.challenge;
  } else {
    const options = await api('/api/passkey/login/options', { method: 'POST' });
    assert.equal(options.status, 200);
    challenge = options.body.challenge;
  }
  const clientData = clientDataJSON('webauthn.get', challenge, origin);
  const signed = Buffer.concat([assertionAuthData('127.0.0.1', counter, { badRpId }), crypto.createHash('sha256').update(clientData).digest()]);
  let signature = crypto.sign('sha256', signed, keyPair.privateKey);
  if (tamper) {
    signature = Buffer.from(signature);
    signature[signature.length - 1] ^= 0xff;
  }
  return api('/api/passkey/login/verify', {
    method: 'POST',
    body: JSON.stringify({
      id: credentialId.toString('base64url'),
      rawId: credentialId.toString('base64url'),
      type: 'public-key',
      response: {
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: assertionAuthData('127.0.0.1', counter, { badRpId }).toString('base64url'),
        signature: signature.toString('base64url'),
        userHandle: userHandle ? userId : null,
      },
    }),
  });
}

test('passkey setup registers a credential after an authenticated ceremony', async () => {
  sessionToken = (await api('/api/login', { method: 'POST', body: JSON.stringify({ password: key }) })).body.token;

  // Registration requires an authenticated panel session.
  assert.equal((await api('/api/passkey/register/options', { method: 'POST' })).status, 401);

  const options = await api('/api/passkey/register/options', { token: sessionToken, method: 'POST' });
  assert.equal(options.status, 200);
  assert.equal(options.body.rp.id, '127.0.0.1');
  assert.ok(options.body.challenge);
  assert.equal(options.body.user.id, userId);
  assert.deepEqual(options.body.excludeCredentials, []);

  const registered = await registerPasskey({ name: 'Test passkey' });
  assert.equal(registered.status, 201);
  assert.equal(registered.body.passkey.name, 'Test passkey');
  assert.equal(registered.body.passkey.id, credentialId.toString('base64url'));
  assert.deepEqual(registered.body.passkey.transports, ['internal']);
  assert.equal(registered.body.passkey.publicKey, undefined, 'the stored COSE key is never returned');

  const list = await api('/api/passkeys', { token: sessionToken });
  assert.equal(list.status, 200);
  assert.equal(list.body.passkeys.length, 1);
  assert.deepEqual(Object.keys(list.body.passkeys[0]).sort(), ['createdAt', 'id', 'name', 'transports']);

  const config = JSON.parse(fs.readFileSync(path.join(tmp, 'panel-config.json'), 'utf8'));
  assert.equal(config.version, 2);
  assert.equal(config.passkeys.length, 1);
  assert.match(config.passkeys[0].publicKey, /^[A-Za-z0-9_-]+$/);

  const duplicate = await registerPasskey({ name: 'Clone' });
  assert.equal(duplicate.status, 409);
  assert.match(duplicate.body.error, /already registered/);

  const unsupported = await registerPasskey({ fmt: 'packed', credId: crypto.randomBytes(32) });
  assert.equal(unsupported.status, 400);
  assert.match(unsupported.body.error, /attestation format/);
});

test('passkey login verifies the assertion and issues a working session token', async () => {
  const first = await loginWithPasskey({ counter: 1 });
  assert.equal(first.status, 200);
  assert.match(first.body.token, /^s1\./);
  assert.equal((await api('/api/databases', { token: first.body.token })).status, 200);

  // Authenticators without a user handle (non-resident keys) work too.
  const second = await loginWithPasskey({ counter: 2, userHandle: false });
  assert.equal(second.status, 200);

  const config = JSON.parse(fs.readFileSync(path.join(tmp, 'panel-config.json'), 'utf8'));
  assert.equal(config.passkeys[0].counter, 2, 'the signature counter is persisted');
});

test('replayed, tampered, cloned, and out-of-origin ceremonies are rejected', async () => {
  // Counter regression (possible cloned authenticator) is rejected.
  const backwards = await loginWithPasskey({ counter: 1 });
  assert.equal(backwards.status, 401);
  assert.match(backwards.body.error, /counter/);

  // A challenge is single-use: replaying a completed ceremony fails.
  const options = await api('/api/passkey/login/options', { method: 'POST' });
  const good = await loginWithPasskey({ counter: 3, replay: { challenge: options.body.challenge } });
  assert.equal(good.status, 200);
  const replayed = await loginWithPasskey({ counter: 3, replay: { challenge: options.body.challenge } });
  assert.equal(replayed.status, 400);
  assert.match(replayed.body.error, /challenge/);

  const tampered = await loginWithPasskey({ counter: 4, tamper: true });
  assert.equal(tampered.status, 401);
  assert.match(tampered.body.error, /signature/);

  const wrongOrigin = await loginWithPasskey({ counter: 4, origin: 'https://evil.example' });
  assert.equal(wrongOrigin.status, 401);
  assert.match(wrongOrigin.body.error, /site/);

  const wrongRpId = await loginWithPasskey({ counter: 4, badRpId: true });
  assert.equal(wrongRpId.status, 401);
  assert.match(wrongRpId.body.error, /site/);

  const unknown = await api('/api/passkey/login/verify', {
    method: 'POST',
    body: JSON.stringify({ id: 'unknown-credential-id', response: {} }),
  });
  assert.equal(unknown.status, 401);
  assert.match(unknown.body.error, /not recognized/);
});

test('removing the last passkey disables passkey sign-in', async () => {
  const removed = await api(`/api/passkeys/${credentialId.toString('base64url')}`, { token: sessionToken, method: 'DELETE' });
  assert.equal(removed.status, 200);

  const list = await api('/api/passkeys', { token: sessionToken });
  assert.deepEqual(list.body.passkeys, []);

  const options = await api('/api/passkey/login/options', { method: 'POST' });
  assert.equal(options.status, 400);
  assert.match(options.body.error, /No passkeys/);

  const status = await api('/api/setup-status');
  assert.equal(status.body.passkeyLogin, false);
  assert.equal(status.body.setupRequired, false, 'the password still protects the panel');
});
