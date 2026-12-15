// Owns the bundled Yandex Books metadata provider for the portable Windows build.
// The executable is pinned and compiled into the archive; its HTTP listener is loopback-only.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const PORT = 18080;
const START_TIMEOUT_MS = 15_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function portAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function infoReady(port) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/provider/info', timeout: 1500 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (part) => { body += part; });
      res.on('end', () => {
        try {
          const info = JSON.parse(body);
          resolve(res.statusCode === 200 && info.key === 'yandexbooks' && info.version === '0.1.0');
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

export async function startYandexBooks({ root, logFile, log = () => {}, onSpawn, cancelled = () => false } = {}) {
  const exe = path.join(root, 'runtime', 'yandexbooks', 'yandexbooks-provider.exe');
  if (!fs.existsSync(exe)) throw new Error(`Bundled Yandex Books executable is missing: ${exe}`);
  if (!(await portAvailable(PORT))) throw new Error(`loopback port ${PORT} is already in use; refusing to connect BookOrbit to an unrelated local service`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'a');
  let child;
  try {
    child = spawn(exe, [], {
      cwd: path.dirname(exe),
      env: { ...process.env, PORT: String(PORT), DEADLINE_MS: '8000' },
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(fd);
  }
  child.on('error', (error) => log(`Yandex Books provider process: ${error.message}`));
  child.once('exit', (code, signal) => log(`Yandex Books provider exited: code=${code} signal=${signal}`));
  if (!child.pid) throw new Error('Could not start the bundled Yandex Books provider');
  const instance = { pid: child.pid, port: PORT };
  onSpawn?.(instance, child);
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline && !cancelled()) {
    if (child.exitCode !== null || child.signalCode) throw new Error(`provider process exited during startup (${child.exitCode ?? child.signalCode})`);
    if (await infoReady(PORT)) {
      log(`Yandex Books provider 0.1.0 ready at http://127.0.0.1:${PORT}`);
      return instance;
    }
    await sleep(250);
  }
  throw new Error(`provider did not answer /provider/info within ${START_TIMEOUT_MS}ms`);
}

function ownsProviderProcess(root, pid) {
  const exe = path.resolve(root, 'runtime', 'yandexbooks', 'yandexbooks-provider.exe');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'if ((Get-Process -Id $env:BO_PID -ErrorAction Stop).Path -ne $env:BO_EXE) { exit 1 }'], {
    windowsHide: true, stdio: 'ignore', timeout: 10000,
    env: { ...process.env, BO_PID: String(pid), BO_EXE: exe },
  });
  return result.status === 0;
}

export async function stopYandexBooks(root, instance, child, log = () => {}) {
  if (!instance || !Number.isInteger(instance.pid) || instance.pid <= 0) return;
  const alive = () => {
    if (child) return child.pid === instance.pid && child.exitCode === null && !child.signalCode;
    try { process.kill(instance.pid, 0); return true; } catch { return false; }
  };
  if (!alive() || (!child && !ownsProviderProcess(root, instance.pid))) return;
  try {
    if (child) child.kill();
    else process.kill(instance.pid);
  } catch { /* already exited */ }
  const deadline = Date.now() + 5000;
  while (alive() && Date.now() < deadline) await sleep(100);
  if (alive()) {
    try {
      if (child) child.kill('SIGKILL');
      else if (ownsProviderProcess(root, instance.pid)) process.kill(instance.pid, 'SIGKILL');
    } catch { /* process already exited */ }
    log(`Yandex Books provider ${instance.pid}: forced stop after timeout`);
  }
}
