import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import {
  Address,
  Cell,
  Dictionary,
  ExternalAddress,
  beginCell,
  storeMessage,
  toNano,
} from '@ton/core'
import type { TonClient } from '@ton/ton'

import type { CCIPAPIClient } from '../api/index.ts'
import type { ExecuteOpts } from '../chain.ts'
import { CCIPLogsStreamInconsistentError } from '../errors/index.ts'
import type { CCIPMessage_V1_6_EVM } from '../evm/messages.ts'
import { ChainFamily, networkInfo } from '../index.ts'
import type { ExecutionInput } from '../types.ts'
import { util } from '../utils.ts'
import { type TONWallet, MANUALLY_EXECUTE_OPCODE } from './types.ts'
import { crc32 } from './utils.ts'
import { TONChain } from './index.ts'

// Mock fetch for TON tests that handles lookupBlock (getMCSeqNoByLt) calls
async function mockTonFetch(
  _url: Parameters<typeof fetch>[0],
  opts?: Parameters<typeof fetch>[1],
): Promise<Response> {
  const body = JSON.parse((opts?.body as string | undefined) ?? '{}') as { method?: string }
  if (body.method === 'lookupBlock') {
    return new Response(JSON.stringify({ result: { seqno: 1 } }), {
      headers: { 'Content-Type': 'application/json' },
    })
  }
  if (body.method === 'getBlockHeader') {
    return new Response(
      JSON.stringify({
        result: { gen_utime: 1, start_lt: '0', end_lt: '9999999999999999', min_ref_mc_seqno: 1 },
      }),
      { headers: { 'Content-Type': 'application/json' } },
    )
  }
  throw new Error(`Unexpected fetch: ${util.inspect(_url)}, method=${body.method}`)
}

// Masterchain/shard stubs the getLogs completeness path needs: a tip well above the
// mock txs' block (so nothing is held as "unsealed"), and a single root shard covering
// all basechain accounts (its end_lt is served by mockTonFetch's getBlockHeader).
const mockMasterchain = {
  getMasterchainInfo: async () => ({
    workchain: -1,
    shard: '-9223372036854775808',
    latestSeqno: 100,
    rootHash: '',
    fileHash: '',
  }),
  getWorkchainShards: async (seqno: number) => [
    { workchain: 0, shard: '-9223372036854775808', seqno },
  ],
}

