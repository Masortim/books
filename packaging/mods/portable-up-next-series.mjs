// The dashboard's "Up Next in Series" query still read the retired one-membership metadata
// columns. Use the canonical membership table so finishing a volume can unlock the next one.
// Series with missing volume numbers can still be ordered deterministically by library insertion order.
// v3.13.0 excluded magazine issues with an inner join on book_series keyed by the metadata series;
// that join now resolves through the membership first, so a book whose primary series is a magazine
// still offers its next volume in the book series it belongs to, while magazines stay excluded.
import { editSource, readSource, replaceOnce } from './helpers.mjs';

const MOD_ID = 'portable-up-next-series';
const FILE = 'server/src/modules/dashboard/dashboard.repository.ts';

function patch(source) {
  let out = replaceOnce(source,
    "import { audiobookProgress, bookFiles, bookMetadata, books, bookSeries, readingProgress, userBookStatus } from '../../db/schema';",
    "import { audiobookProgress, bookFiles, bookMetadata, books, bookSeries, bookSeriesMemberships, readingProgress, userBookStatus } from '../../db/schema';",
    { modId: MOD_ID, file: FILE, step: 'import current series memberships' });
  out = replaceOnce(out, '${bookMetadata.seriesId} as series_id,', 'coalesce(${bookSeriesMemberships.seriesId}, ${bookMetadata.seriesId}) as series_id,',
    { modId: MOD_ID, file: FILE, step: 'select series identity', marker: 'coalesce(${bookSeriesMemberships.seriesId}' });
  out = replaceOnce(out, '${bookMetadata.seriesIndex} as series_index,', 'coalesce(${bookSeriesMemberships.seriesIndex}, ${bookMetadata.seriesIndex}) as series_index,',
    { modId: MOD_ID, file: FILE, step: 'select membership index', marker: 'coalesce(${bookSeriesMemberships.seriesIndex}' });
  out = replaceOnce(out, '${seriesUnitRank(bookMetadata.seriesUnit)} as unit_rank,', '${seriesUnitRank(sql`coalesce(${bookSeriesMemberships.seriesUnit}, ${bookMetadata.seriesUnit})`)} as unit_rank,',
    { modId: MOD_ID, file: FILE, step: 'select membership unit' });
  out = replaceOnce(out, '${seriesVolumeSortKey(bookMetadata.seriesVolumeIndex)} as run_key,', '${seriesVolumeSortKey(sql`coalesce(${bookSeriesMemberships.seriesVolumeIndex}, ${bookMetadata.seriesVolumeIndex})`)} as run_key,',
    { modId: MOD_ID, file: FILE, step: 'select membership volume' });
  out = replaceOnce(out,
    '        inner join ${bookMetadata} on ${bookMetadata.bookId} = ${books.id}\n        -- Magazines are read newest first and out of order, so they have no next issue to offer.\n        inner join ${bookSeries} on ${bookSeries.id} = ${bookMetadata.seriesId} and ${bookSeries.kind} = \'books\'\n        left join ${bookFiles} on ${bookFiles.id} = ${books.primaryFileId}',
    '        left join ${bookMetadata} on ${bookMetadata.bookId} = ${books.id}\n        left join ${bookSeriesMemberships} on ${bookSeriesMemberships.bookId} = ${books.id}\n        -- Magazines are read newest first and out of order, so they have no next issue to offer.\n        inner join ${bookSeries} on ${bookSeries.id} = coalesce(${bookSeriesMemberships.seriesId}, ${bookMetadata.seriesId}) and ${bookSeries.kind} = \'books\'\n        left join ${bookFiles} on ${bookFiles.id} = ${books.primaryFileId}',
    { modId: MOD_ID, file: FILE, step: 'join membership table', marker: 'left join ${bookSeriesMemberships}' });
  out = replaceOnce(out,
    '\t          and ${bookMetadata.seriesId} is not null\n          and ${bookMetadata.seriesIndex} is not null',
    '          and coalesce(${bookSeriesMemberships.seriesId}, ${bookMetadata.seriesId}) is not null',
    { modId: MOD_ID, file: FILE, step: 'require series and order' });
  return out;
}

export const portableUpNextSeriesMod = {
  id: MOD_ID,
  description: 'Drive the Up Next in Series dashboard shelf from canonical series memberships and indices.',
  apply(srcDir) { editSource(srcDir, FILE, patch); },
  verify(srcDir) {
    const { text } = readSource(srcDir, FILE);
    if (!text.includes('left join ${bookSeriesMemberships}') || !text.includes('coalesce(${bookSeriesMemberships.seriesId}')) {
      throw new Error(`[mod:${MOD_ID}] Dashboard query does not use current series memberships.`);
    }
  },
};
