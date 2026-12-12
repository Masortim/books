// Shared helpers for the packaging scripts. Node built-ins only.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const IS_WIN = process.platform === 'win32';

let logDirectory = null;
export function setLogDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true });
  logDirectory = dir;
}
export function logFilePath(name) {
  return logDirectory ? path.join(logDirectory, `${name}.log`) : null;
}

function stamp() {
  return new Date().toISOString().slice(11, 19);
}
export function log(message) {
  const line = `[${stamp()}] ${message}`;
  console.log(line);
  if (logDirectory) fs.appendFileSync(path.join(logDirectory, 'build.log'), `${line}\n`);
}
export function warn(message) {
  log(`WARNING: ${message}`);
  // Shows up as an annotation on the workflow run.
  if (process.env.GITHUB_ACTIONS) console.log(`::warning::${message.replace(/\r?\n/g, ' ')}`);
}

export function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${bytes} B`;
}

/**
 * Runs a program. Output goes to the console and to `<logs>/<logName>.log`.
 * Resolves with { code, output }; rejects on a non-zero exit code unless `allowFail` is set.
 */
export function sh(command, args = [], options = {}) {
  const { cwd, env, logName = 'commands', allowFail = false, quiet = false, input, timeoutMs = 0, maxOutput = 4_000_000, logOutput = true } = options;
  const logFile = logFilePath(logName);
  const header = `$ ${command} ${args.join(' ')}${cwd ? `   (cwd: ${cwd})` : ''}`;
  if (!quiet) log(header);
  if (logFile) fs.appendFileSync(logFile, `\n[${stamp()}] ${header}\n`);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { cwd, env: env ?? process.env, windowsHide: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }
    let output = '';
    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      output += text;
      if (output.length > maxOutput) output = output.slice(-Math.floor(maxOutput / 2));
      if (!quiet) process.stdout.write(text);
      if (logFile && logOutput) fs.appendFileSync(logFile, text);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    if (input !== undefined) child.stdin.end(input);
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        onData(Buffer.from(`\n[timeout after ${timeoutMs} ms]\n`));
        child.kill();
      }, timeoutMs);
    }
    let settled = false;
    let drainTimer = null;
    const finish = (exitCode, spawnError) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      if (spawnError) {
        if (allowFail) resolve({ code: -1, output: `${output}${spawnError.message}` });
        else reject(new Error(`${command}: ${spawnError.message}`));
      } else if (exitCode !== 0 && !allowFail) {
        const tail = output.split(/\r?\n/).slice(-40).join('\n');
        reject(new Error(`${command} ${args.slice(0, 4).join(' ')} failed with exit code ${exitCode}\n${tail}`));
      } else {
        resolve({ code: exitCode, output });
      }
    };
    child.once('error', (error) => finish(-1, error));
    // A process left running by the command can keep the output pipes open on Windows:
    // wait for the command itself and give its last output a moment to arrive.
    child.once('exit', (code, signal) => {
      drainTimer = setTimeout(() => finish(code ?? (signal ? -2 : -1)), 3000);
    });
    child.once('close', (code, signal) => finish(code ?? (signal ? -2 : -1)));
  });
}

export function hashFile(file, algorithm = 'sha256', encoding = 'hex') {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest(encoding)));
  });
}

/** Verifies `file` against a hex SHA-256 and/or an npm-style integrity string ("sha512-<base64>"). */
export async function verifyFile(file, { sha256, integrity } = {}) {
  const actualSha256 = await hashFile(file, 'sha256');
  if (sha256 && actualSha256.toLowerCase() !== sha256.toLowerCase()) {
    throw new Error(`Checksum mismatch for ${path.basename(file)}:\n  expected sha256 ${sha256}\n  actual   sha256 ${actualSha256}`);
  }
  if (integrity) {
    const dash = integrity.indexOf('-');
    const algorithm = integrity.slice(0, dash);
    const expected = integrity.slice(dash + 1);
    const actual = await hashFile(file, algorithm, 'base64');
    if (actual !== expected) throw new Error(`Integrity mismatch for ${path.basename(file)}:\n  expected ${integrity}\n  actual   ${algorithm}-${actual}`);
  }
  return actualSha256;
}

/**
 * Downloads `url` to `dest` (kept if it already exists and verifies) and checks it against the
 * pinned checksum. Returns { sha256, size, pinned }.
 */
export async function download(url, dest, { sha256, integrity, retries = 4 } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const pinned = Boolean(sha256 || integrity);
  if (fs.existsSync(dest)) {
    try {
      const cached = await verifyFile(dest, { sha256, integrity });
      if (pinned) {
        log(`cached   ${path.basename(dest)} (${formatBytes(fs.statSync(dest).size)})`);
        return { sha256: cached, size: fs.statSync(dest).size, pinned };
      }
    } catch {
      // fall through and download again
    }
    fs.rmSync(dest, { force: true });
  }
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const partial = `${dest}.part`;
    try {
      log(`download ${url}${attempt > 1 ? `  (attempt ${attempt})` : ''}`);
      const response = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'bookorbit-portable-build' } });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(partial));
      fs.renameSync(partial, dest);
      const actual = await verifyFile(dest, { sha256, integrity });
      const size = fs.statSync(dest).size;
      log(`         ${path.basename(dest)}: ${formatBytes(size)}, sha256 ${actual}${pinned ? ' (verified)' : ' (NOT PINNED)'}`);
      return { sha256: actual, size, pinned };
    } catch (error) {
      lastError = error;
      fs.rmSync(partial, { force: true });
      // A wrong checksum is not going to fix itself.
      if (/mismatch/i.test(String(error?.message))) {
        fs.rmSync(dest, { force: true });
        throw error;
      }
      log(`         failed: ${error?.message ?? error}`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
    }
  }
  throw new Error(`Could not download ${url}: ${lastError?.message ?? lastError}`);
}

export function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
export function mkdirp(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Yields every entry below `root` as { full, rel, stat } (lstat: links are reported, never followed). */
export function* walk(root, rel = '') {
  const dir = rel ? path.join(root, rel) : root;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    const full = path.join(root, childRel);
    const stat = fs.lstatSync(full);
    yield { full, rel: childRel, stat, name: entry.name };
    if (stat.isDirectory() && !stat.isSymbolicLink()) yield* walk(root, childRel);
  }
}

export function directoryStats(root) {
  let files = 0;
  let bytes = 0;
  let longest = '';
  for (const entry of walk(root)) {
    if (entry.rel.length > longest.length) longest = entry.rel;
    if (entry.stat.isFile()) {
      files++;
      bytes += entry.stat.size;
    }
  }
  return { files, bytes, longestPath: longest };
}

export function copyDir(source, target, filter) {
  fs.cpSync(source, target, { recursive: true, force: true, filter: filter ? (from) => filter(from) : undefined });
}

/** Moves a directory, falling back to copy + delete across volumes. */
export function moveDir(source, target) {
  rmrf(target);
  mkdirp(path.dirname(target));
  try {
    fs.renameSync(source, target);
  } catch {
    copyDir(source, target);
    rmrf(source);
  }
}

/** Extracts a .zip archive; `members` limits the extraction to those paths inside the archive. */
export async function extractZip(archive, dest, { members = [], logName = 'extract' } = {}) {
  mkdirp(dest);
  if (IS_WIN) {
    // bsdtar ships with Windows 10+ and reads zip archives.
    const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    await sh(tar, ['-xf', archive, '-C', dest, ...members], { logName, quiet: true });
  } else {
    await sh('unzip', ['-q', '-o', archive, ...members.map((member) => `${member}/*`), '-d', dest], { logName, quiet: true });
  }
}

export async function extractTarGz(archive, dest, { strip = 0, members = [], logName = 'extract' } = {}) {
  mkdirp(dest);
  const tar = IS_WIN ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  await sh(tar, ['-xzf', archive, '-C', dest, ...(strip ? [`--strip-components=${strip}`] : []), ...members], { logName, quiet: true });
}

/** Finds the first file with the given name below `root` (breadth first), or null. */
export function findFile(root, fileName) {
  const queue = [root];
  const wanted = fileName.toLowerCase();
  while (queue.length > 0) {
    const dir = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase() === wanted) return path.join(dir, entry.name);
    }
    for (const entry of entries) {
      if (entry.isDirectory()) queue.push(path.join(dir, entry.name));
    }
  }
  return null;
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
export function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Text files that Windows users open in Notepad: CRLF line endings and a UTF-8 BOM. */
export function writeWindowsText(file, text) {
  fs.writeFileSync(file, `\uFEFF${text.replace(/\r?\n/g, '\r\n')}`, 'utf8');
}
