const PORTABLE_BUILD_TAG = /^v\d+\.\d+\.\d+-portable\.\d+(?:\.\d+)?$/;

/** Return old managed portable-release tags, preserving the current published build. */
export function findStalePortableReleaseTags(currentTag, releases) {
  if (typeof currentTag !== 'string' || !PORTABLE_BUILD_TAG.test(currentTag)) return [];
  if (!Array.isArray(releases)) return [];

  const seen = new Set();
  const stale = [];
  for (const release of releases) {
    const tag = typeof release === 'string' ? release : release?.tagName ?? release?.tag_name;
    if (
      typeof tag === 'string' &&
      tag !== currentTag &&
      PORTABLE_BUILD_TAG.test(tag) &&
      !seen.has(tag)
    ) {
      seen.add(tag);
      stale.push(tag);
    }
  }
  return stale;
}
