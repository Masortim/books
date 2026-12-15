// The recommendation shelf still queried the legacy one-series metadata columns after BookOrbit
// moved series membership to book_series_memberships. Books with modern memberships therefore
// appeared to have no series at all.
import { editSource, readSource, replaceOnce } from './helpers.mjs';

const MOD_ID = 'portable-series-books';
const FILE = 'server/src/modules/recommendation/recommendation.repository.ts';

function patch(source) {
  let out = source;
  out = replaceOnce(out,
    "import { eq, inArray, ne, and, isNotNull, sql, asc, desc } from 'drizzle-orm';",
    "import { eq, inArray, ne, and, isNotNull, isNull, or, sql, asc, desc } from 'drizzle-orm';",
    { modId: MOD_ID, file: FILE, step: 'import series predicates' });
  out = replaceOnce(out,
    "import { authors, bookAuthors, bookFiles, bookGenres, bookMetadata, bookTags, books, genres, libraries, tags } from '../../db/schema';",
    "import { authors, bookAuthors, bookFiles, bookGenres, bookMetadata, bookSeries, bookSeriesMemberships, bookTags, books, genres, libraries, tags } from '../../db/schema';",
    { modId: MOD_ID, file: FILE, step: 'import series tables' });
  out = replaceOnce(out,
`  async getSeriesIdentity(bookId: number): Promise<SeriesIdentity | null> {
    const [row] = await this.db
      .select({ seriesId: bookMetadata.seriesId, seriesName: bookMetadata.seriesName })
      .from(bookMetadata)
      .where(eq(bookMetadata.bookId, bookId))
      .limit(1);

    if (row?.seriesId == null) return null;
    return { id: row.seriesId, name: row.seriesName?.trim() || null };
  }`,
`  async getSeriesIdentity(bookId: number): Promise<SeriesIdentity | null> {
    const [membership] = await this.db
      .select({ id: bookSeries.id, name: bookSeries.name })
      .from(bookSeriesMemberships)
      .innerJoin(bookSeries, eq(bookSeries.id, bookSeriesMemberships.seriesId))
      .where(eq(bookSeriesMemberships.bookId, bookId))
      .orderBy(asc(bookSeriesMemberships.displayOrder))
      .limit(1);

    if (membership) return { id: membership.id, name: membership.name.trim() || null };

    // Keep compatibility with libraries whose series data has not yet been migrated.
    const [legacy] = await this.db
      .select({ seriesId: bookMetadata.seriesId, seriesName: bookMetadata.seriesName })
      .from(bookMetadata)
      .where(eq(bookMetadata.bookId, bookId))
      .limit(1);
    if (legacy?.seriesId == null) return null;
    return { id: legacy.seriesId, name: legacy.seriesName?.trim() || null };
  }`,
    { modId: MOD_ID, file: FILE, step: 'read modern series identity', marker: 'bookSeriesMemberships.displayOrder' });
  out = replaceOnce(out,
`        seriesIndex: bookMetadata.seriesIndex,`,
`        seriesIndex: sql<string>\`coalesce(\${bookSeriesMemberships.seriesIndex}, \${bookMetadata.seriesIndex})\`,`,
    { modId: MOD_ID, file: FILE, step: 'select membership series index', marker: 'coalesce(\${bookSeriesMemberships.seriesIndex}' });
  out = replaceOnce(out,
`      .leftJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .leftJoin(bookFiles, eq(bookFiles.id, books.primaryFileId))
      .where(and(inArray(books.libraryId, libraryIds), eq(bookMetadata.seriesId, seriesId), ...filterClauses))
      .orderBy(
        ...seriesIndexOrderBy(bookMetadata.seriesIndex, bookMetadata.seriesUnit, bookMetadata.seriesVolumeIndex, 'ASC'),`,
`      .leftJoin(bookMetadata, eq(bookMetadata.bookId, books.id))
      .leftJoin(bookSeriesMemberships, and(eq(bookSeriesMemberships.bookId, books.id), eq(bookSeriesMemberships.seriesId, seriesId)))
      .leftJoin(bookFiles, eq(bookFiles.id, books.primaryFileId))
      .where(and(
        inArray(books.libraryId, libraryIds),
        or(
          eq(bookSeriesMemberships.seriesId, seriesId),
          and(isNull(bookSeriesMemberships.seriesId), eq(bookMetadata.seriesId, seriesId)),
        ),
        ...filterClauses,
      ))
      .orderBy(
        ...seriesIndexOrderBy(
          sql\`coalesce(\${bookSeriesMemberships.seriesIndex}, \${bookMetadata.seriesIndex})\`,
          sql\`coalesce(\${bookSeriesMemberships.seriesUnit}, \${bookMetadata.seriesUnit})\`,
          sql\`coalesce(\${bookSeriesMemberships.seriesVolumeIndex}, \${bookMetadata.seriesVolumeIndex})\`,
          'ASC',
        ),`,
    { modId: MOD_ID, file: FILE, step: 'query modern series memberships', marker: 'leftJoin(bookSeriesMemberships' });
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
