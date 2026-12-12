// The bundled server is a private child of this portable installation. Never
// start, reconfigure or signal a user's separately installed Prowlarr.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const dataDir = (root) => path.join(root, 'data', 'prowlarr');
const executable = (root) => path.join(root, 'runtime', 'prowlarr', 'bin', 'Prowlarr.Console.exe');
const baseUrl = (port) => `http://127.0.0.1:${port}`;
const pending = (root) => path.join(dataDir(root), '.portable-indexer-pending');

export function prowlarrMode(values, windows = process.platform === 'win32') {
  const url = values.get('PROWLARR_URL');
  const key = values.get('PROWLARR_API_KEY');
  if (url || key) return url && key ? 'external' : 'incomplete';
  if (!windows || /^(0|false|no|off)$/i.test(values.get('PROWLARR_BUNDLED') ?? '')) return 'off';
  return 'bundled';
}

function readKey(root) {
  const xml = fs.readFileSync(path.join(dataDir(root), 'config.xml'), 'utf8');
  const key = /<ApiKey>\s*([a-f0-9]{32})\s*<\/ApiKey>/i.exec(xml)?.[1];
  if (!key) throw new Error('Invalid ApiKey in data/prowlarr/config.xml');
  return key;
}

export function prepareProwlarrData(root, port) {
  const dir = dataDir(root);
  // StartupContext parses -data using Split('='); never let it fall back to ProgramData.
  if (dir.includes('=')) throw new Error('Prowlarr does not support an equals sign in the data directory');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.xml');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, [
      '<Config>', '  <BindAddress>127.0.0.1</BindAddress>', `  <Port>${port}</Port>`,
      '  <AllowedHosts>localhost</AllowedHosts>', '  <EnableSsl>False</EnableSsl>',
      '  <LaunchBrowser>False</LaunchBrowser>', '  <AuthenticationMethod>Forms</AuthenticationMethod>',
      '  <AuthenticationRequired>DisabledForLocalAddresses</AuthenticationRequired>',
      `  <ApiKey>${randomBytes(16).toString('hex')}</ApiKey>`, '  <AnalyticsEnabled>False</AnalyticsEnabled>',
      '  <LogLevel>info</LogLevel>', '  <UpdateAutomatically>False</UpdateAutomatically>',
      '  <UpdateMechanism>External</UpdateMechanism>', '</Config>', '',
    ].join('\r\n'), { flag: 'wx', mode: 0o600 });
  }
  if (!fs.existsSync(path.join(dir, 'prowlarr.db'))) {
    const definitions = path.join(dir, 'Definitions');
    fs.mkdirSync(definitions, { recursive: true });
    const target = path.join(definitions, 'internetarchive.yml');
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(root, 'runtime', 'prowlarr', 'internetarchive.yml'), target);
    fs.writeFileSync(pending(root), 'internetarchive\n');
  }
  return readKey(root);
}

export function prowlarrEnv(root, port, inherited = process.env) {
  // Isolate from system .NET, other *arr installations and BookOrbit secrets.
  const env = Object.fromEntries(Object.entries(inherited).filter(([key]) =>
    /^(systemroot|systemdrive|windir|comspec|programfiles(?:\(x86\))?|programdata|userprofile|username|appdata|localappdata|computername)$/i.test(key)));
  const dotnet = path.join(root, 'runtime', 'dotnet');
  const tmp = path.join(root, 'data', 'tmp');
  return {
    ...env, TEMP: tmp, TMP: tmp, PATH: path.join(inherited.SystemRoot ?? 'C:\\Windows', 'System32'),
    DOTNET_ROOT: dotnet, DOTNET_ROOT_X64: dotnet, DOTNET_MULTILEVEL_LOOKUP: '0', DOTNET_CLI_HOME: tmp,
    PROWLARR__SERVER__BINDADDRESS: '127.0.0.1', PROWLARR__SERVER__ALLOWEDHOSTS: 'localhost',
    PROWLARR__SERVER__PORT: String(port), PROWLARR__SERVER__ENABLESSL: 'false', PROWLARR__SERVER__URLBASE: '/',
    PROWLARR__APP__LAUNCHBROWSER: 'false', PROWLARR__UPDATE__AUTOMATICALLY: 'false', PROWLARR__UPDATE__MECHANISM: 'External',
  };
}

