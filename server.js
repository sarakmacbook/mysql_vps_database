const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const webauthn = require('./webauthn.js');

const PORT = (() => {
  const parsed = Number(process.env.PORT || 3000);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    console.error(`Invalid PORT "${process.env.PORT}"; falling back to 3000.`);
    return 3000;
  }
  return parsed;
})();
const ROOT = __dirname;
const CONFIG_FILE = process.env.PANEL_CONFIG_FILE || path.join(ROOT, 'state', 'panel-config.json');
const MAX_BODY_BYTES = 16384;
const MAX_DOCKER_OUTPUT = 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};

// Simple in-memory rate limiter: at most `limit` hits per `windowMs` per IP.
const rateBuckets = new Map();
function rateLimited(req, limit, windowMs) {
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  if (rateBuckets.size > 500) {
    for (const [key, value] of rateBuckets) if (now > value.reset) rateBuckets.delete(key);
  }
  let bucket = rateBuckets.get(ip);
  if (!bucket || now > bucket.reset) {
    bucket = { count: 0, reset: now + windowMs };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (bucket.count > limit) {
    const retryAfter = Math.max(1, Math.ceil((bucket.reset - now) / 1000));
    return retryAfter;
  }
  return 0;
}
const DB_TYPES = {
  mysql: {
    name: 'MySQL', image: 'mysql:8.4', port: 3306, dataPath: '/var/lib/mysql', defaultUser: 'p2p', defaultDb: 'p2p', reservedUser: 'root',
    description: 'The world’s most popular open-source relational database.', icon: 'MY', color: 'amber',
    env: (db, user, pass, rootPass) => ['MYSQL_ROOT_PASSWORD=' + rootPass, 'MYSQL_DATABASE=' + db, 'MYSQL_USER=' + user, 'MYSQL_PASSWORD=' + pass],
    url: (user, pass, host, port, db) => `mysql://${enc(user)}:${enc(pass)}@${host}:${port}/${enc(db)}`,
  },
  postgres: {
    name: 'PostgreSQL', image: 'postgres:17-alpine', port: 5432, dataPath: '/var/lib/postgresql/data', defaultUser: 'p2p', defaultDb: 'p2p',
    description: 'Powerful, standards-compliant relational database.', icon: 'PG', color: 'blue',
    env: (db, user, pass) => [`POSTGRES_PASSWORD=${pass}`, `POSTGRES_DB=${db}`, `POSTGRES_USER=${user}`],
    url: (user, pass, host, port, db) => `postgresql://${enc(user)}:${enc(pass)}@${host}:${port}/${enc(db)}`,
  },
  mariadb: {
    name: 'MariaDB', image: 'mariadb:11', port: 3306, dataPath: '/var/lib/mysql', defaultUser: 'p2p', defaultDb: 'p2p', reservedUser: 'root',
    description: 'A community-developed, MySQL-compatible database.', icon: 'MA', color: 'violet',
    env: (db, user, pass, rootPass) => [`MARIADB_ROOT_PASSWORD=${rootPass}`, `MARIADB_DATABASE=${db}`, `MARIADB_USER=${user}`, `MARIADB_PASSWORD=${pass}`],
    url: (user, pass, host, port, db) => `mysql://${enc(user)}:${enc(pass)}@${host}:${port}/${enc(db)}`,
  },
  mongodb: {
    name: 'MongoDB', image: 'mongo:8', port: 27017, dataPath: '/data/db', defaultUser: 'p2p', defaultDb: 'p2p',
    description: 'Flexible document database for modern applications.', icon: 'MG', color: 'green',
    env: (db, user, pass) => [`MONGO_INITDB_ROOT_USERNAME=${user}`, `MONGO_INITDB_ROOT_PASSWORD=${pass}`, `MONGO_INITDB_DATABASE=${db}`],
    url: (user, pass, host, port, db) => `mongodb://${enc(user)}:${enc(pass)}@${host}:${port}/${enc(db)}?authSource=admin`,
  },
  redis: {
    name: 'Redis', image: 'redis:7-alpine', port: 6379, dataPath: '/data', defaultUser: 'default', defaultDb: '0',
    description: 'In-memory data store, cache and message broker.', icon: 'RE', color: 'red',
    env: () => [], args: (pass) => ['redis-server', '--appendonly', 'yes', '--requirepass', pass],
    url: (_user, pass, host, port, db) => `redis://:${enc(pass)}@${host}:${port}/${enc(db)}`,
  },
};

function enc(value) { return encodeURIComponent(String(value)); }
function makeCredential(value, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, verifier: crypto.scryptSync(value, salt, 32).toString('hex') };
}

