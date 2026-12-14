// Texts that ship inside the portable folder: the user's README and the third-party notices.

const rule = (char, length = 78) => char.repeat(length);

export function renderReadme(info) {
  const version = info.appVersion;
  const upstream = info.upstream.repository;
  const hasDjvu = (info.tools?.path ?? []).some((entry) => entry.includes('djvulibre'));
  const component = (name) => info.components.find((item) => item.name === name)?.version;
  const versions = [
    component('Node.js') && `Node.js ${component('Node.js')}`,
    component('PostgreSQL') && `PostgreSQL ${component('PostgreSQL')}`,
    component('Prowlarr') && `Prowlarr ${component('Prowlarr')}`,
    component('.NET Runtime') && `.NET и ASP.NET Core ${component('.NET Runtime')}`,
    component('pgvector') && `pgvector ${component('pgvector')}`,
    component('FFmpeg') && 'FFmpeg',
    component('Poppler') && 'Poppler',
    hasDjvu && 'DjVuLibre',
  ].filter(Boolean);
  const pluginNames = (info.openPlugins?.plugins ?? []).map((plugin) => plugin.label).filter(Boolean).join(', ');
  const prowlarrSection = component('Prowlarr') ? `

ВСТРОЕННЫЙ PROWLARR
${rule('-')}
Prowlarr запускается и останавливается вместе с BookOrbit. Устанавливать .NET,
вводить URL или копировать ключ API не нужно. При первом запуске и обновлении
лаунчер предлагает Prowlarr проверенный набор открытых книжных источников:
Internet Archive, NoNaMe Club, BigFANGroup, MegaPeer, torrent.by, EBookBay,
Knaben и другие (Torznab), NZBIndex (Newznab/Usenet). Отключённые источники
не включаются заново, удалённые не восстанавливаются. Для скачивания в
«Запросы → Клиенты для загрузки» настройте торрент-клиент или NZB-клиент с
доступом к Usenet. Для поиска нужен интернет.

Активные источники получают поисковый запрос (название, автор или ISBN).
До первого запуска этой версии можно задать в data\\config.env:
  PORTABLE_BOOK_INDEXERS=core  основные восемь и прямые плагины без входа (по умолчанию)
  PORTABLE_BOOK_INDEXERS=all   весь набор сборки, включая дополнительные трекеры
  PORTABLE_BOOK_INDEXERS=0     не создавать источники автоматически
Выберите только одну строку. В режиме core встроенный лаунчер отключает свои дополнительные
источники, но не меняет внешний Prowlarr, пользовательские источники и записи с вручную
изменённым адресом. Недоступные источники встроенного Prowlarr проверяются из вашей сети и
помещаются в карантин.
Если вернуться из core в all, ранее отключённые дополнительные источники включите вручную в Prowlarr.

Адрес Prowlarr виден в окне запуска и по команде Start-BookOrbit.cmd --status.
Обычно это http://127.0.0.1:9696, при занятом порте выбирается свободный.
Интерфейс без пароля доступен только на этом компьютере, даже при сетевом
доступе к BookOrbit. Запускайте программу от обычного пользователя Windows.
В этом интерфейсе можно добавлять свои индексаторы. BookOrbit синхронизирует
их при запуске и каждые пять минут. Удалённые настройки не сбрасываются.

Не передавайте посторонним файлы data\\config.env и data\\prowlarr\\config.xml:
в них хранятся ключи. Копия ключа API в базе BookOrbit зашифрована (AES-256-GCM).
Настройки и база Prowlarr находятся в data\\prowlarr и не входят в дамп PostgreSQL.
Для полной копии остановите BookOrbit и сохраните папку data целиком.
Обновляйте весь комплект через Update-BookOrbit.cmd, а не через Prowlarr.

Только если вы используете внешний сервер Prowlarr, укажите обе строки
в data\\config.env и перезапустите BookOrbit:
  PROWLARR_URL=http://prowlarr:9696
  PROWLARR_API_KEY=ваш-ключ
Встроенный процесс запускаться не будет. PROWLARR_ALLOW_PRIVATE=0 запрещает
частные адреса для внешнего подключения. Чтобы просто отключить встроенный
Prowlarr, не задавайте URL и API-ключ и добавьте PROWLARR_BUNDLED=0.
` : '';
  const pluginSection = pluginNames
    ? `

ПОИСК И СКАЧИВАНИЕ КНИГ
${rule('-')}
Плагины прямой загрузки: ${pluginNames}.
Они работают внутри сервера BookOrbit с его правами и не требуют торрент-клиента.
Автоматически создаются только источники, успешно проверенные из вашей сети.
При сбое проверка повторится при следующем запуске. LibriVox ищет только
аудиокниги. Неизменённые Anna’s Archive и Library Genesis из старой сборки
получают новую резервную настройку; пользовательские адреса и параметры
сборка не меняет.

Откройте «Настройки → Система → Запросы → Источники → Плагины».

Project Gutenberg: ошибка fetch failed означает, что плагин не смог установить соединение с каталогом. Проверьте доступность gutenberg.org в браузере и разрешение BookOrbit в защитном ПО. Если сайт открывается, проверьте VPN/прокси: внешний плагин может не использовать настройки прокси BookOrbit. Повторите попытку позже или обратитесь к сопровождающим плагина.

Anna’s Archive: при проверке DDoS-Guard прямой поиск приостанавливается.
Включён поиск в Library Genesis при блокировке. Успешный тест может означать,
что ответил именно резервный каталог. Если у вас есть FlareSolverr, укажите его
доступный серверу адрес в настройках Anna’s Archive (FlareSolverr URL); LAN-адресу
может потребоваться разрешение частных адресов. Без ключа участника файл также
ищется в Library Genesis и есть там не всегда.

Library Genesis: тест подключения проверяет один запрос. Если тест не пройден
или после трёх и более неудачных поисков последний завершился тайм-аутом,
при запуске программа проверит другие зеркала для автоматически добавленного
источника. Счётчик ошибок сбрасывается после успешного реального поиска, а не
после нажатия «Проверить». Отключённый источник после восстановления включите
вручную; старые ошибки поиска сохраняются до успешного поиска книги.

Z-Library: «Версия актуальна» означает, что плагин обновлён, а не что аккаунт
подключён. Поиск и скачивание идут через ваш аккаунт и расходуют его дневной
лимит, поэтому сессии в архиве нет и подставить её сборка не может.
  Источники → Плагины → Z-Library → Настроить. Заполнить нужно три места:
 1. Адрес API. Уже подставлен https://z-lib.fm, в подсказке перечислены другие
    домены сайта: libb.la, z-lib.cx, z-lib.mx, z-library.im, z-library.sk, z-lib.sk. Оставьте
    рабочий в вашей сети. Если домен заблокирован, сохранение откажет и
    предложит выбрать другой, а не «разрешить частные адреса».
 2. «Z-Library e-mail» (в разделе настроек плагина) — почта аккаунта. Вместе с
    паролем в поле «ID сессии или пароль» она даёт обычный вход: пароль нужен,
    только чтобы получить сессию, дальше плагин держит её в памяти процесса.
 3. Либо без пароля: войдите на сайт Z-Library под своим аккаунтом, откройте
    инструменты разработчика (F12) → Application/Storage → Cookies этого домена
    и перенесите в поле «ID сессии или пароль» обе строки — remix_userid и
    remix_userkey. Можно в виде  remix_userid:remix_userkey  (число и ключ),
    можно вставить cookies как есть. Такая пара работает и при заполненном
    e-mail — она важнее e-mail, потому что пароль нужен только для входа.
  Оба поля сохраняются в базе BookOrbit в зашифрованном виде. Не публикуйте их
  и не присылайте в отчётах: это доступ к вашему аккаунту.
  Плагин в этой сборке — доработанная копия подписанного выпуска 1.0.3: без
  правки он не мог пройти проверку ни на одном живом домене. Если проверка всё
  равно не проходит, дело чаще в домене, а не в аккаунте: сайт показывает
  проверку браузера вместо API или блокирует адрес вашей сети. Тогда выберите
  другой домен из подсказки или включите VPN; «разрешить частные адреса» здесь
  не помогает и не нужно.

Если длинное название не даёт подходящих результатов, BookOrbit дополнительно
пробует основную фразу без подзаголовка и автора. Язык и вид книги сохраняются.
Наличие издания, доступность сайтов, лимиты и наличие раздающих не зависят от
BookOrbit. При HTTP 429 подождите. Скачивайте только разрешённые вам материалы.

Файлы плагинов хранятся в data\\app\\plugins\\indexers. Подписанные обновления BookOrbit остаются
доступны. При обновлении портативной сборки нетронутые встроенные файлы плагинов могут
обновиться; установленные, изменённые или обновлённые пользователем плагины и удалённые
плагины не перезаписываются и не устанавливаются повторно.`
    : '';

  const yandexBooksSection = `

ВНЕШНИЕ МЕТАДАННЫЕ: YANDEX BOOKS
${rule('-')}
Провайдер Yandex Books доступен в каталоге BookOrbit: русскоязычные книги, аудиокниги и комиксы,
обложки, описание, издатель, жанры, серии, дикторы и длительность. Для него нужен небольшой
внешний адаптер и Docker Desktop; Docker не требуется для запуска самой портативной сборки.

1. Запустите Docker Desktop.
2. Из этой папки выполните: docker compose -f yandex-books.compose.yml up -d
   Адаптер слушает только 127.0.0.1:18080 и не публикуется в локальную сеть.
3. В BookOrbit откройте «Настройки → Метаданные → Провайдеры → Внешние → Добавить», выберите
   Yandex Books, задайте адрес http://127.0.0.1:18080, разрешите частный адрес, сохраните,
   выполните тест и включите провайдер после успешной проверки.
4. В настройках правил метаданных добавьте yandexbooks к нужным полям. Настройка провайдера
   не меняет ваши правила приоритетов и объединения.

Для остановки выполните: docker compose -f yandex-books.compose.yml down
Яндекс не публикует ISBN в карточках: поиск по одному ISBN не работает. Вход в аккаунт не нужен;
адаптер использует публичные страницы, не обходит CAPTCHA и не извлекает платные книги.`;

  const modifiedDate = info.builtAt.slice(0, 10);

  return `BookOrbit ${version} — портативная сборка для Windows (неофициальная)
${rule('=')}

Это НЕОФИЦИАЛЬНАЯ МОДИФИЦИРОВАННАЯ сборка BookOrbit ${version}
(${upstream}, коммит ${info.upstream.commit.slice(0, 12)}).
Дата внесения изменений: ${modifiedDate}. Авторы BookOrbit эту сборку не
выпускали и поддержку по ней не оказывают.

Отличие от официального выпуска BookOrbit: снято ограничение одного диска —
в библиотеки можно добавлять папки и книги с любого локального диска
компьютера, а не только с того диска, на котором лежит сама программа
(точные патчи лежат в папке app\\patches внутри архива; подробности — в
ADDITIONAL_TERMS.md и THIRD-PARTY-NOTICES.txt).

В архиве уже собрано всё, что нужно для работы без установки и без Docker:
${versions.join(', ')}.
Сборка: ${info.packageRevision}, ${modifiedDate}.

Требования: Windows 10 или 11, 64-разрядная. Рекомендуется от 2 ГБ на диске и 4 ГБ памяти.


БЫСТРЫЙ СТАРТ
${rule('-')}
1. Распакуйте архив ЦЕЛИКОМ в обычную папку на локальном диске. Лучше всего
   подходит короткий путь, например  C:\\BookOrbit
   Не запускайте программу прямо из архива и не кладите её в Program Files.

2. Запустите  Start-BookOrbit.cmd
   Windows может показать предупреждение о неизвестном издателе
   («Система Windows защитила ваш компьютер»). Нажмите «Подробнее», затем
   «Выполнить в любом случае».

3. Откроется окно, в котором виден ход запуска. Первый запуск занимает до
   минуты: создаётся база данных. Затем сам откроется браузер с адресом
   http://localhost:3000

4. Создайте учётную запись администратора. В поле «Setup token» вставьте
   код установки: он показан в окне запуска и уже скопирован в буфер обмена
   (Ctrl+V). Код нужен только один раз.

5. Создайте библиотеку и укажите папку с книгами — на любом локальном диске
   компьютера (в окне выбора папки видны все диски: C, D, E, …) или папку
   books рядом с программой. Путь вида E:\\Мои книги можно также вставить
   прямо в поле пути.

Окно BookOrbit должно оставаться открытым, пока вы пользуетесь программой
(его можно свернуть).${pluginSection}${prowlarrSection}${yandexBooksSection}


ОСТАНОВКА
${rule('-')}
Нажмите Ctrl+C в окне BookOrbit или просто закройте это окно.
Другой способ — запустить  Stop-BookOrbit.cmd


ЧТО ГДЕ ЛЕЖИТ
${rule('-')}
  Start-BookOrbit.cmd    запуск
  Stop-BookOrbit.cmd     остановка
  Update-BookOrbit.cmd   автоматическое обновление с сохранением данных и доработок
  data\\                  ВСЕ ваши данные: база, обложки, настройки, журналы
  data\\config.env        настройки (открывается Блокнотом)
  data\\logs\\             журналы работы
  books\\                 папка для книг (пользоваться ею необязательно)
  app\\, runtime\\         программа и её окружение; при работе не меняются

Вне своей папки программа ничего не хранит и ничего не пишет в реестр.
Чтобы удалить BookOrbit, остановите его и удалите папку.

Единственное исключение: если в пути к папке программы есть нелатинские
буквы (например C:\\Users\\Иван\\BookOrbit), то на время работы создаётся
служебная ссылка  C:\\Users\\Public\\BookOrbitPortable\\...  Она нужна базе данных
PostgreSQL, которая не понимает такие пути, и удаляется при остановке.


НАСТРОЙКИ:  data\\config.env
${rule('-')}
Файл появляется после первого запуска. После правки перезапустите BookOrbit.

  PORT=3000              порт веб-интерфейса. Если порт занят, укажите другой.
  HOST=127.0.0.1         BookOrbit виден только с этого компьютера.
  HOST=0.0.0.0           BookOrbit виден с других устройств в домашней сети
                         (телефон, планшет, читалка) и из интернета. Лаунчер
                         сам разрешит порт в брандмауэре Windows (может
                         понадобиться подтверждение UAC) и покажет в окне
                         запуска точные адреса, в том числе внешний. Для
                         доступа из интернета дополнительно пробросьте порт
                         (например TCP 3000) на роутере на этот компьютер.
                         Открывать BookOrbit в интернет стоит только с надёжным
                         паролем администратора; безопаснее — VPN.
  APP_URL=http://192.168.1.10:3000
                         адрес, по которому BookOrbit открывают с других
                         устройств; нужен для OPDS, Kobo и KOReader.
  #LIBRARY_BROWSE_ROOT=E:\\Books
                         необязательное ограничение: разрешить выбирать папки
                         библиотек только внутри указанной папки (по умолчанию
                         доступны все локальные диски).

В этот же файл можно дописывать и другие переменные окружения BookOrbit
из его документации: ${upstream}


ПАПКИ С КНИГАМИ НА ЛЮБЫХ ДИСКАХ
${rule('-')}
Книги могут лежать на любом локальном диске компьютера — не обязательно на
том же диске, где распакована программа.

При запуске лаунчер создаёт внутри data\\drives служебные ссылки на папку
books и на все подключённые локальные диски (C, D, E, …), а при остановке
удаляет их. Поэтому в окне выбора папки сразу видны все диски компьютера, а
сама библиотека запоминает прямой путь к папке на диске (например E:\\Книги),
так что папку программы можно свободно переносить между дисками.

Если нужно наоборот ограничить выбор одной конкретной папкой, раскомментируйте
строку LIBRARY_BROWSE_ROOT в data\\config.env и укажите нужный путь.

Только что скопированные файлы BookOrbit добавляет не сразу: он ждёт около
10 секунд на каждый файл, чтобы убедиться, что копирование закончено.
${hasDjvu ? '' : '\nВ этой сборке нет DjVuLibre: файлы DjVu попадут в библиотеку, но читать их в\nбраузере будет нельзя.\n'}

РЕЗЕРВНАЯ КОПИЯ И ПЕРЕНОС
${rule('-')}
Полная копия: остановите BookOrbit и скопируйте папку data целиком.

Только база данных (BookOrbit может быть запущен):
  Start-BookOrbit.cmd --backup
Файл появится в data\\backups. Восстановление (BookOrbit остановлен):
  Start-BookOrbit.cmd --restore data\\backups\\имя-файла.dump

Перенос на другой компьютер или диск: остановите BookOrbit и перенесите всю
папку программы. Библиотеки запоминают полный путь к папкам с книгами. Если
после переноса буква диска или путь к книгам изменились, исправьте путь в
настройках библиотеки и запустите повторное сканирование.


ОБНОВЛЕНИЕ НА НОВУЮ СБОРКУ
${rule('-')}
При двойном щелчке по Start-BookOrbit.cmd новая портативная сборка проверяется
и устанавливается перед запуском. При ошибке будет предпринята попытка запустить
установленную версию. Для отключения задайте BOOKORBIT_AUTO_UPDATE=0.
Данные и книги сохраняются, но правки непосредственно в app и runtime не переносятся.
Если репозиторий сборок закрыт, для проверки обновлений нужен токен GitHub с доступом
к нему: задайте переменную окружения GH_TOKEN перед запуском. Без токена
автообновление пропускается, а установленная версия запускается как обычно.

Способ 1 — обновление по запросу:
  Запустите Update-BookOrbit.cmd (или выполните Start-BookOrbit.cmd --update).
  Лаунчер сам проверит последнюю портативную сборку (включающую поддержку всех
  дисков Windows), скачает архив и проверит его контрольную сумму, сохранит
  страховочную копию базы данных в data\\backups, остановит программу (если она
  была запущена) и атомарно обновит папки app и runtime, не затрагивая data и
  books. Если архив уже скачан вручную, перетащите .zip на Update-BookOrbit.cmd
  или выполните:
    Start-BookOrbit.cmd --update путь\\к\\bookorbit-…-portable-win-x64.zip

Способ 2 — вручную:
  1. Остановите BookOrbit (Stop-BookOrbit.cmd).
  2. Распакуйте новую сборку в новую папку и перенесите в неё папку data
     (и books, если пользуетесь ею) из старой копии.
  3. Запустите Start-BookOrbit.cmd — структура базы данных обновится сама.


ОГРАНИЧЕНИЯ ЭТОЙ СБОРКИ
${rule('-')}
* Преобразование книг в формат KEPUB для читалок Kobo недоступно:
  BookOrbit ${version} умеет запускать kepubify только в Linux и macOS.
* Поставщик метаданных Kobo, которому нужен Python, не включён.
* Отдельная служба озвучивания (read-aloud worker) не включена.
* Программа должна лежать на локальном диске, не на сетевом: этого требует
  база данных.
* BookOrbit рассчитан на работу в Linux-контейнере; в Windows он официально
  не тестируется. Эта сборка проверена автоматическим тестом (запуск,
  создание библиотеки, сканирование, обложки, поиск, чтение файлов,
  перезапуск), но отдельные функции могут вести себя иначе.


ЕСЛИ ЧТО-ТО НЕ РАБОТАЕТ
${rule('-')}
* Окно сразу сообщает об ошибке — прочитайте текст: там сказано, что именно
  не так (занят порт, неподходящий путь, архив распакован не полностью).
  Если сервер завершился, в окне также видны строки журнала сразу после
  ошибки и расшифровка кода завершения (например, 3221225477 — сбой доступа
  к памяти, часто из-за антивируса).
* Подробности — в журналах в папке data\\logs:
    launcher.log   запуск и остановка
    server.log     сам BookOrbit
    prowlarr.log   запуск встроенного Prowlarr
    postgres-*.log база данных
* Запуск с выводом журнала сервера прямо в окно:
    Start-BookOrbit.cmd --verbose
* «Сервер BookOrbit не запустился»: в конце server.log ищите строку
  «BookOrbit startup failed» — причина написана сразу под ней.
* «Лаунчер BookOrbit работает, но сервер не отвечает» — так сообщает
  Start-BookOrbit.cmd --status, если сервер не прошёл проверку. Подождите:
  на первом запуске антивирус может проверять файлы несколько минут.
  Если это не помогает, остановите BookOrbit (Stop-BookOrbit.cmd), распакуйте
  архив заново в папку с латинским именем и добавьте её в исключения
  антивируса.
* После сбоя питания или зависания просто запустите BookOrbit снова: он сам
  приведёт базу данных в порядок.
* Антивирус при первом запуске проверяет тысячи файлов программы, поэтому
  первый запуск может быть медленным.


ЛИЦЕНЗИИ И ИСХОДНЫЙ КОД
${rule('-')}
BookOrbit распространяется по лицензии GNU AGPL-3.0 с дополнительными
условиями: см. файлы LICENSE, NOTICE и ADDITIONAL_TERMS.md.
Базовый исходный код: ${upstream}/tree/${info.upstream.tag}
Патчи этой модифицированной сборки входят в сам архив (папка app\\patches), а
скрипты сборки и запуска открыты в репозитории, из которого скачан архив.
Если вы передаёте эту сборку другим людям или даёте им доступ к ней по сети,
на вас распространяются условия AGPL-3.0 и ADDITIONAL_TERMS.md (включая
предоставление полного соответствующего исходного кода этой версии).

Сведения об остальных компонентах и их лицензиях: THIRD-PARTY-NOTICES.txt и
папка licenses.


${rule('=')}
ENGLISH SUMMARY
${rule('=')}
Unofficial portable Windows build of a MODIFIED BookOrbit ${version}
(${upstream}, commit ${info.upstream.commit.slice(0, 12)}), modified on ${modifiedDate}.
This is NOT an official BookOrbit release and is not supported by the
BookOrbit authors. Modification: library folders and books can be added from
any local drive (via runtime per-drive junctions in data\\drives and Windows
drive-path support in the server and web client); exact patches ship in
app\\patches, see ADDITIONAL_TERMS.md.

1. Extract the whole archive to a folder on a local disk, ideally a short
   path such as C:\\BookOrbit (not Program Files, not a network drive).
2. Run Start-BookOrbit.cmd. If Windows SmartScreen warns about an unknown
   publisher, choose "More info" and "Run anyway".
3. The browser opens http://localhost:3000. Create the administrator account;
   paste the setup token shown in the BookOrbit window (it is already in the
   clipboard).
4. Create a library and pick a book folder on any local drive (all drives C,
   D, E, ... appear in the folder picker, or paste a path like E:\\Books).
5. To stop, press Ctrl+C in the BookOrbit window, close it, or run
   Stop-BookOrbit.cmd.
6. To update in place while preserving data, settings and multi-drive features,
   run Update-BookOrbit.cmd (or Start-BookOrbit.cmd --update [zip]).
   If the build repository is private, set GH_TOKEN (a token with access to it)
   before starting; otherwise the update check is skipped.
${pluginNames ? `\nBundled indexers: ${pluginNames}. Their signed BookOrbit update channels remain enabled; user-installed, changed, or updated plugins are preserved across portable upgrades.` : ''}

${component('Prowlarr') ? `Prowlarr and its private .NET runtime start automatically. Public Torznab and
Newznab book sources are imported once. Configure a torrent or Usenet client to
download from these sources. Z-Library is a separate BookOrbit plugin and needs
a trusted HTTPS API origin and your account. Use PORTABLE_BOOK_INDEXERS=core
for fewer defaults or 0 for no automatic source setup before first launch.
The Prowlarr UI is local only (normally 127.0.0.1:9696).
Data and API key: data\\prowlarr. Use Update-BookOrbit.cmd for the whole package.
Only set PROWLARR_URL and PROWLARR_API_KEY to use an external server instead.
` : ''}All data lives in the data folder; settings are in data\\config.env.
For access from other devices set HOST=0.0.0.0 in data\\config.env: the
launcher then allows the port in the Windows firewall (a UAC confirmation
may be needed), shows the computer's addresses - public one included - and
internet access additionally needs a port forwarding rule on the router.
If the folder path contains non-Latin letters, a helper link is created in
C:\\Users\\Public\\BookOrbitPortable while BookOrbit runs (PostgreSQL needs it).
Back up by stopping BookOrbit and copying the data folder.
Not available in this build: KEPUB conversion for Kobo, the Python-based Kobo
metadata provider and the read-aloud worker.
Licences: LICENSE, NOTICE, ADDITIONAL_TERMS.md, THIRD-PARTY-NOTICES.txt.
`;
}