async function api(port, apiKey, route, method = 'GET', body) {
  const response = await fetch(`${baseUrl(port)}/api/v1/${route}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(4000),
    headers: { 'X-Api-Key': apiKey, Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Prowlarr ${method} ${route}: HTTP ${response.status}`);
  }
  return response.json();
}

/** Seed once through the public API. Saving disabled, then enabling without a
 * live search keeps initial setup independent of archive.org availability. */
// archive.org throttles unauthenticated advancedsearch; space the requests out so a burst of
// BookOrbit searches does not trip its 429 "rate limit exceeded" and fail the whole source.
// requestInterval is a standard Cardigann indexer setting (seconds between requests); it is not a
// custom field, so Prowlarr accepts it without modifying the shipped definition.
const IA_REQUEST_INTERVAL_SECONDS = 5;

export async function seedInternetArchive(root, request, profileId) {
  if (!fs.existsSync(pending(root))) return;
  const indexers = await request('indexer');
  let item = indexers.find((entry) => entry.definitionName === 'internetarchive');
  if (!indexers.length) {
    item = await request('indexer', 'POST', {
      name: 'Internet Archive', implementation: 'Cardigann', configContract: 'CardigannSettings',
      appProfileId: profileId, priority: 25, enable: false, protocol: 'torrent', privacy: 'public',
      fields: [
        { name: 'definitionFile', value: 'internetarchive' },
        { name: 'baseUrl', value: 'https://archive.org/' },
        { name: 'requestInterval', value: IA_REQUEST_INTERVAL_SECONDS },
      ],
    });
  }
  if (item && !item.enable) await request(`indexer/${item.id}?forceSave=true`, 'PUT', { ...item, enable: true });
  fs.unlinkSync(pending(root)); // a user removing or disabling it later has the last word
}

// Upstream adds an explicit inheritable Everyone/Modify ACE on Windows. Remove
// only that exact rule from our private folder, not user or inherited permissions.
function removeSharedAccess(root, log) {
  const command = `
    $ErrorActionPreference = 'Stop'
    $acl = Get-Acl -LiteralPath $env:BO_PROWLARR_DATA
    $everyone = [System.Security.Principal.SecurityIdentifier]::new('S-1-1-0')
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($everyone, 'Modify', 'ContainerInherit,ObjectInherit', 'InheritOnly', 'Allow')
    $acl.RemoveAccessRuleSpecific($rule)
    Set-Acl -LiteralPath $env:BO_PROWLARR_DATA -AclObject $acl
  `;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true, stdio: 'ignore', timeout: 10000, env: { ...process.env, BO_PROWLARR_DATA: dataDir(root) },
  });
  if (result.status !== 0) log('Could not restrict Prowlarr data permissions; use a private folder on NTFS');
}

// ---------------------------------------------------------------------------------------------
// Recovery of a bundled Prowlarr left behind by a previous (crashed) launch
// ---------------------------------------------------------------------------------------------

const READINESS_DEADLINE_MS = 120000;

/** PIDs of Prowlarr.Console.exe processes whose image path is exactly our bundled binary. */
function listBundledProwlarrPids(root) {
  try {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-Process -Name "Prowlarr.Console" -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:BO_EXE } | ForEach-Object { $_.Id }'],
      { windowsHide: true, encoding: 'utf8', timeout: 10000, env: { ...process.env, BO_EXE: executable(root) } });
    if (result.status !== 0) return [];
    return (result.stdout || '').split(/\r?\n/).map((line) => Number(line.trim())).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

/** Force-kill one of our bundled Prowlarr processes; refuse (and report) anything else by that name. */
function killBundledProwlarr(root, pid, log) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference = "Stop"; $p = Get-Process -Id $env:BO_PID -ErrorAction Stop; if ($p.Path -ne $env:BO_EXE) { exit 2 }; $p | Stop-Process -Force'],
    { windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...process.env, BO_PID: String(pid), BO_EXE: executable(root) } });
  if (result.status === 2) {
    log(`refused to stop pid ${pid}: not our bundled Prowlarr`);
    return false;
  }
  return result.status === 0;
}

