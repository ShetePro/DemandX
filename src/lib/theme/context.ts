'use client';

import { createContext, useContext } from 'react';

/** Theme the user picked; `system` follows the OS preference. */
export type Theme = 'light' | 'dark' | 'system';

/** Theme actually applied to the document. */
export type ResolvedTheme = 'light' | 'dark';

export interface ThemeContextValue {
  theme: Theme;
  resolved: ResolvedTheme;
  setTheme: (theme: Theme) => void;
}

/**
 * The theme context object lives in `lib` so both the provider (a component)
 * and the hooks layer can import it; a `lib` file may not depend on a component.
 */
export const ThemeContext = createContext<ThemeContextValue | null>(null);

export function useThemeContext(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (value === null) throw new Error('useTheme 必须在 ThemeProvider 内使用');
  return value;
}