const POSTGRESQL_LICENSE = `PostgreSQL Database Management System
(also known as Postgres, formerly known as Postgres95)

Portions Copyright (c) 1996-2026, PostgreSQL Global Development Group

Portions Copyright (c) 1994, The Regents of the University of California

Permission to use, copy, modify, and distribute this software and its
documentation for any purpose, without fee, and without a written agreement
is hereby granted, provided that the above copyright notice and this
paragraph and the following two paragraphs appear in all copies.

IN NO EVENT SHALL THE UNIVERSITY OF CALIFORNIA BE LIABLE TO ANY PARTY FOR
DIRECT, INDIRECT, SPECIAL, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, INCLUDING
LOST PROFITS, ARISING OUT OF THE USE OF THIS SOFTWARE AND ITS
DOCUMENTATION, EVEN IF THE UNIVERSITY OF CALIFORNIA HAS BEEN ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.

THE UNIVERSITY OF CALIFORNIA SPECIFICALLY DISCLAIMS ANY WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS FOR A PARTICULAR PURPOSE.  THE SOFTWARE PROVIDED HEREUNDER IS
ON AN "AS IS" BASIS, AND THE UNIVERSITY OF CALIFORNIA HAS NO OBLIGATIONS TO
PROVIDE MAINTENANCE, SUPPORT, UPDATES, ENHANCEMENTS, OR MODIFICATIONS.`;

