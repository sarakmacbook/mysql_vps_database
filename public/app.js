const $ = (selector) => document.querySelector(selector);
const state = { token: sessionStorage.getItem('panelToken') || '', databases: [], installations: [] };
const iconClass = id => ({ mysql: 'amber', postgres: 'blue', mariadb: 'violet', mongodb: 'green', redis: 'red' }[id] || 'amber');
const iconText = id => ({ mysql: 'MY', postgres: 'PG', mariadb: 'MA', mongodb: 'MG', redis: 'RE' }[id] || 'DB');
const names = { mysql: 'MySQL', postgres: 'PostgreSQL', mariadb: 'MariaDB', mongodb: 'MongoDB', redis: 'Redis' };
function escapeHtml(value) { return String(value).replace(/[&<>\"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '\"':'&quot;', "'":'&#39;' }[c])); }
async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}`, ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    const error = new Error(data.error || 'Sign in required.');
    error.authFailure = true;
    lock();
    throw error;
  }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}
function lock() {
  state.token = ''; sessionStorage.removeItem('panelToken');
  clearTimeout(pollTimer);
  $('#login-screen').classList.remove('hidden');
}
async function unlock(token) {
  state.token = token;
  const { databases } = await api('/api/databases');
  state.databases = databases;
  sessionStorage.setItem('panelToken', token);
  $('#login-screen').classList.add('hidden');
  $('#engine-status').textContent = 'Connected · local engine';
  renderCatalog(); await refreshInstallations();
}
function toast(message) {
  const el = $('#toast'); el.textContent = message; el.classList.add('show');
  clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.remove('show'), 2300);
}
function switchView(view) {
  $('#overview-view').classList.toggle('hidden', view !== 'overview');
  $('#databases-view').classList.toggle('hidden', view !== 'databases');
  $('#security-view').classList.toggle('hidden', view !== 'security');
  $('#crumb').textContent = view === 'overview' ? 'Overview' : view === 'databases' ? 'Databases' : 'Security';
  document.querySelectorAll('.nav-item').forEach(item => item.classList.toggle('active', item.dataset.view === view));
  if (view === 'security') renderSecurity();
}
function connectionFor(name) { return sessionStorage.getItem(`connection:${name}`) || ''; }
let pollTimer = null;
function schedulePoll() {
  clearTimeout(pollTimer);
  const transitional = state.installations.some(item =>
    ['created', 'starting', 'restarting', 'paused', 'removing'].includes(item.state) ||
    /starting|restarting|created/i.test(item.status || ''));
  if (transitional && state.token) pollTimer = setTimeout(refreshInstallations, 3000);
}
async function refreshInstallations() {
  try {
    const { installations } = await api('/api/installations');
    state.installations = installations;
    renderInstallations();
    $('#engine-status').textContent = 'Connected · local engine';
  } catch (error) {
    $('#engine-status').textContent = 'Docker unavailable';
    const isDockerConn = /cannot connect to the docker daemon|failed to connect to the docker api|is the docker daemon running|docker\.sock/i.test(error.message);
    if (!error.authFailure) toast(isDockerConn ? 'Couldn’t reach the Docker daemon.' : error.message);
    renderInstallations(error.message);
  }
  schedulePoll();
}
function renderInstallations(error = '') {
  const list = $('#installation-list');
  $('#db-count').textContent = state.installations.length;
  $('#running-count').textContent = `(${state.installations.filter(item => item.state === 'running').length})`;
  if (error) {
    $('#empty-state').classList.add('hidden');
    const isDockerConn = /cannot connect to the docker daemon|failed to connect to the docker api|is the docker daemon running|docker\.sock/i.test(error);
    const suffix = isDockerConn ? '' : ' Check that Docker is installed and running.';
    list.innerHTML = `<div class="empty-state"><h3>Couldn’t reach Docker.</h3><p>${escapeHtml(error)}${suffix}</p><button class="outline-btn" id="retry-docker">Try again <span>→</span></button></div>`;
    $('#retry-docker').onclick = refreshInstallations;
    return;
  }
  $('#empty-state').classList.toggle('hidden', state.installations.length > 0);
  if (!state.installations.length) { list.innerHTML = ''; return; }
  list.innerHTML = state.installations.map(item => {
    const type = item.type || (item.name.split('-')[0] || '').toLowerCase();
    const typeName = names[type] || item.image.split(':')[0].split('/').pop();
    const uri = connectionFor(item.name);
    const running = item.state === 'running';
    const actions = running
      ? `<button class="copy-btn" data-action="stop" data-name="${escapeHtml(item.name)}">Stop</button><button class="copy-btn" data-action="restart" data-name="${escapeHtml(item.name)}">Restart</button>`
      : `<button class="copy-btn" data-action="start" data-name="${escapeHtml(item.name)}">Start</button>`;
    return `<article class="installation-card"><div class="engine-icon ${iconClass(type)}">${iconText(type)}</div><div class="install-main"><b>${escapeHtml(item.name)}</b><small>${escapeHtml(item.image)}</small></div><div class="connection-preview"><code title="${uri ? escapeHtml(uri) : 'Connection URL is available after deployment'}">${uri ? escapeHtml(uri) : `${escapeHtml(typeName)} · ${escapeHtml(item.status)}`}</code>${uri ? `<button class="copy-btn" data-copy="${escapeHtml(uri)}">Copy URL</button>` : ''}</div><span class="status-tag status-${escapeHtml(item.state)}">${escapeHtml(item.state)}</span><div class="card-actions">${actions}<button class="danger-btn" data-remove="${escapeHtml(item.name)}" title="Remove container (data volume is kept)">Remove</button></div></article>`;
  }).join('');
  list.querySelectorAll('[data-copy]').forEach(button => button.onclick = () => copy(button.dataset.copy));
  list.querySelectorAll('[data-remove]').forEach(button => button.onclick = () => confirmRemove(button.dataset.remove));
  list.querySelectorAll('[data-action]').forEach(button => button.onclick = () => runAction(button.dataset.action, button.dataset.name, button));
}
function renderCatalog() {
  $('#database-grid').innerHTML = state.databases.map(db => `<article class="database-card"><div class="card-top"><div class="engine-icon ${db.color}">${escapeHtml(db.icon)}</div><span class="port-label">PORT ${db.port}</span></div><h3>${escapeHtml(db.name)}</h3><p>${escapeHtml(db.description)}</p><div class="card-footer"><span class="image-tag">${escapeHtml(db.image)}</span><button class="deploy-btn" data-deploy="${db.id}">Deploy <span>↗</span></button></div></article>`).join('');
  document.querySelectorAll('[data-deploy]').forEach(button => button.onclick = () => openDeploy(button.dataset.deploy));
}
let lastFocused = null;
function showModal(content) {
  lastFocused = document.activeElement;
  $('#modal-content').innerHTML = content;
  $('#modal-backdrop').classList.remove('hidden');
  $('#modal-close').onclick = closeModal;
  $('#modal-backdrop').onclick = e => { if (e.target === $('#modal-backdrop')) closeModal(); };
  const firstField = $('#modal-content').querySelector('input, button:not(.modal-close)');
  if (firstField) firstField.focus();
}
function closeModal() {
  $('#modal-backdrop').classList.add('hidden');
  if (lastFocused && document.contains(lastFocused)) lastFocused.focus();
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('#modal-backdrop').classList.contains('hidden')) closeModal();
});
// --- Deploy progress (long image pulls) ------------------------------------
// Deploys answer immediately with 202 while Docker pulls the image; the result
// (with the generated credentials) is fetched by polling and acknowledged with
// DELETE so the server drops it from memory. If the request fails at the
// network level, the deploy may still have started — recover the result
// instead of losing the credentials.
function deployStatus(name) {
  return fetch(`/api/installations/${encodeURIComponent(name)}/deploy`, { headers: { authorization: `Bearer ${state.token}` } })
    .then(async response => {
      const data = await response.json().catch(() => ({}));
      if (response.status === 404) return null;
      if (response.status === 401) {
        const error = new Error(data.error || 'Sign in required.');
        error.authFailure = true;
        lock();
        throw error;
      }
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
      return data;
    });
}
// After a dropped request the connection is often still down for a few
// seconds, so keep asking before giving up on recovering the credentials.
async function recoverDeployStatus(name) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await deployStatus(name); }
    catch (error) {
      if (error.name !== 'TypeError') throw error;
      if (attempt >= 8) throw new Error('Lost the connection to the panel. The database may still be deploying: reload this page and check Overview. If it keeps happening, check that the panel is running (docker logs dockbase-panel).');
      await new Promise(resolve => setTimeout(resolve, 2500));
    }
  }
}
function ackDeploy(name) {
  fetch(`/api/installations/${encodeURIComponent(name)}/deploy`, { method: 'DELETE', headers: { authorization: `Bearer ${state.token}` } }).catch(() => {});
}
async function pollDeployResult(name, onProgress) {
  const startedAt = Date.now();
  let missing = 0;
  while (Date.now() - startedAt < 15 * 60 * 1000) {
    await new Promise(resolve => setTimeout(resolve, 2500));
    let status;
    try { status = await deployStatus(name); }
    catch (error) { if (error.authFailure) throw error; continue; }
    if (!status) {
      missing += 1;
      if (missing >= 12) throw new Error('The deployment record was lost (the panel may have restarted). Check the Overview list: if the container appeared, remove it and deploy again for fresh credentials.');
      continue;
    }
    missing = 0;
    if (status.status === 'done') return status.result;
    if (status.status === 'error') throw new Error(status.error || 'Deployment failed.');
    if (onProgress) onProgress(Math.round((Date.now() - startedAt) / 1000));
  }
  throw new Error('Deployment is taking too long. It may still finish — check the Overview list in a few minutes.');
}

function openDeploy(type) {
  const db = state.databases.find(item => item.id === type);
  if (!db) return;
  showModal(`<div class="engine-icon ${db.color}">${escapeHtml(db.icon)}</div><h2 id="modal-title">Deploy ${escapeHtml(db.name)}</h2><p class="modal-subtitle">A secure password is generated automatically. The container will restart with Docker.</p><form id="deploy-form"><div class="form-grid"><div class="field"><label for="container-name">Container name</label><input id="container-name" name="name" value="${type}-p2p" required pattern="[a-zA-Z0-9][a-zA-Z0-9_-]*" maxlength="40"></div><div class="field"><label for="database-name">${type === 'redis' ? 'Database number (0–15)' : 'Database name'}</label><input id="database-name" name="database" ${type === 'redis' ? 'type="number" value="0" min="0" max="15" step="1" required' : 'value="p2p" required pattern="[a-zA-Z0-9][a-zA-Z0-9_-]*" maxlength="40"'}></div><div class="field"><label for="username">Username</label><input id="username" name="username" value="${type === 'redis' ? 'default' : 'p2p'}" required pattern="[a-zA-Z0-9][a-zA-Z0-9_-]*" maxlength="40"></div><div class="field"><label for="port">Public port</label><input id="port" name="port" type="number" value="${db.port}" min="1" max="65535" required></div><div class="field wide"><label for="host">Connection host</label><input id="host" name="host" value="${escapeHtml(location.hostname || 'db-host')}" required><span class="field-hint">Shown in your connection URL. Use this server’s public IP or domain when connecting remotely.</span></div><div class="form-warning">⚠ The database port is published on all network interfaces and is open to the public.</div></div><div class="modal-error" id="deploy-error"></div><div class="modal-actions"><button class="cancel-btn" type="button" id="cancel-deploy">Cancel</button><button class="primary-btn modal-submit" type="submit">Deploy container <span>↗</span></button></div></form>`);
  $('#cancel-deploy').onclick = closeModal;
  $('#deploy-form').onsubmit = async event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const payload = Object.fromEntries(form.entries()); payload.type = type; payload.port = Number(payload.port);
    const submit = event.currentTarget.querySelector('[type="submit"]');
    submit.disabled = true; submit.textContent = 'Starting container…';
    $('#deploy-error').textContent = '';
    const finish = (result) => {
      sessionStorage.setItem(`connection:${result.name}`, result.connectionString);
      ackDeploy(result.name);
      renderResult(result);
      refreshInstallations();
    };
    try {
      const response = await fetch('/api/installations', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (response.status === 401) {
        const error = new Error(data.error || 'Sign in required.');
        error.authFailure = true;
        lock();
        throw error;
      }
      if (response.status === 202) {
        submit.textContent = 'Deploying — pulling the image can take a few minutes…';
        finish(await pollDeployResult(payload.name, seconds => {
          submit.textContent = `Deploying… ${seconds}s (pulling the image can take a few minutes)`;
        }));
        return;
      }
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
      finish(data);
    } catch (error) {
      // fetch() rejects with a TypeError only when the network itself failed;
      // the deploy may still have started server-side, so try to recover its
      // result before reporting an error.
      const networkFailure = error.name === 'TypeError';
      let message = networkFailure
        ? 'Network error — the request may not have reached the server. Check your connection and try again.'
        : error.message;
      if (networkFailure && !error.authFailure) {
        try {
          submit.textContent = 'Checking whether the deploy started…';
          const status = await recoverDeployStatus(payload.name);
          if (status && status.status === 'done') { finish(status.result); return; }
          if (status && status.status === 'error') message = status.error || 'Deployment failed.';
          else if (status && status.status === 'starting') {
            submit.textContent = 'Deploying — pulling the image can take a few minutes…';
            finish(await pollDeployResult(payload.name));
            return;
          }
        } catch (recoverError) {
          if (recoverError.authFailure) { $('#deploy-error').textContent = recoverError.message; return; }
          message = recoverError.message || message;
        }
      }
      $('#deploy-error').textContent = message;
      submit.disabled = false; submit.innerHTML = 'Deploy container <span>↗</span>';
    }
  };
}
function renderResult(result) {
  const db = state.databases.find(item => item.id === result.type);
  showModal(`<div class="result-title"><div class="engine-icon ${db.color}">${escapeHtml(db.icon)}</div><div><h2 id="modal-title">Database is launching</h2><p>${escapeHtml(result.name)} · ${escapeHtml(db.name)} · Port ${result.port}</p></div></div><div class="success-mark"><span>●</span> Container created successfully</div><div class="connection-box"><label>CONNECTION STRING</label><div class="connection-row"><code id="connection-string">${escapeHtml(result.connectionString)}</code><button id="copy-connection">Copy</button></div></div><div class="credential-grid"><div class="credential"><label>USERNAME</label><code>${escapeHtml(result.username)}</code><button data-copy="${escapeHtml(result.username)}" title="Copy username">⧉</button></div><div class="credential"><label>PASSWORD</label><code>${escapeHtml(result.password)}</code><button data-copy="${escapeHtml(result.password)}" title="Copy password">⧉</button></div><div class="credential"><label>DATABASE</label><code>${escapeHtml(result.database)}</code><button data-copy="${escapeHtml(result.database)}" title="Copy database">⧉</button></div><div class="credential"><label>IMAGE</label><code>${escapeHtml(result.image)}</code></div></div><div class="result-warning">Save this connection string somewhere secure. It is kept in this browser tab for convenience and is never written to disk by the server. Initial database startup may take a few seconds.</div><button class="primary-btn result-done" id="result-done">Done</button>`);
  $('#copy-connection').onclick = () => copy(result.connectionString);
  document.querySelectorAll('.credential [data-copy]').forEach(button => button.onclick = () => copy(button.dataset.copy));
  $('#result-done').onclick = () => { closeModal(); switchView('overview'); };
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); toast('Copied to clipboard'); }
  catch { const input = document.createElement('textarea'); input.value = value; document.body.append(input); input.select(); document.execCommand('copy'); input.remove(); toast('Copied to clipboard'); }
}
async function confirmRemove(name) {
  if (!confirm(`Remove the ${name} container? Its Docker volume and data will be kept.`)) return;
  try { await api(`/api/installations/${encodeURIComponent(name)}`, { method: 'DELETE' }); sessionStorage.removeItem(`connection:${name}`); toast('Container removed. Data volume was kept.'); await refreshInstallations(); }
  catch (error) { toast(error.message); }
}
async function runAction(action, name, button) {
  button.disabled = true;
  try {
    await api(`/api/installations/${encodeURIComponent(name)}/${action}`, { method: 'POST' });
    toast(`${name} ${action === 'stop' ? 'stopped' : action === 'start' ? 'started' : 'restarting'}…`);
    await refreshInstallations();
  } catch (error) { toast(error.message); button.disabled = false; }
}

// --- Passkeys (WebAuthn) ----------------------------------------------------
function passkeySupported() {
  return Boolean(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);
}
function b64urlToBuffer(value) {
  const binary = atob(String(value).replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
function bufferToB64url(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function publicKeyOptions(options) {
  return {
    ...options,
    challenge: b64urlToBuffer(options.challenge),
    user: { ...options.user, id: b64urlToBuffer(options.user.id) },
    allowCredentials: (options.allowCredentials || []).map(credential => ({ ...credential, id: b64urlToBuffer(credential.id) })),
    excludeCredentials: (options.excludeCredentials || []).map(credential => ({ ...credential, id: b64urlToBuffer(credential.id) })),
  };
}
function ceremonyError(error) {
  return error && error.name === 'NotAllowedError' ? 'The passkey request was cancelled or timed out.' : (error.message || 'Passkey request failed.');
}
async function passkeySignIn() {
  const button = $('#passkey-login');
  button.disabled = true;
  $('#login-error').textContent = '';
  try {
    if (!passkeySupported()) throw new Error('Passkeys require HTTPS (or localhost) and a modern browser.');
    const optionsResponse = await fetch('/api/passkey/login/options', { method: 'POST', headers: { 'content-type': 'application/json' } });
    const options = await optionsResponse.json().catch(() => ({}));
    if (!optionsResponse.ok) throw new Error(options.error || 'Could not start passkey sign-in.');
    const credential = await navigator.credentials.get({ publicKey: publicKeyOptions(options) });
    const verifyResponse = await fetch('/api/passkey/login/verify', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: credential.id,
        rawId: bufferToB64url(credential.rawId),
        type: credential.type,
        response: {
          clientDataJSON: bufferToB64url(credential.response.clientDataJSON),
          authenticatorData: bufferToB64url(credential.response.authenticatorData),
          signature: bufferToB64url(credential.response.signature),
          userHandle: credential.response.userHandle ? bufferToB64url(credential.response.userHandle) : null,
        },
      }),
    });
    const result = await verifyResponse.json().catch(() => ({}));
    if (!verifyResponse.ok) throw new Error(result.error || 'Passkey sign-in failed.');
    await unlock(result.token);
  } catch (error) {
    $('#login-error').textContent = ceremonyError(error);
  } finally {
    button.disabled = false;
  }
}
async function addPasskey(name) {
  const options = await api('/api/passkey/register/options', { method: 'POST' });
  const credential = await navigator.credentials.create({ publicKey: publicKeyOptions(options) });
  return api('/api/passkey/register/verify', {
    method: 'POST',
    body: JSON.stringify({
      id: credential.id,
      rawId: bufferToB64url(credential.rawId),
      type: credential.type,
      response: {
        clientDataJSON: bufferToB64url(credential.response.clientDataJSON),
        attestationObject: bufferToB64url(credential.response.attestationObject),
        transports: credential.response.getTransports ? credential.response.getTransports() : [],
      },
      name,
    }),
  });
}
function openAddPasskey(defaultName = 'My passkey') {
  if (!passkeySupported()) { toast('Passkeys require HTTPS (or localhost) and a modern browser.'); return; }
  showModal(`<div class="engine-icon green">⚿</div><h2 id="modal-title">Add a passkey</h2><p class="modal-subtitle">Use your fingerprint, face, or security key to sign in without typing your password.</p><form id="passkey-form"><div class="form-grid"><div class="field wide"><label for="passkey-name">Passkey name</label><input id="passkey-name" name="name" value="${escapeHtml(defaultName)}" maxlength="40" required><span class="field-hint">A label to recognize this passkey later, for example “Work laptop”.</span></div></div><div class="modal-error" id="passkey-error"></div><div class="modal-actions"><button class="cancel-btn" type="button" id="cancel-passkey">Cancel</button><button class="primary-btn modal-submit" type="submit">Create passkey <span>↗</span></button></div></form>`);
  $('#cancel-passkey').onclick = closeModal;
  $('#passkey-form').onsubmit = async event => {
    event.preventDefault();
    const submit = event.currentTarget.querySelector('[type="submit"]');
    submit.disabled = true; submit.textContent = 'Waiting for your device…';
    $('#passkey-error').textContent = '';
    try {
      await addPasskey($('#passkey-name').value.trim() || 'My passkey');
      closeModal();
      toast('Passkey added.');
      await renderSecurity();
    } catch (error) {
      $('#passkey-error').textContent = ceremonyError(error);
      submit.disabled = false; submit.innerHTML = 'Create passkey <span>↗</span>';
    }
  };
}
function offerPasskeySetup() {
  if (!passkeySupported()) return;
  showModal(`<div class="engine-icon green">⚿</div><h2 id="modal-title">Add a passkey?</h2><p class="modal-subtitle">Passkeys let you sign in with your fingerprint, face, or security key instead of typing your password. You can add one now or later from the Security page.</p><div class="modal-actions"><button class="cancel-btn" type="button" id="passkey-later">Maybe later</button><button class="primary-btn modal-submit" type="button" id="passkey-now">Add a passkey <span>↗</span></button></div>`);
  $('#passkey-later').onclick = closeModal;
  $('#passkey-now').onclick = () => { closeModal(); openAddPasskey(); };
}
async function renderSecurity() {
  const supported = passkeySupported();
  $('#passkey-support-note').classList.toggle('hidden', supported);
  $('#add-passkey').disabled = !supported;
  let passkeys = [];
  try {
    ({ passkeys } = await api('/api/passkeys'));
  } catch (error) {
    if (!error.authFailure) toast(error.message);
    return;
  }
  $('#passkey-count').textContent = passkeys.length;
  $('#passkey-empty').classList.toggle('hidden', passkeys.length > 0);
  $('#passkey-list').innerHTML = passkeys.map(key => `<div class="passkey-row"><div class="passkey-icon">⚿</div><div class="passkey-main"><b>${escapeHtml(key.name)}</b><small>Added ${escapeHtml(key.createdAt)}${key.transports && key.transports.length ? ' · ' + escapeHtml(key.transports.join(', ')) : ''}</small></div><button class="danger-btn" data-remove-passkey="${escapeHtml(key.id)}">Remove</button></div>`).join('');
  $('#passkey-list').querySelectorAll('[data-remove-passkey]').forEach(button => button.onclick = () => removePasskey(button.dataset.removePasskey, button));
}
async function removePasskey(id, button) {
  if (!confirm('Remove this passkey? You will no longer be able to sign in with it.')) return;
  button.disabled = true;
  try {
    await api(`/api/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('Passkey removed.');
    await renderSecurity();
  } catch (error) {
    toast(error.message);
    button.disabled = false;
  }
}