/** Drop the write-ahead journal/SHM files left in the data directory by a crash. Safe only when no
 * bundled Prowlarr holds the database; the caller guarantees that first. */
function removeStaleWalShm(root, log) {
  for (const suffix of ['-wal', '-shm']) {
    const file = path.join(dataDir(root), `prowlarr.db${suffix}`);
    if (fs.existsSync(file)) {
      try {
        fs.unlinkSync(file);
        log(`removed stale Prowlarr journal ${path.basename(file)}`);
      } catch (error) {
        log(`could not remove ${path.basename(file)}: ${error?.message ?? error}`);
      }
    }
  }
}

/**
 * Before starting a fresh Prowlarr, make sure the data directory is not held by a left-over
 * instance from a previous launch that ended without a clean shutdown. A second process opening
 * the same SQLite database silently blocks on the lock and never binds its web port - the exact
 * "starting… then fetch failed" symptom.
 *
 * - A recorded instance that is still alive and answering is reused (no second process is started).
 * - Any bundled Prowlarr that cannot be reached (zombie or orphan) is stopped, then stale journals
 *   are dropped so the new process migrates a clean database.
 *
 * Injection points (procs/killPid/isAlive/reachable) keep the orchestration unit-testable without
 * touching real Windows processes.
 */
export async function recoverBundledProwlarr({
  root, recorded, log = () => {},
  procs = listBundledProwlarrPids,
  killPid = (pid) => killBundledProwlarr(root, pid, log),
  isAlive = (pid) => ownsProcess(root, pid),
  reachable = async (port, key) => { try { return await api(port, key, 'system/status'); } catch { return null; } },
} = {}) {
  const live = new Set(procs(root).filter((pid) => isAlive(pid)));
  // Reuse a healthy recorded instance instead of fighting it for the database lock.
  if (recorded?.pid && live.has(recorded.pid)) {
    try {
      const key = readKey(root);
      const status = await reachable(recorded.port, key);
      if (status) {
        log(`reusing already running Prowlarr ${recorded.pid} on port ${recorded.port}`);
        return { mode: 'attach', instance: { pid: recorded.pid, port: recorded.port }, apiKey: key };
      }
    } catch {
      // unreachable - fall through and clean it up
    }
  }
  let killed = 0;
  for (const pid of live) {
    if (recorded?.pid === pid) continue; // handled by the explicit kill below
    if (killPid(pid)) killed++;
  }
  if (recorded?.pid && live.has(recorded.pid) && killPid(recorded.pid)) killed++;
  if (killed) log(`stopped ${killed} leftover Prowlarr process(es) holding the data directory`);
  // No bundled Prowlarr should be alive now; drop journals from a crash so migration starts clean.
  removeStaleWalShm(root, log);
  return { mode: 'fresh' };
}

function tcpListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const done = (value) => { try { socket.destroy(); } catch { /* already gone */ } resolve(value); };
    socket.setTimeout(1500);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

