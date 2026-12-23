const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('panel starts Node directly instead of the base image shell entrypoint', () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');

  assert.match(dockerfile, /^ENTRYPOINT \["node"\]$/m);
  assert.match(dockerfile, /^CMD \["server\.js"\]$/m);
  // The WebAuthn and backups modules must ship in the image and in installer copies.
  assert.match(dockerfile, /COPY package\.json server\.js webauthn\.js backups\.js \.\//);
  const installer = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');
  assert.match(installer, /"\$src"\/webauthn\.js/);
  assert.match(installer, /"\$src"\/backups\.js/);
});

test('panel image is pinned to the Alpine 3.20 baseline older Docker hosts can start', () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');

  // The floating node:22-alpine tag moves to newer Alpine/musl baselines
  // that Docker 20.10-era runtimes on Ubuntu 16.04 hosts fail to exec
  // (Restarting (255)). Pinning the series keeps the baseline stable.
  assert.match(dockerfile, /^FROM node:22-alpine3\.20$/m);
  assert.doesNotMatch(dockerfile, /^FROM node:22-alpine$/m);
});

test('manual Compose installs use compatibility profiles for older Ubuntu hosts', () => {
  const compose = fs.readFileSync(path.join(__dirname, '..', 'compose.yaml'), 'utf8');

  assert.match(compose, /seccomp=unconfined/);
  assert.match(compose, /apparmor=unconfined/);
  assert.match(compose, /no-new-privileges:true/);
});

test('installer picks the Docker repo key method apt on this release understands', () => {
  const installer = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');

  // Ubuntu 16.04's apt 1.2 rejects signed-by options; the signed-by keyring
  // must be gated on apt >= 1.4, with apt-key as the fallback.
  assert.match(installer, /apt_supports_signed_by\(\)/);
  assert.match(installer, /version_ge "\$version" "1\.4"/);
  assert.match(installer, /apt-key add/);
  assert.doesNotMatch(installer, /17\.03 or newer/, 'error text must name the real Docker minimum');
  assert.match(installer, /MIN_DOCKER_VERSION\} or newer from download\.docker\.com/);
});

test('installer retries a never-healthy panel with compatibility security profiles', () => {
  const installer = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');

  assert.match(installer, /run_panel_container compat/);
  assert.match(installer, /seccomp=unconfined/);
  assert.match(installer, /apparmor_available/);
  assert.match(installer, /PANEL_COMPAT_MODE=/);
});
