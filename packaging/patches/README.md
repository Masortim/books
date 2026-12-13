# Модификации портативной сборки и обновление без коллизий

## Почему статические `.patch`-файлы заменили на `packaging/mods/`

В BookOrbit выходят частые обновления. Обычный текстовый дифф (`git apply` с привязкой к номерам строк и соседним импортам) ломается при первом же добавлении несвязанного импорта в апстриме (например, уже при переходе с `v3.7.0` на `v3.8.0` в `server/src/modules/library/library.service.ts`).

Чтобы доработки портативной сборки **не конфликтовали с новыми версиями BookOrbit и оставались рабочими после обновления**, применена модульная схема в [`packaging/mods/`](../mods/):

1. **Собственный код и тесты — в отдельных файлах**, которых нет в апстриме:
   - `server/src/modules/path/portable-windows-drives.ts` (+ `portable-windows-drives.test.ts`) — проверка связей дисков Windows (`data\drives`), листинг/поиск/создание папок через связи верхнего уровня, сохранение канонических реальных путей (`fs.realpath`) и проверка пересечений Windows-путей;
   - `client/src/features/library/portable-windows-paths.ts` (+ `portable-windows-paths.spec.ts`) — правила разбора и сравнения путей с буквами дисков Windows (`C:/`, `E:\Книги`) для веб-интерфейса;
   - `server/src/modules/book-request/indexers/portable-prowlarr.service.ts` — подключение менеджера Prowlarr и синхронизация его источников через штатные сервисы BookOrbit;
   - `server/src/modules/book-request/indexers/portable-book-sources.service.ts` и `portable-book-title.ts` (+ тесты) — однократная настройка плагинов прямых каталогов, автоматический поиск в Library Genesis при блокировке Anna’s Archive и переключение проверенных зеркал LibGen после ошибок;
   - `server/src/modules/authors/metadata/providers/goodreads/goodreads.provider.ts` (+ тест) — повтор Goodreads-запроса через apex-домен после сетевого сбоя `www`, fallback к поиску авторов и возврат пустого результата вместо срыва всего обогащения, когда оба запроса недоступны; `packages/types/src/metadata-preferences.ts`, настройки сервера и панель провайдеров также добавляют необязательный HTTP(S)-прокси только для Goodreads;
   - `client/src/features/settings/` (+ `portable-source-status.spec.ts`) — локализованные подсказки Anna’s Archive, LibGen и Z-Library и различение теста подключения от реального поиска;
   - `server/src/modules/app-info/portable-release-version.ts` и `client/src/components/sidebar/portable-version-ui.ts` — проверка новых выпусков именно портативной сборки (со всеми доработками).
2. **Точечные привязки по сигнатурам функций/методов (`packaging/mods/helpers.mjs`)**, не зависящие от номеров строк и чужих импортов в начале файла, с обязательной проверкой контрактов (`verify`) после применения.
3. **Поддержка дополнительных `.patch`-файлов**: если в `packaging/patches/` и `sources.json` добавлен обычный `.patch`, `packaging/lib/app.mjs` применяет его с автоматическим откатом на `git apply --3way` и `-C1`.
4. **Автоматический сквозной тест на Windows** (`packaging/smoke/smoke-test.mjs`): ни один выпуск не публикуется, пока на новой версии BookOrbit не пройдены проверки добавления папок и книг с другого диска и обновления `Update-BookOrbit.cmd` на месте.

## Автоматическая выгрузка `app/patches/bookorbit-portable.patch` (AGPL-3.0 + `ADDITIONAL_TERMS.md`)

Во время стадии `upstream` скрипт сборки выполняет `git diff HEAD` по модифицированному дереву исходников и сохраняет полный дифф всех изменений (включая добавленные файлы) в `app/patches/bookorbit-portable.patch` внутри архива, фиксируя его SHA-256 в `build-info.json`, `ADDITIONAL_TERMS.md` и `THIRD-PARTY-NOTICES.txt`. Это гарантирует полное соответствие требованиям AGPL-3.0 и `ADDITIONAL_TERMS.md` для любой версии BookOrbit автоматически.
