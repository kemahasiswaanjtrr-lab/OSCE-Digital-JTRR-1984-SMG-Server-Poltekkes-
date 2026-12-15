import type { ProdiId } from '../types/osce';

export type ThemeMode = 'light' | 'dark';
export type AdminTabKey =
  | 'timer'
  | 'stations'
  | 'questions'
  | 'students'
  | 'plotting'
  | 'recap'
  | 'evaluation';

const THEME_COOKIE = 'osce_theme';
const ADMIN_TAB_COOKIE = 'osce_admin_tab';
const ADMIN_PRODI_COOKIE = 'osce_admin_prodi';
const ONE_YEAR_SECONDS = 31536000;

export function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const cookies = document.cookie ? document.cookie.split('; ') : [];
  for (const entry of cookies) {
    const eqIdx = entry.indexOf('=');
    if (eqIdx < 0) continue;
    const key = decodeURIComponent(entry.slice(0, eqIdx));
    if (key === name) {
      return decodeURIComponent(entry.slice(eqIdx + 1));
    }
  }
  return null;
}

export function writeCookie(name: string, value: string, maxAgeSeconds = ONE_YEAR_SECONDS): void {
  if (typeof document === 'undefined') return;
  const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const parts = [
    `${encodeURIComponent(name)}=${encodeURIComponent(value)}`,
    'path=/',
    `max-age=${maxAgeSeconds}`,
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  document.cookie = parts.join('; ');
}

export function getInitialTheme(): ThemeMode {
  const saved = readCookie(THEME_COOKIE);
  return saved === 'dark' ? 'dark' : 'light';
}

export function applyTheme(mode: ThemeMode): void {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    if (mode === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    root.style.colorScheme = mode;
  }
  writeCookie(THEME_COOKIE, mode);
}

const VALID_ADMIN_TABS: AdminTabKey[] = [
  'timer',
  'stations',
  'questions',
  'students',
  'plotting',
  'recap',
  'evaluation',
];

export function getInitialAdminTab(): AdminTabKey {
  const saved = readCookie(ADMIN_TAB_COOKIE) as AdminTabKey | null;
  return saved && VALID_ADMIN_TABS.includes(saved) ? saved : 'timer';
}

export function saveAdminTab(tab: AdminTabKey): void {
  writeCookie(ADMIN_TAB_COOKIE, tab);
}

export function getInitialAdminProdi(fallback: ProdiId = 'radiologi'): ProdiId {
  const saved = readCookie(ADMIN_PRODI_COOKIE);
  if (saved === 'radiologi' || saved === 'trp') return saved;
  return fallback;
}

export function saveAdminProdi(prodiId: ProdiId): void {
  writeCookie(ADMIN_PRODI_COOKIE, prodiId);
}
