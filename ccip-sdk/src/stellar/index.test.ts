import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type rpc, type xdr, Address } from '@stellar/stellar-sdk'
import { getAddress as toEvmAddress } from 'ethers'

import { CCIPVersionUnsupportedError } from '../errors/index.ts'
import { EVMChain as _EVMChain } from '../evm/index.ts'
import type { CCIPMessage_V2_0 } from '../evm/messages.ts'
import { type ChainFamily, type NetworkInfo, networkInfo } from '../networks.ts'
import { ExecutionState } from '../types.ts'
import { SorobanClient } from './client.ts'
import { OFFRAMP_EXEC_STATE_CHANGED_TOPIC, ONRAMP_CCIP_MESSAGE_SENT_TOPIC } from './events.ts'
import {
  addressToScVal,
  boolToScVal,
  bytesToScVal,
  i128ToScVal,
  mapToScVal,
  stringToScVal,
  u32ToScVal,
  u64ToScVal,
  vecToScVal,
} from './scval.ts'
import {
  STAGING_EVM_TO_STELLAR_MESSAGE,
  STAGING_STELLAR_TO_EVM_MESSAGE,
  STELLAR_STAGING,
} from './staging.test.data.ts'
import { StellarChain } from './index.ts'

const S = STELLAR_STAGING
const SEL = S.sepolia.chainSelector

const SENT_FIXTURE = STAGING_STELLAR_TO_EVM_MESSAGE
const EXEC_FIXTURE = STAGING_EVM_TO_STELLAR_MESSAGE

const hexBytes = (hex: string) => new Uint8Array(Buffer.from(hex.replace(/^0x/, ''), 'hex'))
const padded32 = (hex20: string) => {
  const b = new Uint8Array(32)
  b.set(hexBytes(hex20), 12)
  return b
}

// Chain with a fake injected server dispatching view calls by contract + method name.
function chainWith(views: Record<string, xdr.ScVal>) {
  const server = {
    simulateTransaction: async (tx: unknown) => {
      const op = (tx as { operations: unknown[] }).operations[0] as {
        func: {
          invokeContract: {
            contractAddress: Parameters<typeof Address.fromScAddress>[0]
            functionName: { toString(): string }
          }
        }
      }
      const contract = Address.fromScAddress(op.func.invokeContract.contractAddress).toString()
      const method = op.func.invokeContract.functionName.toString()
      const retval = views[`${contract}.${method}`] ?? views[method]
      if (!retval) throw new Error(`unexpected view: ${contract}.${method}`)
      return { transactionData: {}, result: { retval } }
    },
  } as unknown as rpc.Server
  return new StellarChain(
    new SorobanClient(server, S.networkPassphrase),
    networkInfo(S.chainId) as NetworkInfo<typeof ChainFamily.Stellar>,
  )
}

const destConfigViews = (typeAndVersion = 'OnRamp-dev 2.0.0'): Record<string, xdr.ScVal> => ({
  [`${S.onramp}.type_and_version`]: stringToScVal(typeAndVersion),
  [`${S.feeQuoter}.type_and_version`]: stringToScVal('FeeQuoter 2.0.0'),
  get_dynamic_config: mapToScVal({
    fee_quoter: addressToScVal(S.feeQuoter),
    fee_aggregator: addressToScVal(S.feeAggregator),
  }),
  [`${S.onramp}.get_dest_chain_config`]: mapToScVal({
    router: addressToScVal(S.router),
    dest_chain_selector: u64ToScVal(SEL),
    address_bytes_length: u32ToScVal(20),
    token_receiver_allowed: boolToScVal(true),
    message_network_fee_usd_cents: u32ToScVal(10),
    token_network_fee_usd_cents: u32ToScVal(25),
    base_execution_gas_cost: u32ToScVal(175000),
    execution_fee_usd_cents: u32ToScVal(0),
    default_executor: addressToScVal(S.defaultExecutor),
    lane_mandated_ccvs: vecToScVal([]),
    default_ccvs: vecToScVal([addressToScVal(S.ccvResolver)]),
    off_ramp: bytesToScVal(hexBytes(S.sepolia.offramp)),
  }),
  [`${S.feeQuoter}.get_static_config`]: mapToScVal({
    max_fee_juels_per_msg: i128ToScVal(200000000000000000000n),
    link_token: addressToScVal(S.feeToken),
  }),
  [`${S.feeQuoter}.get_dest_chain_config`]: mapToScVal({
    is_enabled: boolToScVal(true),
    max_data_bytes: u32ToScVal(12451),
    max_per_msg_gas_limit: u32ToScVal(4000000),
    dest_gas_overhead: u32ToScVal(350000),
    dest_gas_per_payload_byte: u32ToScVal(16),
    default_token_fee_usd: u32ToScVal(50),
    default_token_dest_gas: u32ToScVal(50000),
    default_tx_gas_limit: u32ToScVal(200000),
    network_fee_usd_cents: u32ToScVal(100),
    link_premium_percent: u32ToScVal(90),
  }),
})

