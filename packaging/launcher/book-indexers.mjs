// Only for the launcher-owned Prowlarr. Use its native per-indexer test before enabling
// bundled defaults; never guess mirrors or enable arbitrary user Definitions/Custom files.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Native providers of the pinned Prowlarr release, not Cardigann file names.
// NZBIndex accepts anonymous keyword searches. Its optional key belongs in Prowlarr.
const NATIVE = [
  { id: 'nzbindex', name: 'NZBIndex', implementation: 'NzbIndex', configContract: 'NzbIndexSettings', protocol: 'usenet', baseUrl: 'https://nzbindex.com/' },
  { id: 'knaben', name: 'Knaben', implementation: 'Knaben', configContract: 'NoAuthTorrentBaseSettings', protocol: 'torrent', baseUrl: 'https://knaben.org/' },
  { id: 'anidex', name: 'Anidex', implementation: 'Anidex', configContract: 'AnidexSettings', protocol: 'torrent', baseUrl: 'https://anidex.info/' },
];
const CORE = new Set(['internetarchive', 'ebookbay', 'bigfangroup', 'noname-club', 'megapeer', 'torrentby', 'nzbindex', 'knaben']);
// Do not stampede public trackers during first-run setup: several providers apply
// per-IP limits, so a small queue improves the chance that the entire catalog passes.
const MAX_PARALLEL_HEALTH_CHECKS = 3;
// Domains are probed with a short timeout and high concurrency before the slower, budgeted
// Prowlarr indexer test, so dead or closed mirrors are excluded from search without starving
// the sources that actually answer.
const MAX_PARALLEL_DOMAIN_PROBES = 16;
const DOMAIN_PROBE_BUDGET_MS = 22_000;

export function bookIndexerMode(value = 'core') {
  const mode = String(value).trim().toLowerCase();
  return mode === 'all' || mode === 'core' ? mode : 'off';
}

function save({ file, state }) {
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state));
  fs.renameSync(temp, file);
}

/** Prepare before starting Prowlarr, including on an upgrade from the one-source build.
 * A completed slug stays completed even if the user later removes the indexer. */
export function prepareBookIndexers(root, mode = 'core', log = () => {}) {
  const runtime = path.join(root, 'runtime', 'prowlarr');
  const data = path.join(root, 'data', 'prowlarr');
  const definitions = path.join(data, 'Definitions');
  const file = path.join(data, 'portable-book-indexers.json');
  const legacy = path.join(data, '.portable-indexer-pending');
  const plan = { file, state: { version: 1, sources: {}, unavailable: {} }, pending: [], sources: [], excluded: [] };
  plan.state.unavailable ??= {};
  fs.mkdirSync(data, { recursive: true });
  if (fs.existsSync(file)) {
    plan.state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (plan.state?.version !== 1 || !plan.state.sources || typeof plan.state.sources !== 'object' || Array.isArray(plan.state.sources)) {
      throw new Error('Invalid portable-book-indexers.json');
    }
    plan.state.unavailable ??= {};
    if (typeof plan.state.unavailable !== 'object' || Array.isArray(plan.state.unavailable)) {
      throw new Error('Invalid portable-book-indexers.json');
    }
  } else {
    if (fs.existsSync(path.join(data, 'prowlarr.db')) && !fs.existsSync(legacy)) {
      // The old launcher already offered Internet Archive, even if it is now absent.
      plan.state.sources.internetarchive = 'done';
    }
    // Record a new installation even with setup turned off: on a later opt-in its
    // database must not be mistaken for an old install that removed Internet Archive.
    save(plan);
  }
  if (mode !== 'all' && mode !== 'core') return null;
  fs.mkdirSync(definitions, { recursive: true });
  const catalog = JSON.parse(fs.readFileSync(path.join(runtime, 'book-indexers.json'), 'utf8'));
  for (const { id, name, baseUrl, sha256 } of catalog) {
    const source = { id, name, baseUrl, protocol: 'torrent', implementation: 'Cardigann', configContract: 'CardigannSettings' };
    if (mode === 'core' && !CORE.has(id)) {
      if (plan.state.sources[id] === 'done') plan.excluded.push(source);
      continue;
    }
    plan.sources.push(source);
    if (plan.state.sources[id] === 'done' || plan.state.sources[id] === 'external') continue;
    try {
      if (!/^[a-z0-9-]+$/.test(id) || !/^https:\/\/[\w.-]+\.[a-z]+\/$/.test(baseUrl)) throw new Error('invalid definition');
      const sourceFile = path.join(runtime, `${id}.yml`);
      const target = path.join(definitions, `${id}.yml`);
      if (createHash('sha256').update(fs.readFileSync(sourceFile)).digest('hex') !== sha256) throw new Error('checksum mismatch');
      // Do not roll back definitions refreshed by Prowlarr itself.
      if (!fs.existsSync(target)) fs.copyFileSync(sourceFile, target, fs.constants.COPYFILE_EXCL);
      plan.pending.push(source);
    } catch (error) {
      log(`Prowlarr definition ${id}: ${error.message}`);
    }
  }
  for (const source of NATIVE) {
    if (mode === 'core' && !CORE.has(source.id)) {
      if (plan.state.sources[source.id] === 'done') plan.excluded.push(source);
      continue;
    }
    plan.sources.push(source);
    if (plan.state.sources[source.id] !== 'done' && plan.state.sources[source.id] !== 'external') plan.pending.push(source);
  }
  plan.pending.sort((a, b) => Number(CORE.has(b.id)) - Number(CORE.has(a.id)));
  fs.rmSync(legacy, { force: true });
  return plan;
}

