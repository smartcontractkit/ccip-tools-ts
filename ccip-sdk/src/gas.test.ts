import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { after, beforeEach, describe, it, mock } from 'node:test'

import { getAddress, hexlify, randomBytes, toBeHex } from 'ethers'

import {
  CCIPApiClientNotAvailableError,
  CCIPMethodUnsupportedError,
  CCIPTokenDecimalsUnavailableError,
} from './errors/index.ts'
import { estimateExecGas } from './evm/gas.ts'
import { EVMChain } from './evm/index.ts'
import { estimateReceiveExecution, getRequiredCCVs } from './gas.ts'
import { ChainFamily, NetworkType } from './networks.ts'
import { CCIPVersion } from './types.ts'

// Test doubles - we create mock chain objects that implement the minimal interface needed
// The discoverOffRamp function performs a complex cross-check between chains, so we need
// to ensure the mocks return consistent values that satisfy the discovery logic
function createMockChains(onRamp: string, offRamp: string) {
  const sourceRouter = getAddress(hexlify(randomBytes(20)))
  const destRouter = getAddress(hexlify(randomBytes(20)))
  const destOnRamp = getAddress(hexlify(randomBytes(20)))
  const tokenAdminRegistry = getAddress(hexlify(randomBytes(20)))

  const mockSourceChain = {
    network: {
      name: 'ethereum-sepolia',
      chainId: 11155111,
      chainSelector: 16015286601757825753n,
      family: ChainFamily.EVM,
      networkType: NetworkType.Testnet,
      isTestnet: true,
    },
    typeAndVersion: mock.fn(async (address: string) => {
      if (address === onRamp) return ['EVM2EVMOnRamp', '1.5.0', address]
      return ['Router', '1.0.0', address]
    }),
    getTokenForTokenPool: mock.fn(async () => getAddress(hexlify(randomBytes(20)))),
    getTokenInfo: mock.fn(async () => ({ decimals: 18 })),
    getRouterForOnRamp: mock.fn(async () => sourceRouter),
    getOnRampConfig: mock.fn(async () => ({ typeAndVersion: 'EVM2EVMOnRamp 1.5.0' })),
    getOnRampForRouter: mock.fn(async (_router: string, _destChainSelector: bigint) => onRamp),
    getOffRampsForRouter: mock.fn(async () => [offRamp]),
    getOnRampsForOffRamp: mock.fn(async () => [destOnRamp]),
    getTokenAdminRegistryFor: mock.fn(async () => tokenAdminRegistry),
    getRegistryTokenConfig: mock.fn(async (_registry: string, _token: string) => ({
      tokenPool: getAddress(hexlify(randomBytes(20))),
    })),
    getTokenPoolRemotes: mock.fn(async (_pool: string, _destChainSelector: bigint) => ({
      'ethereum-testnet-sepolia-base-1': {
        remoteToken: getAddress(hexlify(randomBytes(20))),
      },
    })),
  }

  const mockDestChain = {
    network: {
      name: 'base-sepolia',
      chainId: 84532,
      chainSelector: 10344971235874465080n,
      family: ChainFamily.EVM,
      networkType: NetworkType.Testnet,
      isTestnet: true,
    },
    provider: {
      send: mock.fn(async () => toBeHex(44_000)),
      call: mock.fn(
        async () => '0x0000000000000000000000000000000000000000000000000000000000000000',
      ), // balanceOf returns 0
    },
    typeAndVersion: mock.fn(async (address: string) => {
      if (address === offRamp) return ['EVM2EVMOffRamp', '1.5.0', address]
      return ['Router', '1.0.0', address]
    }),
    getRouterForOffRamp: mock.fn(async (_offRamp: string) => destRouter),
    getTokenInfo: mock.fn(async () => ({ decimals: 18 })),
    getOffRampsForRouter: mock.fn(async () => [offRamp]),
    getRouterForOnRamp: mock.fn(async () => destRouter),
    // This is the key - it needs to return the onRamp to satisfy the discovery logic
    getOnRampsForOffRamp: mock.fn(async (_offRamp: string, _sourceChainSelector: bigint) => [
      onRamp,
    ]),
    balanceOf: mock.fn(async () => 0n),
    checkExecute: mock.fn(async () => true),
    estimateReceiveExecution: mock.fn(async (opts: any) => {
      const router = await mockDestChain.getRouterForOffRamp(opts.offRamp)
      const { tokenAmounts, ...message } = opts.message
      return estimateExecGas({
        provider: mockDestChain.provider,
        router,
        ...opts,
        message: {
          ...message,
          destTokenAmounts: tokenAmounts,
        },
      })
    }),
  }

  return { mockSourceChain, mockDestChain }
}

