/**
 * Where sign-in may send a person back to: a path on this site, and nothing else.
 *
 * It was a short list of pages once (/viewer, /admin, /checkout), which dropped every
 * other address, so someone who signed in from a shared document (/s/…, /c/…, /p/…, /f/…)
 * was left on the account page instead of the file they came for.
 *
 * One leading slash, never "//" or "/\" (another host), no backslash or control character
 * anywhere (a browser strips a tab or newline, turning "/\t/host" into "//host"), and not
 * the API, whose addresses act when followed.
 */
export const SAFE_NEXT = /^\/(?![/\\])(?!api(?:[/?#]|$))[^\\\u0000-\u001f\u007f]{0,2000}$/;

export const safeNext = (value: unknown): string | null =>
  typeof value === "string" && SAFE_NEXT.test(value) ? value : null;
