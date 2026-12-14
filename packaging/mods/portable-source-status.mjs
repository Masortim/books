// The plugin version, a connection test and the last book search describe different things.
import { editSource, readSource, replaceOnce, writeStandaloneFile } from './helpers.mjs';

const MOD_ID = 'portable-source-status';
const SETTINGS = 'client/src/features/settings';
const PANEL = `${SETTINGS}/RequestIndexersPanel.vue`;
const ROW = `${SETTINGS}/components/RequestSourceRow.vue`;
const HEALTH = `${SETTINGS}/ConnectionHealth.vue`;

const messages = {
  en: {
    testPassed: 'Test passed',
    zlibrarySetup: 'To search, select Set up: the API address is already filled in, and the session ID field takes either your password (with the e-mail in the plugin settings) or remix_userid:remix_userkey.',
    annaChallenge: 'Anna’s Archive returned a DDoS-Guard check instead of results. Direct searches are temporarily paused.',
    annaFlareSolverr: 'Without FlareSolverr this check cannot be passed: if you run one, set its URL in this source’s settings.',
    annaFallback: 'When Anna’s Archive is unavailable, this plugin searches Library Genesis.',
    annaFallbackFailed: 'The Library Genesis fallback failed too: {detail}',
    annaOptIn: 'You can enable “Search Library Genesis when blocked” in this source’s settings.',
    libgenTimeout: 'Library Genesis did not answer in time. A full book search can take longer than the connection test, and the next launch checks its other mirrors.',
    mirrorTimeout: 'timed out',
    mirrorUnreachable: 'connection failed',
    mirrorRateLimited: 'rate limited',
  },
  ru: {
    testPassed: 'Тест пройден',
    zlibrarySetup: 'Для поиска нажмите «Настроить»: адрес API уже подставлен, а в поле ID сессии можно указать пароль (и e-mail в настройках плагина) или remix_userid:remix_userkey.',
    annaChallenge: 'Вместо результатов Anna’s Archive показал проверку DDoS-Guard. Прямой поиск временно приостановлен.',
    annaFlareSolverr: 'Без FlareSolverr эту проверку не пройти: если он у вас запущен, укажите его адрес в настройках источника.',
    annaFallback: 'Если Anna’s Archive недоступен, плагин ищет в Library Genesis.',
    annaFallbackFailed: 'Резервный поиск в Library Genesis тоже не удался: {detail}',
    annaOptIn: 'В настройках источника можно включить «Искать в Library Genesis при блокировке».',
    libgenTimeout: 'Library Genesis не ответил вовремя. Поиск книги может занять больше времени, чем проверка подключения; при следующем запуске сборка проверит другие зеркала.',
    mirrorTimeout: 'тайм-аут',
    mirrorUnreachable: 'ошибка соединения',
    mirrorRateLimited: 'ограничение частоты',
  },
};

