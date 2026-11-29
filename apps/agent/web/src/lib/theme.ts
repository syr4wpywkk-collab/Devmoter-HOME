export type ThemePref = 'system' | 'light' | 'dark';

/** Shares the theme key with HOME so both surfaces follow one preference. */
const KEY = 'devmoter.theme';

export function loadTheme(): ThemePref {
  const v = localStorage.getItem(KEY);
  return v === 'light' || v === 'dark' ? v : 'system';
}

export function followSystemTheme(): void {
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(loadTheme()));
}

export function applyTheme(pref: ThemePref): void {
  localStorage.setItem(KEY, pref);
  const dark = pref === 'dark' || (pref === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
