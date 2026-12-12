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
    zlibrarySetup: 'To search, select Set up and enter a trusted HTTPS API address and your account’s session ID.',
    annaChallenge: 'Anna’s Archive returned a DDoS-Guard check instead of results. Direct searches are temporarily paused.',
    annaFallback: 'When Anna’s Archive is unavailable, this plugin searches Library Genesis.',
    annaOptIn: 'You can enable “Search Library Genesis when blocked” in this source’s settings.',
    libgenTimeout: 'Library Genesis did not answer in time. A full book search can take longer than the connection test.',
  },
  ru: {
    testPassed: 'Тест пройден',
    zlibrarySetup: 'Для поиска нажмите «Настроить» и укажите доверенный HTTPS-адрес API и ID сессии своего аккаунта.',
    annaChallenge: 'Вместо результатов Anna’s Archive показал проверку DDoS-Guard. Прямой поиск временно приостановлен.',
    annaFallback: 'Если Anna’s Archive недоступен, плагин ищет в Library Genesis.',
    annaOptIn: 'В настройках источника можно включить «Искать в Library Genesis при блокировке».',
    libgenTimeout: 'Library Genesis не ответил вовремя. Поиск книги может занять больше времени, чем проверка подключения.',
  },
};

const DIAGNOSTICS = `const annaFallback = computed(() => props.indexer.adapterType === 'annas-archive' && props.indexer.settings.libgenFallback === true)

// Only collapse the known challenge and its cooldown echo. Preserve other errors, including a
// second reason from the alternate catalogue, so a failed fallback is not mistaken for success.
function sourceError(message: string | null) {
  const { adapterType, name } = props.indexer
  if (
    adapterType === 'annas-archive' &&
    message?.includes('answered with a DDoS-Guard check') &&
    !message.includes('Library Genesis also failed')
  ) {
    const blocked = t('settings.system.requests.indexers.portable.annaChallenge')
    return annaFallback.value ? blocked : blocked + ' ' + t('settings.system.requests.indexers.portable.annaOptIn')
  }
  if (adapterType === 'libgen' && message === name + ' did not answer in time') return t('settings.system.requests.indexers.portable.libgenTimeout')
  return message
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

  it('preserves a second error when both Anna and Library Genesis fail', async () => {
    await setI18nLocale('en')
    const error = CHALLENGE + ' (not asked again for a few minutes); Library Genesis also failed: Library Genesis did not answer in time'
    const wrapper = render(source({ lastSearchError: error }))

    expect(wrapper.text()).toContain(error)
    expect(wrapper.text()).toContain('When Anna’s Archive is unavailable, this plugin searches Library Genesis.')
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
    expect(text).toContain('Library Genesis не ответил вовремя. Поиск книги может занять больше времени, чем проверка подключения.')
    expect(text).not.toContain('Library Genesis did not answer in time')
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

    expect(wrapper.text()).toContain('To search, select Set up and enter a trusted HTTPS API address and your account’s session ID.')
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