// Panel access state: one password credential (from PANEL_TOKEN or first-run
// setup, minimum 8 characters), optional WebAuthn passkeys, and a secret for
// signing short-lived session tokens issued after a login.
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const isHex = (value, length) => typeof value === 'string' && value.length === length && new RegExp(`^[a-f0-9]{${length}}$`).test(value);
const isB64Url = (value, max) => typeof value === 'string' && value.length >= 1 && value.length <= max && /^[A-Za-z0-9_-]+$/.test(value);

function invalidConfig() {
  return new Error('Invalid panel setup file. Remove or repair ' + CONFIG_FILE + '.');
}
function parseStoredPassword(value) {
  if (!value || typeof value !== 'object' || !isHex(value.salt, 32) || !isHex(value.verifier, 64)) throw invalidConfig();
  return { salt: value.salt, verifier: value.verifier };
}
function parseStoredPasskey(value) {
  if (!value || typeof value !== 'object') throw invalidConfig();
  if (!isB64Url(value.id, 512)) throw invalidConfig();
  if (!isB64Url(value.publicKey, 4096)) throw invalidConfig();
  if (!Number.isInteger(value.algorithm) || !webauthn.SIGNATURE_ALGORITHMS[value.algorithm]) throw invalidConfig();
  if (!Number.isInteger(value.counter) || value.counter < 0 || value.counter > 4294967295) throw invalidConfig();
  if (!Array.isArray(value.transports) || value.transports.length > 8 || value.transports.some(t => typeof t !== 'string' || t.length > 24)) throw invalidConfig();
  if (typeof value.name !== 'string' || value.name.length > 40) throw invalidConfig();
  if (typeof value.createdAt !== 'string' || value.createdAt.length > 40) throw invalidConfig();
  return { id: value.id, publicKey: value.publicKey, algorithm: value.algorithm, counter: value.counter, transports: value.transports, name: value.name, createdAt: value.createdAt };
}