const DIAGNOSTICS = `const annaFallback = computed(() => props.indexer.adapterType === 'annas-archive' && props.indexer.settings.libgenFallback === true)
// A source configured with its own FlareSolverr has no use for the advice to configure one.
const annaSolver = computed(() => {
  const url = props.indexer.adapterType === 'annas-archive' ? props.indexer.settings.flareSolverrUrl : null
  return typeof url === 'string' && url.trim() !== ''
})

function portableMessage(key: string, values?: Record<string, unknown>) {
  return t('settings.system.requests.indexers.portable.' + key, values ?? {})
}

const MIRROR_TIMED_OUT = /aborted due to timeout|did not answer in time|timed out|timeout/i

// The same sentence twice: "502 Bad Gateway 502 Bad Gateway nginx". Collapsed by comparing runs of
// words rather than a backreference regular expression, which a portable mod's template string
// cannot carry.
function withoutRepeats(value: string) {
  const words = value.split(' ')
  const kept: string[] = []
  let index = 0
  while (index < words.length) {
    let skipped = false
    for (let size = 3; size >= 1 && !skipped; size -= 1) {
      if (kept.length < size || index + size > words.length) continue
      const previous = kept.slice(kept.length - size).join(' ').toLowerCase()
      const next = words.slice(index, index + size).join(' ').toLowerCase()
      if (previous === next) {
        index += size
        skipped = true
      }
    }
    if (!skipped) {
      kept.push(words[index])
      index += 1
    }
  }
  return kept.join(' ')
}

// The bundled plugins name every mirror they tried, so one failure reads as "Anna's Archive:
// libgen.bz: Anna's Archive: libgen.bz answered 502: 502 Bad Gateway 502 Bad Gateway nginx". The
// detail is worth keeping; the repetition and the raw HTTP wording are not.
function mirrorFailure(part: string) {
  const match = /^([^\\s:]+): ([\\s\\S]*)$/.exec(part)
  const host = match?.[1] ?? ''
  let reason = (match ? match[2] : part).trim()
  // A plugin failure names the source again before the mirror it was asked through.
  const colon = reason.indexOf(': ')
  if (host && colon > 0 && reason.slice(colon + 2).toLowerCase().startsWith(host.toLowerCase() + ' ')) {
    reason = reason.slice(colon + 2)
  }
  if (host && reason.toLowerCase().startsWith(host.toLowerCase() + ' ')) reason = reason.slice(host.length + 1)
  let said: string
  if (MIRROR_TIMED_OUT.test(reason)) said = portableMessage('mirrorTimeout')
  else if (/^fetch failed$/i.test(reason)) said = portableMessage('mirrorUnreachable')
  else if (/rate limit/i.test(reason)) said = portableMessage('mirrorRateLimited')
  else said = reason.replace(/^[\\s\\S]*?answered (\\d{3})(?:: )?/i, '$1 ').trim()
  // "502 502 Bad Gateway" only appears once the status code is lifted out of the body it repeats.
  said = withoutRepeats(said)
  return host ? host + ': ' + said : said
}

function tidyFailures(detail: string) {
  return detail
    .split(props.indexer.name + ': ').join('')
    .split(';')
    .map((part) => mirrorFailure(part.trim()))
    .filter((part) => part !== '')
    .join('; ')
}

// Only the known challenge and its cooldown echo are collapsed. A failed fallback is kept, because
// a paused direct search that recovers elsewhere is not the same fact as a source answering nothing.
function sourceError(message: string | null) {
  if (!message) return null
  const { adapterType } = props.indexer
  const catalogue = adapterType === 'libgen' || adapterType === 'annas-archive'
  if (adapterType === 'annas-archive' && /DDoS-Guard/i.test(message)) {
    const fallback = /Library Genesis also failed: ([\\s\\S]*)$/.exec(message)?.[1]
    let said = portableMessage('annaChallenge')
    if (!annaFallback.value) said += ' ' + portableMessage('annaOptIn')
    else if (!annaSolver.value) said += ' ' + portableMessage('annaFlareSolverr')
    return fallback && annaFallback.value ? said + ' ' + portableMessage('annaFallbackFailed', { detail: tidyFailures(fallback) }) : said
  }
  if (adapterType === 'libgen' && MIRROR_TIMED_OUT.test(message)) return portableMessage('libgenTimeout')
  // Only the two direct catalogues report one line per mirror; a tracker's own wording is kept.
  return catalogue && message.includes('; ') ? tidyFailures(message) : message
}

const testError = computed(() => failing.value ? sourceError(props.indexer.lastErrorMessage) : null)
const searchError = computed(() => searchFailing.value ? sourceError(props.indexer.lastSearchError) : null)
`;

