import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'

import { CCIPError, CCIPErrorCode } from '../errors/index.ts'
import { checkCantonReceiver } from './receiver-check.ts'

const RECEIVER = 'receiver::1220131b86f50178e6f7aabe62ef79e79b4964a526a1c557776409f448cbcd2406ce'
const EDS_URL = 'https://eds.example'

const jsonBody = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('checkCantonReceiver', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  // openapi-fetch invokes fetch with a single Request; normalize it for the stub.
  // Returns the array of seen requests, for assertions on URLs and bodies.
  const stubFetch = (respond: (req: { url: string; body?: string }) => Response) => {
    const seen: { url: string; body?: string }[] = []
    globalThis.fetch = mock.fn((async (input: unknown) => {
      let url = String(input)
      let body: string | undefined
      if (input instanceof Request) {
        url = input.url
        body = await input.text()
      }
      seen.push({ url, body })

      return respond({ url, body })
    }) as typeof globalThis.fetch)

    return seen
  }

  it('rejects invalid receiver party ids', async () => {
    await assert.rejects(
      () => checkCantonReceiver('canton:MainNet', 'not-a-party'),
      (error: unknown) => {
        assert.ok(error instanceof CCIPError)
        assert.equal((error as CCIPError).code, CCIPErrorCode.ADDRESS_INVALID)
        return true
      },
    )
  })

  it('rejects non-Canton chains', async () => {
    await assert.rejects(
      () => checkCantonReceiver(5009297550715157269n, RECEIVER),
      (error: unknown) => {
        assert.ok(error instanceof CCIPError)
        assert.equal((error as CCIPError).code, CCIPErrorCode.CHAIN_FAMILY_UNSUPPORTED)
        return true
      },
    )
  })

  it('throws when the chain has no EDS defaults and no URL is given', async () => {
    await assert.rejects(
      () => checkCantonReceiver('canton:LocalNet', RECEIVER),
      (error: unknown) => {
        assert.ok(error instanceof CCIPError)
        assert.equal((error as CCIPError).code, CCIPErrorCode.API_CLIENT_NOT_AVAILABLE)
        return true
      },
    )
  })

  it('resolves the EDS URL from chain defaults and returns a valid verdict', async () => {
    const seen = stubFetch(() =>
      jsonBody({ valid: true, packages: [{ name: 'ccip-core-v2', version: '2.1.0' }] }),
    )

    const result = await checkCantonReceiver('canton:MainNet', RECEIVER)

    assert.deepEqual(result, {
      status: 'valid',
      packages: [{ name: 'ccip-core-v2', version: '2.1.0' }],
    })
    const requestUrl = new URL(seen[0]!.url)
    assert.equal(requestUrl.protocol, 'https:')
    assert.equal(requestUrl.hostname, 'eds.ccip.chain.link')
  })

  it('returns an invalid verdict with missing packages and reason', async () => {
    const seen = stubFetch(() =>
      jsonBody({
        valid: false,
        packages: [{ name: 'ccip-core-v2', version: '2.1.0' }],
        missingPackages: ['ccip-runtime-v2', 'ccip-receiver-v2'],
        reason: 'receiver party is missing required packages: ccip-runtime-v2, ccip-receiver-v2',
      }),
    )

    const result = await checkCantonReceiver('canton:TestNet', RECEIVER, { edsUrl: EDS_URL })

    assert.equal(result.status, 'invalid')
    assert.deepEqual(result.missingPackages, ['ccip-runtime-v2', 'ccip-receiver-v2'])
    assert.deepEqual(result.packages, [{ name: 'ccip-core-v2', version: '2.1.0' }])
    assert.match(result.reason, /missing required packages/)
    const actualUrl = new URL(seen[0]!.url)
    const expectedBaseUrl = new URL(EDS_URL)
    assert.equal(actualUrl.origin, expectedBaseUrl.origin)
  })

  it('reports a 404 EDS as not-implemented', async () => {
    stubFetch(() => jsonBody({ error: 'receiver check not configured' }, 404))

    const result = await checkCantonReceiver('canton:MainNet', RECEIVER)
    assert.deepEqual(result, { status: 'not-implemented' })
  })

  it('reports unexpected statuses as unknown', async () => {
    stubFetch(() => new Response('server error', { status: 500 }))

    const result = await checkCantonReceiver('canton:MainNet', RECEIVER)
    assert.deepEqual(result, { status: 'unknown', reason: 'unexpected EDS response: HTTP 500' })
  })

  it('reports network failures as unknown', async () => {
    stubFetch(() => {
      throw new TypeError('fetch failed')
    })

    const result = await checkCantonReceiver('canton:MainNet', RECEIVER)
    assert.equal(result.status, 'unknown')
  })

  it('reports a stalled EDS request as unknown after the deadline', async () => {
    // Mimic fetch: never resolve, but reject with the signal's reason on abort.
    globalThis.fetch = mock.fn(((input: unknown) => {
      const signal = input instanceof Request ? input.signal : undefined
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }) as typeof globalThis.fetch)

    const result = await checkCantonReceiver('canton:MainNet', RECEIVER, { timeoutMs: 20 })

    assert.equal(result.status, 'unknown')
    assert.match((result as { reason?: string }).reason ?? '', /abort|timeout/i)
  })

  it('reports a 200 without a boolean valid field as unknown', async () => {
    for (const body of [{}, { valid: 'false' }]) {
      stubFetch(() => jsonBody(body))

      const result = await checkCantonReceiver('canton:MainNet', RECEIVER)

      assert.deepEqual(result, {
        status: 'unknown',
        reason: 'unexpected EDS response: 200 without a boolean `valid` field',
      })
    }
  })

  it('sends the receiver party in the request body', async () => {
    const seen = stubFetch((req) => {
      assert.equal(req.url, 'https://eds.ccip.chain.link/ccip/v1/global/message/receiverCheck')
      assert.deepEqual(JSON.parse(req.body!), { receiver: RECEIVER })

      return jsonBody({ valid: true, packages: [] })
    })

    const result = await checkCantonReceiver('canton:MainNet', RECEIVER)
    assert.equal(result.status, 'valid')
    assert.equal(seen.length, 1)
  })
})
