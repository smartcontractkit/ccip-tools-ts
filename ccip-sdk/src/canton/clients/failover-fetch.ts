import type { Logger } from '../../types.ts'

/** Per-attempt timeout before failing over to the next base URL; the last URL gets none. */
export const FAILOVER_ATTEMPT_TIMEOUT_MS = 10_000

/** Options for {@link failoverFetch}. */
export interface FailoverFetchOptions {
  /** Human-readable client name used in log messages (e.g. `'EDS'`). */
  subject: string
  /** Logger for failover warnings. */
  logger?: Logger
  /** `fetch` implementation; defaults to `globalThis.fetch`. */
  fetch?: (request: Request) => Promise<Response>
  /** Per-attempt timeout in ms; defaults to {@link FAILOVER_ATTEMPT_TIMEOUT_MS}. */
  timeoutMs?: number
}

/**
 * Re-targets `url` from base URL `from` to base URL `to`, keeping the path
 * below the base and the query string.
 */
function rebase(url: string, from: string, to: string): string {
  const target = new URL(url)
  const fromPath = new URL(from).pathname.replace(/\/$/, '')
  const rebased = new URL(to)
  rebased.pathname = rebased.pathname.replace(/\/$/, '') + target.pathname.slice(fromPath.length)
  rebased.search = target.search
  return rebased.toString()
}

/**
 * Builds a `fetch` for `openapi-fetch` clients that tries each base URL in
 * order: the client is created with `baseUrls[0]`, and a request that fails is
 * re-sent to the same path on the next base URL.
 *
 * Fails over on network errors, per-attempt timeouts
 * ({@link FAILOVER_ATTEMPT_TIMEOUT_MS}) and 5xx responses. Any other response,
 * 4xx included, is a real answer and returned as is. The last base URL's
 * response or error is returned unchanged. A caller abort is never retried.
 *
 * Only for idempotent APIs (e.g. EDS, which is read-only): a request may reach
 * more than one base URL.
 *
 * @param baseUrls - Base URLs in priority order; must be non-empty.
 * @param opts - See {@link FailoverFetchOptions}.
 * @returns A `fetch` for `createClient`'s `fetch` option.
 */
export function failoverFetch(
  baseUrls: readonly [string, ...string[]],
  opts: FailoverFetchOptions,
): (request: Request) => Promise<Response> {
  const doFetch = opts.fetch ?? ((request: Request) => globalThis.fetch(request))
  const [primary] = baseUrls

  return async (request: Request): Promise<Response> => {
    // A Request body can be read only once; buffer it so each attempt can resend it.
    const body =
      request.method === 'GET' || request.method === 'HEAD'
        ? undefined
        : await request.arrayBuffer()

    let lastError: unknown
    for (const [i, baseUrl] of baseUrls.entries()) {
      const isLast = i === baseUrls.length - 1
      const signal = isLast
        ? request.signal
        : AbortSignal.any([
            request.signal,
            AbortSignal.timeout(opts.timeoutMs ?? FAILOVER_ATTEMPT_TIMEOUT_MS),
          ])
      try {
        const response = await doFetch(
          new Request(rebase(request.url, primary, baseUrl), {
            method: request.method,
            headers: request.headers,
            body,
            signal,
          }),
        )
        if (response.status < 500 || isLast) return response
        // Release the connection before moving on.
        await response.body?.cancel()
        lastError = `HTTP ${response.status}`
      } catch (error) {
        if (isLast || request.signal.aborted) throw error
        lastError = error
      }
      opts.logger?.warn(
        `${opts.subject} ${baseUrl} failed (${String(lastError)}), failing over to ${baseUrls[i + 1]}`,
      )
    }
    // Unreachable: the last attempt always returns or throws.
    throw lastError
  }
}
