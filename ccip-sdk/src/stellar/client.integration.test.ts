import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { xdr } from '@stellar/stellar-sdk'

import { useResource } from '../../../scripts/useResource.ts'
import { CCIPTransactionNotFoundError } from '../errors/index.ts'
import { SorobanClient } from './client.ts'
import { addressFromScVal, stringFromScVal, vecFromScVal } from './scval.ts'
import { STELLAR_STAGING } from './staging.test.data.ts'

// Live checks against the shared staging lane (public RPC); runs in test:live, skipped by
// SKIP_INTEGRATION_TESTS.
const skip = !!process.env.SKIP_INTEGRATION_TESTS
await useResource(['stellar-testnet'])

describe('SorobanClient (shared staging)', { skip }, () => {
  it('identifies the network from the RPC', async () => {
    const client = await SorobanClient.fromUrl(STELLAR_STAGING.rpcUrl)
    assert.equal(client.networkPassphrase, STELLAR_STAGING.networkPassphrase)
    assert.equal(client.chainId, STELLAR_STAGING.chainId)
  })

  it('reads fee tokens and component versions via view', async () => {
    const client = await SorobanClient.fromUrl(STELLAR_STAGING.rpcUrl)
    const feeTokens = vecFromScVal(
      await client.view(STELLAR_STAGING.feeQuoter, 'get_fee_tokens'),
    ).map(addressFromScVal)
    assert.deepEqual(feeTokens, [STELLAR_STAGING.feeToken])
    const tnv = stringFromScVal(await client.view(STELLAR_STAGING.router, 'type_and_version'))
    assert.match(tnv, /2\.0\.0$/)
  })

  it('maps the latest ledger to BlockInfo', async () => {
    const client = await SorobanClient.fromUrl(STELLAR_STAGING.rpcUrl)
    const { number, timestamp } = await client.getLatestLedger()
    assert.ok(number > 0 && timestamp > 0)
  })

  it('gets a recent lane transaction and rejects a bogus hash', async () => {
    const client = await SorobanClient.fromUrl(STELLAR_STAGING.rpcUrl)
    // Fixture txs age out of RPC retention; resolve a recent one from the lane's own events
    // (≤10k-ledger window per the confirmed getEvents wide-range quirk).
    const latest = (await client.server.getLatestLedger()).sequence
    const events = (
      await client.server.getEvents({
        startLedger: Math.max(1, latest - 10_000),
        filters: [
          {
            type: 'contract',
            contractIds: [STELLAR_STAGING.onramp],
            topics: [[xdr.ScVal.scvSymbol('onramp_2_0_CCIPMessageSent').toXDR('base64')]],
          },
        ],
        limit: 100,
      })
    ).events
    assert.ok(events.length > 0, 'no recent onramp_2_0_CCIPMessageSent events')
    const tx = await client.getTransaction(events.at(-1)!.txHash)
    assert.equal(tx.status, 'SUCCESS')
    await assert.rejects(client.getTransaction('ab'.repeat(32)), CCIPTransactionNotFoundError)
  })
})
