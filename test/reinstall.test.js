const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repo = path.resolve(__dirname, '..');

function fixture(t, owner, mounts) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dockbase-reinstall-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const source = path.join(tmp, 'source');
  const target = path.join(tmp, 'target');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(source); fs.mkdirSync(target); fs.mkdirSync(bin);
  for (const file of ['Dockerfile', 'compose.yaml', '.dockerignore', 'package.json', 'server.js', 'webauthn.js', 'backups.js', 'install.py', 'uninstall.sh', 'public']) {
    fs.cpSync(path.join(repo, file), path.join(source, file), { recursive: true });
  }
  // Run the actual installer in a fixture with fake Docker. Bypass only the
  // root/distro checks so the test can run unprivileged on any CI platform.
  let installer = fs.readFileSync(path.join(repo, 'install.sh'), 'utf8');
  installer = installer.replace(/^\[\[ \$\{EUID:.*$/m, ': # root check bypassed in isolated test');
  installer = installer.replace(/\[\[ -r \/etc\/os-release \]\][\s\S]*?export DEBIAN_FRONTEND=noninteractive/, 'ID=debian\nVERSION_CODENAME=bookworm\nexport DEBIAN_FRONTEND=noninteractive');
  fs.writeFileSync(path.join(source, 'install.sh'), installer, { mode: 0o755 });
  fs.writeFileSync(path.join(target, '.env'), 'PANEL_PORT=4400\nPANEL_TOKEN=existing-token\n');
  fs.writeFileSync(path.join(target, '.dockbase-install-state'), 'DOCKER_INSTALLED_BY_DOCKBASE=1\nPANEL_RUN_METHOD=compose\n');
  if (owner) fs.writeFileSync(path.join(tmp, 'owner'), owner);
  if (mounts) fs.writeFileSync(path.join(tmp, 'mounts'), mounts);
  const docker = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$MOCK_DIR/docker.log"
case "$1" in
  info)
    count=0
    [[ -f "$MOCK_DIR/info-count" ]] && count="$(cat "$MOCK_DIR/info-count")"
    count=$((count + 1))
    printf '%s' "$count" > "$MOCK_DIR/info-count"
    if [[ "\${MOCK_INFO_FAILS:-0}" == "always" ]] || (( count <= \${MOCK_INFO_FAILS:-0} )); then
      echo 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' >&2
      exit 1
    fi
    exit 0 ;;
  version) echo "\${MOCK_DOCKER_VERSION:-25.0.0}" ;;
  inspect)
    shift
    type=""
    fmt=""
    while (( $# )); do
      case "$1" in
        --type) type="$2"; shift 2 ;;
        --format) fmt="$2"; shift 2 ;;
        *) break ;;
      esac
    done
    if [[ -f "$MOCK_DIR/owner" ]]; then
      if [[ -n "$fmt" ]]; then
        if [[ "$fmt" == *'.State.Status'* ]]; then
          echo 'Panel status: restarting, exit code: 255, OOM killed: false, runtime error:'
        elif [[ "$fmt" == *'Mounts'* ]]; then
          if [[ "\${MOCK_MISSING_MOUNTS:-0}" == 1 ]]; then
            echo 'template parsing error: template: :1:8: executing "" at <.Mounts>: map has no entry for key "Mounts"' >&2
            exit 1
          fi
          [[ -f "$MOCK_DIR/mounts" ]] && cat "$MOCK_DIR/mounts"; :
        else
          cat "$MOCK_DIR/owner"
        fi
      fi
    elif [[ "\${MOCK_IMAGE_ONLY:-0}" == 1 && "$type" != "container" ]]; then
      if [[ -n "$fmt" ]]; then
        if [[ "$fmt" == *'Mounts'* ]]; then
          echo 'template parsing error: template: :1:8: executing "" at <.Mounts>: map has no entry for key "Mounts"' >&2
          exit 1
        fi
        echo '<no value>|<no value>|'
      fi
    else
      exit 1
    fi ;;
  stop) [[ "\${MOCK_STOP_FAIL:-0}" != 1 ]] ;;
  rm) rm -f "$MOCK_DIR/owner" "$MOCK_DIR/mounts" ;;
  run) case "$*" in *seccomp=unconfined*) touch "$MOCK_DIR/compat-panel" ;; esac; echo 'true|<no value>|dockbase-panel:latest' > "$MOCK_DIR/owner" ;;
  exec) [[ "\${MOCK_HEALTH:-ok}" == ok ]] || { [[ "\${MOCK_HEALTH:-}" == compat-ok && -f "$MOCK_DIR/compat-panel" ]]; } ;;
  logs) echo 'Database panel listening on http://0.0.0.0:3000' ;;
  build|volume) exit 0 ;;
  *) echo 'unexpected docker call' >&2; exit 1 ;;