export async function startProwlarr({ root, port, logFile, log = () => {}, onSpawn, cancelled, recorded } = {}) {
  const apiKey = prepareProwlarrData(root, port);
  const recovery = await recoverBundledProwlarr({ root, recorded, log });
  if (recovery.mode === 'attach') {
    const instance = recovery.instance;
    onSpawn?.(instance, null); // record ownership before seeding
    const request = (...args) => api(instance.port, apiKey, ...args);
    try {
      const status = await request('system/status');
      const profiles = await request('appprofile');
      if (profiles?.[0]?.id) {
        for (let attempt = 1; attempt <= 3 && !cancelled(); attempt++) {
          try {
            await seedInternetArchive(root, request, profiles[0].id);
            break;
          } catch (error) {
            log(`Internet Archive setup (attempt ${attempt}): ${error.message}`);
            if (attempt < 3) await sleep(750);
          }
        }
      }
      log(`Prowlarr ${status.version}, .NET ${status.runtimeVersion} ready on ${baseUrl(instance.port)} (reused)`);
    } catch (error) {
      log(`reused Prowlarr health check failed: ${error?.message ?? error}`);
    }
    return { prowlarrUrl: baseUrl(instance.port), prowlarrApiKey: apiKey, prowlarrAllowPrivate: true };
  }

  const exe = executable(root);
  const dotnet = path.join(root, 'runtime', 'dotnet');
  if (!fs.existsSync(exe) || !fs.existsSync(path.join(dotnet, 'dotnet.exe'))) throw new Error('Missing bundled Prowlarr or .NET');
  const fd = fs.openSync(logFile, 'a');
  let child;
  try {
    child = spawn(exe, ['-nobrowser', '-exitimmediately', `-data=${dataDir(root)}`], {
      cwd: path.dirname(exe), env: prowlarrEnv(root, port), stdio: ['ignore', fd, fd], windowsHide: true,
    });
  } finally {
    fs.closeSync(fd);
  }
  child.on('error', (error) => log(`Prowlarr process: ${error.message}`));
  child.once('exit', (code) => log(`Prowlarr exited: ${code}`));
  if (!child.pid) throw new Error('Could not spawn Prowlarr.Console.exe');
  onSpawn?.({ pid: child.pid, port }, child); // record ownership before waiting for migrations
  const request = (...args) => api(port, apiKey, ...args);
  const deadline = Date.now() + READINESS_DEADLINE_MS;
  let lastError;
  while (Date.now() < deadline && !cancelled()) {
    if (child.exitCode !== null || child.signalCode) throw new Error(`Prowlarr exited during startup (${child.exitCode})`);
    let status, profiles;
    try {
      status = await request('system/status');
      profiles = await request('appprofile');
    } catch (error) {
      lastError = error;
    }
    if (status && profiles?.[0]?.id) {
      if (status.appName !== 'Prowlarr' || path.resolve(status.appData).toLowerCase() !== dataDir(root).toLowerCase()) {
        throw new Error('Unexpected instance on the Prowlarr port');
      }
      removeSharedAccess(root, log);
      // Definition updates can briefly overlap initial setup. Never stop a healthy
      // manager because a single optional source could not be initialized.
      for (let attempt = 1; attempt <= 3 && !cancelled(); attempt++) {
        try {
          await seedInternetArchive(root, request, profiles[0].id);
          break;
        } catch (error) {
          log(`Internet Archive setup (attempt ${attempt}): ${error.message}`);
          if (attempt < 3) await sleep(750);
        }
      }
      log(`Prowlarr ${status.version}, .NET ${status.runtimeVersion} ready on ${baseUrl(port)}`);
      return { prowlarrUrl: baseUrl(port), prowlarrApiKey: apiKey, prowlarrAllowPrivate: true };
    }
    await sleep(300);
  }
  const alive = child.exitCode === null && !child.signalCode;
  const listening = await tcpListening(port).catch(() => false);
  throw new Error(
    `did not become ready within ${Math.round(READINESS_DEADLINE_MS / 1000)}s ` +
    `(process ${alive ? 'alive' : 'gone'}, port ${listening ? 'listening' : 'not listening'}): ${lastError?.message ?? 'startup interrupted'}`,
  );
}

// Windows recycles PIDs. Without the original ChildProcess handle the watchdog
// must verify the full image path, not just the name or a port in a stale lock.
function ownsProcess(root, pid) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'if ((Get-Process -Id $env:BO_PID -ErrorAction Stop).Path -ne $env:BO_EXE) { exit 1 }'], {
    windowsHide: true, stdio: 'ignore', timeout: 10000, env: { ...process.env, BO_PID: String(pid), BO_EXE: executable(root) },
  });
  return result.status === 0;
}

export async function stopProwlarr(root, instance, child, log) {
  if (!instance) return;
  const { pid, port } = instance;
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) return;
  const alive = () => {
    if (child) return child.pid === pid && child.exitCode === null && !child.signalCode;
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  if (!alive() || (!child && !ownsProcess(root, pid))) return;
  try {
    await api(port, readKey(root), 'system/shutdown', 'POST');
    const until = Date.now() + 10000;
    while (alive() && Date.now() < until) await sleep(200);
  } catch {
    // A partially initialized child may not have an HTTP listener yet.
  }
  if (!alive()) return;
  try {
    if (child) child.kill();
    else if (ownsProcess(root, pid)) process.kill(pid);
    for (let i = 0; alive() && i < 20; i++) await sleep(100);
    log(`Prowlarr ${pid}: forced stop after shutdown did not complete`);
  } catch {
    // already gone
  }
}
