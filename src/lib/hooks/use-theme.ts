'use client';

import { useCallback } from 'react';

export type { ResolvedTheme, Theme } from '@/lib/theme/context';

import { useThemeContext, type ResolvedTheme, type Theme } from '@/lib/theme/context';

export interface ThemeControls {
  theme: Theme;
  resolved: ResolvedTheme;
  setTheme: (theme: Theme) => void;
  /** Flip to the opposite of the currently applied theme. */
  toggle: () => void;
}

/**
 * Typed accessor for the app's theme state. Components use this hook instead of
 * the provider directly, so the storage key and attribute name stay in
 * `src/lib/theme/bootstrap.ts`.
 *
 * `resolved` is only known after hydration; render theme-dependent markup
 * behind a mounted flag to keep server and client output identical.
 */
export function useTheme(): ThemeControls {
  const { theme: activeTheme, resolved, setTheme } = useThemeContext();

  const toggle = useCallback(
    () => setTheme(resolved === 'dark' ? 'light' : 'dark'),
    [resolved, setTheme],
  );

  return { theme: activeTheme, resolved, setTheme, toggle };
}
