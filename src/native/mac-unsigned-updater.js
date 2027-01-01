const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

function safeError(userMessage) {
  const err = new Error(userMessage);
  err.userMessage = userMessage;
  return err;
}

function resolveAppBundlePath(execPath) {
  const normalized = path.resolve(String(execPath || ''));
  const match = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(normalized);
  if (!match) return '';
  const appPath = match[1];
  if (appPath.startsWith('/Volumes/') || appPath.includes('/AppTranslocation/')) return '';
  return appPath;
}

function normalizeVersion(value) {
  return String(value || '').trim().replace(/^v/i, '').replace(/^(\d+\.\d+)\.0$/, '$1');
}

function isDeveloperIdSigned(appPath, runSpawnSync = spawnSync) {
  try {
    const res = runSpawnSync('/usr/bin/codesign', ['-dv', appPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
    if (!res || res.error || res.status !== 0) return false;
    return hasValidTeamSignature(`${res.stdout || ''}\n${res.stderr || ''}`);
  } catch {
    return false;
  }
}

function hasValidTeamSignature(codesignOutput) {
  const text = String(codesignOutput || '');
  if (!text || /Signature=adhoc/i.test(text)) return false;
  const team = /^TeamIdentifier=(.+)$/m.exec(text)?.[1]?.trim() || '';
  return Boolean(team && team.toLowerCase() !== 'not set');
}

async function readPlistValue(plistPath, key, runAsync = execFileAsync) {
  const { stdout } = await runAsync('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, plistPath], {
    encoding: 'utf8',
    timeout: 10000,
  });
  return String(stdout || '').trim();
}

function resolveBundleExecutable(stagedApp, executable) {
  const name = String(executable || '');
  const macosDir = path.resolve(stagedApp, 'Contents', 'MacOS');
  const candidate = path.resolve(macosDir, name);
  if (!name || path.basename(name) !== name || name.includes('\0') || path.dirname(candidate) !== macosDir) {
    throw safeError('更新包可执行文件路径无效，已取消安装。');
  }
  return candidate;
}

function assertBundlePath(stagedApp, target, message) {
  const root = path.resolve(stagedApp);
  const resolved = path.resolve(target);
  const relative = path.relative(root, resolved);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw safeError(message);
  }
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); } catch { throw safeError(message); }
    const last = current === resolved;
    if (stat.isSymbolicLink() || (last ? !stat.isFile() : !stat.isDirectory())) throw safeError(message);
  }
  return resolved;
}

function findSingleStagedApp(stagingDir) {
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true })
    .filter(entry => entry.name.endsWith('.app') && !entry.name.startsWith('._'));
  if (entries.length !== 1 || entries[0].isSymbolicLink() || !entries[0].isDirectory()) {
    throw safeError('更新包结构异常，未找到唯一的应用目录。');
  }
  return path.join(stagingDir, entries[0].name);
}

const STAGING_PREFIX = '.hongguo-update-';
const AWAITING_HEALTH_FILE = 'awaiting-health.json';
const HEALTHY_FILE = 'healthy';
const HELPER_PID_FILE = 'helper.pid';
const HEALTH_TICK_MS = 500;
const DEFAULT_HEALTH_TIMEOUT_MS = 180000;
const STALE_STAGING_MS = 60 * 60 * 1000;

