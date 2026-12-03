'use client';

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';

import {
  resolveTheme,
  THEME_ATTRIBUTE,
  THEME_STORAGE_KEY,
} from '@/lib/theme/bootstrap';
import { ThemeContext, type ResolvedTheme, type Theme } from '@/lib/theme/context';

const DARK_QUERY = '(prefers-color-scheme: dark)';

function readStored(): Theme {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

function prefersDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(DARK_QUERY).matches;
}

/**
 * Theme state for the app.
 *
 * `next-themes` used to provide this, but it renders its bootstrap `<script>`
 * from a client component, and React 19 refuses to run a script rendered on the
 * client — logging 「Encountered a script tag while rendering React component」
 * on every page. The bootstrap now lives in the server layout
 * (`src/lib/theme/bootstrap.ts`), and this provider only owns the interactive
 * part: what the user picked, and applying it when they change it.
 *
 * The first paint is already correct (the bootstrap set the attribute), so the
 * initial state is read from the DOM rather than recomputed.
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  // `useSyncExternalStore` is the mount probe: it reports `false` for the server
  // render and the hydration pass, and `true` once the client owns the tree.
  // The stored choice is undefined before that, so server and client output are
  // identical during hydration.
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );

  const [theme, setThemeState] = useState<Theme>('system');

  useEffect(() => {
    if (!mounted) return;
    // Read once the client owns the tree: the layout's bootstrap already applied
    // the value, so this only mirrors it into React state.
    const stored = readStored();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mirrors the value the bootstrap already applied
    setThemeState(stored);
  }, [mounted]);

  const resolved: ResolvedTheme = mounted
    ? theme === 'system'
      ? prefersDark()
        ? 'dark'
        : 'light'
      : theme
    : 'light';

  const apply = useCallback((next: ResolvedTheme) => {
    document.documentElement.setAttribute(THEME_ATTRIBUTE, next);
    document.documentElement.style.colorScheme = next;
  }, []);

  const setTheme = useCallback(
    (next: Theme) => {
      setThemeState(next);
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // A blocked storage must not break the toggle for this session.
      }
      apply(resolveTheme(next, prefersDark()));
    },
    [apply],
  );

  // Follow the OS while the stored choice is `system`.
  useEffect(() => {
    if (!mounted || theme !== 'system') return;
    const media = window.matchMedia(DARK_QUERY);
    const onChange = (): void => apply(media.matches ? 'dark' : 'light');
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [apply, mounted, theme]);

  const value = useMemo<{ theme: Theme; resolved: ResolvedTheme; setTheme: (theme: Theme) => void }>(
    () => ({ theme, resolved, setTheme }),
    [resolved, setTheme, theme],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