describe('StellarChain lane reads', () => {
  it('parses type_and_version leniently (-dev infix)', async () => {
    const chain = chainWith({ type_and_version: stringToScVal('Router-dev 2.0.0') })
    assert.deepEqual(await chain.typeAndVersion(S.router), [
      'RouterDev',
      '2.0.0',
      'Router-dev 2.0.0',
    ])
  })

  it('resolves onramp and offramps for the router', async () => {
    const chain = chainWith({
      get_onramp: addressToScVal(S.onramp),
      get_offramps: vecToScVal([
        mapToScVal({ source_chain_selector: u64ToScVal(SEL), offramp: addressToScVal(S.offramp) }),
        mapToScVal({
          source_chain_selector: u64ToScVal(1n),
          offramp: addressToScVal(S.ccvResolver),
        }),
      ]),
    })
    assert.equal(await chain.getOnRampForRouter(S.router, SEL), S.onramp)
    assert.deepEqual(await chain.getOffRampsForRouter(S.router, SEL), [S.offramp])
  })

  it('reads the onramp lane config with contract-native fields', async () => {
    const chain = chainWith(destConfigViews())
    const cfg = await chain.getOnRampConfig(S.onramp, SEL)
    assert.equal(cfg.typeAndVersion, 'OnRamp-dev 2.0.0')
    assert.equal(cfg.destChainSelector, SEL)
    assert.equal(cfg.router, S.router)
    assert.equal(cfg.feeQuoter, S.feeQuoter)
    assert.equal(cfg.feeAggregator, S.feeAggregator)
    assert.equal(cfg.addressBytesLength, 20)
    assert.equal(cfg.tokenReceiverAllowed, true)
    assert.equal(cfg.messageNetworkFeeUsdCents, 10)
    assert.equal(cfg.tokenNetworkFeeUsdCents, 25)
    assert.equal(cfg.baseExecutionGasCost, 175000)
    assert.equal(cfg.executionFeeUsdCents, 0)
    assert.equal(cfg.defaultExecutor, S.defaultExecutor)
    assert.deepEqual(cfg.laneMandatedCCVs, [])
    assert.deepEqual(cfg.defaultCCVs, [S.ccvResolver])
    // off_ramp is raw dest-family bytes, rendered in the dest family's format
    assert.equal(cfg.offRamp, S.sepolia.offramp)
    // feeQuoterConfig: the FeeQuoter's own static + dest views (EVM parity)
    assert.equal(cfg.feeQuoterConfig.typeAndVersion, 'FeeQuoter 2.0.0')
    assert.equal(cfg.feeQuoterConfig.maxFeeJuelsPerMsg, 200000000000000000000n)
    assert.equal(cfg.feeQuoterConfig.linkToken, S.feeToken)
    assert.equal(cfg.feeQuoterConfig.isEnabled, true)
    assert.equal(cfg.feeQuoterConfig.maxDataBytes, 12451)
    assert.equal(cfg.feeQuoterConfig.maxPerMsgGasLimit, 4000000)
    assert.equal(cfg.feeQuoterConfig.destGasOverhead, 350000)
    assert.equal(cfg.feeQuoterConfig.destGasPerPayloadByte, 16)
    assert.equal(cfg.feeQuoterConfig.defaultTokenFeeUsd, 50)
    assert.equal(cfg.feeQuoterConfig.defaultTokenDestGas, 50000)
    assert.equal(cfg.feeQuoterConfig.defaultTxGasLimit, 200000)
    assert.equal(cfg.feeQuoterConfig.networkFeeUsdCents, 100)
    assert.equal(cfg.feeQuoterConfig.linkPremiumPercent, 90)
    // --lane-version: 2.0-only family accepts 2.0/default, rejects 1.x
    assert.ok(await chain.getOnRampConfig(S.onramp, SEL, { version: '2.0.0' }))
    await assert.rejects(
      chain.getOnRampConfig(S.onramp, SEL, { version: '1.6.0' }),
      CCIPVersionUnsupportedError,
    )
  })

  it('reads the offramp lane config with contract-native fields', async () => {
    const chain = chainWith({
      [`${S.offramp}.type_and_version`]: stringToScVal('OffRamp-dev 2.0.0'),
      [`${S.offramp}.get_static_config`]: mapToScVal({
        chain_selector: u64ToScVal(S.chainSelector),
        rmn_proxy: addressToScVal(S.defaultExecutor),
        token_admin_registry: addressToScVal(S.tokenPool),
      }),
      [`${S.offramp}.get_source_chain_config`]: mapToScVal({
        router: addressToScVal(S.router),
        is_enabled: boolToScVal(true),
        on_ramps: vecToScVal([bytesToScVal(padded32(S.sepolia.onramp))]),
        default_ccvs: vecToScVal([addressToScVal(S.ccvResolver)]),
        lane_mandated_ccvs: vecToScVal([]),
      }),
      [`${S.defaultExecutor}.get_rmn`]: addressToScVal(S.ccvResolver),
    })
    const cfg = await chain.getOffRampConfig(S.offramp, SEL)
    assert.equal(cfg.typeAndVersion, 'OffRamp-dev 2.0.0')
    assert.equal(cfg.sourceChainSelector, SEL)
    assert.equal(cfg.localChainSelector, S.chainSelector)
    assert.equal(cfg.rmnProxy, S.defaultExecutor)
    assert.equal(cfg.rmn, S.ccvResolver)
    assert.equal(cfg.tokenAdminRegistry, S.tokenPool)
    assert.equal(cfg.router, S.router)
    assert.equal(cfg.isEnabled, true)
    assert.deepEqual(cfg.onRamps, [S.sepolia.onramp])
    assert.deepEqual(cfg.defaultCCVs, [S.ccvResolver])
    assert.deepEqual(cfg.laneMandatedCCVs, [])
  })
})