export function renderNotices(info, npmPackages) {
  const lines = [];
  const modifiedDate = info.builtAt.slice(0, 10);
  const patchFiles = (info.patches ?? []).map((entry) => `app\\patches\\${entry.file.split('/').pop()} (sha256 ${entry.sha256})`);
  lines.push('THIRD-PARTY NOTICES', rule('='), '');
  lines.push(
    'This folder is an unofficial portable package. It contains a modified build of',
    `BookOrbit ${info.appVersion} (modified on ${modifiedDate}; not an official BookOrbit release)`,
    'together with the separate programs it needs at run time.',
    'Each component stays under its own licence. Nothing below is a licence for the whole.',
    '',
    `Package revision: ${info.packageRevision}    Built: ${info.builtAt}`,
    `Built by: ${info.builtBy}`,
    '',
  );

  lines.push(rule('-'), 'BookOrbit (modified for multi-drive Windows support)', rule('-'));
  lines.push(
    `Version:  ${info.appVersion} (upstream commit ${info.upstream.commit})`,
    `Modified: ${modifiedDate} (unofficial portable Windows build, not an official BookOrbit release)`,
    'Licence:  GNU Affero General Public License v3.0 only, with additional terms',
    '          see LICENSE, NOTICE and ADDITIONAL_TERMS.md in this folder',
    `Upstream: ${info.upstream.repository}/tree/${info.upstream.tag}`,
    'Changes:  Patched so the folder picker and library folder rules accept folders on any local',
    '          Windows drive (reached via per-drive junctions in LIBRARY_BROWSE_ROOT and stored',
    '          by canonical real path), and so the web client handles Windows drive paths.',
    '          Also includes portable updates, Windows plugin loading, automatic Prowlarr sync,',
    '          direct book source setup and a long-title search fallback.',
    ...(patchFiles.length > 0 ? [`Patches:  ${patchFiles.join(', ')}`] : []),
    '          Files that only matter to developers (source maps, type declarations) were left out.',
    'The launcher in runtime\\launcher and the batch files are a separate work that starts',
    'BookOrbit, Prowlarr and the database as independent programs.',
    '',
  );

  if (info.openPlugins?.plugins?.length) {
    lines.push(rule('-'), 'BookOrbit Open Plugins', rule('-'));
    lines.push(
      `Repository: ${info.openPlugins.repository}`,
      `Commit:     ${info.openPlugins.commit}`,
      `Plugin API: ${info.openPlugins.apiVersion}`,
      `Licence:    MIT (full text: ${info.openPlugins.licenseFile})`,
      'Bundled indexer plugins:',
    );
    for (const plugin of info.openPlugins.plugins) {
      lines.push(`  ${plugin.label} (${plugin.type}) ${plugin.version}`, `    SHA-256: ${plugin.sha256}`);
      // MIT asks for the change to be marked, and this one is: the file is not the signed release.
      if (plugin.rebuilt) {
        lines.push(
          `    Modified for this package: ${plugin.rebuilt}`,
          '    Changes: every /eapi request now carries the source header the site\'s mobile apps send,',
          '    and a redirect to the same origin is retried once (a redirect to another host is not).',
          '    The rest of the file is the pinned upstream release, under its own MIT licence and',
          '    copyright; the pinned bytes and their SHA-256 are unchanged in the source repository.',
        );
      }
    }
    for (const { repository, commit, types, files } of info.openPlugins.publishers ?? []) {
      lines.push(`Source (${types.join(', ')}): ${repository}/tree/${commit}`);
      for (const { file } of files) lines.push(`  MIT licence / notices: licenses/${file}`);
    }
    lines.push('The signed plugin update channels remain in each bundled entrypoint.', '');
  }

  for (const component of info.components) {
    lines.push(rule('-'), component.name, rule('-'));
    lines.push(`Version:  ${component.version}`);
    lines.push(`Licence:  ${component.license}`);
    if (component.licenseFile) lines.push(`          text: ${component.licenseFile.replace(/\//g, '\\')}`);
    lines.push(`Obtained: ${component.source}`);
    if (component.sha256) lines.push(`SHA-256:  ${component.sha256}`);
    if (component.sha512) lines.push(`SHA-512:  ${component.sha512}`);
    if (component.sourceCode) lines.push(`Source:   ${component.sourceCode}`);
    if (component.note) lines.push(`Note:     ${component.note}`);
    if (component.packages) {
      lines.push('Packages:');
      for (const [name, version] of Object.entries(component.packages)) lines.push(`          ${name} ${version}`);
    }
    if (component.files) lines.push(`Files:    ${component.files.join(', ')}`);
    lines.push('');
  }
  if (info.components.length > 0) {
    lines.push('Licence texts that came with the components are in the folder "licenses".', '');
    lines.push(rule('-'), 'PostgreSQL License (PostgreSQL and pgvector)', rule('-'), POSTGRESQL_LICENSE, '');
  }

  lines.push(rule('-'), `npm packages inside app\\node_modules (${npmPackages.length})`, rule('-'));
  lines.push('Each package keeps its own licence file in its folder. name version - licence', '');
  for (const pkg of npmPackages) lines.push(`${pkg.name} ${pkg.version} - ${pkg.license}`);
  lines.push('');
  return lines.join('\n');
}
