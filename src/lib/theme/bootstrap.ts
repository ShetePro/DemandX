/**
 * The theme bootstrap that must run before first paint.
 *
 * `next-themes` renders its inline `<script>` from a **client** component, and
 * React 19 refuses to execute a script rendered during a client render — it
 * logs「Encountered a script tag while rendering React component」 on every
 * page. Moving the same bootstrap into the server layout keeps the
 * flash-of-wrong-theme fix and removes the warning, because a server-rendered
 * `<script>` is ordinary HTML the browser executes.
 *
 * This file has no dependencies so it can be inlined into the document.
 */

export const THEME_STORAGE_KEY = 'theme';

/** Attribute the CSS reads; `[data-theme='dark']` is the only dark switch. */
export const THEME_ATTRIBUTE = 'data-theme';

const DARK_QUERY = '(prefers-color-scheme: dark)';

/**
 * Runs before paint: it reads the stored choice (or the OS preference when the
 * stored choice is `system`), then sets the attribute and `color-scheme`.
 *
 * Kept as a string because it is injected with `dangerouslySetInnerHTML` — the
 * one place in this app where that is correct, since the payload is a constant
 * defined here rather than anything user-supplied.
 */
export const THEME_BOOTSTRAP = `(function(){try{
var key='${THEME_STORAGE_KEY}',attr='${THEME_ATTRIBUTE}';
var stored=null;try{stored=localStorage.getItem(key)}catch(e){}
var resolved=stored==='light'||stored==='dark'?stored:
  (window.matchMedia&&window.matchMedia('${DARK_QUERY}').matches?'dark':'light');
document.documentElement.setAttribute(attr,resolved);
document.documentElement.style.colorScheme=resolved;
}catch(e){}})();`;

/** Resolve a stored choice against the OS preference; `system` wins when unset. */
export function resolveTheme(
  stored: string | null,
  prefersDark: boolean,
): 'light' | 'dark' {
  if (stored === 'light' || stored === 'dark') return stored;
  return prefersDark ? 'dark' : 'light';
}
