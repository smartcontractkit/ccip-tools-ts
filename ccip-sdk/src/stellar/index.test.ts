import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type rpc, type xdr, Address } from '@stellar/stellar-sdk'

import { CCIPVersionUnsupportedError } from '../errors/index.ts'
import { EVMChain as _EVMChain } from '../evm/index.ts'
import { type ChainFamily, type NetworkInfo, networkInfo } from '../networks.ts'
import { SorobanClient } from './client.ts'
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
import { STELLAR_STAGING } from './staging.test.data.ts'
import { StellarChain } from './index.ts'

const S = STELLAR_STAGING
const SEL = S.sepolia.chainSelector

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