describe('StellarChain decodeMessage / decodeReceipt (fixtures)', () => {
  it('decodes the fixture CCIPMessageSent event into a V2_0 message', () => {
    const message = StellarChain.decodeMessage({
      topics: [ONRAMP_CCIP_MESSAGE_SENT_TOPIC],
      data: SENT_FIXTURE.valueXdr,
    }) as unknown as CCIPMessage_V2_0
    assert.ok(message)
    assert.equal(message.messageId, '0x' + SENT_FIXTURE.messageId)
    assert.equal(message.sequenceNumber, SENT_FIXTURE.sequenceNumber)
    assert.equal(message.messageNumber, SENT_FIXTURE.sequenceNumber)
    assert.equal(message.destChainSelector, S.sepolia.chainSelector)
    assert.equal(message.receiver, toEvmAddress(S.sepolia.receiver))
    assert.equal(message.onRampAddress, S.onramp)
    assert.equal(message.offRampAddress, toEvmAddress(S.sepolia.offramp))
    assert.equal(message.feeToken, S.feeToken)
    assert.equal(message.feeTokenAmount, 484600000n)
    assert.ok(Array.isArray(message.verifierBlobs))
    // the shared codec renders the wire's XDR sender via the width table
    assert.match(message.sender as string, /^G[A-Z2-7]{55}$/)
    // non-matching logs decode to undefined
    assert.equal(
      StellarChain.decodeMessage({ topics: ['other'], data: SENT_FIXTURE.valueXdr }),
      undefined,
    )
    assert.equal(
      StellarChain.decodeMessage({ topics: [ONRAMP_CCIP_MESSAGE_SENT_TOPIC], data: 'AA==' }),
      undefined,
    )
  })

  it('decodes the fixture ExecStateChanged event into a receipt', () => {
    const receipt = StellarChain.decodeReceipt({
      topics: [OFFRAMP_EXEC_STATE_CHANGED_TOPIC],
      data: EXEC_FIXTURE.event.valueXdr,
    })
    assert.ok(receipt)
    assert.equal(receipt.messageId, '0x' + EXEC_FIXTURE.messageId)
    assert.equal(receipt.sequenceNumber, EXEC_FIXTURE.sequenceNumber)
    assert.equal(receipt.state, ExecutionState.Success)
    assert.equal(receipt.sourceChainSelector, S.sepolia.chainSelector)
    assert.equal(receipt.messageHash, '0x' + EXEC_FIXTURE.messageId)
    assert.equal(receipt.returnData, undefined)
    assert.equal(
      StellarChain.decodeReceipt({ topics: ['other'], data: EXEC_FIXTURE.event.valueXdr }),
      undefined,
    )
  })
})

