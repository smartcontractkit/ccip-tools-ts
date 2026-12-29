import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { xdr } from '@stellar/stellar-sdk'
import { keccak256 } from 'ethers'

import { useResource } from '../../../scripts/useResource.ts'
import { EVMChain as _EVMChain } from '../evm/index.ts'
import type { CCIPMessage_V2_0 } from '../evm/messages.ts'
import { ExecutionState } from '../types.ts'
import type { SorobanClient } from './client.ts'
import { STELLAR_STAGING } from './staging.test.data.ts'
import { StellarChain } from './index.ts'

// Live show paths against shared staging; runs in test:live, skipped by SKIP_INTEGRATION_TESTS.
const skip = !!process.env.SKIP_INTEGRATION_TESTS
await useResource(['stellar-testnet'])

const S = STELLAR_STAGING

async function latestEvent(chain: StellarChain, contractId: string, topic: string) {
  const client = (chain as unknown as { client: SorobanClient }).client
  const latest = (await client.getLatestLedger()).number
  const events = (
    await client.server.getEvents({
      startLedger: Math.max(1, latest - 10_000),
      filters: [
        {
          type: 'contract',
          contractIds: [contractId],
          topics: [[xdr.ScVal.scvSymbol(topic).toXDR('base64')]],
        },
      ],
      limit: 100,
    })
  ).events
  assert.ok(events.length > 0, `no recent ${topic} events`)
  return events.at(-1)!
}

describe('show paths (shared staging)', { skip }, () => {
  it('getMessagesInTx decodes a recent Stellar→EVM send', async () => {
    const chain = await StellarChain.fromUrl(S.rpcUrl)
    const ev = await latestEvent(chain, S.onramp, 'onramp_2_0_CCIPMessageSent')
    const requests = await chain.getMessagesInTx(ev.txHash)
    assert.equal(requests.length, 1)
    const { lane, message, log, tx } = requests[0]!
    const v2 = message as unknown as CCIPMessage_V2_0
    assert.equal(v2.messageId, keccak256(v2.encodedMessage))
    assert.equal(lane.destChainSelector, S.sepolia.chainSelector)
    assert.ok(message.sequenceNumber > 0n)
    assert.equal(message.feeToken, S.feeToken)
    assert.ok(message.feeTokenAmount > 0n)
    assert.equal(log.address, S.onramp)
    assert.equal(tx.hash, ev.txHash)
    assert.ok(tx.timestamp > 0)
  })

  it('getExecutionReceipts finds a recent EVM→Stellar execution', async () => {
    const chain = await StellarChain.fromUrl(S.rpcUrl)
    const ev = await latestEvent(chain, S.offramp, 'offramp_2_0_ExecStateChanged')
    const messageId = (await import('./events.ts')).parseExecStateChangedEvent(
      ev.value as xdr.ScVal,
    ).messageId
    const receipts = []
    for await (const exec of chain.getExecutionReceipts({
      offRamp: S.offramp,
      messageId: '0x' + messageId,
      startBlock: Math.max(1, ev.ledger - 200),
    }))
      receipts.push(exec)
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0]!.receipt.messageId, '0x' + messageId)
    assert.equal(receipts[0]!.receipt.state, ExecutionState.Success)
    assert.equal(receipts[0]!.receipt.sourceChainSelector, S.sepolia.chainSelector)
  })

  it('getBlockInfo treats finalized as latest', async () => {
    const chain = await StellarChain.fromUrl(S.rpcUrl)
    const [latest, finalized] = await Promise.all([
      chain.getBlockInfo('latest'),
      chain.getBlockInfo('finalized'),
    ])
    assert.equal(latest.number, finalized.number)
  })
})