esac
`;
  fs.writeFileSync(path.join(bin, 'docker'), docker, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\nprintf "systemctl %s\\n" "$*" >> "$MOCK_DIR/service.log"\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'service'), '#!/bin/sh\nprintf "service %s\\n" "$*" >> "$MOCK_DIR/service.log"\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'apt-get'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\necho 192.0.2.1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, MOCK_DIR: tmp, DOCKBASE_INSTALL_DIR: target };
  delete env.PORT; delete env.PANEL_PORT; delete env.DOCKER_HOST;
  return {
    target,
    run: (args = [], overrides = {}) => spawnSync('bash', [path.join(source, 'install.sh'), ...args], { encoding: 'utf8', env: { ...env, ...overrides } }),
    calls: () => fs.readFileSync(path.join(tmp, 'docker.log'), 'utf8').trim().split('\n'),
    serviceCalls: () => fs.existsSync(path.join(tmp, 'service.log')) ? fs.readFileSync(path.join(tmp, 'service.log'), 'utf8').trim().split('\n') : [],
  };
}

test('reinstall migrates Compose once and retains config, then replaces the same panel', t => {
  const f = fixture(t, '<no value>|panel|dockbase-panel:latest');
  for (let i = 0; i < 2; i++) {
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
  }
  const calls = f.calls();
  assert.equal(calls.filter(x => x === 'stop --time 10 dockbase-panel').length, 2);
  assert.equal(calls.filter(x => x === 'rm dockbase-panel').length, 2);
  assert.equal(calls.filter(x => x.startsWith('run -d --name dockbase-panel ')).length, 2);
  const stopIndices = calls.flatMap((command, index) => command === 'stop --time 10 dockbase-panel' ? [index] : []);
  const removeIndices = calls.flatMap((command, index) => command === 'rm dockbase-panel' ? [index] : []);
  const startIndices = calls.flatMap((command, index) => command.startsWith('run -d --name dockbase-panel ') ? [index] : []);
  for (let i = 0; i < 2; i++) {
    assert.ok(stopIndices[i] < removeIndices[i] && removeIndices[i] < startIndices[i], 'existing panel should stop, be removed, then start');
  }
  const runCalls = calls.filter(x => x.startsWith('run '));
  assert.ok(runCalls.every(x => x.includes('--publish 4400:3000') && x.includes('dockbase-panel-config:/app/state') && x.includes('--env PORT=3000')));
  assert.ok(runCalls.every(x => !x.includes('--init')), 'avoid Docker init shim failures on restricted VPS runtimes');
  assert.doesNotMatch(fs.readFileSync(path.join(repo, 'compose.yaml'), 'utf8'), /init:\s*true/);
  assert.ok(!calls.some(x => x.startsWith('compose ') || x.startsWith('volume rm')));
  assert.match(fs.readFileSync(path.join(f.target, '.env'), 'utf8'), /PANEL_PORT=4400\nPANEL_TOKEN=existing-token/);
  assert.match(fs.readFileSync(path.join(f.target, '.dockbase-install-state'), 'utf8'), /DOCKER_INSTALLED_BY_DOCKBASE=1\nPANEL_RUN_METHOD=docker/);
  assert.match(fs.readFileSync(path.join(f.target, '.dockbase-install-state'), 'utf8'), /PANEL_COMPAT_MODE=0/);
});

test('installer retries a restarting panel with compatibility security profiles on old Docker hosts', t => {
  // On Ubuntu 16.04-20.04 hosts the stock seccomp/AppArmor profiles can kill
  // the container before Node starts (Restarting (255)). The default start
  // never becomes healthy there, so the installer must remove it and retry
  // once with compatibility profiles instead of leaving the restart loop.
  const f = fixture(t, null);
  const result = f.run([], { MOCK_HEALTH: 'compat-ok' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /started with compatibility security profiles/);
  const calls = f.calls();
  const runs = calls.filter(x => x.startsWith('run -d --name dockbase-panel '));
  assert.equal(runs.length, 2);
  assert.match(runs[0], /--security-opt no-new-privileges:true/);
  assert.doesNotMatch(runs[0], /seccomp=unconfined/);
  assert.match(runs[1], /--security-opt seccomp=unconfined/);
  assert.doesNotMatch(runs[1], /no-new-privileges/);
  assert.ok(calls.includes('rm -f dockbase-panel'), 'the restarting container is removed before the retry (volumes are kept)');
  assert.ok(!calls.some(x => x.startsWith('volume rm')));
  assert.match(fs.readFileSync(path.join(f.target, '.dockbase-install-state'), 'utf8'), /PANEL_COMPAT_MODE=1/);
});

test('installer upgrades or rejects Docker engines below the panel runtime minimum before building', t => {
  const f = fixture(t, null);
  const result = f.run([], { MOCK_DOCKER_VERSION: '19.03.15' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /older than the required 20\.10; trying to upgrade Docker Engine/);
  assert.match(result.stderr, /requires 20\.10 or newer/);
  assert.doesNotMatch(f.calls().join('\n'), /^(build|run) /m, 'must not build or start the panel on an unsupported engine');
  assert.doesNotMatch(result.stdout, /Dockbase is ready/);
});

test('installer reports a restarting panel instead of claiming it is ready', t => {
  const f = fixture(t, null);
  const result = f.run([], { MOCK_HEALTH: 'fail' });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /Dockbase is ready/);
  assert.match(result.stderr, /Panel status: restarting, exit code: 255/);
  assert.match(result.stderr, /docker logs --tail 100 dockbase-panel/);
  // 30 probes for the default start plus 30 for the compatibility retry.
  assert.equal(f.calls().filter(x => x.startsWith('exec ')).length, 60);
  assert.ok(!f.calls().some(x => x.startsWith('volume rm')));
});

test('installer prints the container logs and exit-code-255 guidance on startup failure', t => {
  // Exit code 255 leaves .State.Error empty, so the container's own output is
  // the only place the startup error can appear. The installer must show it
  // instead of only suggesting a second command, and must explain that 255 is
  // a lost exit status from the container runtime, not an application error.
  const f = fixture(t, null);
  const result = f.run([], { MOCK_HEALTH: 'fail' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Container output \(docker logs --tail 100 dockbase-panel\)/);
  assert.match(result.stderr, /Database panel listening on http:\/\/0\.0\.0\.0:3000/);
  assert.ok(f.calls().includes('logs --tail 100 dockbase-panel'), 'docker logs should be invoked');
  assert.match(result.stderr, /Exit code 255 means Docker lost track/);
  assert.match(result.stderr, /journalctl -u containerd/);
});

test('reinstall refuses to remove an unrelated container', t => {
  const f = fixture(t, '<no value>|<no value>|other:latest');
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /does not appear to be managed by Dockbase/);
  assert.match(result.stderr, /--replace-existing-panel/);
  assert.ok(!f.calls().some(x => x.startsWith('rm ') || x.startsWith('run ') || x.startsWith('build ') || x.startsWith('volume ')));
  assert.equal(fs.readFileSync(path.join(f.target, '.env'), 'utf8'), 'PANEL_PORT=4400\nPANEL_TOKEN=existing-token\n');
});

test('explicit replacement removes only the conflicting panel container and keeps its config volume', t => {
  const f = fixture(t, '<no value>|<no value>|unknown-image:latest');
  const result = f.run(['--replace-existing-panel']);
  assert.equal(result.status, 0, result.stderr);
  const calls = f.calls();
  assert.ok(calls.includes('rm dockbase-panel'));
  assert.ok(calls.some(x => x.startsWith('run -d --name dockbase-panel ')));
  assert.ok(calls.includes('volume create --label database-panel.managed=true dockbase-panel-config'));
  assert.ok(!calls.some(x => x.startsWith('volume rm')));
});

test('re-install falls back to force-removing the panel if graceful stop fails', t => {
  const f = fixture(t, '<no value>|<no value>|dockbase-panel:latest');
  const result = f.run([], { MOCK_STOP_FAIL: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Could not stop the existing panel gracefully/);
  const calls = f.calls();
  assert.ok(calls.includes('stop --time 10 dockbase-panel'));
  assert.ok(calls.includes('rm -f dockbase-panel'));
  assert.ok(calls.some(x => x.startsWith('run -d --name dockbase-panel ')));
});

test('re-install updates an existing dockbase-panel container running our image even without the replace flag', t => {
  // Older panels can be missing the dockbase.managed label; the installer must
  // still treat a container named dockbase-panel running our image as its own.
  const f = fixture(t, '<no value>|<no value>|dockbase-panel:latest');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /does not appear to be managed by Dockbase/);
  const calls = f.calls();
  assert.ok(calls.includes('rm dockbase-panel'));
  assert.ok(calls.some(x => x.startsWith('run -d --name dockbase-panel ')));
  assert.ok(!calls.some(x => x.startsWith('volume rm')));
});

test('re-install recognizes an existing panel by its config volume even with no labels or image', t => {
  // A panel that lost its managed label and whose image name Docker no longer
  // reports must still be treated as ours when it mounts the reserved
  // dockbase-panel-config state volume, so re-install stays idempotent.
  const f = fixture(t, '<no value>|<no value>|<no value>', 'dockbase-panel-config');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /does not appear to be managed by Dockbase/);
  const calls = f.calls();
  assert.ok(calls.includes('rm dockbase-panel'));
  assert.ok(calls.some(x => x.startsWith('run -d --name dockbase-panel ')));
  assert.ok(!calls.some(x => x.startsWith('volume rm')));
});

test('installer accepts explicit port and gives it precedence over the environment', t => {
  const f = fixture(t, null);
  const result = f.run(['--port', '8080'], { PANEL_PORT: '8081' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.calls().some(x => x.startsWith('run ') && x.includes('--publish 8080:3000')));
  assert.match(fs.readFileSync(path.join(f.target, '.env'), 'utf8'), /PANEL_PORT=8080/);
});

test('installer honors the PANEL_PORT environment variable', t => {
  const f = fixture(t, null);
  const result = f.run([], { PANEL_PORT: '8082' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.calls().some(x => x.startsWith('run ') && x.includes('--publish 8082:3000')));
});

test('installer rejects invalid ports before invoking Docker', t => {
  const f = fixture(t, null);
  const result = f.run(['--port', '65536']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PANEL_PORT must be a number/);
});

test('installer waits for a starting Docker daemon instead of failing immediately', t => {
  const f = fixture(t, null);
  const result = f.run([], { MOCK_INFO_FAILS: '2' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.calls().filter(x => x === 'info').length >= 3);
  if (!fs.existsSync('/run/systemd/system')) {
    assert.ok(f.serviceCalls().includes('service docker start'), 'should fall back to service docker start without systemd');
  }
});

test('installer prints Docker daemon diagnostics when the daemon remains unreachable', t => {
  const f = fixture(t, null);
  const result = f.run([], { MOCK_INFO_FAILS: 'always' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Cannot connect to the Docker daemon/);
  assert.match(result.stderr, /Docker is installed but the daemon is unavailable/);
  if (fs.existsSync('/run/systemd/system')) {
    assert.match(result.stderr, /systemctl (status docker|unmask docker)/);
  } else {
    assert.match(result.stderr, /service docker start/);
  }
});

test('installer ignores a dockbase-panel image when no container exists', t => {
  const f = fixture(t, null);
  const result = f.run([], { MOCK_IMAGE_ONLY: '1' });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /template parsing error/);
  const calls = f.calls();
  assert.ok(calls.filter(x => x.startsWith('inspect ')).every(x => x.includes('--type container')));
  assert.ok(!calls.includes('rm dockbase-panel'));
  assert.ok(calls.some(x => x.startsWith('run -d --name dockbase-panel ')));
});

test('installer handles a container inspect response missing Mounts without a template error', t => {
  const f = fixture(t, '<no value>|<no value>|other:latest');
  const result = f.run([], { MOCK_MISSING_MOUNTS: '1' });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /template parsing error/);
  assert.match(result.stderr, /does not appear to be managed by Dockbase/);
});
