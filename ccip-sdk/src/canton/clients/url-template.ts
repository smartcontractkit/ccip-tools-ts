import { type CCIPErrorCode, CCIPError } from '../../errors/index.ts'

/**
 * Placeholder in URL-map values that is replaced with the resolved party ID
 * (e.g. `'https://eds.url.example.com/external/{party}'`). OpenAPI-style, matching the
 * path params used by `openapi-fetch`.
 */
export const PARTY_URL_PLACEHOLDER = '{party}'

/**
 * Resolves the base URL for a party from a `party => URL` map.
 *
 * Resolution order:
 * 1. exact entry for the party;
 * 2. the `'${PARTY_URL_PLACEHOLDER}'` wildcard, whose value is a URL template
 *    applied to any known party (e.g. DA Registry URLs embedding the party);
 * 3. the `'*'` plain wildcard (EDS: used when the party is unknown, i.e. for
 *    opaque hashed `InstanceAddress`es).
 *
 * `${PARTY_URL_PLACEHOLDER}` is substituted in whichever value matched, whenever
 * the party is known. If the matched value contains the placeholder but no party
 * is available, an error is thrown instead of producing a broken URL.
 *
 * @param urls - Map from party ID (or wildcard) to base URL.
 * @param party - Resolved party ID, or `undefined` when it cannot be determined.
 * @param opts - `code`: {@link CCIPErrorCode} for the thrown {@link CCIPError};
 * `subject`: human-readable client name used in error messages (e.g. `'EDS'`).
 * @throws {@link CCIPError} with `opts.code` when no URL resolves or the
 * placeholder cannot be substituted.
 */
export function resolvePartyUrl(
  urls: Record<string, string>,
  party: string | undefined,
  opts: { code: CCIPErrorCode; subject: string },
): string {
  return resolvePartyUrls(urls, party, opts)[0]
}

/**
 * Like {@link resolvePartyUrl}, but a map value may also be a list of base URLs
 * in priority order (failover targets); a plain string is a one-element list.
 * The placeholder is substituted in every URL of the matched entry.
 *
 * @param urls - Map from party ID (or wildcard) to a base URL or list of base URLs.
 * @param party - Resolved party ID, or `undefined` when it cannot be determined.
 * @param opts - Same as {@link resolvePartyUrl}.
 * @returns The non-empty list of resolved base URLs.
 * @throws {@link CCIPError} with `opts.code` when no URL resolves or the
 * placeholder cannot be substituted.
 */
export function resolvePartyUrls(
  urls: Record<string, string | readonly string[]>,
  party: string | undefined,
  opts: { code: CCIPErrorCode; subject: string },
): [string, ...string[]] {
  const value =
    party != null && party !== ''
      ? (urls[party] ?? urls[PARTY_URL_PLACEHOLDER] ?? urls['*'])
      : urls['*']
  const values = typeof value === 'string' ? [value] : (value ?? [])
  if (!values.length || values.some((url) => !url)) {
    throw new CCIPError(
      opts.code,
      `No ${opts.subject} URL configured for party ${party || '(unknown)'}`,
      { context: { party } },
    )
  }
  return values.map((url) => {
    if (!url.includes(PARTY_URL_PLACEHOLDER)) return url
    if (!party) {
      throw new CCIPError(
        opts.code,
        `${opts.subject} URL contains a ${PARTY_URL_PLACEHOLDER} placeholder but the party is unknown`,
        { context: { url } },
      )
    }
    return url.replaceAll(PARTY_URL_PLACEHOLDER, party)
  }) as [string, ...string[]]
}
