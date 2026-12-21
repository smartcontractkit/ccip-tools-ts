import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { ZeroAddress, getAddress, hexlify, makeError, randomBytes } from 'ethers'

import { LaneFeature } from '../chain.ts'
import {
  type FinalityAllowed,
  NO_EXECUTION_ADDRESS,
  intersectFinalityAllowed,
} from '../extra-args.ts'
import { ChainFamily, NetworkType } from '../networks.ts'
import { CCIPVersion } from '../types.ts'
import { defaultAbiCoder, interfaces } from './const.ts'
import { EVMChain } from './index.ts'

const DEST = 10344971235874465080n // base-sepolia
const ROUTER = getAddress(hexlify(randomBytes(20)))
const TYPE_AND_VERSION_SEL = interfaces.OnRamp_v2_0.getFunction('typeAndVersion')!.selector
const DEST_CONFIG_SEL = interfaces.OnRamp_v2_0.getFunction('getDestChainConfig')!.selector
const OUTBOUND_IMPL_SEL = interfaces.VersionedVerifierResolver_v2_0.getFunction(
  'getOutboundImplementation',
)!.selector
const ALLOWED_FINALITY_SEL = interfaces.CommitteeVerifier_v2_0.getFunction(
  'getAllowedFinalityConfig',
)!.selector

describe('intersectFinalityAllowed', () => {
  it('keeps the larger non-zero depth', () => {
    assert.deepEqual(intersectFinalityAllowed({ finalityDepth: 1 }, { finalityDepth: 32 }), {
      finalityDepth: 32,
    })
  })

  it('returns zero when either side disables non-zero depth', () => {
    assert.deepEqual(intersectFinalityAllowed({ finalityDepth: 0 }, { finalityDepth: 32 }), {
      finalityDepth: 0,
    })
    assert.deepEqual(intersectFinalityAllowed({ finalityDepth: 32 }, { finalityDepth: 0 }), {
      finalityDepth: 0,
    })
  })

  it('allows safe only when both sides allow it', () => {
    assert.deepEqual(
      intersectFinalityAllowed(
        { finalityDepth: 1, finalitySafe: true },
        { finalityDepth: 32, finalitySafe: true },
      ),
      { finalityDepth: 32, finalitySafe: true },
    )
    assert.deepEqual(
      intersectFinalityAllowed({ finalityDepth: 1 }, { finalityDepth: 32, finalitySafe: true }),
      { finalityDepth: 32 },
    )
  })

  it('does not constrain an absent side', () => {
    assert.deepEqual(intersectFinalityAllowed(undefined, { finalityDepth: 32 }), {
      finalityDepth: 32,
    })
  })
})

function laneChain(
  ccvFinality?: Partial<FinalityAllowed>,
  poolFinality?: Partial<FinalityAllowed>,
) {
  const onRamp = getAddress(hexlify(randomBytes(20)))
  const token = getAddress(hexlify(randomBytes(20)))
  const tokenPool = getAddress(hexlify(randomBytes(20)))
  const chain = Object.create(EVMChain.prototype) as EVMChain
  Object.assign(chain, {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    network: {
      name: 'ethereum-testnet-sepolia',
      chainId: 11155111,
      chainSelector: 16015286601757825753n,
      family: ChainFamily.EVM,
      networkType: NetworkType.Testnet,
    },
    getOnRampForRouter: mock.fn(async () => onRamp),
    typeAndVersion: mock.fn(async () => ['OnRamp', CCIPVersion.V2_0, 'OnRamp 2.0.0', '']),
    getLaneFinality: mock.fn(async () => ccvFinality),
    getTokenAdminRegistryFor: mock.fn(async () => getAddress(hexlify(randomBytes(20)))),
    getRegistryTokenConfig: mock.fn(async () => ({ tokenPool })),
    getTokenPoolFinality: mock.fn(async () => poolFinality ?? {}),
    getTokenPoolRemote: mock.fn(async () => ({
      outboundRateLimiterState: { tokens: 1n, capacity: 1n, rate: 1n },
      fastOutboundRateLimiterState: { tokens: 2n, capacity: 2n, rate: 2n },
      outboundStatus: { status: 'ok' },
    })),
  })
  return { chain, token }
}

