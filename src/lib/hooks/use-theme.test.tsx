import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ThemeProvider } from '@/components/theme-provider';

import { useTheme } from './use-theme';

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
});

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  document.documentElement.style.removeProperty('color-scheme');
});

describe('useTheme', () => {
  it('reports the system choice without touching the document before a change', () => {
    // The first paint is the layout's job now (`THEME_BOOTSTRAP` runs in the
    // document head before React exists). The provider owns only what the user
    // picks, so mounting it must not rewrite the attribute behind the
    // bootstrap's back — doing so is what caused a flash of the wrong theme.
    const { result } = renderHook(() => useTheme(), { wrapper: ThemeProvider });

    expect(result.current.theme).toBe('system');
    expect(result.current.resolved).toBe('light');
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it('toggles to dark and back to light, updating the document attribute', () => {
    const { result } = renderHook(() => useTheme(), { wrapper: ThemeProvider });

    act(() => result.current.toggle());
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(result.current.resolved).toBe('dark');

    act(() => result.current.toggle());
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(result.current.resolved).toBe('light');
  });
});
