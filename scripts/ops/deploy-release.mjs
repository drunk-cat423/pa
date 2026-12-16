#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const HOST_PATTERN = /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/;
const RUN_ID_PATTERN = /^\d+$/;
const SAFE_PATH_PATTERN = /^\/[A-Za-z0-9_./-]+$/;
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const DEPLOY_HELP = `Idempotent PA release deployer

Usage: node scripts/ops/deploy-release.mjs [options]

Options:
  --sha <40-hex>      Target commit SHA (defaults to git rev-parse HEAD)
  --host <sshHost>    Target SSH destination (defaults to .local/server-health.json sshHost)
  --run-id <digits>   GitHub Actions run ID (defaults to latest CI run for --sha)
  --skip-e2e          Skip remote full test suite during staging
  --skip-prune        Skip post-deploy sudo pa-storage prune --apply
  --dry-run           Print the deployment plan and remote scripts without executing
  --help, -h          Show this help`;

function assertSha(sha, label = 'sha') {
  if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) {
    throw new Error(`invalid ${label}: expected 40-hex commit SHA`);
  }
  return sha.toLowerCase();
}

function assertHost(host) {
  if (typeof host !== 'string' || !HOST_PATTERN.test(host)) {
    throw new Error('provide valid --host or .local/server-health.json sshHost');
  }
  return host;
}

function assertRollbackSha(targetRelease) {
  if (typeof targetRelease !== 'string') throw new Error('invalid targetRelease');
  const match = /^(?:\/opt\/pa\/releases\/)?([0-9a-f]{40})$/i.exec(targetRelease.trim());
  if (!match) throw new Error('invalid targetRelease: expected 40-hex SHA or /opt/pa/releases/<sha>');
  return match[1].toLowerCase();
}

export function parseDeployArgs(args) {
  const options = {
    sha: null,
    host: null,
    runId: null,
    skipE2e: false,
    skipPrune: false,
    dryRun: false,
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--skip-e2e') { options.skipE2e = true; continue; }
    if (arg === '--skip-prune') { options.skipPrune = true; continue; }
    if (arg === '--dry-run') { options.dryRun = true; continue; }
    if (!['--sha', '--host', '--run-id'].includes(arg)) {
      throw new Error(`unknown option: ${arg}`);
    }
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`missing value for ${arg}`);
    }
    if (arg === '--sha') options.sha = assertSha(value, '--sha');
    if (arg === '--host') options.host = assertHost(value);
    if (arg === '--run-id') {
      if (!RUN_ID_PATTERN.test(value)) throw new Error('invalid --run-id: expected digits');
      options.runId = value;
    }
  }
  return options;
}

