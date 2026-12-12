import { create } from 'zustand';

export type ThemePreference = 'light' | 'dark' | 'system';
const STORAGE_KEY = 'flowforge.theme';

function readPreference(): ThemePreference {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'system';
  } catch {
    return 'system';
  }
}

function systemDark(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
}

export function resolveTheme(pref: ThemePreference): 'light' | 'dark' {
  return pref === 'system' ? (systemDark() ? 'dark' : 'light') : pref;
}

function apply(pref: ThemePreference): void {
  document.documentElement.classList.toggle('dark', resolveTheme(pref) === 'dark');
}

interface ThemeState {
  preference: ThemePreference;
  resolved: 'light' | 'dark';
  setPreference: (p: ThemePreference) => void;
}

export const useTheme = create<ThemeState>((set) => ({
  preference: 'system',
  resolved: 'light',
  setPreference: (preference) => {
    try {
      localStorage.setItem(STORAGE_KEY, preference);
    } catch {
      /* storage may be unavailable (private mode); the choice then lasts for this tab */
    }
    apply(preference);
    set({ preference, resolved: resolveTheme(preference) });
  },
}));

/** Applies the stored theme before first render and follows OS changes while on "system". */
export function initTheme(): void {
  const preference = readPreference();
  apply(preference);
  useTheme.setState({ preference, resolved: resolveTheme(preference) });
  if (typeof matchMedia === 'function') {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      const { preference: current } = useTheme.getState();
      if (current === 'system') {
        apply('system');
        useTheme.setState({ resolved: resolveTheme('system') });
      }
    });
  }
}