describe('getLaneFeatures finality intersection', () => {
  it('uses the larger depth and omits safe when the CCV does not allow it', async () => {
    const { chain, token } = laneChain(
      { finalityDepth: 1 },
      { finalityDepth: 32, finalitySafe: true },
    )
    const features = await chain.getLaneFeatures({ router: ROUTER, destChainSelector: DEST, token })

    assert.equal(features[LaneFeature.FINALITY_FAST], 32)
    assert.equal(LaneFeature.FINALITY_SAFE in features, false)
    assert.equal(LaneFeature.FAST_RATE_LIMITS in features, true)
  })

  it('disables non-zero depth when the CCV allows only zero', async () => {
    const { chain, token } = laneChain(
      { finalityDepth: 0 },
      { finalityDepth: 32, finalitySafe: true },
    )
    const features = await chain.getLaneFeatures({ router: ROUTER, destChainSelector: DEST, token })

    assert.equal(features[LaneFeature.FINALITY_FAST], 0)
    assert.equal(LaneFeature.FINALITY_SAFE in features, false)
    assert.equal(LaneFeature.FAST_RATE_LIMITS in features, false)
  })

  it('keeps safe when both sides allow it', async () => {
    const { chain, token } = laneChain(
      { finalityDepth: 1, finalitySafe: true },
      { finalityDepth: 32, finalitySafe: true },
    )
    const features = await chain.getLaneFeatures({ router: ROUTER, destChainSelector: DEST, token })

    assert.equal(features[LaneFeature.FINALITY_FAST], 32)
    assert.equal(features[LaneFeature.FINALITY_SAFE], true)
  })

  it('keeps the pool-only result when the lane exposes no CCV finality', async () => {
    const { chain, token } = laneChain(undefined, { finalityDepth: 32, finalitySafe: true })
    const features = await chain.getLaneFeatures({ router: ROUTER, destChainSelector: DEST, token })

    assert.equal(features[LaneFeature.FINALITY_FAST], 32)
    assert.equal(features[LaneFeature.FINALITY_SAFE], true)
  })

  it('omits FTF for a legacy pool even with a CCV baseline', async () => {
    const { chain, token } = laneChain({ finalityDepth: 1 }, {})
    const features = await chain.getLaneFeatures({ router: ROUTER, destChainSelector: DEST, token })

    assert.equal(LaneFeature.FINALITY_FAST in features, false)
    assert.equal(LaneFeature.FINALITY_SAFE in features, false)
  })

  it('uses the CCV baseline when no token is supplied', async () => {
    const { chain } = laneChain({ finalityDepth: 1 })
    const features = await chain.getLaneFeatures({ router: ROUTER, destChainSelector: DEST })

    assert.equal(features[LaneFeature.FINALITY_FAST], 1)
    assert.equal(LaneFeature.FINALITY_SAFE in features, false)
  })
})

