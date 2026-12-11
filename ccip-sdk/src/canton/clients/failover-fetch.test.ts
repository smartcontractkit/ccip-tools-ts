import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { failoverFetch } from './failover-fetch.ts'

const A = 'https://eds-a.example'
const B = 'https://eds-b.example/prefix'

/** Records each request and answers with the next scripted outcome. */
function scripted(...outcomes: Array<number | Error | 'hang'>) {
  const seen: Array<{ url: string; method: string; body: string }> = []
  const fetch = async (request: Request): Promise<Response> => {
    seen.push({ url: request.url, method: request.method, body: await request.text() })
    const outcome = outcomes[seen.length - 1]
    if (outcome instanceof Error) throw outcome
    if (outcome === 'hang') {
      // Like a real fetch, reject at once if the signal was aborted before we got here.
      if (request.signal.aborted) throw request.signal.reason as Error
      return new Promise((_, reject) =>
        request.signal.addEventListener('abort', () => reject(request.signal.reason as Error)),
      )
    }
    return new Response(`status ${outcome}`, { status: outcome })
  }
  return { fetch, seen }
}

describe('failoverFetch', () => {
  it('returns the first response when it succeeds', async () => {
    const { fetch, seen } = scripted(200)
    const res = await failoverFetch([A, B], { subject: 'EDS', fetch })(new Request(`${A}/x`))
    assert.equal(res.status, 200)
    assert.deepEqual(
      seen.map((s) => s.url),
      [`${A}/x`],
    )
  })

  it('fails over on a 5xx, keeping the path and query', async () => {
    const { fetch, seen } = scripted(503, 200)
    const res = await failoverFetch([A, B], { subject: 'EDS', fetch })(
      new Request(`${A}/ccip/v1/global/message/send?x=1`),
    )
    assert.equal(res.status, 200)
    assert.deepEqual(
      seen.map((s) => s.url),
      [`${A}/ccip/v1/global/message/send?x=1`, `${B}/ccip/v1/global/message/send?x=1`],
    )
  })

  it('fails over on a network error', async () => {
    const { fetch, seen } = scripted(new TypeError('fetch failed'), 200)
    const res = await failoverFetch([A, B], { subject: 'EDS', fetch })(new Request(`${A}/x`))
    assert.equal(res.status, 200)
    assert.equal(seen.length, 2)
  })

  it('fails over when an attempt times out', async () => {
    const { fetch, seen } = scripted('hang', 200)
    const res = await failoverFetch([A, B], { subject: 'EDS', fetch, timeoutMs: 10 })(
      new Request(`${A}/x`),
    )
    assert.equal(res.status, 200)
    assert.equal(seen.length, 2)
  })

  it('does not fail over on a 4xx', async () => {
    const { fetch, seen } = scripted(404, 200)
    const res = await failoverFetch([A, B], { subject: 'EDS', fetch })(new Request(`${A}/x`))
    assert.equal(res.status, 404)
    assert.equal(seen.length, 1)
  })

  it("returns the last URL's response when every URL fails", async () => {
    const { fetch, seen } = scripted(502, 503)
    const res = await failoverFetch([A, B], { subject: 'EDS', fetch })(new Request(`${A}/x`))
    assert.equal(res.status, 503)
    assert.equal(seen.length, 2)
  })

  it("rethrows the last URL's error when every URL fails", async () => {
    const { fetch } = scripted(new TypeError('a down'), new TypeError('b down'))
    await assert.rejects(
      failoverFetch([A, B], { subject: 'EDS', fetch })(new Request(`${A}/x`)),
      /b down/,
    )
  })

  it('resends the request body on failover', async () => {
    const { fetch, seen } = scripted(500, 200)
    await failoverFetch([A, B], { subject: 'EDS', fetch })(
      new Request(`${A}/batch`, { method: 'POST', body: '{"ids":[1]}' }),
    )
    assert.deepEqual(
      seen.map((s) => [s.method, s.body]),
      [
        ['POST', '{"ids":[1]}'],
        ['POST', '{"ids":[1]}'],
      ],
    )
  })

  it('does not retry a request the caller aborted', async () => {
    const controller = new AbortController()
    const { fetch, seen } = scripted('hang', 200)
    const pending = failoverFetch([A, B], { subject: 'EDS', fetch })(
      new Request(`${A}/x`, { signal: controller.signal }),
    )
    controller.abort()
    await assert.rejects(pending)
    assert.equal(seen.length, 1)
  })

  it('logs each failover', async () => {
    const warnings: unknown[] = []
    const logger = { debug() {}, info() {}, error() {}, warn: (m: unknown) => warnings.push(m) }
    const { fetch } = scripted(503, 200)
    await failoverFetch([A, B], { subject: 'EDS', fetch, logger })(new Request(`${A}/x`))
    assert.equal(warnings.length, 1)
    assert.match(String(warnings[0]), /EDS https:\/\/eds-a\.example failed \(HTTP 503\)/)
  })
})