const TEST_SPEC = `
import type { IndexerItem } from '@bookorbit/types'
import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { setI18nLocale } from '@/i18n'
import RequestSourceRow from '../components/RequestSourceRow.vue'

const CHALLENGE = "Anna's Archive answered with a DDoS-Guard check; set a FlareSolverr URL to pass it"
let unmount: (() => void) | null = null

function source(overrides: Partial<IndexerItem> = {}): IndexerItem {
  return {
    id: 1,
    name: 'Anna’s Archive',
    color: null,
    adapterType: 'annas-archive',
    enabled: true,
    baseUrl: 'https://annas-archive.gl',
    hasCredential: false,
    allowPrivateAddress: false,
    applyTrackerSeedGoals: true,
    seedRatioGoal: null,
    seedTimeMinutes: null,
    categories: { ebook: [], audiobook: [] },
    disabledMediaKinds: [],
    isbnSearchDisabled: false,
    settings: { libgenFallback: true },
    networkProfile: null,
    lastTestedAt: '2026-12-12T10:00:00.000Z',
    lastTestOk: true,
    lastErrorMessage: null,
    lastSearchAt: '2026-12-12T10:00:00.000Z',
    lastSearchOk: false,
    lastSearchError: CHALLENGE + ' (not asked again for a few minutes)',
    searchFailureStreak: 8,
    createdAt: '2026-12-12T09:00:00.000Z',
    updatedAt: '2026-12-12T09:00:00.000Z',
    ...overrides,
  }
}

function render(indexer: IndexerItem) {
  const wrapper = mount(RequestSourceRow, {
    props: { indexer, testing: false, available: true, plugin: true, pluginVersion: '1.1.1' },
  })
  unmount = () => wrapper.unmount()
  return wrapper
}

describe('portable source status', () => {
  afterEach(async () => {
    unmount?.()
    unmount = null
    document.body.innerHTML = ''
    await setI18nLocale('en')
  })

  it('labels an Anna fallback probe as a test, explains the route, and collapses cooldown duplicates', async () => {
    await setI18nLocale('en')
    const wrapper = render(source())
    const text = wrapper.text()

    expect(text).toContain('Test passed')
    expect(text).not.toContain('Connected')
    expect(text).toContain('When Anna’s Archive is unavailable, this plugin searches Library Genesis.')
    expect(text).toContain('Anna’s Archive returned a DDoS-Guard check instead of results.')
    expect(text).not.toContain('(not asked again for a few minutes)')
    expect(text.match(/Anna’s Archive returned a DDoS-Guard check instead of results/g)).toHaveLength(1)
  })

  it('offers fallback guidance when a customized Anna source has fallback turned off', async () => {
    await setI18nLocale('en')
    const wrapper = render(source({
      settings: { libgenFallback: false },
      lastTestOk: false,
      lastErrorMessage: CHALLENGE + ' (not asked again for a few minutes)',
    }))
    const text = wrapper.text()

    expect(text).toContain('You can enable “Search Library Genesis when blocked” in this source’s settings.')
    expect(text.match(/Anna’s Archive returned a DDoS-Guard check instead of results/g)).toHaveLength(1)
  })

  it('keeps a failed fallback next to the challenge, translated and without the repeated source name', async () => {
    await setI18nLocale('ru')
    const error = CHALLENGE + ' (not asked again for a few minutes); Library Genesis also failed: libgen.vg: The operation was aborted due to timeout; '
      + "libgen.bz: Anna's Archive: libgen.bz answered 502: 502 Bad Gateway 502 Bad Gateway nginx"
    const wrapper = render(source({ lastSearchError: error }))
    const text = wrapper.text()

    expect(text).toContain('Резервный поиск в Library Genesis тоже не удался: libgen.vg: тайм-аут; libgen.bz: 502 Bad Gateway nginx')
    expect(text).toContain('Вместо результатов Anna’s Archive показал проверку DDoS-Guard.')
    expect(text).not.toContain('Library Genesis also failed')
    expect(text).not.toContain('502 Bad Gateway 502 Bad Gateway')
    expect(text).not.toContain("Anna's Archive: libgen.bz")
    expect(text).toContain('Без FlareSolverr эту проверку не пройти')
  })

  it('stops advising FlareSolverr once the source has one configured', async () => {
    await setI18nLocale('en')
    const wrapper = render(source({
      settings: { libgenFallback: true, flareSolverrUrl: 'http://192.168.0.10:8191' },
      lastSearchError: CHALLENGE,
      lastErrorMessage: CHALLENGE,
    }))

    expect(wrapper.text()).toContain('Anna’s Archive returned a DDoS-Guard check instead of results.')
    expect(wrapper.text()).not.toContain('Without FlareSolverr this check cannot be passed')
  })

  it('localizes a real Library Genesis timeout in Russian and keeps the search streak visible', async () => {
    await setI18nLocale('ru')
    const wrapper = render(source({
      name: 'Library Genesis',
      adapterType: 'libgen',
      baseUrl: 'https://libgen.bz',
      settings: {},
      lastSearchError: 'Library Genesis did not answer in time',
    }))
    const text = wrapper.text()

    expect(text).toContain('Тест пройден')
    expect(text).toContain('Неудачных поисков подряд: 8')
    expect(text).toContain('Library Genesis не ответил вовремя. Поиск книги может занять больше времени, чем проверка подключения; при следующем запуске сборка проверит другие зеркала.')
    expect(text).not.toContain('Library Genesis did not answer in time')
  })

  it('translates the request ceiling’s own timeout wording on a Library Genesis source', async () => {
    await setI18nLocale('ru')
    const wrapper = render(source({
      name: 'Library Genesis',
      adapterType: 'libgen',
      baseUrl: 'https://libgen.vg',
      settings: {},
      lastTestOk: false,
      lastErrorMessage: 'The operation was aborted due to timeout',
      lastSearchError: 'Library Genesis did not answer in time',
    }))
    const text = wrapper.text()

    expect(text).not.toContain('The operation was aborted due to timeout')
    expect(text.match(/Library Genesis не ответил вовремя/g)).toHaveLength(1)
  })
})
`;

