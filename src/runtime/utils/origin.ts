/**
 * Origin validation shared by the config schema and the peers capability. It lives in its own
 * module because `contract.ts` cannot import `config/schema.ts`: the config schema imports the
 * capability schema, which imports the contract.
 */

/** An HTTP(S) origin with no credentials, path, query, or fragment. */
export function isHttpOrigin(value: string): boolean {
  const url = URL.parse(value);
  if (!url) return false;
  return (
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash
  );
}

export const originHint =
  "must be an HTTP or HTTPS origin without a path, query, or fragment, for example https://colonist.example.test.";

/**
 * The origin a URL belongs to, dropping its path, query, and fragment.
 *
 * `LITELLM_BASE_URL` carries the OpenAI-compatible `/v1` prefix while the A2A routing path
 * (`/a2a/<agent>`) lives at the origin, so the two cannot be built by concatenating strings: the
 * prefix has to be parsed away. A value that is not an HTTP(S) URL is rejected rather than
 * silently coerced.
 */
export function httpOriginOf(value: string): URL {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol)) {
    throw new Error(`${value} is not an HTTP or HTTPS URL.`);
  }
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
}