// Swap the bundle after the old process exits, then keep the previous bundle until the new one
// proves it can launch: it must write STAGING_DIR/healthy (see confirmLaunchHealthy) within
// HEALTH_TICKS x 0.5 s. Otherwise the new bundle is stopped and the previous bundle restored.
// Exit codes: 0 updated, 1 nothing changed, 2 rolled back, 3 rollback incomplete (backup kept).
function buildReplaceScript() {
  return [
    '#!/bin/sh',
    'set -u',
    'OLD_PID="$1"',
    'TARGET_APP="$2"',
    'STAGED_APP="$3"',
    'BACKUP_APP="$4"',
    'STAGING_DIR="$5"',
    'RELAUNCH="$6"',
    'HEALTH_TICKS="${7:-0}"',
    'TARGET_PATTERN="${8:-}"',
    'FAILED_APP="$STAGING_DIR/failed.app"',
    `HEALTHY_MARK="$STAGING_DIR/${HEALTHY_FILE}"`,
    'case "$HEALTH_TICKS" in',
    "  ''|*[!0-9]*) HEALTH_TICKS=0 ;;",
    'esac',
    `echo "$$" > "$STAGING_DIR/${HELPER_PID_FILE}" 2>/dev/null || true`,
    'launch_target() {',
    '  if [ "$RELAUNCH" = "1" ]; then',
    '    sleep 0.3',
    '    /usr/bin/open -n "$TARGET_APP" || /usr/bin/open "$TARGET_APP"',
    '  fi',
    '}',
    'i=0',
    'while [ "$i" -lt 150 ]; do',
    '  if ! kill -0 "$OLD_PID" 2>/dev/null; then',
    '    break',
    '  fi',
    '  sleep 0.2',
    '  i=$((i + 1))',
    'done',
    'if kill -0 "$OLD_PID" 2>/dev/null; then',
    '  rm -rf "$STAGING_DIR"',
    '  exit 1',
    'fi',
    'sleep 0.5',
    'if ! mv "$TARGET_APP" "$BACKUP_APP"; then',
    '  rm -rf "$STAGING_DIR"',
    '  launch_target',
    '  exit 1',
    'fi',
    'if ! mv "$STAGED_APP" "$TARGET_APP"; then',
    '  mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true',
    '  rm -rf "$STAGING_DIR"',
    '  launch_target',
    '  exit 1',
    'fi',
    '/usr/bin/xattr -cr "$TARGET_APP" 2>/dev/null || true',
    'if [ "$HEALTH_TICKS" -le 0 ]; then',
    '  rm -rf "$STAGING_DIR"',
    '  launch_target',
    '  exit 0',
    'fi',
    'launch_target',
    'i=0',
    'while [ "$i" -lt "$HEALTH_TICKS" ]; do',
    '  if [ -f "$HEALTHY_MARK" ]; then',
    '    rm -rf "$STAGING_DIR"',
    '    exit 0',
    '  fi',
    '  sleep 0.5',
    '  i=$((i + 1))',
    'done',
    'if [ -f "$HEALTHY_MARK" ]; then',
    '  rm -rf "$STAGING_DIR"',
    '  exit 0',
    'fi',
    // A hung new build would keep the single-instance lock and make the restored app quit at once.
    'if [ "$RELAUNCH" = "1" ] && [ -n "$TARGET_PATTERN" ]; then',
    '  /usr/bin/pkill -TERM -f "$TARGET_PATTERN" 2>/dev/null || true',
    '  sleep 2',
    '  /usr/bin/pkill -KILL -f "$TARGET_PATTERN" 2>/dev/null || true',
    'fi',
    'if mv "$TARGET_APP" "$FAILED_APP"; then',
    '  if mv "$BACKUP_APP" "$TARGET_APP"; then',
    '    /usr/bin/xattr -cr "$TARGET_APP" 2>/dev/null || true',
    '    rm -rf "$STAGING_DIR"',
    '    launch_target',
    '    exit 2',
    '  fi',
    '  mv "$FAILED_APP" "$TARGET_APP" 2>/dev/null || true',
    'fi',
    'exit 3',
    '',
  ].join('\n');
}

function escapeExtendedRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readHealthMarker(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, AWAITING_HEALTH_FILE), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isHelperAlive(dir, killProcess = process.kill) {
  let pid = 0;
  try {
    pid = Number.parseInt(fs.readFileSync(path.join(dir, HELPER_PID_FILE), 'utf8').trim(), 10);
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killProcess(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// Called by a freshly launched build once its main window has loaded. Confirms a pending
// self-replace for this exact bundle and version (so the helper keeps it instead of rolling
// back) and removes abandoned staging folders whose helper is gone.
function confirmLaunchHealthy({
  execPath = process.execPath,
  version = '',
  platform = process.platform,
  now = Date.now(),
  staleAfterMs = STALE_STAGING_MS,
  killProcess = process.kill,
} = {}) {
  const result = { confirmed: 0, removed: 0 };
  if (platform !== 'darwin') return result;
  const appPath = resolveAppBundlePath(execPath);
  if (!appPath) return result;
  let entries = [];
  try {
    entries = fs.readdirSync(path.dirname(appPath), { withFileTypes: true });
  } catch {
    return result;
  }
  const currentVersion = normalizeVersion(version);
  for (const entry of entries) {
    if (!entry.name.startsWith(STAGING_PREFIX) || !entry.isDirectory()) continue;
    const dir = path.join(path.dirname(appPath), entry.name);
    try {
      const marker = readHealthMarker(dir);
      if (marker && marker.targetApp === appPath && currentVersion
        && normalizeVersion(marker.version) === currentVersion) {
        fs.writeFileSync(path.join(dir, HEALTHY_FILE), `${now}\n`);
        result.confirmed += 1;
        continue;
      }
      if (now - fs.statSync(dir).mtimeMs > staleAfterMs && !isHelperAlive(dir, killProcess)) {
        fs.rmSync(dir, { recursive: true, force: true });
        result.removed += 1;
      }
    } catch {
      // Best effort: a staging folder that cannot be read or removed is left for the next launch.
    }
  }
  return result;
}

function createMacUnsignedUpdater({
  execPath = process.execPath,
  pid = process.pid,
  platform = process.platform,
  arch = process.arch,
  quitApp = () => {},
  runSpawnSync = spawnSync,
  runAsync = execFileAsync,
  spawnProcess = spawn,
  relaunch = true,
  verifyArch = true,
  healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
} = {}) {
  let cachedUnsigned = null;

  function getAppPath() {
    if (platform !== 'darwin') return '';
    return resolveAppBundlePath(execPath);
  }

  function shouldUse() {
    if (platform !== 'darwin') return false;
    const appPath = getAppPath();
    if (!appPath || !fs.existsSync(appPath)) return false;
    if (cachedUnsigned === null) {
      cachedUnsigned = !isDeveloperIdSigned(appPath, runSpawnSync);
    }
    return cachedUnsigned;
  }

  async function install({ zipPath, expectedVersion, canProceed = () => true }) {
    const targetApp = getAppPath();
    if (!targetApp || !fs.existsSync(targetApp)) {
      throw safeError('请先将应用放入“应用程序”文件夹后重新打开，再使用应用内更新。');
    }
    if (!zipPath || !fs.existsSync(zipPath) || fs.lstatSync(zipPath).isSymbolicLink()) {
      throw safeError('未找到已校验的更新包，请重新下载更新。');
    }
    const parentDir = path.dirname(targetApp);
    try {
      fs.accessSync(parentDir, fs.constants.W_OK);
    } catch {
      throw safeError('当前安装目录没有写入权限，请前往发布页手动下载安装。');
    }

    const currentPlist = path.join(targetApp, 'Contents', 'Info.plist');
    const currentBundleId = await readPlistValue(currentPlist, 'CFBundleIdentifier', runAsync);
    if (!currentBundleId) {
      throw safeError('无法读取当前应用标识，请前往发布页手动下载安装。');
    }

    const stagingDir = fs.mkdtempSync(path.join(parentDir, STAGING_PREFIX));
    let handedOff = false;
    try {
      await runAsync('/usr/bin/ditto', ['-x', '-k', zipPath, stagingDir], { timeout: 180000 });
      const stagedApp = findSingleStagedApp(stagingDir);
      const stagedPlist = assertBundlePath(stagedApp, path.join(stagedApp, 'Contents', 'Info.plist'), '更新包清单文件无效，已取消安装。');
      const stagedBundleId = await readPlistValue(stagedPlist, 'CFBundleIdentifier', runAsync);
      if (stagedBundleId !== currentBundleId) {
        throw safeError('更新包应用标识与当前程序不一致，已取消安装。');
      }
      const stagedVersion = await readPlistValue(stagedPlist, 'CFBundleShortVersionString', runAsync);
      if (expectedVersion && normalizeVersion(stagedVersion) !== normalizeVersion(expectedVersion)) {
        throw safeError('更新包版本与预期不一致，请重新检查更新。');
      }
      const executable = await readPlistValue(stagedPlist, 'CFBundleExecutable', runAsync);
      const executablePath = assertBundlePath(
        stagedApp,
        resolveBundleExecutable(stagedApp, executable),
        '更新包缺少可执行文件，已取消安装。',
      );
      if (verifyArch) {
        const { stdout } = await runAsync('/usr/bin/lipo', ['-archs', executablePath], { encoding: 'utf8', timeout: 10000 });
        const archs = String(stdout || '').trim().split(/\s+/).filter(Boolean);
        const compatible = arch === 'arm64'
          ? (archs.includes('arm64') || archs.includes('x86_64'))
          : archs.includes('x86_64');
        if (!compatible) {
          throw safeError('更新包架构与当前 Mac 不匹配，已取消安装。');
        }
      }

      try {
        await runAsync('/usr/bin/xattr', ['-cr', stagedApp], { timeout: 30000 });
      } catch {
        // Non-fatal: the handoff script also attempts xattr cleanup after swap.
      }

      if (!canProceed()) return { handedOff: false };

      const backupApp = path.join(stagingDir, 'backup.app');
      const scriptPath = path.join(stagingDir, 'apply-update.sh');
      const healthTicks = Math.max(0, Math.ceil(Number(healthTimeoutMs) / HEALTH_TICK_MS) || 0);
      fs.writeFileSync(path.join(stagingDir, AWAITING_HEALTH_FILE), JSON.stringify({
        targetApp,
        version: normalizeVersion(stagedVersion),
      }));
      fs.writeFileSync(scriptPath, buildReplaceScript(), { mode: 0o700 });
      const child = spawnProcess('/bin/sh', [
        scriptPath,
        String(pid),
        targetApp,
        stagedApp,
        backupApp,
        stagingDir,
        relaunch ? '1' : '0',
        String(healthTicks),
        `${escapeExtendedRegex(targetApp)}/Contents/`,
      ], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref?.();
      handedOff = true;
      quitApp();
      return { handedOff: true };
    } finally {
      if (!handedOff) {
        try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
      }
    }
  }

  return { shouldUse, install, getAppPath };
}

module.exports = {
  createMacUnsignedUpdater,
  confirmLaunchHealthy,
  resolveAppBundlePath,
  hasValidTeamSignature,
  normalizeVersion,
  resolveBundleExecutable,
};