export const portableSourceStatusMod = {
  id: MOD_ID,
  description: 'Distinguish plugin updates from search health and explain direct source setup and timeouts.',
  apply(srcDir) {
    writeStandaloneFile(srcDir, `${SETTINGS}/__tests__/portable-source-status.spec.ts`, TEST_SPEC, { modId: MOD_ID });
    editSource(srcDir, `${SETTINGS}/__tests__/RequestIndexersPanel.spec.ts`, (source) => replaceOnce(source,
      "  it('asks the server which adapters this install actually has', async () => {",
      `  it('explains how to configure an installed Z-Library plugin', async () => {
    const zlibrary = descriptor({
      type: 'zlibrary',
      label: 'Z-Library',
      builtIn: false,
      version: '1.0.3',
      requiresCredential: true,
      credentialKind: 'sessionId',
      mediaKinds: ['ebook'],
      usesCategories: false,
      seedsBack: false,
      delivery: 'file',
      defaultCategories: { ebook: [], audiobook: [] },
      defaultBaseUrl: 'https://zlibrary.example',
    })
    const wrapper = await mountPanel({ adapters: [descriptor(), zlibrary] })

    // The address is prefilled by the portable-zlibrary mod, so the hint names the account instead.
    expect(wrapper.text()).toContain('To search, select Set up: the API address is already filled in')
  })

  it('asks the server which adapters this install actually has', async () => {`,
      { modId: MOD_ID, file: `${SETTINGS}/__tests__/RequestIndexersPanel.spec.ts`, marker: 'explains how to configure an installed Z-Library plugin' }));
    for (const [locale, strings] of Object.entries(messages)) {
      editSource(srcDir, `client/src/locales/${locale}.json`, (source) => {
        const catalog = JSON.parse(source);
        const indexers = catalog.settings.system.requests.indexers;
        indexers.portable = strings;
        if (locale === 'ru') {
          indexers.fields.libgenFallback = 'Искать в Library Genesis при блокировке';
          indexers.fields.libgenMirrors = 'Зеркала Library Genesis';
          indexers.plugins.checkedAt = 'Проверка обновлений: {time}';
          indexers.plugins.updateStates.current = 'Версия актуальна';
        }
        return JSON.stringify(catalog, null, 2) + '\n';
      });
    }
    editSource(srcDir, PANEL, (source) => replaceOnce(source, /^( +)\{\{ row\.adapter\.type \}\}\n +<\/p>/m,
      `$&\n                  <p v-if="row.adapter.type === 'zlibrary'" class="mt-1.5 text-xs text-foreground">\n                    {{ t('settings.system.requests.indexers.portable.zlibrarySetup') }}\n                  </p>`,
      { modId: MOD_ID, file: PANEL, marker: 'portable.zlibrarySetup' }));
    editSource(srcDir, HEALTH, (source) => {
      const next = replaceOnce(source, '  lastTestOk: boolean | null', '  lastTestOk: boolean | null\n  probeOnly?: boolean',
        { modId: MOD_ID, file: HEALTH, marker: '  probeOnly?: boolean' });
      return replaceOnce(next, '{{ label }}', "{{ health === 'ok' && probeOnly ? t('settings.system.requests.indexers.portable.testPassed') : label }}",
        { modId: MOD_ID, file: HEALTH, marker: 'portable.testPassed' });
    });
    editSource(srcDir, ROW, (source) => {
      let next = replaceOnce(source, 'function handleToggle(enabled: boolean)', DIAGNOSTICS + '\nfunction handleToggle(enabled: boolean)',
        { modId: MOD_ID, file: ROW, marker: 'function sourceError(' });
      next = replaceOnce(next, '<ConnectionHealth :last-tested-at=', '<ConnectionHealth :probe-only="searchFailing || annaFallback" :last-tested-at=',
        { modId: MOD_ID, file: ROW, marker: ':probe-only=' });
      return replaceOnce(next, /^          <p v-if="failing && indexer.lastErrorMessage"[^\n]+\n          <p v-if="searchFailing && indexer.lastSearchError"[^\n]+/m,
        `          <p v-if="available && indexer.enabled && annaFallback" class="mt-1.5 text-xs text-muted-foreground">
            {{ t('settings.system.requests.indexers.portable.annaFallback') }}
          </p>
          <p v-if="testError" class="mt-1.5 text-xs text-destructive">{{ testError }}</p>
          <p v-if="searchError && searchError !== testError" class="mt-1.5 text-xs text-foreground">{{ searchError }}</p>`,
        { modId: MOD_ID, file: ROW, marker: 'searchError !== testError' });
    });
  },
  verify(srcDir) {
    const row = readSource(srcDir, ROW).text;
    if (!row.includes('searchError !== testError') || !row.includes(':probe-only="searchFailing || annaFallback"') ||
        !readSource(srcDir, HEALTH).text.includes('portable.testPassed') || !readSource(srcDir, PANEL).text.includes('portable.zlibrarySetup') ||
        !readSource(srcDir, `${SETTINGS}/__tests__/portable-source-status.spec.ts`).text.includes('collapses cooldown duplicates') ||
        !readSource(srcDir, `${SETTINGS}/__tests__/RequestIndexersPanel.spec.ts`).text.includes('explains how to configure an installed Z-Library plugin')) {
      throw new Error(`[mod:${MOD_ID}] Direct source status messages are missing`);
    }
  },
};