describe('getRequiredCCVs', () => {
  const receiver = getAddress(hexlify(randomBytes(20)))

  it('throws CCIPMethodUnsupportedError before any RPC call for a dest without the view', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const { mockSourceChain, mockDestChain } = createMockChains(onRamp, offRamp)

    await assert.rejects(
      getRequiredCCVs({
        source: mockSourceChain as any,
        dest: mockDestChain as any,
        routerOrRamp: onRamp,
        message: { receiver },
      }),
      CCIPMethodUnsupportedError,
    )
    assert.equal(mockSourceChain.typeAndVersion.mock.callCount(), 0)
    assert.equal(mockDestChain.typeAndVersion.mock.callCount(), 0)
  })

  it("discovers the offRamp of the onRamp's own lane version, not a forced 2.0", async () => {
    // a 1.5 lane: discovery for a forced 2.0 lane would reject its (1.5) offRamp, and fail
    // before the destination's view could report the lane as unsupported
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const { mockSourceChain, mockDestChain } = createMockChains(onRamp, offRamp)
    const result = { requiredCCVs: [], optionalCCVs: [], optionalThreshold: 0 }
    const destGetRequiredCCVs = mock.fn(async (_opts: { offRamp: string }) => result)

    assert.deepEqual(
      await getRequiredCCVs({
        source: mockSourceChain as any,
        dest: { ...mockDestChain, getRequiredCCVs: destGetRequiredCCVs } as any,
        routerOrRamp: onRamp,
        message: { receiver },
      }),
      result,
    )
    assert.equal(destGetRequiredCCVs.mock.calls[0]!.arguments[0].offRamp, offRamp)
  })
})

