#!/usr/bin/env node
// Publishes the archive produced by build.mjs as a GitHub release (uses the gh CLI and GH_TOKEN).
//
//   node packaging/release.mjs             publish
//   node packaging/release.mjs --dry-run   write the release notes and show what would be published
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatBytes, log, readJson, setLogDirectory, sh } from './lib/util.mjs';
import { findStalePortableReleaseTags } from './lib/releases.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.resolve(process.env.BO_WORK ?? path.join(REPO, '.work'));
setLogDirectory(path.join(work, 'logs'));

const state = readJson(path.join(work, 'state.json'));
const { upstream, runtime, smoke, verification } = state;
const pkg = state.package;
if (!pkg?.zip || !fs.existsSync(pkg.zip)) throw new Error('No archive to publish: run the build first.');
if (!smoke?.ok || !verification?.ok) throw new Error('Refusing to publish: the archive has not passed verification and the smoke test.');

const sources = readJson(path.join(REPO, 'packaging', 'sources.json'));
if (!smoke.prowlarr || smoke.prowlarr.version !== sources.prowlarr.version || smoke.prowlarr.dotnet !== sources.dotnet.version) {
  throw new Error('Refusing to publish: Prowlarr and the pinned .NET were not tested together in this archive.');
}

const dryRun = process.argv.includes('--dry-run');
const repository = process.env.GITHUB_REPOSITORY;
const gh = (args, options = {}) => sh('gh', args, { logName: 'release', ...options });

async function deletePreviousPortableReleases(currentTag) {
  const result = await gh(
    ['api', 'repos/{owner}/{repo}/releases', '--paginate', '--jq', '.[].tag_name'],
    { quiet: true },
  );
  const releaseTags = result.output.split(/\r?\n/).map((tag) => tag.trim()).filter(Boolean);
  const staleTags = findStalePortableReleaseTags(currentTag, releaseTags);
  for (const staleTag of staleTags) {
    log(`deleting previous portable release ${staleTag} and its tag`);
    await gh(['release', 'delete', staleTag, '--yes', '--cleanup-tag', ...(repository ? ['--repo', repository] : [])]);
  }
  log(`portable release cleanup: removed ${staleTags.length} previous release(s)`);
}

// The tag doubles as the package revision recorded inside the archive.
let tag = state.revision;
if (!dryRun) {
  const existing = await gh(['release', 'view', tag, ...(repository ? ['--repo', repository] : [])], { allowFail: true, quiet: true });
  if (existing.code === 0) tag = `${tag}.${process.env.GITHUB_RUN_ATTEMPT ?? Date.now()}`;
}