// --- Sign-in / first-run setup ---------------------------------------------
let authStatus = { setupRequired: false, passwordLogin: true, passkeyLogin: false };
function renderAuthMode(status) {
  authStatus = status;
  const isSetup = status.setupRequired;
  $('#login-title').textContent = isSetup ? 'Set up your workspace.' : 'Welcome back.';
  $('#login-description').textContent = isSetup
    ? 'Create a password to secure your database panel.'
    : 'Sign in to manage your Docker databases.';
  $('#token-label').textContent = isSetup ? 'Create password' : 'Password';
  $('#panel-token').placeholder = isSetup ? 'At least 8 characters' : 'Enter your password';
  $('#panel-token').autocomplete = isSetup ? 'new-password' : 'current-password';
  $('#panel-token').minLength = isSetup ? 8 : 1;
  $('#confirm-key-field').classList.toggle('hidden', !isSetup);
  $('#confirm-token').required = isSetup;
  $('#login-submit').innerHTML = isSetup ? 'Create password <span>→</span>' : 'Sign in <span>→</span>';
  const showPassword = isSetup || status.passwordLogin;
  $('#login-form').classList.toggle('hidden', !showPassword);
  const showPasskey = !isSetup && status.passkeyLogin;
  $('#passkey-login').classList.toggle('hidden', !showPasskey);
  $('#passkey-divider').classList.toggle('hidden', !(showPasskey && showPassword));
  $('#login-hint').textContent = isSetup
    ? 'This is a one-time setup. You can add a passkey for faster sign-in afterwards.'
    : status.passkeyLogin && !status.passwordLogin
      ? 'This panel is protected by a passkey.'
      : 'Use the password configured for this server.';
}
$('#login-form').onsubmit = async event => {
  event.preventDefault();
  const button = $('#login-submit');
  const password = $('#panel-token').value;
  button.disabled = true; $('#login-error').textContent = '';
  try {
    if (authStatus.setupRequired) {
      if (password !== $('#confirm-token').value) throw new Error('The passwords do not match.');
      const response = await fetch('/api/setup', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Could not complete initial setup.');
      await unlock(result.token);
      offerPasskeySetup();
    } else {
      const response = await fetch('/api/login', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Could not sign in.');
      await unlock(result.token);
    }
  } catch (error) { $('#login-error').textContent = error.message; }
  finally { button.disabled = false; }
};
$('#passkey-login').onclick = passkeySignIn;
$('#logout').onclick = lock;
$('#add-passkey').onclick = () => openAddPasskey();
document.querySelectorAll('.nav-item').forEach(item => item.onclick = () => switchView(item.dataset.view));
['top-install', 'hero-install', 'empty-install'].forEach(id => $('#' + id).onclick = () => switchView('databases'));
$('#refresh').onclick = refreshInstallations;
$('#server-time').textContent = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date());
async function initializeAuth() {
  try {
    const response = await fetch('/api/setup-status', { cache: 'no-store' });
    const result = await response.json();
    renderAuthMode({ setupRequired: Boolean(result.setupRequired), passwordLogin: Boolean(result.passwordLogin), passkeyLogin: Boolean(result.passkeyLogin) });
    if (authStatus.setupRequired) {
      state.token = ''; sessionStorage.removeItem('panelToken');
      $('#login-screen').classList.remove('hidden');
      return;
    }
    if (state.token) {
      try { await unlock(state.token); return; }
      catch { state.token = ''; sessionStorage.removeItem('panelToken'); }
    }
    $('#login-screen').classList.remove('hidden');
  } catch {
    renderAuthMode({ setupRequired: false, passwordLogin: true, passkeyLogin: false });
    $('#login-screen').classList.remove('hidden');
    $('#login-error').textContent = 'Could not check setup status. Refresh and try again.';
  }
}
initializeAuth();