describe('estimateExecGasForRequest', () => {
  let mockSourceChain: any
  let mockDestChain: any

  beforeEach(() => {
    mock.restoreAll()
  })

  after(() => {
    mock.restoreAll()
  })

  it('should estimate gas correctly for v1.2', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))
    const sourcePoolAddress = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress = getAddress(hexlify(randomBytes(20)))
    const sourceToken = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain

    // Configure specific responses
    mockSourceChain.getTokenForTokenPool = mock.fn(async () => sourceToken)
    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)
    mockDestChain.provider.send = mock.fn(async () => toBeHex(44_000))

    const message = {
      sender: getAddress(hexlify(randomBytes(20))),
      receiver: getAddress(hexlify(randomBytes(20))),
      data: '0xdaad',
      tokenAmounts: [
        {
          sourcePoolAddress,
          destTokenAddress,
          amount: 1000n,
        },
      ],
    }

    const result = await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message,
    })

    assert.equal(result, 23700) // 44000 - (21000 - 700)
    assert.equal(mockDestChain.getRouterForOffRamp.mock.calls.length, 1)
    assert.ok(mockDestChain.provider.send.mock.calls.length >= 1)

    const sendCall =
      mockDestChain.provider.send.mock.calls[mockDestChain.provider.send.mock.calls.length - 1]
    assert.equal(sendCall.arguments[0], 'eth_estimateGas')
    assert.equal(sendCall.arguments[1][0].from, router)
    assert.equal(sendCall.arguments[1][0].to, message.receiver)
    assert.match(sendCall.arguments[1][0].data, /^0x85572ffb/) // ccipReceive selector
  })

  it('forwards flat pre-send extra args to the destination message', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain
    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)

    await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message: {
        receiver: getAddress(hexlify(randomBytes(20))),
        gasLimit: 25_000_000n,
        allowOutOfOrderExecution: false,
      },
    })

    const checkMessage = mockDestChain.checkExecute.mock.calls[0]!.arguments[0].message
    assert.equal(checkMessage.extraArgs.gasLimit, 25_000_000n)
    assert.equal(checkMessage.extraArgs.allowOutOfOrderExecution, false)
    const estimateMessage =
      mockDestChain.estimateReceiveExecution.mock.calls[0]!.arguments[0].message
    assert.equal(estimateMessage.extraArgs.gasLimit, 25_000_000n)
  })

  it('should estimate gas correctly for v1.5', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))
    const sourcePoolAddress = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress = getAddress(hexlify(randomBytes(20)))
    const sourceToken = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain

    mockSourceChain.getTokenForTokenPool = mock.fn(async () => sourceToken)
    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)
    mockDestChain.provider.send = mock.fn(async () => toBeHex(46_000))

    const message = {
      sender: getAddress(hexlify(randomBytes(20))),
      receiver: getAddress(hexlify(randomBytes(20))),
      data: '0xdaad',
      tokenAmounts: [
        {
          sourcePoolAddress,
          destTokenAddress,
          amount: 1000n,
        },
      ],
    }

    const result = await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message,
    })

    assert.equal(result, 25700) // 46000 - (21000 - 700)
    assert.ok(mockDestChain.provider.send.mock.calls.length >= 1)

    const sendCall =
      mockDestChain.provider.send.mock.calls[mockDestChain.provider.send.mock.calls.length - 1]
    assert.equal(sendCall.arguments[0], 'eth_estimateGas')
    assert.match(sendCall.arguments[1][0].data, /^0x85572ffb/)
  })

  it('should handle different token decimals', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))
    const sourcePoolAddress = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress = getAddress(hexlify(randomBytes(20)))
    const sourceToken = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain

    // USDC has 6 decimals
    mockSourceChain.getTokenForTokenPool = mock.fn(async () => sourceToken)
    mockSourceChain.getTokenInfo = mock.fn(async () => ({ decimals: 6 }))
    mockDestChain.getTokenInfo = mock.fn(async () => ({ decimals: 6 }))
    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)
    mockDestChain.provider.send = mock.fn(async () => toBeHex(50_000))

    const message = {
      sender: getAddress(hexlify(randomBytes(20))),
      receiver: getAddress(hexlify(randomBytes(20))),
      data: '0x',
      tokenAmounts: [
        {
          sourcePoolAddress,
          destTokenAddress,
          amount: 1000000n, // 1 USDC (6 decimals)
        },
      ],
    }

    const result = await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message,
    })

    assert.equal(result, 29700) // 50000 - (21000 - 700)
    assert.equal(mockSourceChain.getTokenInfo.mock.calls.length, 1)
    assert.equal(mockDestChain.getTokenInfo.mock.calls.length, 1)
  })

  it('should use token extraData source decimals when provided', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))
    const sourcePoolAddress = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain

    mockSourceChain.getTokenForTokenPool = mock.fn(async () => {
      throw new Error('source pool lookup should not be called')
    })
    mockSourceChain.getTokenInfo = mock.fn(async () => {
      throw new Error('source token info should not be called')
    })
    mockDestChain.getTokenInfo = mock.fn(async () => ({ decimals: 9 }))
    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)
    mockDestChain.provider.send = mock.fn(async () => toBeHex(50_000))

    const message = {
      sender: getAddress(hexlify(randomBytes(20))),
      receiver: getAddress(hexlify(randomBytes(20))),
      data: '0x',
      tokenAmounts: [
        {
          sourcePoolAddress,
          destTokenAddress,
          amount: 10_000000000000000000n,
          extraData: Buffer.concat([Buffer.alloc(31), Buffer.from([18])]).toString('base64'),
        },
      ],
    }

    const result = await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message,
    })

    assert.equal(result, 29700)
    assert.equal(mockSourceChain.getTokenForTokenPool.mock.calls.length, 0)
    assert.equal(mockSourceChain.getTokenInfo.mock.calls.length, 0)
    assert.equal(mockDestChain.getTokenInfo.mock.calls.length, 1)
  })

  it('should handle token amounts with only token property (v1.5+ format)', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))
    const sourceToken = getAddress(hexlify(randomBytes(20)))
    const destToken = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain

    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)
    mockDestChain.provider.send = mock.fn(async () => toBeHex(40_000))
    mockDestChain.getTokenInfo = mock.fn(async () => ({ decimals: 18 }))
    mockSourceChain.getTokenInfo = mock.fn(async () => ({ decimals: 18 }))
    mockSourceChain.getTokenPoolRemotes = mock.fn(async () => ({
      'ethereum-testnet-sepolia-base-1': {
        remoteToken: destToken,
      },
    }))

    const message = {
      sender: getAddress(hexlify(randomBytes(20))),
      receiver: getAddress(hexlify(randomBytes(20))),
      data: '0x',
      tokenAmounts: [
        {
          token: sourceToken,
          amount: 1000n,
        },
      ],
    }

    const result = await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message,
    })

    assert.equal(result, 19700) // 40000 - (21000 - 700)
    assert.equal(mockSourceChain.getTokenAdminRegistryFor.mock.calls.length, 1)
    assert.equal(mockSourceChain.getRegistryTokenConfig.mock.calls.length, 1)
    assert.equal(mockSourceChain.getTokenPoolRemotes.mock.calls.length, 1)
  })

  it('should handle multiple token amounts', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))
    const sourcePoolAddress1 = getAddress(hexlify(randomBytes(20)))
    const sourcePoolAddress2 = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress1 = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress2 = getAddress(hexlify(randomBytes(20)))
    const sourceToken1 = getAddress(hexlify(randomBytes(20)))
    const sourceToken2 = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain

    let tokenCallCount = 0
    mockSourceChain.getTokenForTokenPool = mock.fn(async () => {
      return tokenCallCount++ === 0 ? sourceToken1 : sourceToken2
    })
    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)
    mockDestChain.provider.send = mock.fn(async () => toBeHex(60_000))

    const message = {
      sender: getAddress(hexlify(randomBytes(20))),
      receiver: getAddress(hexlify(randomBytes(20))),
      data: '0x',
      tokenAmounts: [
        {
          sourcePoolAddress: sourcePoolAddress1,
          destTokenAddress: destTokenAddress1,
          amount: 1000n,
        },
        {
          sourcePoolAddress: sourcePoolAddress2,
          destTokenAddress: destTokenAddress2,
          amount: 2000n,
        },
      ],
    }

    const result = await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message,
    })

    assert.equal(result, 39700) // 60000 - (21000 - 700)
    assert.equal(mockSourceChain.getTokenForTokenPool.mock.calls.length, 2)
    assert.ok(mockDestChain.provider.send.mock.calls.length >= 1)

    const sendCall =
      mockDestChain.provider.send.mock.calls[mockDestChain.provider.send.mock.calls.length - 1]
    const stateOverrides = sendCall.arguments[1][2]
    assert.ok(destTokenAddress1 in stateOverrides)
    assert.ok(destTokenAddress2 in stateOverrides)
  })

  it('should handle message with no token amounts', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain

    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)
    mockDestChain.provider.send = mock.fn(async () => toBeHex(35_000))

    const message = {
      sender: getAddress(hexlify(randomBytes(20))),
      receiver: getAddress(hexlify(randomBytes(20))),
      data: '0xdeadbeef',
      tokenAmounts: [],
    }

    const result = await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message,
    })

    assert.equal(result, 14700) // 35000 - (21000 - 700)
    assert.equal(mockDestChain.provider.send.mock.calls.length, 1)

    // Should not have stateOverrides when no tokens
    const sendCall = mockDestChain.provider.send.mock.calls[0]
    assert.equal(sendCall.arguments[1].length, 2) // Only transaction and block, no stateOverrides
  })

  it('should use the OffRamp of the lane its default config reports, not the OnRamp version', async () => {
    // a Solana 2.0 Router sends over its 1.6 lane while the 2.0 lane is in testing; the dest has
    // a 2.0 OffRamp and a 1.6 OffRamp that both accept it
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRampV2 = getAddress(hexlify(randomBytes(20)))
    const offRampV16 = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRampV2)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain
    mockSourceChain.typeAndVersion = mock.fn(async (address: string) =>
      address === onRamp ? ['Router', '2.0.0', address] : ['Router', '1.0.0', address],
    )
    mockSourceChain.getOnRampConfig = mock.fn(async () => ({
      typeAndVersion: 'Router 2.0.0',
      laneVersion: '1.6.0',
    }))
    mockDestChain.getOffRampsForRouter = mock.fn(async () => [offRampV2, offRampV16])
    mockDestChain.typeAndVersion = mock.fn(async (address: string) =>
      address === offRampV2 ? ['OffRamp', '2.0.0', address] : ['OffRamp', '1.6.0', address],
    )
    mockDestChain.provider.send = mock.fn(async () => toBeHex(35_000))

    await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message: {
        sender: getAddress(hexlify(randomBytes(20))),
        receiver: getAddress(hexlify(randomBytes(20))),
        data: '0x',
        tokenAmounts: [],
      },
    })

    assert.equal(
      mockDestChain.estimateReceiveExecution.mock.calls[0].arguments[0].offRamp,
      offRampV16,
    )
  })

  it('should resolve dest decimals from the dest pool when the dest token has no decimals()', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))
    const sourcePoolAddress = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress = getAddress(hexlify(randomBytes(20)))
    const destPoolAddress = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain

    // the dest token implements no decimals() — the typed error must fall back to the dest
    // pool's declared decimals (18), never reach the user
    mockDestChain.getTokenInfo = mock.fn(async () => {
      throw new CCIPTokenDecimalsUnavailableError(destTokenAddress)
    })
    mockDestChain.getTokenPoolConfig = mock.fn(async () => ({ decimals: 18 }))
    mockDestChain.getTokenAdminRegistryFor = mock.fn(async () =>
      getAddress(hexlify(randomBytes(20))),
    )
    mockDestChain.getRegistryTokenConfig = mock.fn(async () => ({ tokenPool: destPoolAddress }))
    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)
    mockDestChain.provider.send = mock.fn(async () => toBeHex(50_000))
    mockSourceChain.getTokenPoolRemotes = mock.fn(async () => ({
      'base-sepolia': { remoteToken: destTokenAddress, remotePools: [destPoolAddress] },
    }))

    const message = {
      sender: getAddress(hexlify(randomBytes(20))),
      receiver: getAddress(hexlify(randomBytes(20))),
      data: '0x',
      tokenAmounts: [
        {
          sourcePoolAddress,
          destTokenAddress,
          amount: 10n ** 15n, // 0.001 at the 18-decimals source
          extraData: Buffer.concat([Buffer.alloc(31), Buffer.from([18])]).toString('base64'),
        },
      ],
    }

    const result = await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message,
    })

    assert.equal(result, 29700)
    assert.equal(mockDestChain.getTokenPoolConfig.mock.calls.length, 1)
    assert.equal(mockDestChain.getTokenPoolConfig.mock.calls[0]!.arguments[0], destPoolAddress)
  })

  it('should use the registry-registered dest pool, not the source-configured remote pool', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))
    const sourcePoolAddress = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress = getAddress(hexlify(randomBytes(20)))
    const registeredPoolAddress = getAddress(hexlify(randomBytes(20)))
    const staleRemotePoolAddress = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain

    // the dest token implements no decimals(); the source-configured remote pool (e.g. a stale
    // one) declares 6, but the pool actually registered on the dest registry declares 18 —
    // the registered pool is the one that will convert, so it must win
    mockDestChain.getTokenInfo = mock.fn(async () => {
      throw new CCIPTokenDecimalsUnavailableError(destTokenAddress)
    })
    mockDestChain.getTokenPoolConfig = mock.fn(async (pool: string) => ({
      decimals: pool === registeredPoolAddress ? 18 : 6,
    }))
    mockDestChain.getTokenAdminRegistryFor = mock.fn(async () =>
      getAddress(hexlify(randomBytes(20))),
    )
    mockDestChain.getRegistryTokenConfig = mock.fn(async () => ({
      tokenPool: registeredPoolAddress,
    }))
    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)
    mockDestChain.provider.send = mock.fn(async () => toBeHex(50_000))
    mockSourceChain.getTokenPoolRemotes = mock.fn(async () => ({
      'base-sepolia': {
        remoteToken: destTokenAddress,
        remotePools: [staleRemotePoolAddress],
      },
    }))

    const message = {
      sender: getAddress(hexlify(randomBytes(20))),
      receiver: getAddress(hexlify(randomBytes(20))),
      data: '0x',
      tokenAmounts: [
        {
          sourcePoolAddress,
          destTokenAddress,
          amount: 10n ** 15n, // 0.001 at the 18-decimals source
          extraData: Buffer.concat([Buffer.alloc(31), Buffer.from([18])]).toString('base64'),
        },
      ],
    }

    const result = await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message,
    })

    assert.equal(result, 29700)
    // the registered pool's 18 decimals converted the amount, not the stale remote's 6
    assert.equal(mockDestChain.getTokenPoolConfig.mock.calls.length, 1)
    assert.equal(
      mockDestChain.getTokenPoolConfig.mock.calls[0]!.arguments[0],
      registeredPoolAddress,
    )
  })

  it('should fall back to the family default when neither token nor pool can declare', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))
    const sourcePoolAddress = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress = getAddress(hexlify(randomBytes(20)))
    const destPoolAddress = getAddress(hexlify(randomBytes(20)))

    const chains = createMockChains(onRamp, offRamp)
    mockSourceChain = chains.mockSourceChain
    mockDestChain = chains.mockDestChain

    // neither the dest token nor its pool can declare decimals (v1.5.0 pool) — the chain
    // family's static default (18 on EVM) is the last resort
    mockDestChain.getTokenInfo = mock.fn(async () => {
      throw new CCIPTokenDecimalsUnavailableError(destTokenAddress)
    })
    mockDestChain.getTokenPoolConfig = mock.fn(async () => ({ decimals: undefined }))
    mockDestChain.getTokenAdminRegistryFor = mock.fn(async () =>
      getAddress(hexlify(randomBytes(20))),
    )
    mockDestChain.getRegistryTokenConfig = mock.fn(async () => ({ tokenPool: destPoolAddress }))
    mockDestChain.getRouterForOffRamp = mock.fn(async () => router)
    mockDestChain.provider.send = mock.fn(async () => toBeHex(50_000))
    mockSourceChain.getTokenPoolRemotes = mock.fn(async () => ({
      'base-sepolia': { remoteToken: destTokenAddress, remotePools: [destPoolAddress] },
    }))

    const message = {
      sender: getAddress(hexlify(randomBytes(20))),
      receiver: getAddress(hexlify(randomBytes(20))),
      data: '0x',
      tokenAmounts: [
        {
          sourcePoolAddress,
          destTokenAddress,
          amount: 10n ** 15n, // 0.001 at the 18-decimals source
          extraData: Buffer.concat([Buffer.alloc(31), Buffer.from([18])]).toString('base64'),
        },
      ],
    }

    const result = await estimateReceiveExecution({
      source: mockSourceChain,
      dest: mockDestChain,
      routerOrRamp: onRamp,
      message,
    })

    // 0.001 at 18 source decimals = 0.001 at the family-default 18 dest decimals
    assert.equal(result, 29700)
    assert.equal(mockDestChain.getTokenPoolConfig.mock.calls.length, 1)
  })
})