const version = upstream.version;
const upstreamUrl = upstream.repo.replace(/\.git$/, '');
const checks = (smoke.checks ?? []).filter((check) => !check.skipped);
// Could not be carried out on the build machine: listed separately, they say nothing about the archive.
const notRun = (smoke.checks ?? []).filter((check) => check.skipped);
const components = (runtime?.components ?? []).map((component) => `| ${component.name} | ${component.version} |`).join('\n');
const openPlugins = state.app?.openPlugins?.plugins ?? [];
const pluginNames = openPlugins.map((plugin) => plugin.label).filter(Boolean).join(', ');
const pluginComponents = openPlugins.map((plugin) => `| Indexer plugin: ${plugin.label} | ${plugin.version} |`).join('\n');
const modifiedDate = new Date().toISOString().slice(0, 10);
const notes = `**Неофициальная модифицированная** портативная сборка [BookOrbit ${version}](${upstreamUrl}/releases/tag/${upstream.tag}) для Windows 10/11 (x64), дата модификации: ${modifiedDate}.
Работает без установки и без Docker: в архиве уже есть всё необходимое. В сборку включён патч поддержки всех локальных дисков Windows (\`app\\patches\` в архиве): папки и книги можно добавлять в библиотеку с любого диска компьютера, а не только с того диска, где лежит программа.
Авторы BookOrbit эту сборку не выпускали и поддержку по ней не оказывают.
${pluginNames ? `Включены плагины прямой загрузки ${pluginNames} с подписанными обновлениями. Для Z-Library в сборке уже подставлен адрес API (https://z-lib.fm, в подсказке — другие домены сайта); остаётся подключить свой аккаунт в «Источники → Плагины → Z-Library → Настроить» — сессия в архив не входит.` : ''}

**Prowlarr уже настроен.** BookOrbit запускает локальный Prowlarr ${smoke.prowlarr.version} на встроенной .NET ${smoke.prowlarr.dotnet} и подключает публичные книжные индексаторы (${smoke.prowlarr.sourceCount} в проверенной чистой установке), включая Internet Archive, NoNaMe Club, EBookBay и NZBIndex. Для скачивания через Torznab или Newznab настройте соответствующий клиент. Внешний Prowlarr не изменяется.

Поиск отправляет запрос включённым источникам. По умолчанию используются основные источники, которые проверяются из вашей сети; дополнительные трекеры можно включить, задав \`PORTABLE_BOOK_INDEXERS=all\` в \`data\\config.env\`. Режим \`core\` отключает лишние источники встроенного Prowlarr, не трогая внешний Prowlarr, пользовательские источники и вручную изменённые адреса; при возврате к \`all\` ранее отключённые источники нужно включить вручную в Prowlarr. Для длинных названий предусмотрен поиск по информативной части заголовка. Наличие книги и доступность внешних служб не гарантируются.

## Как пользоваться

1. Скачайте \`${pkg.zipName}\` (ниже, в разделе Assets).
2. Распакуйте архив **целиком** в папку на локальном диске, лучше с коротким путём, например \`C:\\BookOrbit\`.
3. Запустите \`Start-BookOrbit.cmd\`. Если Windows предупредит о неизвестном издателе — «Подробнее» → «Выполнить в любом случае».
4. Откроется браузер (\`http://localhost:3000\`). Создайте учётную запись администратора; код установки для поля «Setup token» показан в окне BookOrbit и уже скопирован в буфер обмена.
5. Создайте библиотеку и выберите папку с книгами на любом диске компьютера (в окне выбора папки видны \`Books\` и все локальные диски \`C\`, \`D\`, \`E\`, …).
6. Чтобы остановить, нажмите Ctrl+C в окне BookOrbit, закройте его или запустите \`Stop-BookOrbit.cmd\`.
7. Чтобы обновить уже установленную копию без потери базы, настроек и папок на других дисках, запустите \`Update-BookOrbit.cmd\` (либо \`Start-BookOrbit.cmd --update путь\\к\\архиву.zip\`).

Все данные хранятся в папке \`data\` рядом с программой. Подробности, настройки, резервные копии и ограничения — в файле \`README.txt\` внутри архива.

## Что внутри

| Компонент | Версия |
| --- | --- |
| BookOrbit | ${version} (\`${upstream.commit.slice(0, 12)}\` + патч дисков Windows) |
${components}${components && pluginComponents ? '\n' : ''}${pluginComponents}

## Проверка

Архив собран и проверен автоматически в GitHub Actions на чистой машине с ${smoke.system ?? 'Windows'}.
Автотест распаковывает готовый архив, запускает BookOrbit так же, как это делает пользователь, и проверяет его через веб-интерфейс.
Пройдено **${checks.filter((check) => check.ok).length} из ${checks.length}** проверок:

${checks.map((check) => `- ${check.ok ? '✅' : '❌'} ${check.ru ?? check.name}`).join('\n')}
${notRun.length ? `\nНа сборочной машине не удалось выполнить (к самому архиву это не относится):\n\n${notRun.map((check) => `- ⚪ ${check.ru ?? check.name}`).join('\n')}\n` : ''}
Кроме того, проверено, что каждая DLL, нужная ${verification.peFiles} программным файлам архива, либо лежит в самом архиве, либо входит в состав Windows — то есть сборка не зависит от установленных на компьютере Visual C++ и других библиотек.

\`\`\`
SHA-256  ${pkg.sha256}
Файл     ${pkg.zipName} (${formatBytes(pkg.size)})
\`\`\`

## Ограничения

- Преобразование книг в KEPUB для читалок Kobo недоступно (BookOrbit запускает kepubify только в Linux и macOS).
- Не включены: поставщик метаданных Kobo на Python и отдельная служба озвучивания (read-aloud worker).
- BookOrbit официально не тестируется в Windows; отдельные функции могут вести себя иначе, чем в Docker.

Лицензии и исходный код: BookOrbit — AGPL-3.0 с дополнительными условиями (\`LICENSE\`, \`NOTICE\`, \`ADDITIONAL_TERMS.md\` и патч в \`app\\patches\` внутри архива); остальные компоненты — \`THIRD-PARTY-NOTICES.txt\`.
`;

const notesFile = path.join(work, 'release-notes.md');
fs.writeFileSync(notesFile, notes);
const title = `BookOrbit ${version} — портативная сборка для Windows (${tag})`;
if (dryRun) {
  for (const file of [pkg.zip, pkg.checksumFile]) if (!fs.existsSync(file)) throw new Error(`Missing release file: ${file}`);
  log(`dry run: would publish ${tag} "${title}" with ${pkg.zipName} (${formatBytes(pkg.size)}); notes written to ${notesFile}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Release preview (nothing was published)\n\n**${title}**\n\n${notes}\n`);
  }
  process.exit(0);
}
const args = ['release', 'create', tag, pkg.zip, pkg.checksumFile, '--title', title, '--notes-file', notesFile];
// A draft is visible to the repository's maintainers only and creates no tag: used to rehearse publishing.
const draft = process.env.BO_RELEASE_DRAFT === '1';
if (draft) args.push('--draft');
else args.push('--latest');
if (process.env.GITHUB_SHA) args.push('--target', process.env.GITHUB_SHA);
if (repository) args.push('--repo', repository);
await gh(args);
log(`${draft ? 'drafted' : 'released'} ${tag}: ${pkg.zipName} (${formatBytes(pkg.size)})`);
if (!draft) await deletePreviousPortableReleases(tag);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Release\n\nPublished \`${tag}\` with \`${pkg.zipName}\`.\n`);
}
process.exit(0);
