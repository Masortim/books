// Only for the launcher-owned Prowlarr. No probing trackers, guessing login details,
// or enabling arbitrary definitions from the user's Definitions/Custom folder.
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

export function bookIndexerMode(value = 'all') {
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
export function prepareBookIndexers(root, mode = 'all', log = () => {}) {
  const runtime = path.join(root, 'runtime', 'prowlarr');
  const data = path.join(root, 'data', 'prowlarr');
  const definitions = path.join(data, 'Definitions');
  const file = path.join(data, 'portable-book-indexers.json');
  const legacy = path.join(data, '.portable-indexer-pending');
  const plan = { file, state: { version: 1, sources: {} }, pending: [] };
  fs.mkdirSync(data, { recursive: true });
  if (fs.existsSync(file)) {
    plan.state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (plan.state?.version !== 1 || !plan.state.sources || typeof plan.state.sources !== 'object' || Array.isArray(plan.state.sources)) {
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
    if (plan.state.sources[id] === 'done' || (mode === 'core' && !CORE.has(id))) continue;
    try {
      if (!/^[a-z0-9-]+$/.test(id) || !/^https:\/\/[\w.-]+\.[a-z]+\/$/.test(baseUrl)) throw new Error('invalid definition');
      const source = path.join(runtime, `${id}.yml`);
      const target = path.join(definitions, `${id}.yml`);
      if (createHash('sha256').update(fs.readFileSync(source)).digest('hex') !== sha256) throw new Error('checksum mismatch');
      // Do not roll back definitions refreshed by Prowlarr itself.
      if (!fs.existsSync(target)) fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      plan.pending.push({ id, name, baseUrl, protocol: 'torrent', implementation: 'Cardigann', configContract: 'CardigannSettings' });
    } catch (error) {
      log(`Prowlarr definition ${id}: ${error.message}`);
    }
  }
  for (const source of NATIVE) {
    if (plan.state.sources[source.id] !== 'done' && (mode === 'all' || CORE.has(source.id))) plan.pending.push(source);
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

async function seedOne(plan, request, profileId, existing, source) {
  const previous = plan.state.sources[source.id];
  let item = existing.find((row) => matches(row, source));
  if (previous === undefined && !item) {
    // A disabled POST doesn't test a public website. Remember the assigned id before
    // enabling so a failed PUT can be retried without duplicating or adopting a user row.
    item = await request('indexer', 'POST', model(source, profileId));
    if (!Number.isSafeInteger(item?.id) || item.id < 1) throw new Error('missing indexer id');
    plan.state.sources[source.id] = pendingFingerprint(item);
    save(plan);
  }
  if (item && !item.enable && plan.state.sources[source.id] === pendingFingerprint(item)) {
    if (item.privacy !== 'public' || item.protocol !== source.protocol || item.implementation !== source.implementation ||
        field(item, 'baseUrl') !== source.baseUrl || (source.implementation === 'Cardigann' && field(item, 'definitionFile') !== source.id)) {
      throw new Error('unexpected provider settings; not enabling');
    }
    await request(`indexer/${item.id}?forceSave=true`, 'PUT', { ...item, enable: true });
  }
  plan.state.sources[source.id] = 'done';
  save(plan);
}

/** One broken definition must not abort the rest or prevent BookOrbit from starting. */
export async function seedBookIndexers(plan, request, profileId, { log = () => {}, cancelled = () => false } = {}) {
  if (!plan?.pending.length) return;
  const until = Date.now() + 30_000;
  for (let attempt = 1; attempt <= 3 && !cancelled(); attempt++) {
    try {
      const existing = await request('indexer');
      if (!Array.isArray(existing)) throw new Error('invalid indexer list');
      for (const source of plan.pending) {
        if (plan.state.sources[source.id] === 'done') continue;
        if (cancelled()) return;
        if (Date.now() >= until) {
          log('Prowlarr book indexer setup timed out; will resume on next launch');
          return;
        }
        try {
          await seedOne(plan, request, profileId, existing, source);
        } catch (error) {
          log(`Prowlarr ${source.id} setup (attempt ${attempt}): ${error.message}`);
        }
      }
      if (plan.pending.every(({ id }) => plan.state.sources[id] === 'done')) return;
    } catch (error) {
      log(`Prowlarr indexer list (attempt ${attempt}): ${error.message}`);
    }
    if (attempt < 3 && !cancelled()) await sleep(750);
  }
}