describe('TON index unit tests', () => {
  // Test constants from chainlink-ton test suite
  const CHAINSEL_EVM_TEST_90000001 = 909606746561742123n
  const CHAINSEL_TON = 13879075125137744094n
  const EVM_SENDER_ADDRESS_TEST = '0x1a5fdbc891c5d4e6ad68064ae45d43146d4f9f3a'
  const TON_OFFRAMP_ADDRESS_TEST =
    '0:9f2e995aebceb97ae094dbe4cf973cbc8a402b4f0ac5287a00be8aca042d51b9'

  // Shared test data
  const baseExecReport: ExecutionInput<CCIPMessage_V1_6_EVM> = {
    message: {
      messageId: '0x' + '0'.repeat(63) + '1',
      sourceChainSelector: CHAINSEL_EVM_TEST_90000001,
      destChainSelector: CHAINSEL_TON,
      sequenceNumber: 1n,
      nonce: 0n,
      sender: EVM_SENDER_ADDRESS_TEST,
      receiver: 'EQDtFpEwcFAEcRe5mLVh2N6C0x-_hJEM7W61_JLnSF74p4q2',
      data: '0x',
      extraArgs: '0x181dcf10000000000000000000000000000000000000000000000000000000000000000001',
      feeToken: '0x0000000000000000000000000000000000000000',
      feeTokenAmount: 0n,
      feeValueJuels: 0n,
      tokenAmounts: [],
      gasLimit: 200000n,
      allowOutOfOrderExecution: true,
    },
    proofs: [],
    proofFlagBits: 0n,
    merkleRoot: '0xce60f1962af3c7c7f9d3e434dea13530564dbff46704d628ff4b2206bbc93289',
    offchainTokenData: [],
  }

  const mockNetworkInfo = networkInfo('ton-testnet')

  class TestTONChain extends TONChain {
    resolve(opts: ExecuteOpts) {
      return this.resolveExecuteOpts(opts)
    }
  }

  describe('extra args codec', () => {
    it('should round-trip EVM extra args through TONChain static codec', () => {
      const original = { gasLimit: 400_000n, allowOutOfOrderExecution: true }

      const encoded = TONChain.encodeExtraArgs(original)
      const decoded = TONChain.decodeExtraArgs(encoded)

      assert.match(encoded, /^0xb5ee9c72/)
      assert.deepEqual(decoded, { ...original, _tag: 'EVMExtraArgsV2' })
    })

    it('should round-trip SVM extra args through TONChain static codec', () => {
      const original = {
        computeUnits: 250_000n,
        accountIsWritableBitmap: 5n,
        allowOutOfOrderExecution: true,
        tokenReceiver: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        accounts: [
          '11111111111111111111111111111111',
          'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
        ],
      }

      const encoded = TONChain.encodeExtraArgs(original)
      const decoded = TONChain.decodeExtraArgs(encoded)

      assert.match(encoded, /^0xb5ee9c72/)
      assert.deepEqual(decoded, { ...original, _tag: 'SVMExtraArgsV1' })
    })

    it('should round-trip Sui extra args through TONChain static codec', () => {
      const original = {
        gasLimit: 350_000n,
        allowOutOfOrderExecution: false,
        tokenReceiver: '0x1111111111111111111111111111111111111111111111111111111111111111',
        receiverObjectIds: [
          '0x2222222222222222222222222222222222222222222222222222222222222222',
          '0x3333333333333333333333333333333333333333333333333333333333333333',
        ],
      }

      const encoded = TONChain.encodeExtraArgs(original)
      const decoded = TONChain.decodeExtraArgs(encoded)

      assert.match(encoded, /^0xb5ee9c72/)
      assert.deepEqual(decoded, { ...original, _tag: 'SuiExtraArgsV1' })
    })
  })

  describe('resolveExecuteOpts', () => {
    it('accepts a friendly OffRamp when the API returns its raw equivalent', async () => {
      const raw = TON_OFFRAMP_ADDRESS_TEST
      const friendly = Address.parseRaw(raw).toString()
      const apiClient = {
        getExecutionInput: mock.fn(async () => ({
          offRamp: raw,
          message: { messageId: baseExecReport.message.messageId, tokenAmounts: [] },
        })),
      }
      const chain = new TestTONChain({} as unknown as TonClient, mockNetworkInfo, {
        apiClient: apiClient as unknown as CCIPAPIClient,
      })
      const explicit = {
        offRamp: friendly,
        input: { message: { messageId: baseExecReport.message.messageId, tokenAmounts: [] } },
        gasLimit: 0,
      } as unknown as ExecuteOpts

      const resolved = await chain.resolve(explicit)
      assert.equal(resolved.offRamp, raw)
    })
  })

  describe('execute', { timeout: 10e3 }, () => {
    const mockWalletAddress = Address.parse('EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa')

    // Helper to create a valid ExecutionStateChanged BOC cell for execute tests
    function createExecutionStateChangedCell(
      sourceChainSelector: bigint,
      sequenceNumber: bigint,
      messageId: string,
      state: number,
    ) {
      // messageId is hex string like '0x0000...0001', convert to bigint
      const messageIdBigInt = BigInt(messageId)
      return beginCell()
        .storeUint(sourceChainSelector, 64) // sourceChainSelector
        .storeUint(sequenceNumber, 64) // sequenceNumber
        .storeUint(messageIdBigInt, 256) // messageId
        .storeUint(state, 8) // state: 2 = Success
        .endCell()
    }

    function createMockClientAndWallet(opts?: {
      seqno?: number
      shouldFail?: boolean
      txLt?: string
      txHash?: string
    }) {
      let capturedTransfer: {
        to: string
        body: Cell
        value?: bigint
      } | null = null

      const mockTxLt = opts?.txLt ?? '12345678'
      const mockTxHash =
        opts?.txHash ?? 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890'
      const currentSeqno = opts?.seqno ?? 0

      // Create ExecutionStateChanged cell for the OffRamp address
      // Uses baseExecReport message data: messageId, sourceChainSelector, sequenceNumber
      const execStateCell = createExecutionStateChangedCell(
        CHAINSEL_EVM_TEST_90000001, // sourceChainSelector from baseExecReport
        1n, // sequenceNumber from baseExecReport
        '0x' + '0'.repeat(63) + '1', // messageId from baseExecReport
        2, // state: Success
      )

      const offRampAddress = Address.parse(TON_OFFRAMP_ADDRESS_TEST)

      // Mock transaction for OffRamp containing ExecutionStateChanged external-out message
      // Create dest with crc32 value for ExecutionStateChanged topic
      const execStateChangedCrc = BigInt(crc32('ExecutionStateChanged'))

      const mockOffRampTx = {
        lt: BigInt(mockTxLt),
        prevTransactionLt: 0n, // single tx → account genesis (no predecessor)
        prevTransactionHash: 0n,
        hash: () => Buffer.from(mockTxHash, 'hex'),
        now: Math.floor(Date.now() / 1000),
        address: BigInt('0x' + offRampAddress.hash.toString('hex')),
        outMessages: new Map([
          [
            0,
            {
              info: {
                type: 'external-out' as const,
                src: offRampAddress,
                dest: { value: execStateChangedCrc },
              },
              body: execStateCell,
            },
          ],
        ]),
      }

      const mockClient = {
        parameters: { endpoint: 'http://mock-ton-api' },
        ...mockMasterchain,
        runMethod: async (_address: Address, method: string) => {
          if (method === 'seqno') {
            // Return seqno+1 to simulate transaction confirmed
            return { stack: { readNumber: () => currentSeqno + 1 } }
          }
          throw new Error(`Unknown method: ${method}`)
        },
        getTransactions: async (address: Address) => {
          // Return different transactions based on the address being queried
          const isOffRamp = address.equals(offRampAddress)
          if (isOffRamp) {
            return [mockOffRampTx]
          }
          return []
        },
      } as unknown as TonClient

      const mockWallet: TONWallet = {
        getAddress: () => mockWalletAddress.toString(),
        sendTransaction: async (unsignedTx: { to: string; body: Cell; value?: bigint }) => {
          if (opts?.shouldFail) {
            throw new Error('Transaction failed')
          }
          capturedTransfer = {
            to: unsignedTx.to,
            body: unsignedTx.body,
            value: unsignedTx.value,
          }
          return currentSeqno
        },
      }

      return {
        client: mockClient,
        wallet: mockWallet,
        getCapturedTransfer: () => capturedTransfer,
        mockTxLt,
        mockTxHash,
      }
    }

    it('should send to offRamp with correct value and seqno', async () => {
      const { client, wallet, getCapturedTransfer } = createMockClientAndWallet({ seqno: 42 })
      const tonChain = new TONChain(client, mockNetworkInfo, { fetch: mockTonFetch })

      await tonChain.execute({
        offRamp: TON_OFFRAMP_ADDRESS_TEST,
        input: baseExecReport,
        wallet,
      })

      const captured = getCapturedTransfer()
      assert.ok(captured, 'sendTransaction should be called')
      assert.equal(captured.to, TON_OFFRAMP_ADDRESS_TEST, 'should send to offRamp address')
      assert.ok(captured.body instanceof Object, 'body should be a Cell')
      assert.equal(captured.value, toNano('0.3'), 'should send 0.3 GRAM for gas')
    })

    it('should build Cell body with MANUALLY_EXECUTE_OPCODE', async () => {
      const { client, wallet, getCapturedTransfer } = createMockClientAndWallet()
      const tonChain = new TONChain(client, mockNetworkInfo, { fetch: mockTonFetch })

      await tonChain.execute({
        offRamp: TON_OFFRAMP_ADDRESS_TEST,
        input: baseExecReport,
        wallet,
      })

      const captured = getCapturedTransfer()!
      const slice = captured.body.beginParse()

      assert.equal(
        slice.loadUint(32),
        MANUALLY_EXECUTE_OPCODE,
        'opcode should be MANUALLY_EXECUTE_OPCODE',
      )
      assert.equal(slice.loadUint(64), 0, 'queryId should be 0')
    })

    it('should return tx hash in workchain:address:lt:hash format', async () => {
      const { client, wallet, mockTxLt, mockTxHash } = createMockClientAndWallet({
        txLt: '42317062000001',
        txHash: 'bb94e574159e19660ab558347f59f80fd005b44c544417df38d0dfb08f2bd395',
      })
      const tonChain = new TONChain(client, mockNetworkInfo, { fetch: mockTonFetch })

      const result = await tonChain.execute({
        offRamp: TON_OFFRAMP_ADDRESS_TEST,
        input: baseExecReport,
        wallet,
      })

      const [workchain, address, lt, hash] = result.log.transactionHash.split(':') as [
        string,
        string,
        string,
        string,
      ]
      assert.equal(workchain, '0', 'workchain should be 0')
      assert.equal(address.length, 64, 'address should be 64 hex chars')
      assert.equal(lt, mockTxLt, 'lt should match transaction lt')
      assert.equal(hash, mockTxHash, 'hash should match transaction hash')
    })

    it('should reject non-TON wallet', async () => {
      const { client } = createMockClientAndWallet()
      const tonChain = new TONChain(client, mockNetworkInfo)

      await assert.rejects(
        tonChain.execute({
          offRamp: TON_OFFRAMP_ADDRESS_TEST,
          input: baseExecReport,
          wallet: { invalid: true },
        }),
        /Wallet must be a Signer/,
      )
    })

    it('should propagate sendTransfer errors', async () => {
      const { client, wallet } = createMockClientAndWallet({ shouldFail: true })
      const tonChain = new TONChain(client, mockNetworkInfo)

      await assert.rejects(
        tonChain.execute({
          offRamp: TON_OFFRAMP_ADDRESS_TEST,
          input: baseExecReport,
          wallet,
        }),
        /Transaction failed/,
      )
    })
  })

  describe('generateUnsignedExecute', () => {
    it('should return UnsignedTONTx with family=ton', async () => {
      const tonChain = new TONChain({ getTransactions: async () => [] } as any, mockNetworkInfo)

      const unsigned = await tonChain.generateUnsignedExecute({
        payer: '0:' + 'b'.repeat(64),
        offRamp: TON_OFFRAMP_ADDRESS_TEST,
        input: baseExecReport,
      })

      assert.equal(unsigned.family, ChainFamily.TON)
      assert.equal(unsigned.to, TON_OFFRAMP_ADDRESS_TEST)
      assert.ok(unsigned.body instanceof Object, 'body should be a Cell')
    })
  })

  describe('typeAndVersion', () => {
    const mockNetworkInfo = networkInfo('ton-testnet')

    function createMockClient(opts: { contractType: string; version: string }) {
      const typeCell = beginCell().storeStringTail(opts.contractType).endCell()
      const versionCell = beginCell().storeStringTail(opts.version).endCell()

      return {
        runMethod: async (_address: Address, method: string) => {
          if (method === 'typeAndVersion') {
            let readIndex = 0
            return {
              stack: {
                readCell: () => {
                  readIndex++
                  return readIndex === 1 ? typeCell : versionCell
                },
              },
            }
          }
          throw new Error(`Unknown method: ${method}`)
        },
        getTransactions: async () => [],
      } as unknown as TonClient
    }

    it('should parse OffRamp type and version', async () => {
      const client = createMockClient({
        contractType: 'com.chainlink.ton.ccip.OffRamp',
        version: '1.6.0',
      })
      const tonChain = new TONChain(client, mockNetworkInfo)

      const result = await tonChain.typeAndVersion(
        'EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa',
      )

      assert.equal(result[0], 'OffRamp')
      assert.equal(result[1], '1.6.0')
      assert.equal(result[2], 'OffRamp 1.6.0')
    })

    it('should parse OnRamp type and version', async () => {
      const client = createMockClient({
        contractType: 'com.chainlink.ton.ccip.OnRamp',
        version: '1.6.0',
      })
      const tonChain = new TONChain(client, mockNetworkInfo)

      const result = await tonChain.typeAndVersion(
        'EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa',
      )

      assert.equal(result[0], 'OnRamp')
      assert.equal(result[1], '1.6.0')
      assert.equal(result[2], 'OnRamp 1.6.0')
    })

    it('should parse Router type and version', async () => {
      const client = createMockClient({
        contractType: 'com.chainlink.ton.ccip.Router',
        version: '1.6.0',
      })
      const tonChain = new TONChain(client, mockNetworkInfo)

      const result = await tonChain.typeAndVersion(
        'EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa',
      )

      assert.equal(result[0], 'Router')
      assert.equal(result[1], '1.6.0')
      assert.equal(result[2], 'Router 1.6.0')
    })

    it('should handle version with suffix', async () => {
      const client = createMockClient({
        contractType: 'com.chainlink.ton.ccip.OffRamp',
        version: '1.6.0-dev',
      })
      const tonChain = new TONChain(client, mockNetworkInfo)

      const result = await tonChain.typeAndVersion(
        'EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa',
      )

      assert.equal(result[0], 'OffRamp')
      assert.equal(result[1], '1.6.0')
    })
  })
  describe('getTokenInfo', () => {
    const mockNetworkInfo = networkInfo('ton-testnet')

    function createMockClientForJetton(opts: {
      totalSupply?: bigint
      mintable?: boolean
      contentType: 'onchain' | 'offchain' | 'error'
      symbol?: string
      decimals?: number
      uri?: string
    }) {
      let contentCell: Cell

      if (opts.contentType === 'onchain') {
        // Build onchain metadata dict per TEP-64
        const symbolHash = BigInt(
          '0xb76a7ca153c24671658335bbd08946350ffc621fa1c516e7123095d4ffd5c581',
        )
        const decimalsHash = BigInt(
          '0xee80fd2f1e03480e2282363596ee752d7bb27f50776b95086a0279189675923e',
        )

        const dict = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell())

        if (opts.symbol) {
          const symbolCell = beginCell().storeUint(0, 8).storeStringTail(opts.symbol).endCell()
          dict.set(symbolHash, symbolCell)
        }

        if (opts.decimals !== undefined) {
          const decimalsCell = beginCell()
            .storeUint(0, 8)
            .storeStringTail(opts.decimals.toString())
            .endCell()
          dict.set(decimalsHash, decimalsCell)
        }

        contentCell = beginCell().storeUint(0x00, 8).storeDict(dict).endCell()
      } else if (opts.contentType === 'offchain') {
        contentCell = beginCell()
          .storeUint(0x01, 8)
          .storeStringTail(opts.uri ?? '')
          .endCell()
      } else {
        // Invalid content for error testing
        contentCell = beginCell().endCell()
      }

      const mockAddress = Address.parse('EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa')

      return {
        runMethod: async (_address: Address, method: string) => {
          if (method === 'get_jetton_data') {
            return {
              stack: {
                readBigNumber: () => opts.totalSupply ?? 1000000000n,
                readAddress: () => mockAddress,
                readCell: () => contentCell,
              },
            }
          }
          throw new Error(`Unknown method: ${method}`)
        },
        getTransactions: async () => [],
      } as unknown as TonClient
    }

    it('should parse onchain jetton metadata with symbol and decimals', async () => {
      const client = createMockClientForJetton({
        contentType: 'onchain',
        symbol: 'USDT',
        decimals: 6,
      })
      const tonChain = new TONChain(client, mockNetworkInfo)

      const result = await tonChain.getTokenInfo('EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa')

      assert.equal(result.symbol, 'USDT')
      assert.equal(result.decimals, 6)
    })

    it('should return defaults for onchain metadata without symbol/decimals', async () => {
      const client = createMockClientForJetton({
        contentType: 'onchain',
      })
      const tonChain = new TONChain(client, mockNetworkInfo)

      const result = await tonChain.getTokenInfo('EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa')

      assert.equal(result.symbol, 'JETTON')
      assert.equal(result.decimals, 9)
    })

    it('should return defaults when get_jetton_data fails', async () => {
      const client = {
        runMethod: async () => {
          throw new Error('Contract not found')
        },
        getTransactions: async () => [],
      } as unknown as TonClient

      const tonChain = new TONChain(client, mockNetworkInfo)

      const result = await tonChain.getTokenInfo('EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa')

      assert.equal(result.symbol, '')
      assert.equal(result.decimals, 9)
    })

    it('should handle invalid decimals value gracefully', async () => {
      const decimalsHash = BigInt(
        '0xee80fd2f1e03480e2282363596ee752d7bb27f50776b95086a0279189675923e',
      )

      const dict = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell())
      const decimalsCell = beginCell().storeUint(0, 8).storeStringTail('invalid').endCell()
      dict.set(decimalsHash, decimalsCell)

      const contentCell = beginCell().storeUint(0x00, 8).storeDict(dict).endCell()
      const mockAddress = Address.parse('EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa')

      const client = {
        runMethod: async () => ({
          stack: {
            readBigNumber: () => 1000000000n,
            readAddress: () => mockAddress,
            readCell: () => contentCell,
          },
        }),
        getTransactions: async () => [],
      } as unknown as TonClient

      const tonChain = new TONChain(client, mockNetworkInfo)
      const result = await tonChain.getTokenInfo('EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa')

      // Should use default decimals when parsing fails
      assert.equal(result.decimals, 9)
    })
  })

  describe('getAddress', () => {
    it('should parse 32-byte hash (workchain 0)', () => {
      const hash = '0x' + 'ab'.repeat(32)
      const result = TONChain.getAddress(hash)
      assert.equal(result, `0:${'ab'.repeat(32)}`)
    })

    it('should parse 33-byte format (workchain + hash)', () => {
      const data = Buffer.alloc(33)
      data[0] = 0 // workchain 0
      data.fill(0xab, 1)
      const result = TONChain.getAddress(data)
      assert.equal(result, `0:${'ab'.repeat(32)}`)
    })

    it('should parse 33-byte format with workchain -1', () => {
      const data = Buffer.alloc(33)
      data[0] = 0xff // workchain -1
      data.fill(0xab, 1)
      const result = TONChain.getAddress(data)
      assert.equal(result, `-1:${'ab'.repeat(32)}`)
    })

    it('should parse 36-byte CCIP format', () => {
      const data = Buffer.alloc(36)
      data.writeInt32BE(0, 0) // workchain 0
      data.fill(0xab, 4)
      const result = TONChain.getAddress(data)
      assert.equal(result, `0:${'ab'.repeat(32)}`)
    })

    it('should parse user-friendly address', () => {
      const result = TONChain.getAddress('EQDtFpEwcFAEcRe5mLVh2N6C0x-_hJEM7W61_JLnSF74p4q2')
      assert.match(result, /^0:[a-f0-9]{64}$/)
    })

    it('should pass through raw format', () => {
      const raw = `0:${'ab'.repeat(32)}`
      const result = TONChain.getAddress(raw)
      assert.equal(result, raw)
    })

    it('should pass through raw format with workchain -1', () => {
      const raw = `-1:${'ab'.repeat(32)}`
      const result = TONChain.getAddress(raw)
      assert.equal(result, raw)
    })

    it('should canonicalize non-bounceable user-friendly address to raw', () => {
      const raw = `0:${'ab'.repeat(32)}`
      const friendly = Address.parseRaw(raw).toString({ bounceable: false })
      const result = TONChain.getAddress(friendly)
      assert.equal(result, raw)
    })

    it('should canonicalize test-only user-friendly address to raw', () => {
      const raw = `0:${'cd'.repeat(32)}`
      const friendly = Address.parseRaw(raw).toString({
        bounceable: true,
        testOnly: true,
        urlSafe: true,
      })
      const result = TONChain.getAddress(friendly)
      assert.equal(result, raw)
    })

    it('should reject strings that look like raw format but are not valid addresses', () => {
      assert.throws(() => TONChain.getAddress('foo:bar'), /Unsupported data format/)
    })

    it('should throw for invalid length', () => {
      assert.throws(
        () => TONChain.getAddress('0x' + 'ab'.repeat(10)),
        /Invalid TON address bytes length/,
      )
    })
  })

  describe('formatAddress', () => {
    it('should convert raw format to friendly format', () => {
      const raw = `0:${'ab'.repeat(32)}`
      const result = TONChain.formatAddress(raw)
      // Should return friendly format starting with EQ (workchain 0, bounceable)
      assert.match(result, /^EQ/)
      // Verify round-trip: parsing back should give same raw address
      assert.equal(Address.parseRaw(raw).toString(), result)
    })

    it('should convert workchain -1 raw format to friendly format', () => {
      const raw = `-1:${'ab'.repeat(32)}`
      const result = TONChain.formatAddress(raw)
      // Workchain -1 uses Ef prefix (bounceable masterchain)
      assert.match(result, /^Ef/)
    })

    it('should return friendly format unchanged', () => {
      const friendly = 'EQDtFpEwcFAEcRe5mLVh2N6C0x-_hJEM7W61_JLnSF74p4q2'
      const result = TONChain.formatAddress(friendly)
      assert.equal(result, friendly)
    })

    it('should return original if parsing fails', () => {
      const invalid = 'not-a-valid-address'
      const result = TONChain.formatAddress(invalid)
      assert.equal(result, invalid)
    })
  })

  describe('formatTxHash', () => {
    it('should extract hash from composite format', () => {
      const hash = 'abcd1234' + '5'.repeat(56)
      const composite = `0:${'a'.repeat(64)}:12345678:${hash}`
      const result = TONChain.formatTxHash(composite)
      assert.equal(result, hash)
    })

    it('should return raw hash unchanged', () => {
      const hash = 'a'.repeat(64)
      const result = TONChain.formatTxHash(hash)
      assert.equal(result, hash)
    })

    it('should return unknown format unchanged', () => {
      const unknown = 'some-unknown-format'
      const result = TONChain.formatTxHash(unknown)
      assert.equal(result, unknown)
    })

    it('should handle 3-part format (not composite) unchanged', () => {
      const threeParts = `0:${'a'.repeat(64)}:12345`
      const result = TONChain.formatTxHash(threeParts)
      assert.equal(result, threeParts)
    })
  })

  describe('isTxHash', () => {
    it('should accept 64-char hex hash', () => {
      assert.equal(TONChain.isTxHash('a'.repeat(64)), true)
    })

    it('should accept 0x-prefixed hex hash', () => {
      assert.equal(TONChain.isTxHash('0x' + 'a'.repeat(64)), true)
    })

    it('should accept composite format', () => {
      const hash = `0:${'a'.repeat(64)}:12345:${'b'.repeat(64)}`
      assert.equal(TONChain.isTxHash(hash), true)
    })

    it('should accept workchain -1', () => {
      const hash = `-1:${'a'.repeat(64)}:12345:${'b'.repeat(64)}`
      assert.equal(TONChain.isTxHash(hash), true)
    })

    it('should reject invalid formats', () => {
      assert.equal(TONChain.isTxHash('invalid'), false)
      assert.equal(TONChain.isTxHash('0x' + 'g'.repeat(64)), false) // invalid hex
      assert.equal(TONChain.isTxHash(123), false)
      assert.equal(TONChain.isTxHash(null), false)
    })
  })

  describe('getExecutionReceipts override', () => {
    const mockNetworkInfo = networkInfo('ton-testnet')

    const TEST_MESSAGE_ID = '0x' + '1'.repeat(64)
    const TEST_SOURCE_CHAIN_SELECTOR = 16015286601757825753n
    const TEST_OFFRAMP = '0:9f2e995aebceb97ae094dbe4cf973cbc8a402b4f0ac5287a00be8aca042d51b9'

    // Helper to create a valid ExecutionStateChanged BOC cell
    function createExecutionStateChangedCell(state: number) {
      return beginCell()
        .storeUint(TEST_SOURCE_CHAIN_SELECTOR, 64) // sourceChainSelector
        .storeUint(1n, 64) // sequenceNumber
        .storeUint(BigInt(TEST_MESSAGE_ID), 256) // messageId
        .storeUint(state, 8) // state
        .endCell()
    }

    // Helper to create a mock transaction with external-out message containing ExecutionStateChanged
    function createMockTransaction(state: number, lt: number, timestamp?: number) {
      const cell = createExecutionStateChangedCell(state)
      const txHash = Buffer.alloc(32)
      txHash.fill(lt % 256) // Different hash per lt
      const offRampAddress = Address.parse(TEST_OFFRAMP)
      const execStateChangedCrc = BigInt(crc32('ExecutionStateChanged'))

      return {
        tx: {
          lt: BigInt(lt),
          hash: () => txHash,
          now: timestamp ?? Math.floor(Date.now() / 1000),
          address: BigInt('0x' + offRampAddress.hash.toString('hex')),
          outMessages: new Map([
            [
              0,
              {
                info: {
                  type: 'external-out' as const,
                  src: offRampAddress,
                  dest: { value: execStateChangedCrc },
                },
                body: cell,
              },
            ],
          ]),
        },
      }
    }

    function createMockClient(transactions: ReturnType<typeof createMockTransaction>[]) {
      // Sort by lt descending (newest first) to match TON API behavior
      const sortedTxs = [...transactions].sort((a, b) => Number(b.tx.lt) - Number(a.tx.lt))
      // Link each tx to its predecessor (older = next in the desc list) so the getLogs
      // contiguity check sees an unbroken chain; the oldest links to genesis (0).
      sortedTxs.forEach((t, i) => {
        const tx = t.tx as { prevTransactionLt?: bigint; prevTransactionHash?: bigint }
        tx.prevTransactionLt = i < sortedTxs.length - 1 ? sortedTxs[i + 1]!.tx.lt : 0n
        tx.prevTransactionHash = 0n
      })

      return {
        parameters: { endpoint: 'http://mock-ton-api' },
        ...mockMasterchain,
        // Stateless pagination over the fixture, honoring TonClient semantics: a
        // (lt, hash) anchor is EXCLUSIVE unless `inclusive: true`; to_lt exclusive;
        // newest first. (The first-call-only version broke when getLogs started
        // probing the account tip to age-gate the index-driven walk.)
        getTransactions: async (
          _addr: unknown,
          opts?: { lt?: string; to_lt?: string; limit?: number; inclusive?: boolean },
        ) => {
          const toLt = opts?.to_lt != null ? BigInt(opts.to_lt) : 0n
          const topBound =
            opts?.lt == null
              ? undefined
              : opts.inclusive === true
                ? BigInt(opts.lt)
                : BigInt(opts.lt) - 1n
          return sortedTxs
            .filter((t) => t.tx.lt > toLt && (topBound == null || t.tx.lt <= topBound))
            .slice(0, opts?.limit ?? 99)
            .map((t) => t.tx)
        },
      } as unknown as TonClient
    }

    const baseRequest = {
      sourceChainSelector: TEST_SOURCE_CHAIN_SELECTOR,
      messageId: TEST_MESSAGE_ID,
      startTime: 1,
    }

    it('should filter out Untouched state (0)', async () => {
      const mockClient = createMockClient([
        createMockTransaction(0, 1000), // Untouched - should be filtered
        createMockTransaction(2, 1001), // Success - should be yielded
      ])

      const tonChain = new TONChain(mockClient, mockNetworkInfo, { fetch: mockTonFetch })

      const receipts = []
      for await (const receipt of tonChain.getExecutionReceipts({
        offRamp: TEST_OFFRAMP,
        ...baseRequest,
      })) {
        receipts.push(receipt)
      }

      // Should only have Success, not Untouched
      assert.equal(receipts.length, 1, 'Should have exactly 1 receipt')
      assert.equal(receipts[0]!.receipt.state, 2, 'Receipt state should be Success (2)')
    })

    it('should yield InProgress state (1) alongside other states', async () => {
      const mockClient = createMockClient([
        createMockTransaction(1, 1000), // InProgress - should be yielded
        createMockTransaction(3, 1001), // Failure - should be yielded
      ])

      const tonChain = new TONChain(mockClient, mockNetworkInfo, { fetch: mockTonFetch })

      const receipts = []
      for await (const receipt of tonChain.getExecutionReceipts({
        offRamp: TEST_OFFRAMP,
        ...baseRequest,
      })) {
        receipts.push(receipt)
      }

      // Both InProgress and Failure are yielded (InProgress fix: cbeae82d)
      assert.equal(receipts.length, 2, 'Should have exactly 2 receipts')
      assert.equal(receipts[0]!.receipt.state, 1, 'First receipt state should be InProgress (1)')
      assert.equal(receipts[1]!.receipt.state, 3, 'Second receipt state should be Failure (3)')
    })

    it('should yield both Success and Failure states', async () => {
      // Create transactions with timestamps in the past
      const pastTimestamp = 100 // Fixed timestamp for deterministic testing

      const mockClient = createMockClient([
        createMockTransaction(3, 1000, pastTimestamp), // Failure
        createMockTransaction(2, 1001, pastTimestamp + 1), // Success
      ])

      const tonChain = new TONChain(mockClient, mockNetworkInfo, { fetch: mockTonFetch })

      // Use startTime before the mock transactions so they are included
      const request = {
        sourceChainSelector: TEST_SOURCE_CHAIN_SELECTOR,
        messageId: TEST_MESSAGE_ID,
        startTime: pastTimestamp - 10, // Before mock tx timestamps
      }

      const receipts = []
      for await (const receipt of tonChain.getExecutionReceipts({
        offRamp: TEST_OFFRAMP,
        ...request,
      })) {
        receipts.push(receipt)
      }

      // Should have both Failure and Success
      assert.equal(receipts.length, 2, 'Should have exactly 2 receipts')
      const states = receipts.map((r) => r.receipt.state)
      assert.ok(states.includes(2), 'Should include Success state (2)')
      assert.ok(states.includes(3), 'Should include Failure state (3)')
    })

    it('should filter by messageId', async () => {
      // Create a cell with a different messageId
      const otherMessageIdCell = beginCell()
        .storeUint(TEST_SOURCE_CHAIN_SELECTOR, 64)
        .storeUint(1n, 64)
        .storeUint(BigInt('0x' + '2'.repeat(64)), 256) // Different messageId
        .storeUint(2, 8) // Success
        .endCell()

      // Create transactions: one with matching messageId, one with different
      const matchingTx = createMockTransaction(2, 1000) // Matching messageId - should be yielded
      const offRampAddress = Address.parse(TEST_OFFRAMP)
      const execStateChangedCrc = BigInt(crc32('ExecutionStateChanged'))
      const otherTx = {
        tx: {
          lt: BigInt(999),
          hash: () => Buffer.alloc(32, 0x99),
          now: Math.floor(Date.now() / 1000),
          address: BigInt('0x' + offRampAddress.hash.toString('hex')),
          outMessages: new Map([
            [
              0,
              {
                info: {
                  type: 'external-out' as const,
                  src: offRampAddress,
                  dest: { value: execStateChangedCrc },
                },
                body: otherMessageIdCell,
              },
            ],
          ]),
        },
      }

      const mockClient = createMockClient([matchingTx, otherTx])

      const tonChain = new TONChain(mockClient, mockNetworkInfo, { fetch: mockTonFetch })

      const receipts = []
      for await (const receipt of tonChain.getExecutionReceipts({
        offRamp: TEST_OFFRAMP,
        ...baseRequest,
      })) {
        receipts.push(receipt)
      }

      // Should only have the one with matching messageId
      assert.equal(receipts.length, 1, 'Should have exactly 1 receipt')
      assert.equal(receipts[0]!.receipt.messageId, TEST_MESSAGE_ID)
    })
  })

  describe('v3 index url resolution', () => {
    // A raw-hash tx lookup is the simplest v3 call to observe end-to-end: which index
    // URL served it (and whether a probe preceded it) is the point of these tests.
    const TX_RESPONSE = () =>
      new Response(
        JSON.stringify({
          transactions: [{ account: '0:' + '11'.repeat(32), lt: '123', hash: 'def' }],
        }),
        { headers: { 'Content-Type': 'application/json' } },
      )

    function chainCapturingV3Urls(
      ctx: { v3Url?: string },
      endpoint: string,
      handle: (url: URL) => Response,
    ) {
      const urls: string[] = []
      const fetchImpl = (async (input: unknown) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        urls.push(url.href)
        return handle(url)
      }) as unknown as typeof fetch
      const client = {
        parameters: { endpoint },
        // Hydration after the index lookup: the lookup's account/lt are synthetic, so
        // this returns null and getTransaction rejects — the captured URL is the point.
        getTransaction: async () => null,
      } as unknown as TonClient
      return { chain: new TONChain(client, mockNetworkInfo, { ...ctx, fetch: fetchImpl }), urls }
    }

    it('raw-hash tx lookup honors ctx.v3Url verbatim (no probe)', async () => {
      const { chain, urls } = chainCapturingV3Urls(
        { v3Url: 'http://mock-index.example/api/v3?api_key=s3cr3t' },
        'https://toncenter.com/api/v2/jsonRPC?api_key=rpc-key',
        (url) =>
          url.pathname === '/api/v3/transactions'
            ? TX_RESPONSE()
            : new Response('', { status: 404 }),
      )

      await assert.rejects(() => chain.getTransaction('ab'.repeat(32)), /not found/i)

      const v3 = urls.filter((u) => u.includes('/api/v3'))
      assert.equal(v3.length, 1, `exactly one v3 call expected, got: ${urls.join(', ')}`)
      const parsed = new URL(v3[0]!)
      assert.equal(parsed.origin, 'http://mock-index.example')
      assert.equal(parsed.pathname, '/api/v3/transactions')
      assert.equal(parsed.searchParams.get('api_key'), 's3cr3t')
      assert.equal(parsed.searchParams.get('hash'), 'ab'.repeat(32))
    })

    it('a derived v3 url is probed and kept when the host serves v3', async () => {
      const { chain, urls } = chainCapturingV3Urls(
        {},
        'http://mock-ton-api/api/v2/jsonRPC',
        (url) =>
          url.pathname === '/api/v3/masterchainInfo'
            ? new Response(JSON.stringify({ last: { seqno: 100 } }), {
                headers: { 'Content-Type': 'application/json' },
              })
            : url.pathname === '/api/v3/transactions'
              ? TX_RESPONSE()
              : new Response('', { status: 404 }),
      )

      await assert.rejects(() => chain.getTransaction('ab'.repeat(32)), /not found/i)

      const v3 = urls.filter((u) => u.includes('/api/v3'))
      assert.ok(
        v3.every((u) => u.startsWith('http://mock-ton-api/api/v3/')),
        `every v3 call must target the derived index; got: ${v3.join(', ')}`,
      )
      assert.match(v3[0]!, /masterchainInfo/, 'the probe (v3-only method) goes first')
      assert.match(
        v3.at(-1)!,
        /\/api\/v3\/transactions\?/,
        'the raw-hash lookup then uses the derived index',
      )
    })

    it('a failed probe on a v2-only host falls back to the public index', async () => {
      const { chain, urls } = chainCapturingV3Urls(
        {},
        'http://v2-only.example/api/v2/jsonRPC',
        (url) =>
          url.host === 'testnet.toncenter.com' && url.pathname === '/api/v3/transactions'
            ? TX_RESPONSE()
            : new Response('no v3 here', { status: 404 }),
      )

      await assert.rejects(() => chain.getTransaction('ab'.repeat(32)), /not found/i)

      assert.match(
        urls[0]!,
        /^http:\/\/v2-only\.example\/api\/v3\/masterchainInfo/,
        'the probe hits the derived host first',
      )
      assert.ok(
        urls.some((u) => u.startsWith('https://testnet.toncenter.com/api/v3/transactions')),
        `the lookup must fall back to the public index; got: ${urls.join(', ')}`,
      )
      assert.ok(
        urls.every(
          (u) => !u.startsWith('http://v2-only.example/api/v3/') || u.includes('masterchainInfo'),
        ),
        'nothing but the probe ever touches the v2-only host',
      )
    })
  })

  describe('fromUrl', () => {
    it('appends the JSON-RPC path while preserving the query string', async () => {
      const chain = await TONChain.fromUrl('https://testnet.toncenter.com/api/v2?api_key=s3cr3t')
      assert.equal(
        chain.provider.parameters.endpoint,
        'https://testnet.toncenter.com/api/v2/jsonRPC?api_key=s3cr3t',
      )
    })

    it('leaves an endpoint already pointing at the JSON-RPC path alone', async () => {
      const url = 'https://testnet.toncenter.com/api/v2/jsonRPC?api_key=s3cr3t'
      const chain = await TONChain.fromUrl(url)
      assert.equal(chain.provider.parameters.endpoint, url)
    })

    it('detects the network from toncenter hostnames without an API call', async () => {
      const testnet = await TONChain.fromUrl('https://testnet.toncenter.com/api/v2?api_key=s3cr3t')
      assert.equal(testnet.network.name, 'ton-testnet')
      const mainnet = await TONChain.fromUrl('https://toncenter.com/api/v2?api_key=s3cr3t')
      assert.equal(mainnet.network.name, 'ton-mainnet')
    })

    it('sends the JSON-RPC body to the endpoint, with the query string intact', async () => {
      const urls: string[] = []
      const bodies: string[] = []
      const chain = await TONChain.fromUrl('https://testnet.toncenter.com/api/v2?api_key=s3cr3t', {
        fetch: async (input, init) => {
          urls.push(input instanceof Request ? input.url : String(input))
          bodies.push(typeof init?.body === 'string' ? init.body : '')
          return mockTonFetch(input, init)
        },
      })
      await chain.getMCSeqNoByLt(1n)
      assert.equal(urls.length, 1)
      assert.equal(urls[0], 'https://testnet.toncenter.com/api/v2/jsonRPC?api_key=s3cr3t')
      const body = JSON.parse(bodies[0]!)
      assert.equal(body.jsonrpc, '2.0')
      assert.equal(body.method, 'lookupBlock')
      assert.equal(body.params.workchain, -1)
      assert.equal(body.params.lt, '1')
    })
  })

  describe('getLogs completeness (only whole, sealed masterchain blocks)', () => {
    const mockNetworkInfo = networkInfo('ton-testnet')
    const OFFRAMP = '0:9f2e995aebceb97ae094dbe4cf973cbc8a402b4f0ac5287a00be8aca042d51b9'
    const ROOT_SHARD = '-9223372036854775808'
    const topicCrc = crc32('ExecutionStateChanged')

    // Each masterchain block N commits account txs up to shard end_lt N*1000. Account txs
    // live at lt = block*1000 + k (k in 1..99), all within block N's shard block.
    const SHARD_END = (seqno: number) => BigInt(seqno * 1000 + 999)
    const blockOf = (lt: bigint) => Math.floor(Number(lt) / 1000)

    function tx(lt: number) {
      const buf = Buffer.alloc(32)
      buf.writeUInt32BE(lt >>> 0, 28)
      const cell = beginCell()
        .storeUint(16015286601757825753n, 64)
        .storeUint(1n, 64)
        .storeUint(BigInt('0x' + '1'.repeat(64)), 256)
        .storeUint(2, 8)
        .endCell()
      return {
        lt: BigInt(lt),
        hash: () => buf,
        now: 100 + lt,
        address: BigInt('0x' + Address.parse(OFFRAMP).hash.toString('hex')),
        outMessages: new Map([
          [
            0,
            {
              info: {
                type: 'external-out' as const,
                src: Address.parse(OFFRAMP),
                dest: { value: BigInt(crc32('ExecutionStateChanged')) },
                createdLt: BigInt(lt),
              },
              body: cell,
            },
          ],
        ]),
      }
    }

    // Build a chain whose masterchain tip is `latest` and whose real account history is
    // `all` (ascending); the client only returns `all \ missing`, so a `missing` lt appears
    // on-chain (its successor still links to it via prevTransactionLt) but isn't indexed yet —
    // i.e. a gap. lookupBlock deliberately UNDER-assigns (returns block-1) to exercise the
    // committingSeqno climb. getTransactions honours the (lt, hash, to_lt, limit) cursor.
    function makeChain(
      latest: number,
      all: number[],
      missing: number[] = [],
      {
        underAssign = true,
        txOf = tx,
        v3,
      }: {
        underAssign?: boolean
        txOf?: (lt: number) => ReturnType<typeof tx>
        v3?: {
          /** Indexed masterchain tip (default: latest). */
          tip?: number
          /** Every v3 request 500s (probe failure → v2 fallback). */
          fail?: boolean
          /** Explicit `/messages` rows in the order the index serves them (its native
           * created_at order) — lets tests inject created_lt disorder. Each row's tx
           * must be one of `all`; `out_msg_tx_hash` is derived from `txLt`. */
          rows?: { txLt: number; createdLt: string; createdAt: string; noHash?: boolean }[]
          /** Anchored (batched hydration) v2 pages throw: the per-tx fetch must take over. */
          failChunk?: boolean
          /** v2 no longer keeps transactions at or below this lt: reads of them fail with
           * the endpoint's `LITE_SERVER_UNKNOWN ... lt not in db`. */
          retention?: number
          /** Transactions the index's `/transactions?hash=` lookup leaves out (an
           * incomplete index; its ordered list still has them). */
          unindexed?: number[]
        }
      } = {},
    ) {
      const asc = [...all].sort((a, b) => a - b)
      // Link each lt to its true on-chain predecessor (over the FULL history).
      const prevLt = new Map<bigint, bigint>()
      asc.forEach((lt, i) => prevLt.set(BigInt(lt), i > 0 ? BigInt(asc[i - 1]!) : 0n))
      const present = asc.filter((lt) => !missing.includes(lt))
      const linked = present
        .map((lt) => txOf(lt))
        .reverse()
        .map((t) => ({ ...t, prevTransactionLt: prevLt.get(t.lt)!, prevTransactionHash: 0n }))

      const byLt = new Map(asc.map((lt) => [BigInt(lt), txOf(lt)] as const))
      const hashB64 = (lt: number) => (byLt.get(BigInt(lt))!.hash() as Buffer).toString('base64')
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
      // The v3 index: one row per account out-message. Default rows are derived
      // lt-ascending (created_at = 100 + lt, matching every tx builder); explicit
      // `rows` are served verbatim, in the given order.
      const bodyOf = (msg: { body: Cell }) => ({ body: msg.body.toBoc().toString('base64') })
      // The index's message hash: the hash of the full log message cell, whose 256-bit
      // external destination holds the topic (as chainlink-ton emits it).
      const msgHashOf = (
        msg: { info: { src: Address; dest: { value: bigint }; createdLt: bigint }; body: Cell },
        createdAt: number | string,
      ) =>
        beginCell()
          .store(
            storeMessage({
              info: {
                type: 'external-out',
                src: msg.info.src,
                dest: new ExternalAddress(msg.info.dest.value, 256),
                createdLt: msg.info.createdLt,
                createdAt: Number(createdAt),
              },
              body: msg.body,
            }),
          )
          .endCell()
          .hash()
          .toString('base64')
      const v3Rows: {
        hash: string
        source: string | null
        destination: string | null
        created_lt: string
        created_at: string
        out_msg_tx_hash?: string | null
        message_content?: { body: string }
      }[] =
        v3?.rows?.map((r) => ({
          hash: msgHashOf(
            {
              ...[...byLt.get(BigInt(r.txLt))!.outMessages.values()][0]!,
              info: {
                ...[...byLt.get(BigInt(r.txLt))!.outMessages.values()][0]!.info,
                createdLt: BigInt(r.createdLt),
              },
            },
            r.createdAt,
          ),
          source: OFFRAMP,
          destination: null,
          created_lt: r.createdLt,
          created_at: r.createdAt,
          out_msg_tx_hash: r.noHash ? null : hashB64(r.txLt),
          message_content: bodyOf([...byLt.get(BigInt(r.txLt))!.outMessages.values()][0]!),
        })) ??
        asc.flatMap((lt) => {
          const t = byLt.get(BigInt(lt))!
          return [...t.outMessages.values()].map((msg) => ({
            hash: msgHashOf(msg, t.now),
            source: OFFRAMP,
            destination: null,
            created_lt: String(msg.info.createdLt),
            created_at: String(t.now),
            out_msg_tx_hash: hashB64(lt),
            message_content: bodyOf(msg),
          }))
        })
      // The index filters rows by the first 32 bits of their body (`opcode`).
      const opcodeOf = (row: (typeof v3Rows)[number]) => {
        const body = Cell.fromBase64(row.message_content!.body).beginParse()
        return body.remainingBits >= 32 ? body.preloadUint(32) : undefined
      }
      const retained = (lt: bigint | string) => v3?.retention == null || BigInt(lt) > v3.retention
      const retentionError = () =>
        Object.assign(new Error('Request failed with status code 500'), {
          response: {
            status: 500,
            data: {
              ok: false,
              error:
                'LITE_SERVER_UNKNOWN: cannot compute block with specified transaction: lt not in db',
            },
          },
        })

      const calls = {
        v3Messages: 0,
        v3Reqs: [] as Record<string, string>[],
        /** Every v3 index URL requested. */
        v3Urls: [] as string[],
        /** v2 getTransactions pages that WALK the account's tx chain (no inclusive anchor). */
        v2Walk: 0,
        /** `limit` of each anchored inclusive v2 page: the fast path's batched hydration
         * (and the index-driven deep walk, which pages the same way). */
        v2Chunks: [] as number[],
        /** lts hydrated one by one through getTransaction(lt, hash). */
        v2Single: [] as number[],
      }
      const fetchImpl = (async (input: unknown, opts?: { body?: string }) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.includes('/api/v3/')) {
          if (!v3) throw new Error(`unexpected v3 url (harness has no v3): ${url}`)
          calls.v3Messages++
          calls.v3Urls.push(url)
          const req = Object.fromEntries(new URL(url).searchParams.entries())
          if (url.includes('/messages')) {
            if (v3.fail) return new Response('v3 down', { status: 500 })
            calls.v3Reqs.push(req)
            const startUtime = Number(req.start_utime ?? 0)
            // start_lt is INCLUSIVE on the index (verified live).
            const startLt = req.start_lt != null ? BigInt(req.start_lt) : undefined
            const limit = Number(req.limit ?? 10)
            const offset = Number(req.offset ?? 0)
            let msgs = v3Rows.filter((m) => Number(m.created_at) >= startUtime)
            if (startLt != null) msgs = msgs.filter((m) => BigInt(m.created_lt) >= startLt)
            if (req.opcode != null) msgs = msgs.filter((m) => opcodeOf(m) === Number(req.opcode))
            return json({ messages: msgs.slice(offset, offset + limit) })
          }
          if (url.includes('/transactions')) {
            if (v3.fail) return new Response('v3 down', { status: 500 })
            // List mode (the meta oracle) pages lt-ascending with INCLUSIVE start_lt;
            // a `hash` param narrows to a single tx.
            const startLt = req.start_lt != null ? BigInt(req.start_lt) : undefined
            let txs = asc
              .filter((lt) => startLt == null || BigInt(lt) >= startLt)
              .map((lt) => ({
                account: OFFRAMP.toUpperCase(),
                hash: hashB64(lt),
                lt: String(lt),
                now: 100 + lt,
                mc_block_seqno: blockOf(BigInt(lt)),
                prev_trans_lt: String(prevLt.get(BigInt(lt))),
                out_msgs: [...byLt.get(BigInt(lt))!.outMessages.values()].map((msg) => ({
                  hash: msgHashOf(msg, 100 + lt),
                  source: OFFRAMP.toUpperCase(),
                  destination: null,
                  created_lt: String(msg.info.createdLt),
                  created_at: String(100 + lt),
                  message_content: bodyOf(msg),
                })),
              }))
            // The index takes the hash as base64 or hex.
            if (req.hash != null)
              txs = txs
                .filter((t) => !v3.unindexed?.includes(Number(t.lt)))
                .filter(
                  (t) =>
                    t.hash === req.hash ||
                    Buffer.from(t.hash, 'base64').toString('hex') === req.hash!.toLowerCase(),
                )
            return json({ transactions: txs.slice(0, Number(req.limit ?? 100)) })
          }
          if (url.includes('/masterchainInfo')) return json({ last: { seqno: v3.tip ?? latest } })
          throw new Error(`unexpected v3 url ${url}`)
        }
        const body = JSON.parse(opts?.body ?? '{}') as {
          method?: string
          params?: { lt?: string; unixtime?: number }
        }
        if (body.method === 'lookupBlock') {
          // TonCenter lookupBlock takes `lt` OR `unixtime`; both map to the same
          // deliberately under-assigned seqno (blockOf(param) - 1).
          const param = body.params?.unixtime ?? body.params?.lt
          const block = blockOf(BigInt(param ?? 0))
          const seqno = underAssign ? Math.max(1, block - 1) : block // under-assign by 1
          return json({ result: { seqno } })
        }
        throw new Error(`unexpected fetch method=${body.method}`)
      }) as unknown as typeof fetch

      const client = {
        parameters: {
          // With v3 the endpoint carries the /api/v2 path so tonV3BaseUrl derives
          // the harness's own /api/v3 base; without it the public index would be hit.
          endpoint: v3 ? 'http://mock-ton-api/api/v2/jsonRPC' : 'http://mock-ton-api',
        },
        getMasterchainInfo: async () => ({ workchain: -1, shard: ROOT_SHARD, latestSeqno: latest }),
        getWorkchainShards: async (seqno: number) => [{ workchain: 0, shard: ROOT_SHARD, seqno }],
        getTransactions: async (
          _a: Address,
          o: { limit: number; lt?: string; hash?: string; to_lt?: string; inclusive?: boolean },
        ) => {
          if (o.lt != null && o.hash != null && o.inclusive) {
            if (v3?.failChunk) throw new Error('chunk page failed')
            calls.v2Chunks.push(o.limit)
          } else calls.v2Walk++
          let start = 0
          if (o.lt != null) {
            const at = linked.findIndex((t) => t.lt === BigInt(o.lt!))
            start = at < 0 ? linked.length : o.inclusive ? at : at + 1
          }
          let page = linked.slice(start, start + o.limit)
          if (o.to_lt != null) page = page.filter((t) => t.lt >= BigInt(o.to_lt!))
          if (page.some((t) => !retained(t.lt))) throw retentionError()
          return page as unknown as Awaited<ReturnType<TonClient['getTransactions']>>
        },
        // Fast-path hydration fetches raw txs by (lt, hash) straight from the client;
        // the LINKED copy carries prevTransactionLt, which buildChainTransaction reads.
        getTransaction: async (_a: Address, lt: string, _hash: string) => {
          calls.v2Single.push(Number(lt))
          if (!retained(lt)) throw retentionError()
          return linked.find((t) => t.lt === BigInt(lt)) ?? null
        },
      } as unknown as TonClient

      const chain = new TONChain(client, mockNetworkInfo, { fetch: fetchImpl })
      // The block header (shard end_lt) is fetched via rateLimitedFetch → override it here
      // to serve SHARD_END per seqno, since our fetchImpl only handles lookupBlock.
      ;(
        chain as unknown as {
          getShardBlockEndLt: (w: number, s: string, n: number) => Promise<bigint>
        }
      ).getShardBlockEndLt = async (_w, _s, seqno) => SHARD_END(seqno)
      return Object.assign(chain, { calls })
    }

    async function collect(chain: TONChain, opts: Record<string, unknown>) {
      const out: { block: number; lt: string }[] = []
      for await (const l of chain.getLogs({
        address: OFFRAMP,
        topics: ['ExecutionStateChanged'],
        finality: -1,
        ...opts,
      } as never)) {
        assert.equal(l.topics[0], topicCrc)
        out.push({ block: l.blockNumber, lt: String(l.index) })
      }
      return out
    }

    it('assigns the authoritative committing seqno despite lookupBlock under-assigning', async () => {
      const chain = makeChain(20, [10_005]) // block 10; lookupBlock returns 9
      const seqno = await (
        chain as unknown as { committingSeqno: (lt: bigint, a: Address) => Promise<number> }
      ).committingSeqno(10_005n, Address.parse(OFFRAMP))
      assert.equal(seqno, 10, 'climbs from the under-assigned 9 to the true committing block 10')
    })

    it('emits sealed blocks but holds the unsealed tip block', async () => {
      // Tip = block 12; conf=1 ⇒ cutoff 11. Txs in blocks 10, 11 (sealed) and 12 (tip).
      const chain = makeChain(12, [10_001, 11_001, 12_001])
      const logs = await collect(chain, { startBlock: 1 })
      assert.deepEqual(
        logs.map((l) => l.block),
        [10, 11],
        'blocks 10 & 11 emitted; the tip block 12 is withheld until sealed',
      )
    })

    it('stops before a block missing a transaction (index lag → chain gap)', async () => {
      // Block 11 should have txs 11_001 and 11_002, but 11_002 is not yet indexed. The gap
      // (11_003.prevTransactionLt points at the missing 11_002) must prevent emitting block
      // 11 at all — only the fully-contiguous block 10 is emitted.
      const chain = makeChain(20, [10_001, 11_001, 11_002, 11_003, 12_001], [11_002])
      const logs = await collect(chain, { startBlock: 1 })
      assert.deepEqual(
        logs.map((l) => l.block),
        [10],
        'a gap in block 11 withholds block 11 and everything after; block 10 still emits',
      )
    })

    it('resumes strictly after the startBlock in account-shard lt space', async () => {
      // startBlock 11 ⇒ resume after block 10's shard end_lt; block 10 txs must be excluded.
      const chain = makeChain(13, [10_001, 11_001, 12_001])
      const logs = await collect(chain, { startBlock: 11 })
      assert.deepEqual(
        logs.map((l) => l.block),
        [11, 12],
        'block 10 (below startBlock) excluded; 11 & 12 are sealed (tip 13)',
      )
    })

    it('scans normally when startBlock commits no transaction (floor lands past it)', async () => {
      // Regression (ton-testnet pollExecutions): a masterchain block that references the
      // same shard block as its predecessor leaves the shard end_lt unchanged, so the
      // resume lt derived from block 10 first commits at block 12, past startBlock 11.
      // That is normal — block 11 commits nothing for this account, so there is nothing
      // to skip — and must not fail the scan (it used to throw "Inconsistent TON cursor",
      // failing the getLogs activity on roughly every other poll).
      const chain = makeChain(13, [12_001])
      ;(
        chain as unknown as {
          getShardBlockEndLt: (w: number, s: string, n: number) => Promise<bigint>
        }
      ).getShardBlockEndLt = async (_w, _s, seqno) => SHARD_END(seqno === 11 ? 10 : seqno)
      const logs = await collect(chain, { startBlock: 11 })
      assert.deepEqual(
        logs.map((l) => l.block),
        [12],
        'the scan proceeds and emits block 12 instead of failing',
      )
    })

    it('stops the scan when a tx commits below startBlock', async () => {
      // The same disagreement from the emit side: the floor checks out, but the tx it
      // returns is assigned a block below startBlock. Emitting it would rewind the poller's
      // watermark over blocks this scan never covered, so the scan stops with nothing.
      const chain = makeChain(13, [11_001, 12_001])
      ;(
        chain as unknown as { committingSeqno: (lt: bigint, a: Address) => Promise<number> }
      ).committingSeqno = async () => 10
      assert.deepEqual(await collect(chain, { startBlock: 11 }), [])
    })

    // The composite hash getTransaction stamps: "workchain:address:lt:hash" — the lt in
    // position 2 is the exact per-account cursor a since hint resumes from.
    const hintFor = (lt: number, block = blockOf(BigInt(lt)), address = OFFRAMP) => ({
      address,
      blockNumber: block,
      blockTimestamp: 100 + lt,
      transactionHash: `${address}:${lt}:${'ab'.repeat(32)}`,
      index: lt,
    })

    describe('since resume hint', () => {
      it('resumes strictly after the hinted tx, raising a stale startBlock floor', async () => {
        // startBlock 1 walks from genesis; the hint at 11_001 lifts the floor so block 10
        // is never scanned. The floor goes INCLUSIVE of the hinted tx (sinceLt - 1) and
        // the emit loop drops its logs at/before the hint's index — same-tx and
        // same-block followers still flow (see the multi-log tests below).
        const chain = makeChain(13, [10_001, 11_001, 11_002, 12_001])
        const logs = await collect(chain, { startBlock: 1, since: hintFor(11_001) })
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['11002', '12001'],
          'block 10 skipped; the hinted log excluded, its same-block follower emitted',
        )
      })

      it('skips the shard floor lookup when the hint block covers startBlock', async () => {
        // No lookupBlock under-assignment here, so committingSeqno only touches each tx's
        // own block; the floor lookup for startBlock-1 (=10) is then observable directly.
        const chain = makeChain(13, [11_001, 11_002, 12_001], [], { underAssign: false })
        const shardCalls: number[] = []
        const orig = chain.provider.getWorkchainShards.bind(chain.provider)
        chain.provider.getWorkchainShards = async (seqno: number) => {
          shardCalls.push(seqno)
          return orig(seqno)
        }
        const logs = await collect(chain, { startBlock: 11, since: hintFor(11_001) })
        assert.deepEqual(
          logs.map((l) => l.block),
          [11, 12],
        )
        assert.ok(
          !shardCalls.includes(10),
          `startBlock-1 shard lookup must be skipped, got calls: ${shardCalls.join(',')}`,
        )
      })

      it('runs the floor lookup when the hint is older than startBlock', async () => {
        const chain = makeChain(13, [10_001, 11_001, 12_001], [], { underAssign: false })
        const shardCalls: number[] = []
        const orig = chain.provider.getWorkchainShards.bind(chain.provider)
        chain.provider.getWorkchainShards = async (seqno: number) => {
          shardCalls.push(seqno)
          return orig(seqno)
        }
        const logs = await collect(chain, { startBlock: 11, since: hintFor(10_001) })
        assert.deepEqual(
          logs.map((l) => l.block),
          [11, 12],
          'hint below startBlock has no effect on the results',
        )
        assert.ok(
          shardCalls.includes(10),
          `startBlock-1 shard lookup must still run, got calls: ${shardCalls.join(',')}`,
        )
      })

      it('ignores a malformed or foreign-address hint', async () => {
        const chain = makeChain(13, [11_001, 12_001])
        const bad = await collect(chain, {
          startBlock: 11,
          since: { transactionHash: 'not-a-composite-hash' },
        })
        assert.deepEqual(
          bad.map((l) => l.block),
          [11, 12],
        )
        const foreign = await collect(chain, {
          startBlock: 11,
          since: hintFor(11_001, 11, '0:' + '2'.repeat(64)),
        })
        assert.deepEqual(
          foreign.map((l) => l.block),
          [11, 12],
        )
      })

      it('provides the floor directly on startTime-only scans', async () => {
        const chain = makeChain(13, [10_001, 11_001, 12_001])
        const logs = await collect(chain, { startTime: 1, since: hintFor(11_001) })
        assert.deepEqual(
          logs.map((l) => l.block),
          [12],
          'no startBlock conversion needed: the hint lt is already the floor (exclusive)',
        )
      })

      it('a block/time-only hint satisfies the start requirement on its own', async () => {
        // No explicit startBlock/startTime: the hint's blockNumber (merged via
        // withSinceStart) stands in for startBlock and its composite lt is the cursor.
        const chain = makeChain(13, [10_001, 11_001, 11_002, 12_001])
        const logs = await collect(chain, { since: hintFor(11_001) })
        assert.deepEqual(
          logs.map((l) => l.block),
          [11, 12],
          'hint blockNumber floors the scan; hinted tx excluded, same-block follower emitted',
        )
      })

      it('a rejected hint contributes no floor (start-less query errors)', async () => {
        const chain = makeChain(13, [11_001, 12_001])
        await assert.rejects(
          collect(chain, { since: hintFor(11_001, 11, '0:' + '2'.repeat(64)) }),
          /requires startBlock/,
          'a foreign-account hint must not raise startBlock via withSinceStart',
        )
      })

      it('keeps same-transaction followers after the hinted log (multi-log tx)', async () => {
        // Batch execution: the hinted tx emits TWO matching logs (createdLt
        // 11_001 and 11_002). The tx-granular `to_lt` floor must not lose the
        // follower: the hint floors INCLUSIVE of the tx (sinceLt - 1) and the
        // emit loop drops only its logs at/before the hint's index.
        const multi = tx(11_001)
        multi.outMessages.set(1, {
          info: {
            type: 'external-out' as const,
            src: Address.parse(OFFRAMP),
            dest: { value: BigInt(crc32('ExecutionStateChanged')) },
            createdLt: 11_002n,
          },
          body: beginCell().storeUint(1, 1).endCell(),
        })
        const chain = makeChain(13, [11_001, 12_001], [], {
          txOf: (lt) => (lt === 11_001 ? multi : tx(lt)),
        })
        const logs = await collect(chain, { since: hintFor(11_001) }) // hint = first log
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['11002', '12001'],
          'the hinted log is excluded; its same-tx follower and later txs are emitted',
        )
      })

      it('re-emits nothing when the hint is the hinted tx’s last log', async () => {
        const multi = tx(11_001)
        multi.outMessages.set(1, {
          info: {
            type: 'external-out' as const,
            src: Address.parse(OFFRAMP),
            dest: { value: BigInt(crc32('ExecutionStateChanged')) },
            createdLt: 11_002n,
          },
          body: beginCell().storeUint(1, 1).endCell(),
        })
        const chain = makeChain(13, [11_001, 12_001], [], {
          txOf: (lt) => (lt === 11_001 ? multi : tx(lt)),
        })
        const logs = await collect(chain, { since: { ...hintFor(11_001), index: 11_002 } })
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['12001'],
          'the whole hinted tx stays behind the cursor (no re-emission)',
        )
      })
    })

    describe('v3 fast path', () => {
      it('hint scan runs on the index: message-granular floor, same-tx followers kept', async () => {
        // The hint's `index` (its log's created_lt) seeds /messages at index + 1
        // (`start_lt` inclusive): the hinted log's own row is excluded, the hinted
        // tx's later messages (same-tx) and later blocks still flow — with NO v2
        // tx-chain pagination.
        const multi = tx(11_001)
        multi.outMessages.set(1, {
          info: {
            type: 'external-out' as const,
            src: Address.parse(OFFRAMP),
            dest: { value: BigInt(crc32('ExecutionStateChanged')) },
            createdLt: 11_002n,
          },
          body: beginCell().storeUint(1, 1).endCell(),
        })
        const chain = makeChain(13, [11_001, 12_001], [], {
          v3: {},
          txOf: (lt) => (lt === 11_001 ? multi : tx(lt)),
        })
        const logs = await collect(chain, { since: hintFor(11_001) }) // hint = first log
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['11002', '12001'],
          'hinted log excluded; its same-tx follower and later txs emitted via the fast path',
        )
        const { calls } = chain
        assert.equal(calls.v2Walk, 0, 'no v2 tx-chain pagination on the fast path')
      })

      it('completes without truncation when the indexed tip covers the cutoff', async () => {
        const chain = makeChain(13, [11_001, 12_001], [], { v3: {} })
        const logs = await collect(chain, { startTime: 1 })
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['11001', '12001'],
        )
      })

      it('created_lt disorder never skips rows or truncates (time-ordered paging, hash join)', async () => {
        // The index orders /messages by created_at; created_lt can regress across
        // rows of the same second, and a later-time row can carry a LOWER lt. With
        // page=2 the boundary cuts after txA: a created_lt page cursor would drop
        // txC (lt below the boundary), and a forward-only meta prune would lose
        // txB to truncation. The fast path must emit all three, in lt order.
        const chain = makeChain(13, [10_005, 10_002, 10_001], [], {
          v3: {
            rows: [
              { txLt: 10_005, createdLt: '10005', createdAt: '10105' },
              { txLt: 10_002, createdLt: '10002', createdAt: '10105' },
              { txLt: 10_001, createdLt: '10001', createdAt: '10106' },
            ],
          },
        })
        const logs = await collect(chain, { startTime: 1, page: 2 })
        assert.deepEqual(
          logs.map((l) => l.lt).sort(),
          ['10001', '10002', '10005'],
          'no silent skip (lt cursor) and no truncation (forward-only prune)',
        )
      })

      it('clamps to the ingested tip and ends as a complete prefix', async () => {
        // The index ingested only up to block 11 while the scan's cutoff is 12:
        // within the lag tolerance the probe passes, but rows past the tip aren't
        // in the index. The scan seals at min(cutoff, tip) = 11 and ends CLEANLY —
        // a complete prefix whose bounded claim the poller resumes from (its
        // watermark is its last emitted log, so the tail is fetched next poll).
        const chain = makeChain(13, [11_001, 12_001], [], { v3: { tip: 11 } })
        const logs = await collect(chain, { startTime: 1 })
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['11001'],
          'the sealed prefix up to the ingested tip is delivered, no truncation error',
        )
      })

      it('clamped scan that emits nothing ends quietly (dormant address)', async () => {
        // An EMPTY fast-path scan (dormant address / nothing matching) over a
        // window whose far edge sits past the index tip is the ordinary near-tip
        // shape — the index tip always trails `latest - 1` by a few blocks. The
        // clamp bounds the claim (this scan's prefix is empty), the stream ends
        // cleanly, and no watermark can have moved; staying on the index (no v2
        // walk) keeps the dormant poll at one /messages call.
        const chain = makeChain(13, [11_001], [], { v3: { tip: 11 } })
        const logs = await collect(chain, { startTime: 1, topics: ['Unrelated'] })
        assert.deepEqual(logs, [], 'an empty clamped scan completes quietly')
        assert.equal(chain.calls.v2Walk, 0, 'the index answered "no events" without a v2 walk')
      })

      it('declines the fast path when a pinned endBlock sits above the ingested tip', async () => {
        // A caller requesting a DEFINITE [startTime, endBlock] window can't be
        // served a bounded prefix — clamping would silently under-deliver the
        // pinned range. The fast path must decline (after its one-/messages
        // probe, which also supplies the tip) and the complete v2 walk serves it.
        const chain = makeChain(13, [11_001, 12_001], [], { v3: { tip: 11 } })
        const logs = await collect(chain, { startTime: 1, endBlock: 12 })
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['11001', '12001'],
          'the v2 walk delivers the whole pinned window',
        )
        assert.ok(chain.calls.v2Walk >= 1, 'v2 walked')
        assert.equal(chain.calls.v3Reqs.length, 1, 'the fast path declined after its probe')
      })

      it('drains a boundary second that overflows the page (offset probe), never cutting it', async () => {
        // Three rows in ONE second with page=2: page 1 covers rows 0-1; the turn
        // re-sees them (all repeats, full page) — the offset drain must reach row 2
        // instead of advancing past it.
        const chain = makeChain(13, [10_001, 10_002, 10_003], [], {
          v3: {
            rows: [10_001, 10_002, 10_003].map((lt) => ({
              txLt: lt,
              createdLt: String(lt),
              createdAt: '10100',
            })),
          },
        })
        const logs = await collect(chain, { startTime: 1, page: 2 })
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['10001', '10002', '10003'],
        )
        assert.ok(
          chain.calls.v3Reqs.some((r) => r.offset === '2'),
          'the boundary second was drained by offset',
        )
      })

      it('truncates loudly once the scan has emitted logs (row with no tx hash)', async () => {
        // A `/messages` row missing its producing tx hash mid-stream is an index
        // inconsistency: the block in progress is dropped and, once the scan has
        // EMITTED logs, the truncation must surface loudly — the poller's watermark
        // could otherwise be trusted past the gap. Blocks 10 (drained when 11
        // arrives) and 11 precede the corrupted 12, so this scan has emitted data
        // before the marker.
        const chain = makeChain(13, [10_001, 11_001, 12_001], [], {
          v3: {
            rows: [
              { txLt: 10_001, createdLt: '10001', createdAt: '10100' },
              { txLt: 11_001, createdLt: '11001', createdAt: '10101' },
              { txLt: 12_001, createdLt: '12001', createdAt: '10102', noHash: true },
            ],
          },
        })
        await assert.rejects(
          collect(chain, { startTime: 1 }),
          (err: unknown) => err instanceof CCIPLogsStreamInconsistentError,
          'a row missing its tx hash truncates loudly once data was emitted',
        )
      })

      it('truncation before emission ends quietly for a RESUMABLE (since-hinted) poll', async () => {
        // The marker (a row without its tx hash) arrives before any block was
        // drained, with nothing emitted. Silence is only legal when the caller can
        // recover on its own: a scan carrying a `since` resume position (and no
        // pinned endBlock) re-polls from the same hint, so the truncated tail is
        // picked up and the ordinary near-tip "nothing new" answer never becomes
        // a transient-error storm. One-shot readers have no next poll and always
        // get the error (see the following tests).
        const chain = makeChain(13, [10_001, 10_002], [], {
          v3: {
            rows: [
              { txLt: 10_001, createdLt: '10001', createdAt: '10100' },
              { txLt: 10_002, createdLt: '10002', createdAt: '10101', noHash: true },
            ],
          },
        })
        const logs = await collect(chain, { since: hintFor(10_001) })
        assert.deepEqual(
          logs,
          [],
          'a pre-emission truncation completes quietly for a since-hinted scan',
        )
        assert.equal(chain.calls.v2Walk, 0, 'stayed on the index; no v2 fallback')
      })

      it('truncation surfaces on a one-shot startTime scan that emitted nothing', async () => {
        // getMessageById / getExecutionReceipts / ccip-cli show drive the v3 path
        // as startTime + topics with NO since: they emit nothing until they find
        // their log, have no next poll, and nothing to resume from — a quiet end
        // would make "not in this window" indistinguishable from "the index bailed
        // halfway", so the truncation must surface even with zero emissions.
        const chain = makeChain(13, [10_001, 10_002], [], {
          v3: {
            rows: [
              { txLt: 10_001, createdLt: '10001', createdAt: '10100' },
              { txLt: 10_002, createdLt: '10002', createdAt: '10101', noHash: true },
            ],
          },
        })
        await assert.rejects(
          collect(chain, { startTime: 1 }),
          (err: unknown) => err instanceof CCIPLogsStreamInconsistentError,
          'a one-shot scan with nothing to resume from never answers "empty" on a truncated stream',
        )
      })

      it('truncation inside a PINNED window surfaces even before anything was emitted', async () => {
        // A pinned endBlock is a DEFINITE window: its caller cannot tell a quiet
        // early stop from "no logs in the window", and there is no next poll even
        // with a hint. openV3EventStream declines pinned windows above the index
        // tip; a mid-stream truncation must stay loud here.
        const chain = makeChain(13, [10_001, 10_002], [], {
          v3: {
            rows: [
              { txLt: 10_001, createdLt: '10001', createdAt: '10100' },
              { txLt: 10_002, createdLt: '10002', createdAt: '10101', noHash: true },
            ],
          },
        })
        await assert.rejects(
          collect(chain, { startTime: 1, endBlock: 12 }),
          (err: unknown) => err instanceof CCIPLogsStreamInconsistentError,
          'a pinned-window scan surfaces truncation even with zero emissions',
        )
      })

      it('drains a seed second whose below-floor prefix fills a page', async () => {
        // The offset drain skips rowsSeenAt(second) — the rows THIS stream counted
        // — while an un-floored page turn re-serves the below-floor rows first, so
        // the drain under-skips by their count B. With B >= the page size the
        // drained page is still all repeats, the turn advances the second, and the
        // seed second's remaining above-floor rows are dropped with no warning.
        // Carrying the CONSTANT seed floor on turns (not a moving lt cursor) keeps
        // every query's result set identical to the seed's, so the counted rows
        // are always a prefix of it and the drain is exact. B = 2 (rows '10000' +
        // the hinted '10001') fills the page-2 drain over the seed second. NB the
        // tx builder stamps its message with createdLt == tx lt, so txs 10003 /
        // 10004 (not 10002 / 10003) carry the above-floor rows' logs.
        const multi = tx(10_001)
        multi.outMessages.set(1, {
          info: {
            type: 'external-out' as const,
            src: Address.parse(OFFRAMP),
            dest: { value: BigInt(crc32('ExecutionStateChanged')) },
            createdLt: 10_002n,
          },
          body: beginCell().storeUint(1, 1).endCell(),
        })
        const chain = makeChain(13, [10_000, 10_001, 10_003, 10_004], [], {
          v3: {
            rows: [
              { txLt: 10_000, createdLt: '10000', createdAt: '10101' },
              { txLt: 10_001, createdLt: '10001', createdAt: '10101' },
              { txLt: 10_001, createdLt: '10002', createdAt: '10101' },
              { txLt: 10_003, createdLt: '10003', createdAt: '10101' },
              { txLt: 10_004, createdLt: '10004', createdAt: '10101' },
            ],
          },
          txOf: (lt) => (lt === 10_001 ? multi : tx(lt)),
        })
        const logs = await collect(chain, { since: hintFor(10_001), page: 2 })
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['10002', '10003', '10004'],
          'the seed second drains past its below-floor prefix exactly once',
        )
      })

      it('keeps the since seed across page turns (boundary-second rows below the hint)', async () => {
        // Turn queries carry start_utime only, so the boundary second re-serves
        // rows BELOW the hint's seed floor (the hinted tx's own row and earlier
        // rows of the same second, parallel shards). They must be counted for the
        // offset drain but never hydrated — hydrating them re-reads an EARLIER
        // block and trips a mid-stream rewind — and the hinted tx's followers
        // (same out_msg_tx_hash) must still flow. The rows sit AT the hint's own
        // block time (hintFor's blockTimestamp = 100 + lt, which withSinceStart
        // merges into startTime and floors the seed query with).
        const multi = tx(11_001)
        multi.outMessages.set(1, {
          info: {
            type: 'external-out' as const,
            src: Address.parse(OFFRAMP),
            dest: { value: BigInt(crc32('ExecutionStateChanged')) },
            createdLt: 11_002n,
          },
          body: beginCell().storeUint(1, 1).endCell(),
        })
        const chain = makeChain(13, [10_001, 11_001], [], {
          v3: {
            rows: [
              { txLt: 11_001, createdLt: '11001', createdAt: '10101' },
              { txLt: 11_001, createdLt: '11002', createdAt: '10101' },
              { txLt: 10_001, createdLt: '10001', createdAt: '10101' },
            ],
          },
          txOf: (lt) => (lt === 11_001 ? multi : tx(lt)),
        })
        const logs = await collect(chain, { since: hintFor(10_001), page: 2 })
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['11001', '11002'],
          'the hinted log stays excluded and its same-tx followers flow past the turn ' +
            're-serving the seed second',
        )
      })

      it('reports the block rewind with both block numbers', async () => {
        // Same-second created_lt disorder across a page boundary (the accepted N1
        // residual): a later-time page re-serves an EARLIER block, which the
        // consumer reads as a mid-stream rewind. The error must name both blocks —
        // a regression test for the diagnostic printing `undefined` after the
        // cursor was reset before the template literal.
        const chain = makeChain(13, [10_002, 11_001, 12_001], [], {
          v3: {
            rows: [
              { txLt: 11_001, createdLt: '11001', createdAt: '10100' },
              { txLt: 12_001, createdLt: '12001', createdAt: '10100' },
              { txLt: 10_002, createdLt: '10002', createdAt: '10101' },
            ],
          },
        })
        await assert.rejects(
          collect(chain, { startTime: 1, page: 2 }),
          (err: unknown) =>
            err instanceof CCIPLogsStreamInconsistentError &&
            /block rewind 12 -> 10/.test(err.message),
          'the rewind diagnostic names both the current and the rewound block',
        )
      })

      it("turns pages from the page's max created_at, never regressing under lt disorder", async () => {
        // Row A (lt 10002) sits at second 10100, row B (lt 10001) at 10105. After the
        // per-page lt re-sort, B comes first and A last — the turn floor must be the
        // page's max created_at (10105), not the lt-max row's (10100).
        const chain = makeChain(13, [10_001, 10_002], [], {
          v3: {
            rows: [
              { txLt: 10_002, createdLt: '10002', createdAt: '10100' },
              { txLt: 10_001, createdLt: '10001', createdAt: '10105' },
            ],
          },
        })
        const logs = await collect(chain, { startTime: 1, page: 2 })
        assert.deepEqual(
          logs.map((l) => l.lt),
          ['10001', '10002'],
        )
        assert.equal(
          chain.calls.v3Reqs[1]?.start_utime,
          '10105',
          "the turn cursor is the page's max created_at, not its lt-max row's",
        )
      })

      describe('batched hydration', () => {
        // A tx without ext-out messages: part of the account's chain (and of the
        // index's tx list), absent from /messages.
        const silent = (lt: number) => ({ ...tx(lt), outMessages: new Map() })

        it('hydrates the event txs of a page with one anchored v2 page', async () => {
          // Three event txs with event-less txs between them sit at positions 0, 2, 4
          // of the account's chain: one page of 5 anchored at the newest covers them.
          const chain = makeChain(13, [10_001, 10_002, 11_001, 11_002, 12_001], [], {
            v3: {},
            txOf: (lt) => (lt === 10_002 || lt === 11_002 ? silent(lt) : tx(lt)),
          })
          const logs = await collect(chain, { startTime: 1 })
          assert.deepEqual(
            logs.map((l) => l.lt),
            ['10001', '11001', '12001'],
          )
          assert.deepEqual(chain.calls.v2Chunks, [5], 'one page spans the three event txs')
          assert.deepEqual(chain.calls.v2Single, [], 'no per-tx hydration')
          assert.equal(chain.calls.v2Walk, 0, 'no tx-chain walk')
        })

        it('keeps the single (lt, hash) fetch for a lone event tx', async () => {
          const chain = makeChain(13, [11_001], [], { v3: {} })
          const logs = await collect(chain, { startTime: 1 })
          assert.deepEqual(
            logs.map((l) => l.lt),
            ['11001'],
          )
          assert.deepEqual(chain.calls.v2Chunks, [], 'a page would cost the same call')
          assert.deepEqual(chain.calls.v2Single, [11_001])
        })

        it('never spans more than one page between event txs', async () => {
          // 120 consecutive account txs; only the first and the last carry an event.
          // They are 119 positions apart: no single page covers both.
          const lts = [
            ...Array.from({ length: 60 }, (_, i) => 10_001 + i),
            ...Array.from({ length: 60 }, (_, i) => 11_001 + i),
          ]
          const first = lts[0]!
          const last = lts[lts.length - 1]!
          const chain = makeChain(13, lts, [], {
            v3: {},
            txOf: (lt) => (lt === first || lt === last ? tx(lt) : silent(lt)),
          })
          const logs = await collect(chain, { startTime: 1 })
          assert.deepEqual(
            logs.map((l) => l.lt),
            [String(first), String(last)],
          )
          assert.deepEqual(chain.calls.v2Chunks, [])
          assert.deepEqual(chain.calls.v2Single, [first, last])
        })

        it('falls back to per-tx hydration when the page fails', async () => {
          const chain = makeChain(13, [10_001, 11_001, 12_001], [], { v3: { failChunk: true } })
          const logs = await collect(chain, { startTime: 1 })
          assert.deepEqual(
            logs.map((l) => l.lt),
            ['10001', '11001', '12001'],
            'the scan is complete without the batch',
          )
          assert.deepEqual(chain.calls.v2Single, [10_001, 11_001, 12_001])
        })

        it('does not read ahead past the seal boundary', async () => {
          // Tip 13 ⇒ cutoff 12. The index stamps tx 13_001 with block 13: the page
          // stops at 12_001, and only the row loop reads the first unsealed tx (the
          // consumer stops at it), as it did before.
          const chain = makeChain(13, [11_001, 12_001, 13_001], [], { v3: {} })
          const logs = await collect(chain, { startTime: 1 })
          assert.deepEqual(
            logs.map((l) => l.lt),
            ['11001', '12001'],
            'the sealed blocks are complete',
          )
          assert.deepEqual(chain.calls.v2Chunks, [2], 'the page stops at the cutoff')
          assert.deepEqual(chain.calls.v2Single, [13_001])
        })

        it('reads at most one index page ahead of the tx it hydrates', async () => {
          // 300 consecutive account txs (three index pages of 100); only the tx at
          // position 50 carries an event. Its own meta is on page 1; looking for
          // followers within 100 positions needs page 2, and never page 3.
          const lts = Array.from(
            { length: 300 },
            (_, i) => 10_001 + Math.floor(i / 90) * 1000 + (i % 90),
          )
          const event = lts[50]!
          const chain = makeChain(20, lts, [], {
            v3: {},
            txOf: (lt) => (lt === event ? tx(lt) : silent(lt)),
          })
          const logs = await collect(chain, { startTime: 1 })
          assert.deepEqual(
            logs.map((l) => l.lt),
            [String(event)],
          )
          assert.equal(
            chain.calls.v3Urls.filter((url) => url.includes('/transactions')).length,
            2,
            'index tx pages read',
          )
          assert.deepEqual(chain.calls.v2Single, [event], 'no follower: the single fetch')
          assert.deepEqual(chain.calls.v2Chunks, [])
        })
      })

      describe('index fallback when v2 no longer keeps the data', () => {
        const SEPOLIA = 16015286601757825753n
        const SEPOLIA_ONRAMP = '0x23a5084Fa78104F3DF11C63Ae59fcac4f6AD9DeE'
        const MESSAGE_ID = `0x${'1'.repeat(64)}`
        type Harness = ReturnType<typeof makeChain>
        const withVersion = (chain: Harness, version: string) => {
          chain.typeAndVersion = async () => ['OffRamp', '1.6.0', `OffRamp ${version}`]
          return chain
        }
        /** The hash of a harness tx, as the hex the public API takes. */
        const hexOf = (lt: number) => {
          const buf = Buffer.alloc(32)
          buf.writeUInt32BE(lt >>> 0, 28)
          return buf.toString('hex')
        }
        /** A tx carrying a rooted sepolia CommitReportAccepted of [min, max]. */
        const commitTx = (lt: number, min: bigint, max: bigint) => ({
          ...tx(lt),
          outMessages: new Map([
            [
              0,
              {
                info: {
                  type: 'external-out' as const,
                  src: Address.parse(OFFRAMP),
                  dest: { value: BigInt(crc32('CommitReportAccepted')) },
                  createdLt: BigInt(lt),
                },
                body: beginCell()
                  .storeBit(1)
                  .storeUint(SEPOLIA, 64)
                  .storeUint(20, 8)
                  .storeBuffer(Buffer.from(SEPOLIA_ONRAMP.slice(2), 'hex'))
                  .storeUint(min, 64)
                  .storeUint(max, 64)
                  .storeUint(BigInt(`0x${'5'.repeat(64)}`), 256)
                  .storeBit(0)
                  .endCell(),
              },
            ],
          ]),
        })

        /** The harness's error for a v2 read its liteserver no longer keeps. */
        const retentionError = () =>
          Object.assign(new Error('Request failed with status code 500'), {
            response: { status: 500, data: { error: 'LITE_SERVER_UNKNOWN: lt not in db' } },
          })
        const timeoutError = () =>
          Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' })
        const indexTxReads = (chain: Harness) =>
          chain.calls.v3Urls.filter((u) => u.includes('/transactions'))

        it('getTransaction rebuilds a transaction v2 no longer keeps from the index', async () => {
          // No version gate: the index proves each log's topic from its message hash.
          const chain = withVersion(
            makeChain(20, [10_001, 11_001], [], { v3: { retention: 10_500 } }),
            '9.9.9',
          )
          const old = await chain.getTransaction(`${OFFRAMP}:10001:${hexOf(10_001)}`)
          assert.equal(old.hash, `${OFFRAMP}:10001:${hexOf(10_001)}`)
          assert.equal(old.blockNumber, 10, 'the block the index stamps')
          assert.equal(old.timestamp, 100 + 10_001)
          assert.deepEqual(
            old.logs.map((l) => [l.topics[0], l.index, l.transactionHash]),
            [[topicCrc, 10_001, old.hash]],
            'its log, with the topic its message hash proves',
          )
          assert.equal(TONChain.decodeReceipt(old.logs[0]!)?.messageId, MESSAGE_ID)
          assert.deepEqual(chain.calls.v2Single, [10_001], 'v2 was asked first')

          const recent = await chain.getTransaction(`${OFFRAMP}:11001:${hexOf(11_001)}`)
          assert.equal(recent.blockNumber, 11)
          assert.equal(
            indexTxReads(chain).length,
            1,
            'a transaction v2 still keeps is not read from the index',
          )
        })

        it('getTransaction by raw hash reuses the lookup row for the fallback', async () => {
          const chain = makeChain(20, [10_001], [], { v3: { retention: 10_500 } })
          const old = await chain.getTransaction(hexOf(10_001))
          assert.equal(old.hash, `${OFFRAMP}:10001:${hexOf(10_001)}`)
          assert.deepEqual(old.logs[0]?.topics, [topicCrc])
          assert.equal(indexTxReads(chain).length, 1, 'only the raw-hash lookup read the index')
        })

        it('getTransaction keeps the v2 error when the index lacks the transaction', async () => {
          const chain = makeChain(20, [10_001], [], {
            v3: { retention: 10_500, unindexed: [10_001] },
          })
          await assert.rejects(
            chain.getTransaction(`${OFFRAMP}:10001:${hexOf(10_001)}`),
            /status code 500/,
          )
        })

        it('getTransaction takes a v2 timeout to the index only for an old transaction', async (t) => {
          const timingOut = () => {
            const chain = makeChain(20, [10_001], [], { v3: {} })
            ;(chain as unknown as { provider: TonClient }).provider.getTransaction = async () => {
              throw timeoutError()
            }
            return chain
          }
          // The harness's tx is from unix time 10_101: old by default.
          const old = await timingOut().getTransaction(`${OFFRAMP}:10001:${hexOf(10_001)}`)
          assert.deepEqual(old.logs[0]?.topics, [topicCrc], 'an old tx: the index answers')

          t.mock.method(Date, 'now', () => (100 + 10_001 + 60) * 1e3) // the tx is 1 min old
          await assert.rejects(
            timingOut().getTransaction(`${OFFRAMP}:10001:${hexOf(10_001)}`),
            /timeout of 30000ms exceeded/,
            'a recent tx: a slow v2 answer, not a retention limit',
          )
        })

        it('getTransaction keeps the v2 transaction and takes only the block from the index', async () => {
          const chain = makeChain(20, [10_001], [], { v3: {} })
          ;(chain as unknown as { committingSeqno: () => Promise<number> }).committingSeqno =
            async () => {
              throw retentionError()
            }
          const res = await chain.getTransaction(`${OFFRAMP}:10001:${hexOf(10_001)}`)
          assert.equal(res.blockNumber, 10, 'the block the index stamps')
          assert.deepEqual(chain.calls.v2Single, [10_001], 'the transaction came from v2')
          assert.deepEqual(res.logs[0]?.topics, [topicCrc], 'v2 logs keep their topic')
          assert.equal(indexTxReads(chain).length, 1)
        })

        it('getTransaction keeps other v2 errors, with no index read', async () => {
          const chain = makeChain(20, [10_001], [], { v3: {} })
          ;(chain as unknown as { provider: TonClient }).provider.getTransaction = async () => {
            throw new Error('Request failed with status code 429')
          }
          await assert.rejects(
            chain.getTransaction(`${OFFRAMP}:10001:${hexOf(10_001)}`),
            /status code 429/,
          )
          assert.equal(chain.calls.v3Urls.length, 0)
        })

        it('getExecutionReceipts reads the executions from the index after the v2 scan fails', async () => {
          const chain = withVersion(
            makeChain(20, [10_001, 11_001, 12_001], [], { v3: { retention: 15_000 } }),
            '1.6.2',
          )
          const out = []
          for await (const exec of chain.getExecutionReceipts({
            offRamp: OFFRAMP,
            sourceChainSelector: SEPOLIA,
            messageId: MESSAGE_ID,
            startTime: 1,
          }))
            out.push(exec)
          assert.deepEqual(
            out.map((e) => [e.receipt.state, e.log.blockNumber, e.log.index]),
            [[2, 10, 10_001]],
            'the first Success, stamped with its block, and nothing after it',
          )
          const messages = chain.calls.v3Reqs.filter((r) => r.opcode != null)
          assert.ok(messages.length >= 1, 'the index rows were narrowed to the source chain')
          assert.ok(messages.every((r) => r.opcode === '0xde41ba4f'))
        })

        it('getExecutionReceipts keeps the v2 failure when watching, or on an unverified version', async () => {
          for (const [version, watch] of [
            ['1.6.2', AbortSignal.timeout(60_000)],
            ['1.8.0', undefined],
          ] as const) {
            const chain = withVersion(
              makeChain(20, [10_001, 11_001], [], { v3: { retention: 15_000 } }),
              version,
            )
            const scan = async () => {
              for await (const _ of chain.getExecutionReceipts({
                offRamp: OFFRAMP,
                sourceChainSelector: SEPOLIA,
                startTime: 1,
                ...(watch && { watch }),
              }));
            }
            await assert.rejects(scan(), `no index fallback (${version}, watch=${!!watch})`)
          }
        })

        it('the receipt fallback keeps the start block and leaves since resumes on v2', async () => {
          const make = () =>
            withVersion(
              makeChain(20, [10_001, 11_001, 12_001], [], { v3: { retention: 15_000 } }),
              '1.6.2',
            )
          const scan = async (chain: Harness, opts: Record<string, unknown>) => {
            const out = []
            for await (const exec of chain.getExecutionReceipts({
              offRamp: OFFRAMP,
              sourceChainSelector: SEPOLIA,
              startTime: 1,
              ...opts,
            } as never))
              out.push(exec.log.blockNumber)
            return out
          }
          assert.deepEqual(await scan(make(), { startBlock: 11 }), [11], 'block 10 is below it')
          assert.deepEqual(
            await scan(make(), {
              verifications: {
                report: { merkleRoot: `0x${'5'.repeat(64)}` },
                log: { blockNumber: 12, blockTimestamp: 1 },
              },
            }),
            [12],
            "the commit's block is the floor",
          )
          // A since scan that emitted nothing ends quietly (its poller re-polls); no
          // fallback answers it.
          assert.deepEqual(await scan(make(), { since: hintFor(10_001) }), [])
        })

        it('reports a matching row whose transaction the index lacks as an incomplete read', async () => {
          const chain = withVersion(
            makeChain(20, [10_001, 11_001], [], { v3: { retention: 15_000, unindexed: [10_001] } }),
            '1.6.2',
          )
          const scan = async () => {
            for await (const _ of chain.getExecutionReceipts({
              offRamp: OFFRAMP,
              sourceChainSelector: SEPOLIA,
              messageId: MESSAGE_ID,
              startTime: 1,
            }));
          }
          await assert.rejects(
            scan(),
            (err: unknown) =>
              err instanceof CCIPLogsStreamInconsistentError &&
              /missing from the index/.test(err.message),
            'not an empty result',
          )
        })

        it('takes no fallback when the scan failed for another reason than v2 retention', async () => {
          // A row without its tx hash: an index self-contradiction, not v2's data age.
          const chain = withVersion(
            makeChain(20, [10_001], [], {
              v3: {
                rows: [{ txLt: 10_001, createdLt: '10001', createdAt: '10101', noHash: true }],
              },
            }),
            '1.6.2',
          )
          await assert.rejects(async () => {
            for await (const _ of chain.getExecutionReceipts({
              offRamp: OFFRAMP,
              sourceChainSelector: SEPOLIA,
              startTime: 1,
            }));
          }, CCIPLogsStreamInconsistentError)
          const indexReads = chain.calls.v3Reqs.filter(
            (r) => r.opcode != null && r.start_utime === '1',
          )
          assert.equal(indexReads.length, 1, 'only the scan read the index; no fallback pass')
        })

        it('getVerifications reads the commit from the index after the v2 scan fails', async () => {
          const chain = withVersion(
            makeChain(20, [10_001, 11_001, 12_001], [], {
              v3: { retention: 15_000 },
              txOf: (lt) =>
                lt === 10_001
                  ? commitTx(lt, 5n, 6n)
                  : lt === 11_001
                    ? commitTx(lt, 7n, 9n)
                    : tx(lt),
            }),
            '1.6.2',
          )
          const verifications = await chain.getVerifications({
            offRamp: OFFRAMP,
            request: {
              lane: {
                sourceChainSelector: SEPOLIA,
                destChainSelector: 13879075125137744094n,
                onRamp: SEPOLIA_ONRAMP,
                version: '1.6.0',
              },
              message: { sequenceNumber: 8n, messageId: MESSAGE_ID },
              log: { blockTimestamp: 1 },
            },
          } as never)
          assert.ok('report' in verifications)
          assert.equal(verifications.report.minSeqNr, 7n, 'the commit that covers the message')
          assert.equal(verifications.log.index, 11_001)
          assert.equal(verifications.log.blockNumber, 11)
          assert.equal(verifications.log.topics[0], crc32('CommitReportAccepted'))
          assert.ok(
            chain.calls.v3Reqs.some((r) => r.opcode === '0xef20dd27'),
            'only rooted sepolia commits were read',
          )
        })

        it('the commit fallback keeps the start block', async () => {
          const chain = withVersion(
            makeChain(20, [10_001, 11_001], [], {
              v3: { retention: 15_000 },
              txOf: (lt) => commitTx(lt, 7n, 9n),
            }),
            '1.6.2',
          )
          const verifications = await chain.getVerifications({
            offRamp: OFFRAMP,
            startBlock: 11,
            request: {
              lane: {
                sourceChainSelector: SEPOLIA,
                destChainSelector: 13879075125137744094n,
                onRamp: SEPOLIA_ONRAMP,
                version: '1.6.0',
              },
              message: { sequenceNumber: 8n, messageId: MESSAGE_ID },
              log: { blockTimestamp: 1 },
            },
          } as never)
          assert.ok('report' in verifications)
          assert.equal(
            verifications.log.blockNumber,
            11,
            'the covering commit at block 10 is below it',
          )
        })
      })

      describe('execution scan shortcuts (getExecutionReceipts)', () => {
        const SEPOLIA = 16015286601757825753n
        const ROOT = `0x${'5'.repeat(64)}`
        type Harness = ReturnType<typeof makeChain>

        const withVersion = (chain: Harness, version: string) => {
          chain.typeAndVersion = async () => ['OffRamp', '1.6.0', `OffRamp ${version}`]
          return chain
        }
        /** Replaces the MerkleRoot lookup; records the roots it was asked for. */
        const withRootRoute = (chain: Harness, answer: number[] | undefined) => {
          const asked: string[] = []
          ;(
            chain as unknown as {
              executionTxsViaMerkleRoot: (a: string, root: string) => Promise<unknown>
            }
          ).executionTxsViaMerkleRoot = async (_a, root) => {
            asked.push(root)
            return (
              answer &&
              Promise.all(
                answer.map((lt) =>
                  chain.buildChainTransaction(
                    { ...tx(lt), prevTransactionLt: 0n } as never,
                    Address.parse(OFFRAMP),
                  ),
                ),
              )
            )
          }
          return asked
        }
        const receipts = async (chain: Harness, opts: Record<string, unknown>) => {
          const out = []
          for await (const exec of chain.getExecutionReceipts({
            offRamp: OFFRAMP,
            startTime: 1,
            ...opts,
          } as never))
            out.push(exec)
          return out
        }
        const commit = (blockNumber: number) => ({
          report: { merkleRoot: ROOT },
          log: { blockNumber },
        })
        // No receipt matches this id, so a scan reads every page instead of stopping
        // at the first Success.
        const NO_SUCH_MESSAGE = `0x${'2'.repeat(64)}`

        it('asks the index for the source chain rows only, on every page', async () => {
          const chain = withVersion(
            makeChain(13, [10_001, 11_001, 12_001], [], { v3: {} }),
            '1.6.2',
          )
          await receipts(chain, {
            sourceChainSelector: SEPOLIA,
            messageId: NO_SUCH_MESSAGE,
            page: 1,
          })
          assert.ok(chain.calls.v3Reqs.length > 1, 'the scan turned pages')
          assert.deepEqual(
            [...new Set(chain.calls.v3Reqs.map((r) => r.opcode))],
            ['0xde41ba4f'],
            'the high 32 bits of the selector filter the seed and every turn',
          )
        })

        it('scans unfiltered on an OffRamp version that was not verified', async () => {
          const chain = withVersion(makeChain(13, [11_001], [], { v3: {} }), '1.8.0')
          const out = await receipts(chain, { sourceChainSelector: SEPOLIA })
          assert.equal(out.length, 1)
          assert.equal(chain.calls.v3Reqs[0]?.opcode, undefined)
        })

        it('scans unfiltered when the OffRamp version cannot be read', async () => {
          const chain = makeChain(13, [11_001], [], { v3: {} })
          chain.typeAndVersion = async () => {
            throw new Error('getter failed')
          }
          const out = await receipts(chain, { sourceChainSelector: SEPOLIA })
          assert.equal(out.length, 1, 'the plain scan still answers')
          assert.equal(chain.calls.v3Reqs[0]?.opcode, undefined)
        })

        it('getLogs itself never narrows', async () => {
          const chain = withVersion(makeChain(13, [11_001], [], { v3: {} }), '1.6.2')
          await collect(chain, { startTime: 1 })
          assert.equal(chain.calls.v3Reqs[0]?.opcode, undefined)
        })

        it('reads executions through the MerkleRoot contract when the commit is known', async () => {
          const chain = withVersion(
            makeChain(20, [10_001, 11_001, 12_001], [], { v3: {} }),
            '1.6.2',
          )
          const asked = withRootRoute(chain, [11_001])
          const out = await receipts(chain, { verifications: commit(10) })
          assert.deepEqual(asked, [ROOT])
          assert.deepEqual(
            out.map((e) => [e.log.blockNumber, e.log.index]),
            [[11, 11_001]],
            'only the tx the MerkleRoot contract leads to, stamped with its block',
          )
          assert.equal(chain.calls.v3Messages, 0, 'no index scan')
          assert.equal(chain.calls.v2Walk, 0, 'no walk of the OffRamp history')
        })

        it('answers "not executed yet" without a scan', async () => {
          const chain = withVersion(makeChain(20, [10_001, 11_001], [], { v3: {} }), '1.6.2')
          withRootRoute(chain, [])
          assert.deepEqual(await receipts(chain, { verifications: commit(10) }), [])
          assert.equal(chain.calls.v3Messages + chain.calls.v2Walk, 0)
        })

        it('scans when the MerkleRoot route cannot answer', async () => {
          const chain = withVersion(makeChain(20, [10_001, 11_001], [], { v3: {} }), '1.6.2')
          withRootRoute(chain, undefined)
          const out = await receipts(chain, { verifications: commit(10) })
          assert.equal(out.length, 1, 'the scan found the execution')
          assert.ok(chain.calls.v2Walk >= 1, 'the OffRamp history was walked')
        })

        it('keeps explicit start floors on the MerkleRoot route', async () => {
          const chain = withVersion(makeChain(20, [], [], { v3: {} }), '1.6.2')
          withRootRoute(chain, [10_001, 12_001])
          const byBlock = await receipts(chain, { verifications: commit(10), startBlock: 11 })
          assert.deepEqual(
            byBlock.map((e) => e.log.blockNumber),
            [12],
            'the block-10 tx is below startBlock',
          )
          // The harness stamps a tx with timestamp 100 + lt.
          const byTime = await receipts(chain, {
            verifications: commit(10),
            startTime: 100 + 12_001,
          })
          assert.deepEqual(
            byTime.map((e) => e.log.blockNumber),
            [12],
            'the block-10 tx is before startTime',
          )
        })

        it('applies the message filters and stops at the first Success', async () => {
          // Every harness tx carries a Success receipt of the same message.
          const chain = withVersion(makeChain(20, [], [], { v3: {} }), '1.6.2')
          withRootRoute(chain, [11_001, 12_001])
          const first = await receipts(chain, { verifications: commit(10) })
          assert.deepEqual(
            first.map((e) => e.log.index),
            [11_001],
            'nothing after the first Success',
          )
          assert.deepEqual(
            await receipts(chain, { verifications: commit(10), messageId: NO_SUCH_MESSAGE }),
            [],
          )
          assert.deepEqual(
            await receipts(chain, { verifications: commit(10), sequenceNumber: 2n }),
            [],
          )
          assert.deepEqual(
            await receipts(chain, { verifications: commit(10), sourceChainSelector: 1n }),
            [],
          )
        })

        it('scans, without the MerkleRoot route, when resuming from a since hint', async () => {
          const chain = withVersion(
            makeChain(20, [10_001, 11_001, 12_001], [], { v3: {} }),
            '1.6.2',
          )
          const asked = withRootRoute(chain, [])
          const out = await receipts(chain, {
            verifications: commit(10),
            since: hintFor(11_001),
          })
          assert.deepEqual(asked, [])
          assert.deepEqual(
            out.map((e) => e.log.index),
            [12_001],
            'the scan resumed after the hinted log',
          )
        })

        it('does not use the MerkleRoot route on an unverified OffRamp version', async () => {
          const chain = withVersion(makeChain(20, [10_001, 11_001], [], { v3: {} }), '1.8.0')
          const asked = withRootRoute(chain, [])
          const out = await receipts(chain, { verifications: commit(10) })
          assert.deepEqual(asked, [])
          assert.equal(out.length, 1, 'the plain scan answered')
        })
      })
    })
  })

  describe('generateUnsignedSendMessage', () => {
    const sendMockNetworkInfo = networkInfo('ton-testnet')

    function createMockClient(feeToReturn: bigint) {
      const runMethodMock = mock.fn(async (_addr: Address, method: string) => {
        if (method === 'onRamp') {
          return {
            stack: {
              readAddress: () => Address.parse('EQC-GtbjW4hz_gXOiBOxT0_Jj-EYkI_zjQ-H8VyYHH9fbSd6'),
            },
          }
        }
        if (method === 'feeQuoter') {
          return {
            stack: {
              readAddress: () => Address.parse('EQAoCywn6WT8_R_ydtFzcYlcwWTWXG35w4Zbbhye_u2I0RnI'),
            },
          }
        }
        if (method === 'validatedFee') {
          return { stack: { readBigNumber: () => feeToReturn } }
        }
        throw new Error(`Unknown method: ${method}`)
      })

      return {
        client: {
          runMethod: runMethodMock,
          getTransactions: async () => [],
        } as unknown as TonClient,
        runMethodMock,
      }
    }

    it('should return UnsignedTONTx with family=TON', async () => {
      const { client } = createMockClient(1_000_000_000n)
      const chain = new TONChain(client, sendMockNetworkInfo)

      const unsigned = await chain.generateUnsignedSendMessage({
        router: 'EQDWS-oJCjyrf-6c1wF5eGP7b2qNWn7wUqS3dlNgb_YzKNHG',
        destChainSelector: 16015286601757825753n,
        sender: 'EQDnhv_asmNh0FRlrwsT023NC4C_JgxBc8cMgKlwiVuU_zuT',
        message: {
          receiver: '0x40d7c009d073e0d740ed2c50ca0a48c84a3f8b47',
          data: '0x1234',
          extraArgs: { gasLimit: 200_000n, allowOutOfOrderExecution: true },
        },
      })

      assert.equal(unsigned.family, ChainFamily.TON)
      assert.ok(unsigned.to)
      assert.ok(unsigned.body)
      assert.ok(unsigned.value !== undefined && unsigned.value > 0n)
    })

    it('should skip fee quote when fee is provided', async () => {
      const { client, runMethodMock } = createMockClient(1_000_000_000n)
      const chain = new TONChain(client, sendMockNetworkInfo)

      await chain.generateUnsignedSendMessage({
        router: 'EQDWS-oJCjyrf-6c1wF5eGP7b2qNWn7wUqS3dlNgb_YzKNHG',
        destChainSelector: 16015286601757825753n,
        sender: 'EQDnhv_asmNh0FRlrwsT023NC4C_JgxBc8cMgKlwiVuU_zuT',
        message: {
          receiver: '0x40d7c009d073e0d740ed2c50ca0a48c84a3f8b47',
          data: '0x',
          fee: 5_000_000_000n,
          extraArgs: { gasLimit: 200_000n, allowOutOfOrderExecution: true },
        },
      })

      const validatedFeeCalls = runMethodMock.mock.calls.filter(
        (c: { arguments: [Address, string] }) => c.arguments[1] === 'validatedFee',
      )
      assert.equal(validatedFeeCalls.length, 0)
    })
  })

  describe('getBalance', () => {
    const mockNetworkInfo = networkInfo('ton-testnet')
    const TON_FAUCET = 'EQAuz15H1ZHrZ_psVrAra7HealMIVeFq0wguqlmFno1f3EJj'
    const USDT_TESTNET = 'kQD0GKBM8ZbryVk2aESmzfU6b9b_8era_IkvBSELujFZPsyy'

    it('should return native GRAM balance when no token specified', async () => {
      const mockClient = {
        getContractState: async () => ({ balance: 1_500_000_000n }),
        getTransactions: async () => [],
      } as unknown as TonClient

      const chain = new TONChain(mockClient, mockNetworkInfo)
      const balance = await chain.getBalance({
        holder: TON_FAUCET,
      })

      assert.equal(balance, 1_500_000_000n)
    })

    it('should return jetton balance when token specified', async () => {
      const mockJettonWallet = Address.parse('EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa')
      const mockClient = {
        runMethod: async (_addr: Address, method: string) => {
          if (method === 'get_wallet_address') {
            return { stack: { readAddress: () => mockJettonWallet } }
          }
          if (method === 'get_wallet_data') {
            return { stack: { readBigNumber: () => 500_000_000n } }
          }
          throw new Error(`Unknown method: ${method}`)
        },
        getTransactions: async () => [],
      } as unknown as TonClient

      const chain = new TONChain(mockClient, mockNetworkInfo)
      const balance = await chain.getBalance({
        holder: TON_FAUCET,
        token: USDT_TESTNET,
      })

      assert.equal(balance, 500_000_000n)
    })

    it('should return 0n when jetton wallet does not exist', async () => {
      const mockJettonWallet = Address.parse('EQCVYafY2dq6dxpJXxm0ugndeoCi1uohtNthyotzpcGVmaoa')
      const mockClient = {
        runMethod: async (_addr: Address, method: string) => {
          if (method === 'get_wallet_address') {
            return { stack: { readAddress: () => mockJettonWallet } }
          }
          if (method === 'get_wallet_data') {
            throw new Error('Account not found')
          }
          throw new Error(`Unknown method: ${method}`)
        },
        getTransactions: async () => [],
      } as unknown as TonClient

      const chain = new TONChain(mockClient, mockNetworkInfo)
      const balance = await chain.getBalance({
        holder: TON_FAUCET,
        token: USDT_TESTNET,
      })

      assert.equal(balance, 0n)
    })
  })
})