function model({ id, name, baseUrl, implementation, configContract, protocol }, appProfileId) {
  const fields = [{ name: 'baseUrl', value: baseUrl }];
  if (implementation === 'Cardigann') fields.push({ name: 'definitionFile', value: id });
  return {
    name, implementation, configContract, appProfileId, fields, priority: CORE.has(id) ? 15 : 35,
    enable: false, protocol, privacy: 'public', redirect: protocol === 'usenet',
  };
}

function field(row, name) {
  return row.fields?.find((item) => item.name === name)?.value;
}

function matches(row, source) {
  if (row.name?.toLowerCase() === source.name.toLowerCase() || field(row, 'baseUrl') === source.baseUrl) return true;
  if (source.implementation !== 'Cardigann') return row.implementation === source.implementation;
  return row.definitionName === source.id || field(row, 'definitionFile') === source.id;
}

// Prowlarr can update definitions on startup. In particular, never enable an
// indexer whose privacy changed, or a row edited while setup was interrupted.
function pendingFingerprint(row) {
  const fields = row.fields?.map(({ name, value }) => [name, value]);
  return createHash('sha256').update(JSON.stringify([
    row.id, row.name, row.implementation, row.configContract, row.appProfileId, row.downloadClientId, row.priority, row.redirect, row.tags, fields,
  ])).digest('hex');
}

function temporaryHealthFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /\bHTTP (?:429|5\d\d)\b|fetch failed|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|timeout|timed? out|socket hang up|temporary failure/i.test(message);
}

async function testWithTransientRetry(request, item) {
  for (let attempt = 1; ; attempt++) {
    try {
      await request('indexer/test', 'POST', item);
      return;
    } catch (error) {
      if (attempt >= 3 || !temporaryHealthFailure(error)) throw error;
      // Honor transient upstream/network failures without keeping every other
      // source in a concurrent first-run burst waiting on an immediate retry.
      await sleep(250 * attempt);
    }
  }
}

function exactDefinition(row, source) {
  if (row.name?.toLowerCase() !== source.name.toLowerCase() || row.implementation !== source.implementation ||
      row.protocol !== source.protocol || row.privacy !== 'public') return false;
  if (source.implementation === 'Cardigann') {
    return row.definitionName === source.id || field(row, 'definitionFile') === source.id;
  }
  return true;
}

function unchangedManagedDefinition(row, source) {
  return exactDefinition(row, source) && field(row, 'baseUrl') === source.baseUrl;
}

