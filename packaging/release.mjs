#!/usr/bin/env node
// Publishes the archive produced by build.mjs as a GitHub release (uses the gh CLI and GH_TOKEN).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatBytes, log, readJson, setLogDirectory, sh } from './lib/util.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.resolve(process.env.BO_WORK ?? path.join(REPO, '.work'));
setLogDirectory(path.join(work, 'logs'));

const state = readJson(path.join(work, 'state.json'));
const { upstream, runtime, smoke, verification } = state;
const pkg = state.package;
if (!pkg?.zip || !fs.existsSync(pkg.zip)) throw new Error('No archive to publish: run the build first.');
if (!smoke?.ok || !verification?.ok) throw new Error('Refusing to publish: the archive has not passed verification and the smoke test.');

const repository = process.env.GITHUB_REPOSITORY;
const gh = (args, options = {}) => sh('gh', args, { logName: 'release', ...options });

// The tag doubles as the package revision recorded inside the archive.
let tag = state.revision;
const existing = await gh(['release', 'view', tag, ...(repository ? ['--repo', repository] : [])], { allowFail: true, quiet: true });
if (existing.code === 0) tag = `${tag}.${process.env.GITHUB_RUN_ATTEMPT ?? Date.now()}`;

const version = upstream.version;
const upstreamUrl = upstream.repo.replace(/\.git$/, '');
const checks = smoke.checks ?? [];
const components = (runtime?.components ?? []).map((component) => `| ${component.name} | ${component.version} |`).join('\n');
const notes = `**Неофициальная** портативная сборка [BookOrbit ${version}](${upstreamUrl}/releases/tag/${upstream.tag}) для Windows 10/11 (x64).
Работает без установки и без Docker: в архиве уже есть всё необходимое. Исходный код BookOrbit не изменён.
Авторы BookOrbit эту сборку не выпускали и поддержку по ней не оказывают.

## Как пользоваться

1. Скачайте \`${pkg.zipName}\` (ниже, в разделе Assets).
2. Распакуйте архив **целиком** в папку на локальном диске, лучше с коротким путём, например \`C:\\BookOrbit\`.
3. Запустите \`Start-BookOrbit.cmd\`. Если Windows предупредит о неизвестном издателе — «Подробнее» → «Выполнить в любом случае».
4. Откроется браузер (\`http://localhost:3000\`). Создайте учётную запись администратора; код установки для поля «Setup token» показан в окне BookOrbit и уже скопирован в буфер обмена.
5. Чтобы остановить, нажмите Ctrl+C в окне BookOrbit, закройте его или запустите \`Stop-BookOrbit.cmd\`.

Все данные хранятся в папке \`data\` рядом с программой. Подробности, настройки, резервные копии и ограничения — в файле \`README.txt\` внутри архива.

## Что внутри

| Компонент | Версия |
| --- | --- |
| BookOrbit | ${version} (\`${upstream.commit.slice(0, 12)}\`) |
${components}

## Проверка

Архив собран и проверен автоматически на Windows (${smoke.environment ?? 'GitHub Actions'}).
Автотест распаковывает архив, запускает BookOrbit и проверяет его через веб-интерфейс: **${checks.filter((check) => check.ok).length} из ${checks.length}** проверок пройдено.

<details><summary>Список проверок</summary>

${checks.map((check) => `- ${check.ok ? '✅' : '❌'} ${check.name}`).join('\n')}

</details>

Кроме того, проверено, что каждая DLL, нужная ${verification.peFiles} программным файлам архива, либо лежит в самом архиве, либо входит в состав Windows — то есть сборка не зависит от установленных на компьютере Visual C++ и других библиотек.

\`\`\`
SHA-256  ${pkg.sha256}
Файл     ${pkg.zipName} (${formatBytes(pkg.size)})
\`\`\`

## Ограничения

- Преобразование книг в KEPUB для читалок Kobo недоступно (BookOrbit запускает kepubify только в Linux и macOS).
- Не включены: поставщик метаданных Kobo на Python и отдельная служба озвучивания (read-aloud worker).
- BookOrbit официально не тестируется в Windows; отдельные функции могут вести себя иначе, чем в Docker.

Лицензии: BookOrbit — AGPL-3.0 с дополнительными условиями (\`LICENSE\`, \`NOTICE\`, \`ADDITIONAL_TERMS.md\` в архиве); остальные компоненты — \`THIRD-PARTY-NOTICES.txt\`.
`;

const notesFile = path.join(work, 'release-notes.md');
fs.writeFileSync(notesFile, notes);
const args = ['release', 'create', tag, pkg.zip, pkg.checksumFile, '--title', `BookOrbit ${version} — портативная сборка для Windows (${tag})`, '--notes-file', notesFile];
// A draft is visible to the repository's maintainers only and creates no tag: used to rehearse publishing.
const draft = process.env.BO_RELEASE_DRAFT === '1';
if (draft) args.push('--draft');
if (process.env.GITHUB_SHA) args.push('--target', process.env.GITHUB_SHA);
if (repository) args.push('--repo', repository);
await gh(args);
log(`${draft ? 'drafted' : 'released'} ${tag}: ${pkg.zipName} (${formatBytes(pkg.size)})`);
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Release\n\nPublished \`${tag}\` with \`${pkg.zipName}\`.\n`);
}
process.exit(0);
