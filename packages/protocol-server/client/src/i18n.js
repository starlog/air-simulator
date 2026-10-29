import { useSyncExternalStore } from 'react';

// Minimal i18n: Korean (default) and English. The language is persisted in localStorage.

const STORAGE_KEY = 'airsim.lang';
const LANGUAGES = ['ko', 'en'];

const MESSAGES = {
  ko: {
    'app.title': 'AIR Simulator',
    'nav.runs': '실행 목록',
    'health.ok': '정상',
    'health.down': '연결 안 됨',
    'health.unknown': '확인 중',
    'common.copy': '복사',
    'common.copied': '복사됨',
    'common.close': '닫기',
    'common.empty': '데이터가 없습니다.',
    'common.error': '오류가 발생했습니다.',
    'common.retry': '다시 시도',
    'common.expand': '펼치기',
    'common.collapse': '접기',
    'common.loading': '불러오는 중…',
    'common.notFound': '페이지를 찾을 수 없습니다.',
    'common.notImplemented': '준비 중입니다.',
    'runs.title': '실행 목록',
    'run.title': '실행 대시보드',
    'service.title': '서비스',
    'logs.title': '트래픽 로그',
    'conformance.title': '적합성 보고서',
  },
  en: {
    'app.title': 'AIR Simulator',
    'nav.runs': 'Runs',
    'health.ok': 'Healthy',
    'health.down': 'Disconnected',
    'health.unknown': 'Checking',
    'common.copy': 'Copy',
    'common.copied': 'Copied',
    'common.close': 'Close',
    'common.empty': 'No data.',
    'common.error': 'Something went wrong.',
    'common.retry': 'Retry',
    'common.expand': 'Expand',
    'common.collapse': 'Collapse',
    'common.loading': 'Loading…',
    'common.notFound': 'Page not found.',
    'common.notImplemented': 'Coming soon.',
    'runs.title': 'Runs',
    'run.title': 'Run dashboard',
    'service.title': 'Service',
    'logs.title': 'Traffic logs',
    'conformance.title': 'Conformance report',
  },
};

function readStored() {
  try {
    const v = globalThis.localStorage?.getItem(STORAGE_KEY);
    return LANGUAGES.includes(v) ? v : null;
  } catch {
    return null;
  }
}

let current = readStored() || 'ko';

/** @returns {'ko'|'en'} */
export function getLanguage() {
  return current;
}

/**
 * Sets and persists the UI language.
 * @param {'ko'|'en'} lang
 */
export function setLanguage(lang) {
  if (!LANGUAGES.includes(lang)) return;
  current = lang;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, lang);
  } catch {
    // storage unavailable (private mode, sandbox) — keep in memory only
  }
  if (globalThis.document?.documentElement) globalThis.document.documentElement.lang = lang;
  listeners.forEach((fn) => fn());
}

const listeners = new Set();
function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Merges page dictionaries ({ ko: {...}, en: {...} }) into the global messages.
 * @param {{ ko?: Record<string,string>, en?: Record<string,string> }} messages
 */
export function addMessages(messages) {
  for (const lang of LANGUAGES) {
    if (messages?.[lang]) Object.assign(MESSAGES[lang], messages[lang]);
  }
}

/** React hook: re-renders on language change; returns the current language. */
export function useLang() {
  return useSyncExternalStore(subscribe, getLanguage, getLanguage);
}

/**
 * Translates a key. Falls back to Korean, then to the key itself.
 * @param {string} key
 * @param {Record<string, string | number>} [vars] Values for {name} placeholders.
 * @returns {string}
 */
export function t(key, vars) {
  let text = MESSAGES[current]?.[key] ?? MESSAGES.ko[key] ?? key;
  if (vars) text = text.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m));
  return text;
}

export { MESSAGES, LANGUAGES };