export function verifyChecksumLine(checksumsText, tarballName, actualSha256) {
  if (typeof checksumsText !== 'string') throw new Error('invalid SHA256SUMS content');
  if (typeof tarballName !== 'string' || !tarballName) throw new Error('invalid tarballName');
  if (typeof actualSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(actualSha256)) {
    throw new Error('invalid actual sha256 digest');
  }
  const actual = actualSha256.toLowerCase();
  for (const rawLine of checksumsText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (!match) continue;
    const file = match[2].trim().replace(/^\.\//, '');
    if (file === tarballName) {
      const expected = match[1].toLowerCase();
      if (expected !== actual) {
        throw new Error(`checksum mismatch for ${tarballName}`);
      }
      return { valid: true, filename: tarballName, sha256: expected };
    }
  }
  throw new Error(`checksum entry missing for ${tarballName}`);
}

export function buildRemotePrecheckScript() {
  return [
    'set -euo pipefail',
    'CURRENT_TARGET=$(readlink -f /opt/pa/current 2>/dev/null || true)',
    'PREV_SHA=$(basename "$CURRENT_TARGET")',
    'if ! printf "%s" "$PREV_SHA" | grep -Eq "^[0-9a-f]{40}$"; then',
    '  echo "invalid_current_release" >&2',
    '  exit 2',
    'fi',
    'GATE_STATUS=$(sudo /opt/node-v24.15.0/bin/node -e \'',
    '  const fs = require("node:fs");',
    '  const raw = fs.readFileSync("/etc/pa/pa.env", "utf8");',
    '  for (const line of raw.split(/\\r?\\n/)) {',
    '    const m = line.match(/^\\s*(?:export\\s+)?PA_PUBLISH_GATE_FILE\\s*=\\s*(.*)\\s*$/);',
    '    if (m) {',
    '      const val = m[1].replace(/^["\\x27]|["\\x27]$/g, "").trim();',
    '      if (val.length > 0) { console.log("GATE_SET"); process.exit(0); }',
    '    }',
    '  }',
    '  console.log("GATE_CLEAR");',
    '\')',
    'if [ "$GATE_STATUS" != "GATE_CLEAR" ]; then',
    '  echo "publish_gate_configured" >&2',
    '  exit 3',
    'fi',
    'printf "PREV_RELEASE=%s\\n" "$PREV_SHA"',
  ].join('\n');
}

export function buildRemoteStageScript({ sha, tarballRemotePath, skipE2e = false }) {
  const normalizedSha = assertSha(sha);
  const tarball = tarballRemotePath ?? `/tmp/pa-${normalizedSha}.tar.gz`;
  if (typeof tarball !== 'string' || !SAFE_PATH_PATTERN.test(tarball)) {
    throw new Error('invalid tarballRemotePath');
  }
  const lines = [
    'set -euo pipefail',
    'export PATH="/opt/node-v24.15.0/bin:$PATH"',
    `SHA="${normalizedSha}"`,
    `TARBALL="${tarball}"`,
    `RELEASE_DIR="/opt/pa/releases/${normalizedSha}"`,
    `STAGE_DIR="/opt/pa/releases/.staging-${normalizedSha}-$$"`,
    'cleanup() { rm -rf "$STAGE_DIR" "$TARBALL"; }',
    'trap cleanup EXIT',
    'if [ -d "$RELEASE_DIR" ] && [ "$(tr -d "\\r\\n" < "$RELEASE_DIR/RELEASE_SHA" 2>/dev/null || true)" = "$SHA" ] && [ -f "$RELEASE_DIR/dist/qq-cli.js" ] && [ -d "$RELEASE_DIR/node_modules" ]; then',
    '  rm -f "$TARBALL"',
    '  trap - EXIT',
    '  echo "STAGE_ALREADY_PRESENT"',
    '  exit 0',
    'fi',
    'if [ -e "$RELEASE_DIR" ]; then',
    '  echo "incomplete_existing_release_dir" >&2',
    '  exit 2',
    'fi',
    'mkdir -p "$STAGE_DIR"',
    'tar -xzf "$TARBALL" -C "$STAGE_DIR"',
    'ACTUAL_SHA=$(tr -d "\\r\\n" < "$STAGE_DIR/RELEASE_SHA" 2>/dev/null || true)',
    'if [ "$ACTUAL_SHA" != "$SHA" ]; then',
    '  echo "release_sha_mismatch" >&2',
    '  exit 2',
    'fi',
    'cd "$STAGE_DIR"',
    'npm ci --no-audit --no-fund || npm ci --registry=https://registry.npmjs.org/ --replace-registry-host=registry.npmmirror.com --no-audit --no-fund',
    'npm run check',
    'npm run build',
  ];
  if (!skipE2e) {
    lines.push('node --test --test-concurrency=2 test/*.test.mjs');
  }
  lines.push(
    'cd /opt/pa/releases',
    'mv "$STAGE_DIR" "$RELEASE_DIR"',
    'rm -f "$TARBALL"',
    'trap - EXIT',
    'echo "STAGE_READY"',
  );
  return lines.join('\n');
}

export function buildRemoteSwitchScript({ sha }) {
  const normalizedSha = assertSha(sha);
  return [
    'set -euo pipefail',
    `RELEASE_DIR="/opt/pa/releases/${normalizedSha}"`,
    'if [ ! -d "$RELEASE_DIR" ] || [ ! -f "$RELEASE_DIR/dist/qq-cli.js" ]; then',
    '  echo "staged_release_missing" >&2',
    '  exit 3',
    'fi',
    'sudo systemctl stop pa.service',
    'for _ in $(seq 1 30); do',
    '  ACTIVE=$(systemctl show -p ActiveState --value pa.service)',
    '  PID=$(systemctl show -p MainPID --value pa.service)',
    '  if [ "$PID" = "0" ] && { [ "$ACTIVE" = "inactive" ] || [ "$ACTIVE" = "failed" ]; }; then',
    '    break',
    '  fi',
    '  sleep 1',
    'done',
    'if [ "$(systemctl show -p MainPID --value pa.service)" != "0" ]; then',
    '  echo "pa_service_did_not_stop" >&2',
    '  exit 2',
    'fi',
    'sudo pa-storage backup',
    'TMP_LINK="/opt/pa/.current.tmp.$$"',
    'ln -s "$RELEASE_DIR" "$TMP_LINK"',
    'mv -Tf "$TMP_LINK" /opt/pa/current',
    'sudo systemctl start pa.service',
    'READY=0',
    'for _ in $(seq 1 25); do',
    '  PID=$(systemctl show -p MainPID --value pa.service)',
    '  if [ "$PID" != "0" ] && /opt/node-v24.15.0/bin/node -e \'',
    '    const fs = require("node:fs");',
    '    try {',
    '      const s = JSON.parse(fs.readFileSync("/var/lib/pa/qq-service/status.json", "utf8"));',
    '      const ok = ["ready_waiting_for_mention","QQ Gateway 已恢复","accepted","sent"].includes(s.state);',
    '      process.exit(String(s.pid) === process.argv[1] && ok ? 0 : 1);',
    '    } catch { process.exit(1); }',
    '  \' "$PID"; then',
    '    READY=1',
    '    break',
    '  fi',
    '  sleep 1',
    'done',
    'if [ "$READY" != "1" ]; then',
    '  echo "pa_service_did_not_become_ready" >&2',
    '  exit 2',
    'fi',
  ].join('\n');
}

export function buildRemoteRollbackScript({ targetRelease }) {
  const normalizedSha = assertRollbackSha(targetRelease);
  return [
    'set -euo pipefail',
    `TARGET_DIR="/opt/pa/releases/${normalizedSha}"`,
    'if [ ! -d "$TARGET_DIR" ]; then',
    '  echo "rollback_release_missing" >&2',
    '  exit 2',
    'fi',
    'sudo systemctl stop pa.service || true',
    'for _ in $(seq 1 30); do',
    '  PID=$(systemctl show -p MainPID --value pa.service)',
    '  if [ "$PID" = "0" ]; then break; fi',
    '  sleep 1',
    'done',
    'TMP_LINK="/opt/pa/.current.tmp.$$"',
    'ln -s "$TARGET_DIR" "$TMP_LINK"',
    'mv -Tf "$TMP_LINK" /opt/pa/current',
    'sudo systemctl start pa.service',
  ].join('\n');
}

export function planDeployment(options) {
  const sha = assertSha(options?.sha);
  const hostConfigured = Boolean(options?.host);
  if (hostConfigured) assertHost(options.host);
  const skipE2e = Boolean(options?.skipE2e);
  const skipPrune = Boolean(options?.skipPrune);
  const dryRun = Boolean(options?.dryRun);
  const runId = options?.runId ?? null;
  if (runId !== null && !RUN_ID_PATTERN.test(String(runId))) {
    throw new Error('invalid runId: expected digits');
  }
  const artifactName = `pa-${sha}`;
  const tarballName = `pa-${sha}.tar.gz`;
  const tarballRemotePath = `/tmp/${tarballName}`;
  const steps = [
    'fetch_and_verify_ci_artifact',
    'remote_precheck_current_and_gate',
    skipE2e ? 'upload_and_stage_release_skip_e2e' : 'upload_and_stage_release',
    'stop_service_backup_switch_and_start',
    'post_switch_sync_and_check_with_auto_rollback',
  ];
  if (!skipPrune) steps.push('remote_storage_prune');
  return {
    sha,
    artifactName,
    tarballName,
    releaseDir: `/opt/pa/releases/${sha}`,
    currentPath: '/opt/pa/current',
    runId,
    skipE2e,
    skipPrune,
    dryRun,
    hostConfigured,
    steps,
    scripts: {
      precheck: buildRemotePrecheckScript(),
      stage: buildRemoteStageScript({ sha, tarballRemotePath, skipE2e }),
      switch: buildRemoteSwitchScript({ sha }),
      rollbackTemplate: buildRemoteRollbackScript({ targetRelease: '0'.repeat(40) }),
    },
  };
}

function resolveDefaultSha(root = REPO_ROOT) {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return assertSha(out, 'HEAD');
  } catch {
    throw new Error('unable to resolve HEAD commit SHA; pass --sha <40-hex>');
  }
}