// auth.password is the active password credential (env token wins);
// auth.storedPassword is what is persisted (never the PANEL_TOKEN itself).
const auth = {
  password: null,
  storedPassword: null,
  passkeys: [],
  userId: '',
  sessionSecret: '',
};
function loadState() {
  const state = {
    password: null,
    storedPassword: null,
    passkeys: [],
    userId: crypto.randomBytes(32).toString('base64url'),
    sessionSecret: crypto.randomBytes(32).toString('hex'),
    migrated: false,
  };
  let stored;
  try { stored = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
  catch (error) {
    if (error && error.code === 'ENOENT') stored = null;
    else if (error instanceof SyntaxError) throw new Error('Invalid panel setup file (not valid JSON). Remove or repair ' + CONFIG_FILE + '.');
    else throw new Error('Invalid panel setup file. Remove or repair ' + CONFIG_FILE + '.');
  }
  if (stored !== null && stored.version === 1) {
    // Version 1 stored the password verifier at the top level.
    state.storedPassword = parseStoredPassword(stored);
    state.migrated = true;
  } else if (stored !== null && stored.version === 2) {
    if (stored.password !== null && stored.password !== undefined) state.storedPassword = parseStoredPassword(stored.password);
    if (!isB64Url(stored.userId, 88)) throw invalidConfig();
    const userBytes = Buffer.from(stored.userId, 'base64url');
    if (userBytes.length < 16 || userBytes.length > 64) throw invalidConfig();
    state.userId = stored.userId;
    if (!isHex(stored.sessionSecret, 64)) throw invalidConfig();
    state.sessionSecret = stored.sessionSecret;
    if (!Array.isArray(stored.passkeys) || stored.passkeys.length > 20) throw invalidConfig();
    state.passkeys = stored.passkeys.map(parseStoredPasskey);
    if (new Set(state.passkeys.map(key => key.id)).size !== state.passkeys.length) throw invalidConfig();
  } else if (stored !== null) {
    throw invalidConfig();
  }
  state.password = process.env.PANEL_TOKEN ? makeCredential(process.env.PANEL_TOKEN) : state.storedPassword;
  return state;
}
function saveConfig({ createOnly = false } = {}) {
  const payload = JSON.stringify({
    version: 2,
    userId: auth.userId,
    sessionSecret: auth.sessionSecret,
    password: auth.storedPassword,
    passkeys: auth.passkeys,
  }) + '\n';
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(CONFIG_FILE, createOnly ? 'wx' : 'w', 0o600);
  try { fs.writeFileSync(fd, payload); } finally { fs.closeSync(fd); }
  fs.chmodSync(CONFIG_FILE, 0o600);
}
try {
  const loaded = loadState();
  Object.assign(auth, {
    password: loaded.password,
    storedPassword: loaded.storedPassword,
    passkeys: loaded.passkeys,
    userId: loaded.userId,
    sessionSecret: loaded.sessionSecret,
  });
  if (loaded.migrated) {
    try { saveConfig(); } catch { console.warn('Could not upgrade the panel setup file in place; continuing in memory.'); }
  }
} catch (error) {
  // Fail closed: never start with unreadable panel credentials.
  console.error('Cannot start: ' + error.message);
  process.exit(1);
}
const setupRequired = () => !auth.password && auth.passkeys.length === 0;

function sessionMac(payload) {
  return crypto.createHmac('sha256', Buffer.from(auth.sessionSecret, 'hex')).update(payload).digest('base64url');
}
function issueSession() {
  const expires = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const payload = `s1.${expires}.${crypto.randomBytes(16).toString('base64url')}`;
  return `${payload}.${sessionMac(payload)}`;
}
function looksLikeSession(token) {
  return typeof token === 'string' && token.startsWith('s1.') && token.split('.').length === 4;
}
function verifySession(token) {
  const parts = String(token).split('.');
  if (parts.length !== 4 || parts[0] !== 's1') return false;
  const expires = Number(parts[1]);
  if (!Number.isSafeInteger(expires)) return false;
  const expected = Buffer.from(sessionMac(`s1.${parts[1]}.${parts[2]}`), 'base64url');
  const given = Buffer.from(parts[3], 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return false;
  return expires > Math.floor(Date.now() / 1000);
}
function passwordMatches(secret) {
  if (!auth.password || typeof secret !== 'string' || secret.length < 1 || secret.length > 256) return false;
  const candidate = makeCredential(secret, auth.password.salt).verifier;
  return crypto.timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(auth.password.verifier, 'hex'));
}
function authorized(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ') || header.length > 263) return false;
  const token = header.slice(7);
  if (looksLikeSession(token) && verifySession(token)) return true;
  return passwordMatches(token);
}

// WebAuthn ceremony challenges are single-use and expire after five minutes.
const webAuthnChallenges = new Map();
function createChallenge(purpose) {
  for (const [key, value] of webAuthnChallenges) if (value.expires < Date.now()) webAuthnChallenges.delete(key);
  if (webAuthnChallenges.size > 256) webAuthnChallenges.clear();
  const challenge = crypto.randomBytes(32).toString('base64url');
  webAuthnChallenges.set(challenge, { purpose, expires: Date.now() + 5 * 60 * 1000 });
  return challenge;
}
function consumeChallenge(challenge, purpose) {
  const entry = typeof challenge === 'string' ? webAuthnChallenges.get(challenge) : undefined;
  if (!entry) return false;
  webAuthnChallenges.delete(challenge);
  return entry.purpose === purpose && entry.expires >= Date.now();
}
// The RP ID follows PANEL_RP_ID when set, otherwise the host being used to
// reach the panel. PANEL_ORIGINS (comma separated) pins accepted origins.
function rpIdFor(req) {
  const configured = String(process.env.PANEL_RP_ID || '').trim().toLowerCase();
  if (configured) return configured;
  const host = String(req.headers.host || '').split(':')[0].trim().toLowerCase();
  return /^[a-z0-9.-]{1,253}$/.test(host) ? host : 'localhost';
}
function expectedOrigins() {
  return String(process.env.PANEL_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean);
}
function publicPasskey(key) {
  return { id: key.id, name: key.name, createdAt: key.createdAt, transports: key.transports };
}
function publicPasskeyCredentials(key) {
  return { type: 'public-key', id: key.id, transports: key.transports };
}
function passkeyName(value) {
  const cleaned = typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 40) : '';
  return cleaned || `Passkey ${new Date().toISOString().slice(0, 10)}`;
}
function decodeBase64url(value, max, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !/^[A-Za-z0-9_-]+$/.test(value)) throw new HttpError(400, `${label} is missing or invalid.`);
  return Buffer.from(value, 'base64url');
}
function json(res, code, data) {
  const payload = JSON.stringify(data);
  res.writeHead(code, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}
const DOCKER_CONN_RE = /cannot connect to the docker daemon|failed to connect to the docker api|is the docker daemon running\?|dial unix .*docker\.sock/i;
function dockerConnectionError(message) {
  const sockLabel = process.env.DOCKER_HOST ? 'the Docker socket' : '/var/run/docker.sock';
  if (/permission denied/i.test(message)) {
    return `${message} Check permissions on ${sockLabel} (run as root, add the user to the docker group, or ensure the container can access the socket).`;
  }
  if (process.env.DOCKER_HOST) {
    return `${message} Verify that the Docker daemon configured by DOCKER_HOST is running and reachable.`;
  }
  const sockPath = '/var/run/docker.sock';
  try {
    const stat = fs.statSync(sockPath);
    if (!stat.isSocket()) {
      return `${message} ${sockPath} exists but is not a Unix socket; remove the stray file or directory and restart Docker and the panel.`;
    }
    return `${message} Start Docker on the host (sudo systemctl enable --now docker or sudo service docker start), verify "sudo docker info", and restart the panel if Docker was restarted.`;
  } catch (err) {
    if (err && err.code === 'EACCES') {
      return `${message} Cannot access ${sockPath} due to permissions; check socket ownership and container privileges.`;
    }
    return `${message} Start Docker on the host (sudo systemctl enable --now docker or sudo service docker start) and ensure ${sockPath} is mounted (hosted previews like Render/Railway do not provide a Docker socket).`;
  }
}
function docker(args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const fail = (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } };
    const timer = setTimeout(() => { child.kill('SIGTERM'); fail(new HttpError(502, 'Docker command timed out. Check the Docker daemon and try again.')); }, timeout);
    const append = (current, chunk) => {
      const next = current + chunk;
      if (next.length > MAX_DOCKER_OUTPUT) { child.kill('SIGTERM'); fail(new HttpError(502, 'Docker returned too much output.')); return current; }
      return next;
    };
    child.stdout.on('data', chunk => { stdout = append(stdout, chunk); });
    child.stderr.on('data', chunk => { stderr = append(stderr, chunk); });
    child.on('error', err => fail(new HttpError(502, err.code === 'ENOENT' ? 'Docker is not installed or is not on PATH.' : err.message)));
    child.on('close', code => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else {
        const message = (stderr.trim() || `Docker exited with status ${code}.`).slice(0, 500);
        // Name/port conflicts are client errors, everything else is a Docker problem.
        if (/already in use|already allocated|is already in use/i.test(message)) reject(new HttpError(409, message));
        else if (/no such container|no such (volume|image|network)/i.test(message)) reject(new HttpError(404, message));
        else if (DOCKER_CONN_RE.test(message)) reject(new HttpError(502, dockerConnectionError(message)));
        else reject(new HttpError(502, message));
      }
    });
  });
}
function body(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; reject(error); } };
    req.on('data', chunk => {
      if (settled) return; // Discard the rest so memory stays bounded.
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { fail(new HttpError(413, 'Request body is too large.')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve(JSON.parse(text || '{}')); } catch { reject(new HttpError(400, 'Request body must be valid JSON.')); }
    });
    req.on('error', fail);
  });
}
function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { throw new HttpError(400, 'URL contains invalid escape sequences.'); }
}
function safeName(value, label, max = 40) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value) || value.length > max) throw new HttpError(400, `${label} must start with a letter or number and use only letters, numbers, underscores, and hyphens.`);
  return value;
}
function safeHost(value) {
  if (typeof value !== 'string' || value.length > 253 || !/^[a-zA-Z0-9.-]+$/.test(value) || value.startsWith('-')) throw new HttpError(400, 'Host must be a hostname or IP address (no protocol or port).');
  return value;
}
// Backup API and scheduler: datastore selection, runs, downloads, restores.
// Created here so the service reuses the panel's Docker helper, error types,
// and validators. State lives in backups.json next to the panel setup file.
const backups = require('./backups.js').createBackupService({
  docker,
  DB_TYPES,
  HttpError,
  json,
  SECURITY_HEADERS,
  configFile: CONFIG_FILE,
  readBody: body,
  safeName,
});
function sendFile(req, res, filename, contentType) {
  fs.readFile(path.join(ROOT, 'public', filename), (err, data) => {
    if (err) { res.writeHead(404, SECURITY_HEADERS); return res.end('Not found'); }
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': contentType, 'cache-control': 'no-cache', 'content-length': data.length });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}
// --- Deployments ------------------------------------------------------------
// A first deploy has to pull the image, which can take several minutes. Safari
// aborts fetches that see no response for ~60 seconds ("Load failed"), and idle
// NAT/firewall timeouts kill silent connections even earlier — losing the
// generated credentials with the response. So a deploy runs in the background:
// the POST answers within a short sync window with the classic 201 when Docker
// finishes fast (API compatibility), or 202 while the pull runs. The client
// then polls GET /api/installations/:name/deploy and acknowledges delivery
// with DELETE, which drops the credentials from memory. Results not picked up
// are pruned after 15 minutes.
const DEPLOY_SYNC_WINDOW_MS = (() => {
  const parsed = Number(process.env.DEPLOY_SYNC_WINDOW_MS ?? 20000);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 60000 ? parsed : 20000;
})();
const DEPLOY_RESULT_TTL_MS = 15 * 60 * 1000;
const pendingDeploys = new Map();
function pruneDeploys() {
  for (const [key, entry] of pendingDeploys) if (Date.now() - entry.startedAt > DEPLOY_RESULT_TTL_MS) pendingDeploys.delete(key);
}
function startDeploy({ db, type, name, database, username, host, port }) {
  pruneDeploys();
  const existing = pendingDeploys.get(name);
  if (existing && existing.status === 'starting') throw new HttpError(409, `A deployment named "${name}" is already in progress. Wait for it to finish, or choose a different container name.`);
  if (existing && existing.status === 'done') return { pickup: existing }; // A result is awaiting pickup: return it instead of deploying again.
  const entry = { name, status: 'starting', result: null, error: null, startedAt: Date.now() };
  pendingDeploys.set(name, entry);
  const settled = (async () => {
    try {
      const password = crypto.randomBytes(18).toString('base64url');
      const rootPassword = crypto.randomBytes(24).toString('base64url');
      const volumeName = `${name}-data`;
      // A leftover volume from a removed container still holds the old data
      // and credentials: the database image would skip initialization, so the
      // new password shown here would not work and the user could not connect.
      // Refuse with guidance instead of deploying a broken database.
      let volumeExists = false;
      try {
        await docker(['volume', 'inspect', volumeName]);
        volumeExists = true;
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) throw error;
      }
      if (volumeExists) {
        // Tailor the message: is there a live container with this name?
        let containerExists = false;
        try {
          await docker(['inspect', '--type', 'container', '--format', '{{.Id}}', name]);
          containerExists = true;
        } catch (error) {
          if (!(error instanceof HttpError) || error.status !== 404) throw error;
        }
        throw new HttpError(409, containerExists
          ? `A container named "${name}" already exists. Remove it first, or choose a different container name.`
          : `A data volume (${volumeName}) already exists from a previously removed container. Redeploying would reuse its data and original credentials, so the new password would not apply. Choose a different container name, or permanently delete the old data first with: docker volume rm ${volumeName}`);
      }
      // Create the volume separately so it is labeled for complete uninstall on every Docker version (label support since 1.13).
      // Volume creation is idempotent: another client may have created the
      // name since inspect. Verify our unique label before using the volume.
      const deployId = crypto.randomBytes(16).toString('hex');
      await docker(['volume', 'create', '--label', 'database-panel.managed=true', '--label', `database-panel.type=${type}`, '--label', `database-panel.deploy-id=${deployId}`, volumeName]);
      const owner = await docker(['volume', 'inspect', '--format', '{{ index .Labels "database-panel.deploy-id" }}', volumeName]);
      if (owner !== deployId) {
        throw new HttpError(409, `Data volume ${volumeName} was created concurrently. Choose a different container name.`);
      }
      const args = ['run', '-d', '--name', name, '--restart', 'unless-stopped', '--label', 'database-panel.managed=true', '--label', `database-panel.type=${type}`, '--publish', `${port}:${db.port}`, '--volume', `${volumeName}:${db.dataPath}`];
      for (const env of db.env(database, username, password, rootPassword)) args.push('--env', env);
      args.push('--env', `TZ=${process.env.TZ || 'UTC'}`);
      args.push(db.image);
      if (db.args) args.push(...db.args(password));
      // Preserve the volume even on failure: a timed-out Docker command may
      // already have started a container or written data to it.
      const id = await docker(args, 600000);
      const connectionString = db.url(username, password, host, port, database);
      entry.status = 'done';
      entry.result = { id: id.slice(0, 12), name, type, database, username, password, host, port, image: db.image, connectionString, status: 'starting' };
      return entry.result;
    } catch (error) {
      entry.status = 'error';
      entry.error = error instanceof HttpError ? error.message : 'Unexpected error.';
      throw error;
    }
  })().then(value => ({ ok: true, value }), error => ({ ok: false, error }));
  return { entry, settled };
}

async function route(req, res) {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (req.method === 'GET' && pathname === '/api/health') return json(res, 200, { ok: true });
  if (req.method === 'GET' && pathname === '/api/setup-status') {
    return json(res, 200, { setupRequired: setupRequired(), passwordLogin: Boolean(auth.password), passkeyLogin: auth.passkeys.length > 0 });
  }
  if (req.method === 'POST' && pathname === '/api/setup') {
    const retryAfter = rateLimited(req, 5, 60000);
    if (retryAfter) { res.setHeader('retry-after', String(retryAfter)); return json(res, 429, { error: 'Too many setup attempts. Try again later.' }); }
    if (!setupRequired()) return json(res, 409, { error: 'Initial setup is already complete.' });
    let input;
    try { input = await body(req); } catch (error) { return json(res, error.status || 400, { error: error.message }); }
    // `token` is accepted as a legacy alias for `password`.
    const secret = typeof input.password === 'string' ? input.password : input.token;
    if (typeof secret !== 'string' || secret.length < 8 || secret.length > 256) {
      return json(res, 400, { error: 'Password must be between 8 and 256 characters.' });
    }
    const created = makeCredential(secret);
    auth.storedPassword = created;
    auth.password = created;
    try {
      saveConfig({ createOnly: true });
      return json(res, 201, { ok: true, token: issueSession() });
    } catch (error) {
      auth.storedPassword = null;
      auth.password = null;
      if (error.code === 'EEXIST') {
        try { Object.assign(auth, loadState()); } catch {}
        return json(res, 409, { error: 'Initial setup is already complete.' });
      }
      return json(res, 500, { error: 'Could not save setup. Check that the panel state directory is writable.' });
    }
  }
  if (req.method === 'POST' && pathname === '/api/login') {
    const retryAfter = rateLimited(req, 30, 60000);
    if (retryAfter) { res.setHeader('retry-after', String(retryAfter)); return json(res, 429, { error: 'Too many failed attempts. Try again later.' }); }
    let input;
    try { input = await body(req); } catch (error) { return json(res, error.status || 400, { error: error.message }); }
    const secret = typeof input.password === 'string' ? input.password : input.token;
    if (!passwordMatches(secret)) return json(res, 401, { error: 'Invalid panel password.' });
    return json(res, 200, { ok: true, token: issueSession() });
  }
  if (req.method === 'POST' && pathname === '/api/passkey/login/options') {
    const retryAfter = rateLimited(req, 30, 60000);
    if (retryAfter) { res.setHeader('retry-after', String(retryAfter)); return json(res, 429, { error: 'Too many failed attempts. Try again later.' }); }
    if (!auth.passkeys.length) return json(res, 400, { error: 'No passkeys are registered for this panel.' });
    return json(res, 200, {
      challenge: createChallenge('login'),
      rpId: rpIdFor(req),
      timeout: 60000,
      userVerification: 'preferred',
      allowCredentials: auth.passkeys.map(publicPasskeyCredentials),
    });
  }
  if (req.method === 'POST' && pathname === '/api/passkey/login/verify') {
    const retryAfter = rateLimited(req, 30, 60000);
    if (retryAfter) { res.setHeader('retry-after', String(retryAfter)); return json(res, 429, { error: 'Too many failed attempts. Try again later.' }); }
    try {
      const input = await body(req);
      const id = typeof input.id === 'string' ? input.id : '';
      const record = auth.passkeys.find(key => key.id === id);
      if (!record) return json(res, 401, { error: 'Passkey not recognized.' });
      const response = input.response && typeof input.response === 'object' ? input.response : {};
      const clientDataJSON = decodeBase64url(response.clientDataJSON, 4096, 'Passkey client data');
      const client = webauthn.parseClientData(clientDataJSON);
      if (!consumeChallenge(client.challenge, 'login')) return json(res, 400, { error: 'Passkey challenge expired or already used. Start again.' });
      if (response.userHandle != null && response.userHandle !== '') {
        const userHandle = decodeBase64url(response.userHandle, 128, 'Passkey user handle');
        if (!userHandle.equals(Buffer.from(auth.userId, 'base64url'))) return json(res, 401, { error: 'Passkey belongs to a different user.' });
      }
      const { counter } = webauthn.verifyAssertion({
        authenticatorData: decodeBase64url(response.authenticatorData, 2048, 'Passkey authenticator data'),
        signature: decodeBase64url(response.signature, 1024, 'Passkey signature'),
        clientDataJSON,
        challenge: client.challenge,
        expectedRpId: rpIdFor(req),
        expectedOrigins: expectedOrigins(),
        publicKeyCose: Buffer.from(record.publicKey, 'base64url'),
        algorithm: record.algorithm,
        counter: record.counter,
      });
      record.counter = counter;
      try { saveConfig(); } catch {}
      return json(res, 200, { ok: true, token: issueSession() });
    } catch (error) {
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      if (error instanceof webauthn.WebAuthnError) return json(res, error.status, { error: error.message });
      console.error(error);
      return json(res, 500, { error: 'Unexpected error.' });
    }
  }
  if (!pathname.startsWith('/api/')) {
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/') return sendFile(req, res, 'index.html', 'text/html; charset=utf-8');
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/app.css') return sendFile(req, res, 'app.css', 'text/css; charset=utf-8');
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/app.js') return sendFile(req, res, 'app.js', 'text/javascript; charset=utf-8');
    res.writeHead(404, SECURITY_HEADERS); return res.end('Not found');
  }
  if (!authorized(req)) {
    const retryAfter = rateLimited(req, 30, 60000);
    if (retryAfter) { res.setHeader('retry-after', String(retryAfter)); return json(res, 429, { error: 'Too many failed attempts. Try again later.' }); }
    const bearer = String(req.headers.authorization || '').slice(7);
    return json(res, 401, { error: looksLikeSession(bearer) ? 'Session expired. Sign in again.' : 'Invalid panel password.' });
  }
  try {
    // Own prefix, so it must be matched before the installation catch-alls.
    if (pathname === '/api/backups' || pathname.startsWith('/api/backups/')) {
      const handled = await backups.handle(req, res, pathname);
      if (handled) return;
      return json(res, 404, { error: 'API route not found.' });
    }
    if (req.method === 'GET' && pathname === '/api/databases') {
      const items = Object.entries(DB_TYPES).map(([id, db]) => ({ id, name: db.name, image: db.image, port: db.port, description: db.description, icon: db.icon, color: db.color }));
      return json(res, 200, { databases: items });
    }
    if (req.method === 'GET' && pathname === '/api/installations') {
      const output = await docker(['ps', '-a', '--filter', 'label=database-panel.managed=true', '--format', '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}\t{{.Ports}}\t{{.Label "database-panel.type"}}']);
      const containers = output ? output.split('\n').map(line => { const [id, name, image, state, status, ports, type] = line.split('\t'); return { id, name, image, state, status, ports, type }; }) : [];
      return json(res, 200, { installations: containers });
    }
    if (req.method === 'POST' && pathname === '/api/installations') {
      const input = await body(req);
      const db = DB_TYPES[input.type];
      if (!db) return json(res, 400, { error: 'Choose a supported database type.' });
      const name = safeName(input.name ?? `${input.type}-p2p`, 'Container name');
      const database = safeName(input.database ?? db.defaultDb, 'Database name');
      const username = safeName(input.username ?? db.defaultUser, 'Username');
      const host = safeHost(input.host ?? 'db-host');
      // Redis has no named databases: the URL path is a database number, and
      // anything else (e.g. "0hb") makes clients reject the connection URL.
      if (input.type === 'redis' && !/^(?:[0-9]|1[0-5])$/.test(database)) {
        return json(res, 400, { error: 'Redis database must be a number from 0 to 15.' });
      }
      const port = Number(input.port ?? db.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return json(res, 400, { error: 'Port must be between 1 and 65535.' });
      // The MySQL/MariaDB images refuse to start when the application user is
      // "root" (it is reserved for the database root account). Fail fast with
      // a clear message instead of deploying a container that exits at once.
      if (db.reservedUser && username === db.reservedUser) {
        return json(res, 400, { error: `Username "${db.reservedUser}" is reserved for the database root user. Choose a different username.` });
      }
      let deploy;
      try {
        deploy = startDeploy({ db, type: input.type, name, database, username, host, port });
      } catch (error) {
        return json(res, error.status || 400, { error: error.message });
      }
      if (deploy.pickup) return json(res, 201, deploy.pickup.result);
      // Answer while Docker is still working when the image pull is slow, so
      // browser request timeouts never eat the response with the credentials.
      const outcome = await Promise.race([
        deploy.settled,
        new Promise(resolve => setTimeout(() => resolve(null), DEPLOY_SYNC_WINDOW_MS).unref()),
      ]);
      if (outcome === null) return json(res, 202, { name, type: input.type, status: 'starting' });
      if (outcome.ok) return json(res, 201, outcome.value);
      const error = outcome.error;
      return json(res, error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : 'Unexpected error.' });
    }
    if (req.method === 'GET' && /^\/api\/installations\/[^/]+\/deploy$/.test(pathname)) {
      const name = safeName(safeDecode(pathname.slice('/api/installations/'.length, -'/deploy'.length)), 'Container name');
      pruneDeploys();
      const entry = pendingDeploys.get(name);
      if (!entry) return json(res, 404, { error: 'No deployment is in progress for this name.' });
      if (entry.status === 'done') return json(res, 200, { name, status: 'done', result: entry.result });
      if (entry.status === 'error') return json(res, 200, { name, status: 'error', error: entry.error });
      return json(res, 200, { name, status: 'starting' });
    }
    if (req.method === 'DELETE' && /^\/api\/installations\/[^/]+\/deploy$/.test(pathname)) {
      const name = safeName(safeDecode(pathname.slice('/api/installations/'.length, -'/deploy'.length)), 'Container name');
      pendingDeploys.delete(name);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && pathname.startsWith('/api/installations/')) {
      const name = safeName(safeDecode(pathname.slice('/api/installations/'.length)), 'Container name');
      const inspect = await docker(['inspect', '--type', 'container', '--format', '{{ index .Config.Labels "database-panel.managed" }}', name]);
      if (inspect !== 'true') return json(res, 404, { error: 'Managed database not found.' });
      await docker(['rm', '-f', name]);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && pathname.startsWith('/api/installations/')) {
      const rest = safeDecode(pathname.slice('/api/installations/'.length));
      const slash = rest.lastIndexOf('/');
      const action = slash >= 0 ? rest.slice(slash + 1) : '';
      if (!['stop', 'start', 'restart'].includes(action)) return json(res, 404, { error: 'API route not found.' });
      const name = safeName(rest.slice(0, slash), 'Container name');
      const inspect = await docker(['inspect', '--type', 'container', '--format', '{{ index .Config.Labels "database-panel.managed" }}', name]);
      if (inspect !== 'true') return json(res, 404, { error: 'Managed database not found.' });
      await docker([action, name]);
      return json(res, 200, { ok: true, name, action });
    }
    if (req.method === 'GET' && pathname === '/api/passkeys') {
      return json(res, 200, { passkeys: auth.passkeys.map(publicPasskey) });
    }
    if (req.method === 'POST' && pathname === '/api/passkey/register/options') {
      return json(res, 200, {
        challenge: createChallenge('register'),
        rp: { id: rpIdFor(req), name: 'Dockbase' },
        user: { id: auth.userId, name: 'dockbase-panel', displayName: 'Dockbase panel' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }, { type: 'public-key', alg: -8 }],
        timeout: 60000,
        attestation: 'none',
        authenticatorSelection: { residentKey: 'preferred', requireResidentKey: false, userVerification: 'preferred' },
        excludeCredentials: auth.passkeys.map(publicPasskeyCredentials),
      });
    }
    if (req.method === 'POST' && pathname === '/api/passkey/register/verify') {
      const input = await body(req);
      const id = typeof input.id === 'string' ? input.id : '';
      const rawId = typeof input.rawId === 'string' ? input.rawId : '';
      if (!isB64Url(id, 512) || rawId !== id) return json(res, 400, { error: 'Passkey id is missing or invalid.' });
      const response = input.response && typeof input.response === 'object' ? input.response : {};
      const clientDataJSON = decodeBase64url(response.clientDataJSON, 4096, 'Passkey client data');
      const client = webauthn.parseClientData(clientDataJSON);
      if (!consumeChallenge(client.challenge, 'register')) return json(res, 400, { error: 'Passkey challenge expired or already used. Start again.' });
      if (auth.passkeys.some(key => key.id === id)) return json(res, 409, { error: 'This passkey is already registered.' });
      const registration = webauthn.verifyRegistration({
        attestationObject: decodeBase64url(response.attestationObject, 16384, 'Passkey attestation object'),
        clientDataJSON,
        challenge: client.challenge,
        expectedRpId: rpIdFor(req),
        expectedOrigins: expectedOrigins(),
      });
      if (!registration.credentialId.equals(Buffer.from(id, 'base64url'))) return json(res, 400, { error: 'Passkey id does not match the registered credential.' });
      const transports = Array.isArray(response.transports)
        ? response.transports.filter(t => typeof t === 'string' && t.length <= 24).slice(0, 8)
        : [];
      const record = {
        id,
        publicKey: registration.publicKeyCose.toString('base64url'),
        algorithm: registration.algorithm,
        counter: registration.counter,
        transports,
        name: passkeyName(input.name),
        createdAt: new Date().toISOString().slice(0, 10),
      };
      auth.passkeys.push(record);
      try { saveConfig(); } catch {
        auth.passkeys = auth.passkeys.filter(key => key.id !== id);
        return json(res, 500, { error: 'Could not save the passkey. Check that the panel state directory is writable.' });
      }
      return json(res, 201, { ok: true, passkey: publicPasskey(record) });
    }
    if (req.method === 'DELETE' && pathname.startsWith('/api/passkeys/')) {
      const id = safeDecode(pathname.slice('/api/passkeys/'.length));
      if (!isB64Url(id, 512)) return json(res, 400, { error: 'Invalid passkey id.' });
      const before = auth.passkeys;
      auth.passkeys = auth.passkeys.filter(key => key.id !== id);
      if (auth.passkeys.length === before.length) return json(res, 404, { error: 'Passkey not found.' });
      try { saveConfig(); } catch {
        auth.passkeys = before;
        return json(res, 500, { error: 'Could not update the panel setup file. Check that the panel state directory is writable.' });
      }
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'API route not found.' });
  } catch (error) {
    if (error instanceof HttpError) return json(res, error.status, { error: error.message });
    if (error instanceof webauthn.WebAuthnError) return json(res, error.status, { error: error.message });
    console.error(error);
    return json(res, 500, { error: 'Unexpected error.' });
  }
}

const server = http.createServer((req, res) => {
  route(req, res).catch(error => {
    console.error(error);
    if (!res.headersSent) json(res, 500, { error: 'Unexpected error.' });
    else res.end();
  });
});
// Keep idle connections open longer than browsers and reverse proxies pool
// them (Node's 5s default makes Safari reuse dead sockets, which surfaces as
// "Load failed" on the next request). headersTimeout must exceed this.
server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;
// Deployments can take a while (image pulls); the Docker timeout bounds them.
server.requestTimeout = 660000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Database panel listening on http://0.0.0.0:${PORT}`);
  console.log(auth.password ? 'Panel password is configured.' : `First-run setup is available at http://0.0.0.0:${PORT}/`);
  if (auth.passkeys.length) console.log(`${auth.passkeys.length} passkey(s) configured for sign-in.`);
  if (process.env.PANEL_TOKEN) console.log('Panel password is provided by PANEL_TOKEN.');
  backups.startScheduler();
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down...`);
  backups.stopScheduler();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