/** Check only our pinned default entries; custom/user indexers and intentionally disabled rows stay untouched. */
async function checkExistingSources(plan, request, existing, { log, cancelled, until, probe } = {}) {
  const queue = plan.sources.filter((source) => plan.state.sources[source.id] === 'done');
  const worker = async () => {
    for (let source = queue.shift(); source !== undefined; source = queue.shift()) {
      if (cancelled() || Date.now() >= until) return;
      const item = existing.find((row) => exactDefinition(row, source));
      if (!item) {
        delete plan.state.unavailable[source.id];
        continue;
      }
      const wasQuarantined = plan.state.unavailable[source.id] === item.id;
      if (!item.enable && !wasQuarantined) continue;
      // Fast path: a definitively dead domain is quarantined without the slower Prowlarr
      // test, so an already-enabled but now-closed mirror stops being searched immediately.
      if (typeof probe === 'function' && item.enable && !wasQuarantined) {
        try {
          const result = await probe(source);
          if (result && result.ok === false && result.definitive) {
            try {
              await request(`indexer/${item.id}?forceSave=true`, 'PUT', { ...item, enable: false });
              item.enable = false;
              plan.state.unavailable[source.id] = item.id;
              save(plan);
              log(`Prowlarr ${source.id} domain is unreachable (${result.reason ?? 'no response'}); it was disabled`);
            } catch (disableError) {
              log(`Prowlarr ${source.id} domain unreachable; could not disable it (${disableError.message})`);
            }
            continue;
          }
        } catch {
          // Probe error: fall through to the authoritative Prowlarr test below.
        }
      }
      try {
        await testWithTransientRetry(request, item);
        if (wasQuarantined) {
          delete plan.state.unavailable[source.id];
          save(plan);
          log(`Prowlarr ${source.id} is reachable again; it remains disabled until you enable it`);
        }
      } catch (error) {
        if (temporaryHealthFailure(error)) {
          log(`Prowlarr ${source.id} health check was inconclusive; keeping it enabled (${error.message})`);
          continue;
        }
        if (item.enable) {
          try {
            await request(`indexer/${item.id}?forceSave=true`, 'PUT', { ...item, enable: false });
            item.enable = false;
            plan.state.unavailable[source.id] = item.id;
            save(plan);
            log(`Prowlarr ${source.id} failed its live availability check and was disabled (${error.message})`);
          } catch (disableError) {
            log(`Prowlarr ${source.id} failed its live availability check; could not disable it (${disableError.message})`);
          }
        } else {
          log(`Prowlarr ${source.id} is still unavailable (${error.message})`);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_HEALTH_CHECKS, queue.length) }, worker));
}

async function seedOne(plan, request, profileId, existing, source, unavailableThisRun) {
  const previous = plan.state.sources[source.id];
  let item = existing.find((row) => matches(row, source));
  let tested = false;
  if (previous === undefined && item) {
    // A matching row that predates our setup is user-owned; leave it untouched and do not claim it.
    plan.state.sources[source.id] = 'external';
    save(plan);
    return;
  }
  if (previous === undefined && !item) {
    const candidate = model(source, profileId);
    try {
      await testWithTransientRetry(request, candidate);
      tested = true;
    } catch (error) {
      unavailableThisRun.add(source.id);
      throw new Error(`live availability check failed: ${error.message}`);
    }
    // A disabled POST does not test a public website. Only create it after its endpoint has passed
    // Prowlarr's real indexer test, and remember the assigned id before enabling for safe retries.
    item = await request('indexer', 'POST', candidate);
    if (!Number.isSafeInteger(item?.id) || item.id < 1) throw new Error('missing indexer id');
    plan.state.sources[source.id] = pendingFingerprint(item);
    save(plan);
  }
  if (item && !item.enable && plan.state.sources[source.id] === pendingFingerprint(item)) {
    if (item.privacy !== 'public' || item.protocol !== source.protocol || item.implementation !== source.implementation ||
        field(item, 'baseUrl') !== source.baseUrl || (source.implementation === 'Cardigann' && field(item, 'definitionFile') !== source.id)) {
      throw new Error('unexpected provider settings; not enabling');
    }
    if (!tested) {
      try {
        await testWithTransientRetry(request, item);
      } catch (error) {
        unavailableThisRun.add(source.id);
        plan.state.unavailable[source.id] = item.id;
        save(plan);
        throw new Error(`live availability check failed: ${error.message}`);
      }
    }
    await request(`indexer/${item.id}?forceSave=true`, 'PUT', { ...item, enable: true });
  }
  delete plan.state.unavailable[source.id];
  plan.state.sources[source.id] = 'done';
  save(plan);
}

