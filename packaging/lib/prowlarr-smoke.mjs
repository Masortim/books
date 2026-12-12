// The portable launcher tests public providers from the machine that runs it. A release smoke test
// therefore sees only the subset reachable from that runner; never require every catalog entry.
const NATIVE_SOURCES = [
  ['Knaben', 'torznab'],
  ['Anidex', 'torznab'],
  ['NZBIndex', 'newznab'],
];

const CAPS_PROTOCOLS = ['torznab', 'newznab'];

/**
 * Pick protocols whose live Prowlarr indexer test has not yet passed in this smoke run.
 * Rechecking public providers after each restart/update makes persistence checks depend on
 * unrelated site uptime; those checkpoints verify the manager and stable source IDs instead.
 */
export function protocolsNeedingCapsCheck(sources, verified = new Set()) {
  return CAPS_PROTOCOLS.filter((protocol) => !verified.has(protocol) &&
    [...sources.values()].some((source) => source.adapterType === protocol && source.available && source.enabled));
}

export function validatePersistedBookSources(previous, current) {
  const missing = [...previous.keys()].filter((name) => !current.has(name));
  if (missing.length) throw new Error(`Prowlarr sources disappeared: ${missing.join(', ')}`);
  for (const [name, source] of current) {
    const prior = previous.get(name);
    if (prior && prior.id !== source.id) throw new Error(`${name} was replaced on restart`);
  }
}

export function validateSyncedBookSources(catalog, rows, { requireHealthy = true } = {}) {
  const expected = new Map([
    ...catalog.map(({ name }) => [name, 'torznab']),
    ...NATIVE_SOURCES,
  ]);
  if (!Array.isArray(rows) || rows.length > expected.size) {
    throw new Error(`Prowlarr returned an invalid book-source list (${rows?.length ?? 'not an array'})`);
  }

  if (rows.length === 0) throw new Error('Prowlarr sync returned no reachable book sources');
  const sources = new Map();
  for (const source of rows) {
    const expectedType = expected.get(source.name);
    if (!expectedType) throw new Error(`unexpected book source imported: ${source.name}`);
    if (source.adapterType !== expectedType) {
      const expected = requireHealthy
        ? `${source.name} not imported and enabled as ${expectedType}`
        : `${source.name} has adapter type ${source.adapterType}, expected ${expectedType}`;
      throw new Error(expected);
    }
    if (requireHealthy && (!source.available || !source.enabled)) {
      throw new Error(`${source.name} not imported and enabled as ${expectedType}`);
    }
    if (sources.has(source.name)) throw new Error(`duplicate book source imported: ${source.name}`);
    sources.set(source.name, source);
  }
  return { expectedCount: expected.size, sources };
}