describe('EVMChain.getLaneFinality', () => {
  const onRamp = getAddress(hexlify(randomBytes(20)))
  const resolver = getAddress(hexlify(randomBytes(20)))
  const verifier = getAddress(hexlify(randomBytes(20)))
  const cctpVerifier = getAddress(hexlify(randomBytes(20)))
  const executor = getAddress(hexlify(randomBytes(20)))

  function providerFor(
    ccvs: string[],
    finalityByAddress: Record<string, string>,
    defaultExecutor: string = executor in finalityByAddress ? executor : ZeroAddress,
  ) {
    return {
      call: mock.fn(async (tx: { to: string; data: string }) => {
        const to = getAddress(tx.to)
        const sel = tx.data.slice(0, 10)

        if (sel === TYPE_AND_VERSION_SEL) {
          if (to === resolver)
            return defaultAbiCoder.encode(['string'], ['VersionedVerifierResolver 2.0.0'])
          if (to === verifier)
            return defaultAbiCoder.encode(['string'], ['CommitteeVerifier 2.0.0'])
          if (to === cctpVerifier) return defaultAbiCoder.encode(['string'], ['CCTPVerifier 2.0.0'])
          if (to === executor) return defaultAbiCoder.encode(['string'], ['Executor 2.0.0'])
        }
        if (to === onRamp && sel === DEST_CONFIG_SEL) {
          return interfaces.OnRamp_v2_0.encodeFunctionResult('getDestChainConfig', [
            [ROUTER, 0n, 20, false, 0, 0, 0, defaultExecutor, [], ccvs, '0x'],
          ])
        }
        if (to === resolver && sel === OUTBOUND_IMPL_SEL) {
          return interfaces.VersionedVerifierResolver_v2_0.encodeFunctionResult(
            'getOutboundImplementation',
            [verifier],
          )
        }
        if (sel === ALLOWED_FINALITY_SEL) {
          const finality = finalityByAddress[to]
          if (!finality)
            throw makeError('could not decode result data', 'BAD_DATA', { value: '0x' })
          return interfaces.CommitteeVerifier_v2_0.encodeFunctionResult(
            'getAllowedFinalityConfig',
            [finality],
          )
        }
        throw new Error(`unexpected call ${to} ${sel}`)
      }),
    }
  }

  function chainWith(provider: unknown): EVMChain {
    const chain = Object.create(EVMChain.prototype) as EVMChain
    Object.assign(chain, {
      provider,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      network: {
        name: 'ethereum-testnet-sepolia',
        chainId: 11155111,
        chainSelector: 16015286601757825753n,
        family: ChainFamily.EVM,
        networkType: NetworkType.Testnet,
      },
    })
    return chain
  }

  const read = (chain: EVMChain) =>
    (
      chain as unknown as {
        getLaneFinality(
          onRamp: string,
          destChainSelector: bigint,
        ): Promise<FinalityAllowed | undefined>
      }
    ).getLaneFinality(onRamp, DEST)

  it('reads a direct CommitteeVerifier config', async () => {
    const chain = chainWith(providerFor([verifier], { [verifier]: '0x00000001' }))
    assert.deepEqual(await read(chain), { finalityDepth: 1 })
  })

  it('resolves a VersionedVerifierResolver to its CommitteeVerifier', async () => {
    const chain = chainWith(providerFor([resolver], { [verifier]: '0x00010020' }))
    assert.deepEqual(await read(chain), { finalityDepth: 32, finalitySafe: true })
  })

  it('reads and intersects configs from any verifier implementation', async () => {
    const chain = chainWith(
      providerFor([verifier, cctpVerifier], {
        [verifier]: '0x00000001',
        [cctpVerifier]: '0x00010020',
      }),
    )
    assert.deepEqual(await read(chain), { finalityDepth: 32 })
  })

  it('includes the default executor in the finality intersection', async () => {
    const chain = chainWith(
      providerFor([verifier], {
        [verifier]: '0x00010001',
        [executor]: '0x00000000',
      }),
    )
    assert.deepEqual(await read(chain), { finalityDepth: 0 })
  })

  it('excludes a no-execution sentinel default executor', async () => {
    // on-chain the sentinel is NO_EXECUTION_ADDRESS: NO_EXECUTION_TAG as the leading
    // address bytes, so its decoded leading bytes are the tag — not a real executor
    const chain = chainWith(
      providerFor([verifier], { [verifier]: '0x00010001' }, NO_EXECUTION_ADDRESS),
    )
    assert.deepEqual(await read(chain), { finalityDepth: 1, finalitySafe: true })
  })

  it('ignores a participant whose typeAndVersion returns no data (e.g. an EOA)', async () => {
    const base = providerFor([verifier, cctpVerifier], { [verifier]: '0x00010001' })
    const provider = {
      call: mock.fn(async (tx: { to: string; data: string }) => {
        if (getAddress(tx.to) === cctpVerifier && tx.data.slice(0, 10) === TYPE_AND_VERSION_SEL)
          throw makeError('could not decode result data', 'BAD_DATA', { value: '0x' })
        return base.call(tx)
      }),
    }
    assert.deepEqual(await read(chainWith(provider)), { finalityDepth: 1, finalitySafe: true })
  })

  it('ignores a participant whose typeAndVersion reverts', async () => {
    const base = providerFor([verifier, cctpVerifier], { [verifier]: '0x00010001' })
    const provider = {
      call: mock.fn(async (tx: { to: string; data: string }) => {
        if (getAddress(tx.to) === cctpVerifier && tx.data.slice(0, 10) === TYPE_AND_VERSION_SEL)
          throw makeError('execution reverted', 'CALL_EXCEPTION')
        return base.call(tx)
      }),
    }
    assert.deepEqual(await read(chainWith(provider)), { finalityDepth: 1, finalitySafe: true })
  })

  it('ignores verifiers without a finality config', async () => {
    const chain = chainWith(providerFor([cctpVerifier], {}))
    assert.equal(await read(chain), undefined)
  })

  it('propagates verifier read failures', async () => {
    const base = providerFor([verifier], {})
    const provider = {
      call: mock.fn(async (tx: { to: string; data: string }) => {
        if (getAddress(tx.to) === verifier && tx.data.slice(0, 10) === TYPE_AND_VERSION_SEL)
          throw makeError('rpc down', 'TIMEOUT')
        return base.call(tx)
      }),
    }
    await assert.rejects(read(chainWith(provider)), /rpc down/)
  })
})