/** When core is selected, turn off only catalog rows this launcher created; leave custom sources alone. */
async function disableExcludedSources(plan, request, existing, log) {
  for (const source of plan.excluded ?? []) {
    const item = existing.find((row) => unchangedManagedDefinition(row, source));
    if (!item?.enable) continue;
    try {
      await request(`indexer/${item.id}?forceSave=true`, 'PUT', { ...item, enable: false });
      item.enable = false;
      log(`Prowlarr ${source.id} is outside the selected core set and was disabled`);
    } catch (error) {
      log(`Prowlarr ${source.id} is outside the core set; could not disable it (${error.message})`);
    }
  }
}

/** One broken definition must not abort the rest or prevent BookOrbit from starting. */
async function prefilterPendingByDomain(plan, probe, { log, cancelled, until, unavailableThisRun }) {
  const queue = plan.pending.filter(({ id }) =>
    plan.state.sources[id] !== 'done' && plan.state.sources[id] !== 'external' && !unavailableThisRun.has(id));
  if (!queue.length) return;
  let changed = false;
  const worker = async () => {
    for (let source = queue.shift(); source !== undefined; source = queue.shift()) {
      if (cancelled() || Date.now() >= until) return;
      try {
        const result = await probe(source);
        // Only skip domains we can prove are gone (no DNS record, nothing listening).
        // Ambiguous probes are left for the authoritative Prowlarr indexer test.
        if (result && result.ok === false && result.definitive) {
          unavailableThisRun.add(source.id);
          plan.state.unavailable[source.id] = true;
          changed = true;
          log(`Prowlarr ${source.id} domain is unreachable (${result.reason ?? 'no response'}); skipping and will retry next launch`);
        }
      } catch (error) {
        log(`Prowlarr ${source.id} domain probe error: ${error?.message ?? error}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_DOMAIN_PROBES, queue.length) }, worker));
  if (changed) save(plan);
}

/** One broken definition must not abort the rest or prevent BookOrbit from starting. */
export async function seedBookIndexers(plan, request, profileId, { log = () => {}, cancelled = () => false, probe } = {}) {
  if (!plan?.sources.length && !plan?.pending.length && !plan?.excluded?.length) return;
  const until = Date.now() + 30_000;
  const unavailableThisRun = new Set();
  // Cheap reachability gate: drop definitively-dead domains from the pending set before the
  // budgeted Prowlarr test, so a pile of closed mirrors neither blocks startup nor reaches a search.
  if (typeof probe === 'function') {
    await prefilterPendingByDomain(plan, probe, { log, cancelled, until: Date.now() + DOMAIN_PROBE_BUDGET_MS, unavailableThisRun });
  }
  for (let attempt = 1; attempt <= 3 && !cancelled(); attempt++) {
    try {
      const existing = await request('indexer');
      if (!Array.isArray(existing)) throw new Error('invalid indexer list');
      if (attempt === 1 && plan.excluded?.length) await disableExcludedSources(plan, request, existing, log);
      if (attempt === 1 && plan.sources.length) await checkExistingSources(plan, request, existing, { log, cancelled, until, probe });
      const queue = plan.pending.filter(({ id }) =>
        plan.state.sources[id] !== 'done' && plan.state.sources[id] !== 'external' && !unavailableThisRun.has(id));
      const worker = async () => {
        for (let source = queue.shift(); source !== undefined; source = queue.shift()) {
          if (cancelled()) return;
          if (Date.now() >= until) {
            log('Prowlarr book indexer setup timed out; will resume on next launch');
            return;
          }
          try {
            await seedOne(plan, request, profileId, existing, source, unavailableThisRun);
          } catch (error) {
            log(`Prowlarr ${source.id} setup (attempt ${attempt}): ${error.message}`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_HEALTH_CHECKS, queue.length) }, worker));
      if (plan.pending.every(({ id }) => plan.state.sources[id] === 'done' || plan.state.sources[id] === 'external')) return;
    } catch (error) {
      log(`Prowlarr indexer list (attempt ${attempt}): ${error.message}`);
    }
    if (attempt < 3 && !cancelled()) await sleep(750);
  }
}