describe('StellarChain.getLogs', () => {
  const EVENT_A = {
    id: '0000000000000042-0000000000',
    ledger: 42,
    ledgerCloseTime: '1700000005',
    contractId: S.onramp,
    topics: [ONRAMP_CCIP_MESSAGE_SENT_TOPIC],
    valueXdr: SENT_FIXTURE.valueXdr,
    txHash: 'ab'.repeat(32),
    index: 0,
  }
  const EVENT_B = { ...EVENT_A, id: '0000000000000042-0000000001', index: 1 }

  function chainWithEvents(calls: unknown[], events: unknown[]) {
    const chain = chainWith({})
    const client = (chain as unknown as { client: SorobanClient }).client
    ;(client as { getEventsInRange: unknown }).getEventsInRange = async function* (args: unknown) {
      calls.push(args)
      for (const ev of events) yield ev
    }
    ;(client as { getLatestLedger: unknown }).getLatestLedger = async () => ({
      number: 42,
      timestamp: 1700000005,
    })
    return chain
  }

  it('maps events to ChainLog and generic topic names to family topics', async () => {
    const calls: unknown[] = []
    const chain = chainWithEvents(calls, [EVENT_A, EVENT_B])
    const logs = []
    for await (const log of chain.getLogs({
      startBlock: 42,
      address: S.onramp,
      topics: ['ExecutionStateChanged', 'CCIPMessageSent', 'CCIPSendRequested'],
    }))
      logs.push(log)
    assert.equal(logs.length, 2)
    assert.equal(logs[0]!.address, S.onramp)
    assert.deepEqual(logs[0]!.topics, [ONRAMP_CCIP_MESSAGE_SENT_TOPIC])
    assert.equal(logs[0]!.data, SENT_FIXTURE.valueXdr)
    assert.equal(logs[0]!.blockNumber, 42)
    assert.equal(logs[0]!.blockTimestamp, 1700000005)
    assert.equal(logs[0]!.transactionHash, 'ab'.repeat(32))
    assert.equal(logs[0]!.index, 0)
    assert.deepEqual(calls[0], {
      startLedger: 42,
      endLedger: 42,
      contractIds: [S.onramp],
      topicSymbols: [OFFRAMP_EXEC_STATE_CHANGED_TOPIC, ONRAMP_CCIP_MESSAGE_SENT_TOPIC],
    })
  })

  it('floors the scan at since.blockNumber and skips events at or below since.index', async () => {
    const calls: unknown[] = []
    const chain = chainWithEvents(calls, [EVENT_A, EVENT_B])
    const logs = []
    for await (const log of chain.getLogs({
      startTime: 999_995, // ignored: since is a stronger floor
      since: { blockNumber: 42, index: 0 },
    }))
      logs.push(log)
    assert.deepEqual(
      logs.map((l) => l.index),
      [1],
    )
    assert.equal((calls[0] as { startLedger: number }).startLedger, 42)
  })

  it('estimates the start ledger from startTime (~5s ledgers) when no since is given', async () => {
    const calls: unknown[] = []
    const chain = chainWithEvents(calls, [EVENT_A])
    for await (const _ of chain.getLogs({ startTime: 999_995 })) void _
    // latest (42, ts 1700000005) → 42 - ceil((1700000005 - 999995) / 5) → clamped to 1
    assert.equal((calls[0] as { startLedger: number }).startLedger, 1)
  })
})
