// The recommendation shelf still queried the legacy one-series metadata columns after BookOrbit
// moved series membership to book_series_memberships. Books with modern memberships therefore
// appeared to have no series at all, and books whose primary series is another one were missing
// from every other series they belong to. v3.13.0 keeps book_metadata in sync with the primary
// membership and added magazine issues (kind, orderDate) to the series identity, so the shelf now
// joins the membership table for every member and falls back to the synced metadata columns only
// where a library has not been migrated yet.
import { editSource, readSource, replaceOnce } from './helpers.mjs';

const MOD_ID = 'portable-series-books';
const FILE = 'server/src/modules/recommendation/recommendation.repository.ts';

function patch(source) {
  let out = source;
  // v3.13.0 already imports the predicates this mod needs; older import lines gained them instead.
  if (!/import \{[^}]*\bisNull\b[^}]*\} from 'drizzle-orm';/.test(out) || !/import \{[^}]*\bor\b[^}]*\} from 'drizzle-orm';/.test(out)) {
    throw new Error(`[mod:${MOD_ID}] ${FILE} (import series predicates): drizzle-orm import no longer provides isNull and or.`);
  }
  out = replaceOnce(out,
    "import { authors, bookAuthors, bookFiles, bookGenres, bookMetadata, books, bookSeries, bookTags, genres, libraries, tags } from '../../db/schema';",
    "import { authors, bookAuthors, bookFiles, bookGenres, bookMetadata, books, bookSeries, bookSeriesMemberships, bookTags, genres, libraries, tags } from '../../db/schema';",
    { modId: MOD_ID, file: FILE, step: 'import series tables' });
  out = replaceOnce(out,
`  async getSeriesIdentity(bookId: number): Promise<SeriesIdentity | null> {
    const [row] = await this.db
      .select({
        seriesId: bookMetadata.seriesId,
        seriesName: bookMetadata.seriesName,
        kind: bookSeries.kind,
        orderDate: bookMetadata.seriesOrderDate,
      })
      .from(bookMetadata)
      .leftJoin(bookSeries, eq(bookSeries.id, bookMetadata.seriesId))
      .where(eq(bookMetadata.bookId, bookId))
      .limit(1);

    if (row?.seriesId == null) return null;
    return { id: row.seriesId, name: row.seriesName?.trim() || null, kind: row.kind ?? 'books', orderDate: row.orderDate };
  }`,
`  async getSeriesIdentity(bookId: number): Promise<SeriesIdentity | null> {
    const [membership] = await this.db
      .select({
        id: bookSeries.id,
        name: bookSeries.name,
        kind: bookSeries.kind,
        orderDate: bookMetadata.seriesOrderDate,
      })
      .from(bookSeriesMemberships)
      .innerJoin(bookSeries, eq(bookSeries.id, bookSeriesMemberships.seriesId))
      .leftJoin(bookMetadata, eq(bookMetadata.bookId, bookSeriesMemberships.bookId))
      .where(eq(bookSeriesMemberships.bookId, bookId))
      .orderBy(asc(bookSeriesMemberships.displayOrder))
      .limit(1);

    if (membership) return { id: membership.id, name: membership.name.trim() || null, kind: membership.kind, orderDate: membership.orderDate };

    // Keep compatibility with libraries whose series data has not yet been migrated.
    const [row] = await this.db
      .select({
        seriesId: bookMetadata.seriesId,
        seriesName: bookMetadata.seriesName,
        kind: bookSeries.kind,
        orderDate: bookMetadata.seriesOrderDate,
      })
      .from(bookMetadata)
      .leftJoin(bookSeries, eq(bookSeries.id, bookMetadata.seriesId))
      .where(eq(bookMetadata.bookId, bookId))
      .limit(1);

    if (row?.seriesId == null) return null;
    return { id: row.seriesId, name: row.seriesName?.trim() || null, kind: row.kind ?? 'books', orderDate: row.orderDate };
  }`,
    { modId: MOD_ID, file: FILE, step: 'read modern series identity', marker: 'bookSeriesMemberships.displayOrder' });
  out = replaceOnce(out,
`        seriesIndex: bookMetadata.seriesIndex,`,
`        seriesIndex: sql<string>\`coalesce(\${bookSeriesMemberships.seriesIndex}, \${bookMetadata.seriesIndex})\`,`,
    { modId: MOD_ID, file: FILE, step: 'select membership series index', marker: 'coalesce(\${bookSeriesMemberships.seriesIndex}' });
  out = replaceOnce(out,
`    const members = and(inArray(books.libraryId, libraryIds), eq(bookMetadata.seriesId, seriesId), ...filterClauses)!;`,
`    const legacyMembers = and(inArray(books.libraryId, libraryIds), eq(bookMetadata.seriesId, seriesId), ...filterClauses)!;
    // Every series member counts, including books whose primary series is another one.
    const members = and(
      inArray(books.libraryId, libraryIds),
      or(
        eq(bookSeriesMemberships.seriesId, seriesId),
        and(isNull(bookSeriesMemberships.seriesId), eq(bookMetadata.seriesId, seriesId)),
      ),
      ...filterClauses,
    )!;`,
    { modId: MOD_ID, file: FILE, step: 'match modern series memberships', marker: 'const legacyMembers = and(' });
  out = replaceOnce(out,
`      .where(magazine ? inArray(books.id, this.issuesAround(members, magazine, limit / 2)) : members)`,
`      .leftJoin(bookSeriesMemberships, and(eq(bookSeriesMemberships.bookId, books.id), eq(bookSeriesMemberships.seriesId, seriesId)))
      // The magazine window keeps the synced metadata membership, which is the primary one there.
      .where(magazine ? inArray(books.id, this.issuesAround(legacyMembers, magazine, limit / 2)) : members)`,
    { modId: MOD_ID, file: FILE, step: 'join membership table', marker: 'leftJoin(bookSeriesMemberships' });
  out = replaceOnce(out,
`      .orderBy(...seriesIndexOrderBy(bookMetadata, 'ASC'), ...(magazine ? [] : [asc(bookMetadata.title)]), asc(books.id))`,
`      .orderBy(
        ...seriesIndexOrderBy(
          {
            seriesIndex: sql\`coalesce(\${bookSeriesMemberships.seriesIndex}, \${bookMetadata.seriesIndex})\`,
            seriesUnit: sql\`coalesce(\${bookSeriesMemberships.seriesUnit}, \${bookMetadata.seriesUnit})\`,
            seriesVolumeIndex: sql\`coalesce(\${bookSeriesMemberships.seriesVolumeIndex}, \${bookMetadata.seriesVolumeIndex})\`,
            seriesOrderDate: sql\`coalesce(\${bookSeriesMemberships.seriesOrderDate}, \${bookMetadata.seriesOrderDate})\`,
          },
          'ASC',
        ),
        ...(magazine ? [] : [asc(bookMetadata.title)]),
        asc(books.id),
      )`,
    { modId: MOD_ID, file: FILE, step: 'order by membership series index', marker: 'coalesce(\${bookSeriesMemberships.seriesIndex}, \${bookMetadata.seriesIndex})`,' });
  return out;
}

export const portableSeriesBooksMod = {
  id: MOD_ID,
  description: 'Read series recommendations from current book-series memberships, retaining legacy metadata fallback.',
  apply(srcDir) {
    editSource(srcDir, FILE, patch);
  },
  verify(srcDir) {
    const { text } = readSource(srcDir, FILE);
    if (!text.includes('bookSeriesMemberships.displayOrder') || !text.includes('leftJoin(bookSeriesMemberships')) {
      throw new Error(`[mod:${MOD_ID}] Modern series membership support was not applied.`);
    }
  },
};