describe('EVMChain.estimateReceiveExecution({ messageId })', () => {
  beforeEach(() => {
    mock.restoreAll()
  })

  after(() => {
    mock.restoreAll()
  })

  function createMockEVMChain(overrides: Record<string, unknown> = {}) {
    const offRamp = getAddress(hexlify(randomBytes(20)))
    const router = getAddress(hexlify(randomBytes(20)))
    const provider = {
      send: mock.fn(async () => toBeHex(44_000)),
      call: mock.fn(
        async () => '0x0000000000000000000000000000000000000000000000000000000000000000',
      ),
    }
    const chain = Object.create(EVMChain.prototype)
    chain.provider = provider
    chain.logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    chain.apiClient = null
    chain.apiRetryConfig = null
    chain.network = {
      name: 'base-sepolia',
      chainId: 84532,
      chainSelector: 10344971235874465080n,
      family: ChainFamily.EVM,
      networkType: NetworkType.Testnet,
    }
    chain.getRouterForOffRamp = mock.fn(async () => router)
    Object.assign(chain, overrides)
    return { chain, offRamp, router, provider }
  }

  it('should estimate gas for a v2.0 message using offRampAddress', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const messageId = hexlify(randomBytes(32))
    const sender = getAddress(hexlify(randomBytes(20)))
    const receiver = getAddress(hexlify(randomBytes(20)))
    const { chain, offRamp } = createMockEVMChain()

    chain.getMessageById = mock.fn(async () => ({
      lane: {
        sourceChainSelector: 16015286601757825753n,
        destChainSelector: 10344971235874465080n,
        onRamp,
        version: CCIPVersion.V2_0,
      },
      message: {
        messageId,
        sender,
        receiver,
        sourceChainSelector: 16015286601757825753n,
        data: '0xdaad',
        tokenAmounts: [],
        offRampAddress: offRamp,
      },
    }))

    const result = await chain.estimateReceiveExecution({ messageId })

    assert.equal(result, 23700) // 44000 - (21000 - 700)
    assert.equal(chain.getMessageById.mock.calls.length, 1)
  })

  it('should fall back to getExecutionInput for pre-v2.0 offRamp', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const messageId = hexlify(randomBytes(32))
    const sender = getAddress(hexlify(randomBytes(20)))
    const receiver = getAddress(hexlify(randomBytes(20)))
    const { chain, offRamp } = createMockEVMChain()

    chain.apiClient = {
      getExecutionInput: mock.fn(async () => ({ offRamp })),
    }

    chain.getMessageById = mock.fn(async () => ({
      lane: {
        sourceChainSelector: 16015286601757825753n,
        destChainSelector: 10344971235874465080n,
        onRamp,
        version: CCIPVersion.V1_5,
      },
      message: {
        messageId,
        sender,
        receiver,
        sourceChainSelector: 16015286601757825753n,
        data: '0x',
        tokenAmounts: [],
      },
    }))

    const result = await chain.estimateReceiveExecution({ messageId })

    assert.equal(result, 0) // empty data + no receive gas: the OffRamp never calls the receiver
    assert.equal(chain.apiClient.getExecutionInput.mock.calls.length, 1)
  })

  it('should throw CCIPApiClientNotAvailableError when no apiClient', async () => {
    const { chain } = createMockEVMChain()

    await assert.rejects(
      () => chain.estimateReceiveExecution({ messageId: hexlify(randomBytes(32)) }),
      CCIPApiClientNotAvailableError,
    )
  })

  it('should pass token amounts with destTokenAddress to estimateReceiveExecution', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const messageId = hexlify(randomBytes(32))
    const sender = getAddress(hexlify(randomBytes(20)))
    const receiver = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress = getAddress(hexlify(randomBytes(20)))
    const { chain, offRamp, provider } = createMockEVMChain()

    provider.send = mock.fn(async () => toBeHex(55_000))

    chain.getMessageById = mock.fn(async () => ({
      lane: {
        sourceChainSelector: 16015286601757825753n,
        destChainSelector: 10344971235874465080n,
        onRamp,
        version: CCIPVersion.V2_0,
      },
      message: {
        messageId,
        sender,
        receiver,
        sourceChainSelector: 16015286601757825753n,
        // non-empty data keeps the receiver in play; a token-only message short-circuits to 0
        // before any estimate, so it could not exercise the state override this test asserts
        data: '0xdeadbeef',
        tokenAmounts: [
          {
            destTokenAddress,
            sourcePoolAddress: getAddress(hexlify(randomBytes(20))),
            amount: 1000n,
          },
        ],
        offRampAddress: offRamp,
      },
    }))

    const result = await chain.estimateReceiveExecution({ messageId })

    assert.equal(result, 34700) // 55000 - (21000 - 700)
    // Verify state override was applied for the dest token
    const sendCall = provider.send.mock.calls.at(-1)!
    const stateOverrides = (sendCall.arguments as any)[1][2]
    assert.ok(destTokenAddress in stateOverrides)
  })

  it('should convert via the registry-registered pool decimals in direct estimation', async () => {
    const onRamp = getAddress(hexlify(randomBytes(20)))
    const messageId = hexlify(randomBytes(32))
    const sender = getAddress(hexlify(randomBytes(20)))
    const receiver = getAddress(hexlify(randomBytes(20)))
    const destTokenAddress = getAddress(hexlify(randomBytes(20)))
    const registeredPoolAddress = getAddress(hexlify(randomBytes(20)))
    const { chain, offRamp, provider } = createMockEVMChain()

    provider.send = mock.fn(async () => toBeHex(55_000))

    // the dest token implements no decimals(); the pool registered on the dest registry
    // declares 6 — the estimate must convert through it (10^15 at 18 source decimals =
    // 10^9 at 6 dest decimals), not fall to the family default (18) and override 10^15
    chain.getMessageById = mock.fn(async () => ({
      lane: {
        sourceChainSelector: 16015286601757825753n,
        destChainSelector: 10344971235874465080n,
        onRamp,
        version: CCIPVersion.V2_0,
      },
      message: {
        messageId,
        sender,
        receiver,
        sourceChainSelector: 16015286601757825753n,
        data: '0xdeadbeef',
        tokenAmounts: [
          {
            destTokenAddress,
            sourcePoolAddress: getAddress(hexlify(randomBytes(20))),
            amount: 10n ** 15n, // 0.001 at the 18-decimals source
            extraData: Buffer.concat([Buffer.alloc(31), Buffer.from([18])]).toString('base64'),
          },
        ],
        offRampAddress: offRamp,
      },
    }))
    chain.getTokenInfo = mock.fn(async () => {
      throw new CCIPTokenDecimalsUnavailableError(destTokenAddress)
    })
    chain.getTokenPoolConfig = mock.fn(async () => ({ decimals: 6 }))
    chain.getTokenAdminRegistryFor = mock.fn(async () => getAddress(hexlify(randomBytes(20))))
    chain.getRegistryTokenConfig = mock.fn(async () => ({ tokenPool: registeredPoolAddress }))

    const result = await chain.estimateReceiveExecution({ messageId })

    assert.equal(result, 34700) // 55000 - (21000 - 700)
    // the registered pool was queried through the dest registry (the offRamp was passed)
    assert.equal(chain.getTokenPoolConfig.mock.calls.length, 1)
    assert.equal(chain.getTokenPoolConfig.mock.calls[0]!.arguments[0], registeredPoolAddress)
    // the balance override carries the converted amount: 0.001 at the registered pool's 6
    // decimals = 1000 units, not 10^15 at a guessed family default
    const sendCall = provider.send.mock.calls.at(-1)!
    const stateOverrides = (sendCall.arguments as any)[1][2]
    const balanceSlot = Object.values(stateOverrides[destTokenAddress].stateDiff)[0] as string
    assert.equal(BigInt(balanceSlot), 1000n)
  })
})