function resolveDefaultHost(root = REPO_ROOT) {
  const healthFile = resolve(root, '.local/server-health.json');
  let raw;
  try { raw = readFileSync(healthFile, 'utf8'); }
  catch { throw new Error('provide --host or .local/server-health.json sshHost'); }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error('invalid .local/server-health.json'); }
  return assertHost(parsed?.sshHost);
}

function runSshScript(host, script, timeout = 300000) {
  const result = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host, 'bash -s'], {
    input: script, encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) {
    const errText = (result.stderr || '').trim().split(/\r?\n/).slice(-5).join(' | ');
    throw new Error(`remote ssh step failed (exit ${result.status ?? 'err'})${errText ? `: ${errText}` : ''}`);
  }
  return (result.stdout || '').trim();
}

function resolveCiRunId(sha, root = REPO_ROOT) {
  const raw = execFileSync('gh', [
    'run', 'list', '--workflow', 'ci.yml', '--branch', 'main',
    '--commit', sha, '--json', 'databaseId,headSha,status,conclusion', '--limit', '5',
  ], { cwd: root, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  const runs = JSON.parse(raw);
  const match = Array.isArray(runs) ? runs.find((r) => String(r.headSha ?? '').toLowerCase() === sha) ?? runs[0] : null;
  if (!match?.databaseId) throw new Error(`no CI run found for ${sha}`);
  return { id: String(match.databaseId), status: String(match.status ?? ''), conclusion: String(match.conclusion ?? '') };
}

export function executeSwitchAndVerify({ runSwitch, runCheck, runRollback }) {
  const rollbackWith = reason => {
    let rollbackOk = false;
    try {
      runRollback();
      rollbackOk = true;
    } catch {}
    throw new Error(`${reason}; rollback ${rollbackOk ? 'succeeded' : 'FAILED'}`);
  };
  try {
    runSwitch();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'switch failed';
    if (message.includes('staged_release_missing')) throw error;
    rollbackWith(message);
  }
  const checkResult = runCheck();
  if (checkResult.error || checkResult.status !== 0) {
    rollbackWith(`post-switch sync-and-check failed (exit ${checkResult.status ?? 'err'})`);
  }
}

function executeLiveDeploy(plan, host, root = REPO_ROOT) {
  const stagingDir = mkdtempSync(join(tmpdir(), 'pa-deploy-'));
  try {
    let runId = plan.runId;
    if (!runId) {
      const info = resolveCiRunId(plan.sha, root);
      runId = info.id;
      if (info.status !== 'completed') {
        execFileSync('gh', ['run', 'watch', runId, '--exit-status'], { cwd: root, stdio: 'inherit', timeout: 1800000 });
      } else if (info.conclusion !== 'success') {
        throw new Error(`CI run ${runId} did not succeed (${info.conclusion})`);
      }
    } else {
      execFileSync('gh', ['run', 'watch', runId, '--exit-status'], { cwd: root, stdio: 'inherit', timeout: 1800000 });
    }

    execFileSync('gh', ['run', 'download', runId, '--name', plan.artifactName, '--dir', stagingDir], {
      cwd: root, stdio: 'inherit', timeout: 300000,
    });
    const checksumPath = join(stagingDir, 'SHA256SUMS');
    const tarballPath = join(stagingDir, plan.tarballName);
    if (!existsSync(checksumPath) || !existsSync(tarballPath)) {
      throw new Error('downloaded artifact is missing SHA256SUMS or release tarball');
    }
    const actualHash = createHash('sha256').update(readFileSync(tarballPath)).digest('hex');
    verifyChecksumLine(readFileSync(checksumPath, 'utf8'), plan.tarballName, actualHash);
    const releaseSha = execFileSync('tar', ['-xOzf', tarballPath, 'RELEASE_SHA'], {
      encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().toLowerCase();
    if (releaseSha !== plan.sha) {
      throw new Error('tarball RELEASE_SHA does not match target SHA');
    }

    const precheckOut = runSshScript(host, plan.scripts.precheck, 30000);
    const prevMatch = /^PREV_RELEASE=([0-9a-f]{40})$/m.exec(precheckOut);
    if (!prevMatch) throw new Error('unable to determine previous release from /opt/pa/current');
    const prevRelease = prevMatch[1].toLowerCase();

    const remoteTarball = `/tmp/${plan.tarballName}`;
    const scp = spawnSync('scp', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', tarballPath, `${host}:${remoteTarball}`], {
      encoding: 'utf8', timeout: 300000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (scp.error || scp.status !== 0) {
      throw new Error(`scp upload failed (exit ${scp.status ?? 'err'})`);
    }

    runSshScript(host, plan.scripts.stage, 600000);
    executeSwitchAndVerify({
      runSwitch: () => runSshScript(host, plan.scripts.switch, 120000),
      runCheck: () => spawnSync(process.execPath, [resolve(root, 'scripts/ops/sync-and-check.mjs'), '--host', host], {
        cwd: root, encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'],
      }),
      runRollback: () => runSshScript(host, buildRemoteRollbackScript({ targetRelease: prevRelease }), 120000),
    });

    if (!plan.skipPrune) {
      runSshScript(host, 'sudo pa-storage prune --apply', 120000);
    }
    return { ok: true, sha: plan.sha, prevRelease, rolledBack: false };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

async function main() {
  const parsed = parseDeployArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(`${DEPLOY_HELP}\n`);
    return;
  }
  const sha = parsed.sha ?? resolveDefaultSha();
  const host = parsed.dryRun ? (parsed.host ?? null) : (parsed.host ?? resolveDefaultHost());
  const plan = planDeployment({ ...parsed, sha, host });
  if (parsed.dryRun) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return;
  }
  const result = executeLiveDeploy(plan, host);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`deploy-release: ${error instanceof Error ? error.message : 'failed'}\n`);
    process.exitCode = 1;
  });
}
