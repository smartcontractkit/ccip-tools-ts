import './index.ts' // Register supported chains
import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'

import { Interface } from 'ethers'
import type { PickDeep } from 'type-fest'

import { Chain } from './chain.ts'
import { fetchVerifications, getOnchainCommitReport } from './commits.ts'
import { CCIPArgumentInvalidError, CCIPMessageNotVerifiedYetError } from './errors/index.ts'
import CommitStore_1_2_ABI from './evm/abi/CommitStore_1_2.ts'
import OffRamp_1_6_ABI from './evm/abi/OffRamp_1_6.ts'
import { ChainFamily, networkInfo } from './networks.ts'
import {
  type CCIPMessage,
  type CCIPRequest,
  type ChainLog,
  type ChainTransaction,
  type CommitReport,
  type ExecutionState,
  type Lane,
  CCIPVersion,
} from './types.ts'
import { fakeTransport } from './verifiers/__mocks__/verifier.ts'

// Mock Chain class for testing
class MockChain extends Chain {
  static family = ChainFamily.EVM
  private mockTypeAndVersion: string
  private mockLogs: ChainLog[] = []
  private mockBlockTimestamp = 1700000000

  constructor(chainId: number, typeAndVersion: string = 'EVM2EVMOffRamp 1.5.0') {
    super(networkInfo(chainId))
    this.mockTypeAndVersion = typeAndVersion
  }

  setLogs(logs: ChainLog[]) {
    this.mockLogs = logs
  }

  async getBlockInfo(
    _block: number | 'finalized' | 'latest',
  ): Promise<{ number: number; timestamp: number }> {
    return { number: 1000, timestamp: this.mockBlockTimestamp }
  }

  async getTransaction(_hash: string): Promise<ChainTransaction> {
    return {
      hash: _hash,
      logs: this.mockLogs,
      blockNumber: 1000,
      timestamp: this.mockBlockTimestamp,
      from: '0xSender',
    }
  }

  override async getMessagesInBatch<
    R extends PickDeep<
      CCIPRequest,
      'lane' | `log.${'topics' | 'address' | 'blockNumber'}` | 'message.sequenceNumber'
    >,
  >(
    _request: R,
    _commit: Pick<CommitReport, 'minSeqNr' | 'maxSeqNr'>,
    _opts?: { page?: number },
  ): Promise<R['message'][]> {
    return []
  }

  async *getLogs(opts: {
    startBlock?: number
    startTime?: number
    endBlock?: number
    address?: string
    topics?: string[] | string[][]
    page?: number
  }): AsyncIterableIterator<ChainLog> {
    for (const log of this.mockLogs) {
      // Filter by address if specified
      if (opts.address && log.address !== opts.address) {
        continue
      }
      // Filter by topics if specified - topics can be event names or topic hashes
      // For simplicity in tests, we just check if the log has any topics and yield it
      // Real implementation would check topic0 matches
      if (opts.topics && log.topics.length > 0) {
        // If topics filter is provided, just yield the log (simplified for mock)
        // In a real implementation, this would check if log.topics[0] matches one of the requested topics
        yield log
      } else if (!opts.topics) {
        yield log
      }
    }
  }

  async typeAndVersion(_address: string): Promise<[string, string, string]> {
    const parts = this.mockTypeAndVersion.split(' ') as [string, string]
    return [parts[0], parts[1], this.mockTypeAndVersion]
  }

  override async getRouterForOnRamp(_onRamp: string, _destChainSelector: bigint): Promise<string> {
    return '0xRouter'
  }

  override async getRouterForOffRamp(
    _offRamp: string,
    _sourceChainSelector: bigint,
  ): Promise<string> {
    return '0xRouter'
  }

  async getOnRampConfig(_onRamp: string, destChainSelector: bigint) {
    return {
      router: '0xRouter',
      destChainSelector,
      feeQuoter: '0xFeeQuoter',
      typeAndVersion: 'EVM2EVMOnRamp 1.5.0',
    }
  }

  async getOffRampConfig(_offRamp: string, sourceChainSelector: bigint) {
    return {
      router: '0xRouter',
      sourceChainSelector,
      onRamps: ['0xOnRamp'],
      typeAndVersion: 'EVM2EVMOffRamp 1.5.0',
    }
  }

  async getNativeTokenForRouter(_router: string): Promise<string> {
    return '0xNativeToken'
  }

  async getOffRampsForRouter(_router: string, _chainSelector: bigint): Promise<string[]> {
    return []
  }

  override async getOnRampsForOffRamp(_offRamp: string, _chainSelector: bigint): Promise<string[]> {
    return ['0xOnRamp']
  }

  async getOnRampForRouter(_router: string, _destChainSelector: bigint): Promise<string> {
    return '0xOnRamp'
  }

  async getSupportedTokens(_address: string, _opts?: { page?: number }): Promise<string[]> {
    return []
  }

  async getRegistryTokenConfig(_registry: string, _token: string): Promise<any> {
    return {}
  }

  async getTokenPoolConfig(_tokenPool: string): Promise<{
    token: string
    router: string
    typeAndVersion?: string
  }> {
    return { token: '0xToken', router: '0xRouter', typeAndVersion: 'TokenPool 1.5.0' }
  }

  async getTokenPoolRemotes(_pool: string, _remoteChainSelector: bigint): Promise<any> {
    return { remoteToken: '0xRemoteToken', remotePools: [] }
  }

  async getTokenInfo(_token: string): Promise<{ symbol: string; decimals: number; name?: string }> {
    return { symbol: 'TST', decimals: 18, name: 'Test Token' }
  }

  async getBalance(_opts: { token?: string | null; holder: string }): Promise<bigint> {
    return 0n
  }

  async getTokenAdminRegistryFor(_address: string): Promise<string> {
    return '0xTokenAdminRegistry'
  }

  async getFee(_opts: any): Promise<bigint> {
    return 1000n
  }

  async getFeeTokens() {
    return {}
  }

  generateUnsignedSendMessage(_opts: any): Promise<never> {
    return Promise.reject(new Error('not implemented'))
  }

  async sendMessage(_opts: any): Promise<CCIPRequest> {
    return Promise.reject(new Error('not implemented'))
  }

  override generateUnsignedExecute(_opts: any): Promise<never> {
    return Promise.reject(new Error('not implemented'))
  }

  async execute(_opts: any) {
    return Promise.reject(new Error('not implemented'))
  }

  static decodeMessage(_log: ChainLog): CCIPMessage | undefined {
    return undefined
  }

  static decodeCommits(log: ChainLog, lane?: Lane): CommitReport[] | undefined {
    const ifaceCommitStore = new Interface(CommitStore_1_2_ABI)
    const iface16 = new Interface(OffRamp_1_6_ABI)

    try {
      // Try v1.2/1.5 format first (ReportAccepted from CommitStore)
      const parsed12 = ifaceCommitStore.parseLog({
        topics: log.topics,
        data: typeof log.data === 'string' ? log.data : '0x',
      })

      if (parsed12?.name === 'ReportAccepted') {
        if (!lane) return undefined
        // For v1.2, we don't have lane info in the event, so we just return it with the provided lane
        // The actual filtering happens in getOnchainCommitReport based on the commitStore address
        return [
          {
            merkleRoot: parsed12.args.report.merkleRoot as `0x${string}`,
            minSeqNr: parsed12.args.report.interval.min as bigint,
            maxSeqNr: parsed12.args.report.interval.max as bigint,
            sourceChainSelector: lane.sourceChainSelector,
            onRampAddress: lane.onRamp,
          },
        ]
      }
    } catch {
      // Not v1.2/1.5, try v1.6
    }

    try {
      // Try v1.6 format (CommitReportAccepted)
      const parsed16 = iface16.parseLog({
        topics: log.topics,
        data: typeof log.data === 'string' ? log.data : '0x',
      })

      if (parsed16?.name === 'CommitReportAccepted') {
        const reports: CommitReport[] = []
        // CommitReportAccepted has blessedMerkleRoots (args[0]) and unblessedMerkleRoots (args[1])
        const blessedRoots = parsed16.args[0] as any[]
        const unblessedRoots = parsed16.args[1] as any[]
        const allRoots = [...blessedRoots, ...unblessedRoots]

        for (const root of allRoots) {
          // Filter by lane if provided
          if (lane && root.sourceChainSelector !== lane.sourceChainSelector) {
            continue
          }

          // onRampAddress is bytes in v1.6, extract the actual address
          let onRampAddress = root.onRampAddress as string
          // Remove '0x' prefix and get last 40 chars (20 bytes for EVM address)
          if (typeof onRampAddress === 'string' && onRampAddress.startsWith('0x')) {
            // Take the last 40 hex characters (20 bytes)
            const addrHex = onRampAddress.slice(2)
            onRampAddress = '0x' + addrHex.slice(-40)
          }

          if (lane && onRampAddress.toLowerCase() !== lane.onRamp.toLowerCase()) {
            continue
          }

          const report = root.toObject ? root.toObject() : root
          reports.push({
            sourceChainSelector: report.sourceChainSelector,
            onRampAddress,
            minSeqNr: report.minSeqNr,
            maxSeqNr: report.maxSeqNr,
            merkleRoot: report.merkleRoot,
          })
        }

        if (reports.length > 0) return reports
      }
    } catch {
      // Not v1.6 either
    }

    return undefined
  }

  static decodeReceipt(_log: ChainLog) {
    const iface = new Interface(OffRamp_1_6_ABI)
    try {
      const parsed = iface.parseLog({
        topics: _log.topics,
        data: typeof _log.data === 'string' ? _log.data : '0x',
      })
      if (parsed?.name === 'ExecutionStateChanged') {
        return {
          sourceChainSelector: parsed.args[0] as bigint,
          sequenceNumber: parsed.args[1] as bigint,
          messageId: parsed.args[2] as string,
          messageHash: parsed.args[3] as string,
          state: Number(parsed.args[4]) as ExecutionState,
          returnData: parsed.args[5] as string,
          gasUsed: parsed.args[6] as bigint,
        }
      }
    } catch {
      // ignore
    }
    return undefined
  }

  static decodeExtraArgs(_extraArgs: any): any {
    return undefined
  }

  static encodeExtraArgs(_extraArgs: any): string {
    return '0x'
  }

  static getAddress(_bytes: any): string {
    return '0x0000000000000000000000000000000000000000'
  }

  static getDestLeafHasher(_lane: Lane): any {
    return () => '0x'
  }

  static parse(_data: unknown): Record<string, unknown> | undefined {
    return undefined
  }
}

describe('getOnchainCommitReport', () => {
  it('should return first matching commit report for v1.2', async () => {
    const dest = new MockChain(11155111, 'EVM2EVMOffRamp 1.2.0')

    const iface = new Interface(CommitStore_1_2_ABI)
    const encoded = iface.encodeEventLog('ReportAccepted', [
      {
        priceUpdates: { tokenPriceUpdates: [], gasPriceUpdates: [] },
        interval: { min: 1n, max: 2n },
        merkleRoot: '0x1234000000000000000000000000000000000000000000000000000000000000',
      },
    ])

    const log: ChainLog = {
      address: '0xCommitStore',
      blockNumber: 12346,
      transactionHash: '0xTxHash',
      index: 0,
      blockTimestamp: 1234567890,
      topics: encoded.topics,
      data: encoded.data,
    }

    dest.setLogs([log])

    const lane: Lane = {
      sourceChainSelector: 5009297550715157269n,
      destChainSelector: 11155111n,
      onRamp: '0xOnRamp',
      version: CCIPVersion.V1_2,
    }

    const request = {
      lane,
      message: { sequenceNumber: 1n } as any,
      log: { blockTimestamp: 1700000000 },
    }

    const hints = { startBlock: 12345 }
    const result = await getOnchainCommitReport(dest, '0xCommitStore', request, hints)

    assert.ok('report' in result)
    assert.ok(result.report)
    assert.equal(result.report.minSeqNr, 1n)
    assert.equal(result.report.maxSeqNr, 2n)
    assert.equal(
      result.report.merkleRoot,
      '0x1234000000000000000000000000000000000000000000000000000000000000',
    )
    assert.equal(result.report.sourceChainSelector, lane.sourceChainSelector)
    assert.equal(result.report.onRampAddress, lane.onRamp)
  })

  it('should throw when no matching commit found in range for v1.2', async () => {
    const dest = new MockChain(11155111, 'EVM2EVMOffRamp 1.2.0')

    const iface = new Interface(CommitStore_1_2_ABI)

    // Create a log with a report - but the test setup will use a different commitStore
    // which won't match, or we need different logic
    // Actually for v1.2, the lane info is not in the event, it comes from the CommitStore config
    // So we can't really test lane mismatch at the decode level - it happens at a higher level
    // Let's test that when no matching commit is found in range

    const encoded = iface.encodeEventLog('ReportAccepted', [
      {
        priceUpdates: { tokenPriceUpdates: [], gasPriceUpdates: [] },
        interval: { min: 10n, max: 20n }, // Out of range for sequenceNumber=1
        merkleRoot: '0x1234000000000000000000000000000000000000000000000000000000000000',
      },
    ])

    const log: ChainLog = {
      address: '0xCommitStore',
      blockNumber: 12346,
      transactionHash: '0xTxHash',
      index: 0,
      blockTimestamp: 1234567890,
      topics: encoded.topics,
      data: encoded.data,
    }

    dest.setLogs([log])

    const lane: Lane = {
      sourceChainSelector: 5009297550715157269n,
      destChainSelector: 11155111n,
      onRamp: '0xOnRamp',
      version: CCIPVersion.V1_2,
    }

    const request = {
      lane,
      message: { sequenceNumber: 1n } as any,
      log: { blockTimestamp: 1700000000 },
    }

    const hints = { startBlock: 12345 }

    await assert.rejects(
      async () => await getOnchainCommitReport(dest, '0xCommitStore', request, hints),
      /Could not find commit after 12345 for sequenceNumber=1/,
    )
  })

  it('should return v1.6 commit report', async () => {
    const dest = new MockChain(11155111, 'OffRamp 1.6.0')

    const iface = new Interface(OffRamp_1_6_ABI)

    // Create a v1.6 CommitReportAccepted event with a matching report
    const encoded = iface.encodeEventLog('CommitReportAccepted', [
      [], // blessedMerkleRoots
      [
        // unblessedMerkleRoots - put the matching report first
        {
          sourceChainSelector: 5009297550715157269n,
          onRampAddress: '0x00000000000000000000000000004f6e52616d70', // 'OnRamp' as hex: 4f6e52616d70 (20 bytes)
          minSeqNr: 3n,
          maxSeqNr: 8n,
          merkleRoot: '0x1234000000000000000000000000000000000000000000000000000000000000',
        },
      ],
      { tokenPriceUpdates: [], gasPriceUpdates: [] }, // priceUpdates
    ])

    const log: ChainLog = {
      address: '0xOffRamp',
      blockNumber: 12346,
      transactionHash: '0xTxHash',
      index: 0,
      blockTimestamp: 1234567890,
      topics: encoded.topics,
      data: encoded.data,
    }

    dest.setLogs([log])

    const lane: Lane = {
      sourceChainSelector: 5009297550715157269n,
      destChainSelector: 11155111n,
      onRamp: '0x00000000000000000000000000004f6e52616d70',
      version: CCIPVersion.V1_6,
    }

    const request = {
      lane,
      message: { sequenceNumber: 4n } as any,
      log: { blockTimestamp: 1700000000 },
    }

    const hints = { startBlock: 12345 }
    const result = await getOnchainCommitReport(dest, '0xOffRamp', request, hints)

    assert.ok('report' in result)
    assert.ok(result.report)
    assert.equal(result.report.minSeqNr, 3n)
    assert.equal(result.report.maxSeqNr, 8n)
    assert.equal(
      result.report.merkleRoot,
      '0x1234000000000000000000000000000000000000000000000000000000000000',
    )
    assert.equal(result.report.sourceChainSelector, lane.sourceChainSelector)
    assert.equal(result.report.onRampAddress, '0x00000000000000000000000000004f6e52616d70')
  })

  it('should stop searching when minSeqNr is greater than requested sequenceNumber', async () => {
    const dest = new MockChain(11155111, 'OffRamp 1.6.0')

    const iface = new Interface(OffRamp_1_6_ABI)

    // Create a report with minSeqNr > requested sequenceNumber (should stop iteration)
    const encoded = iface.encodeEventLog('CommitReportAccepted', [
      [],
      [
        {
          sourceChainSelector: 5009297550715157269n,
          onRampAddress: '0x00000000000000000000000000004f6e52616d70',
          minSeqNr: 10n, // Greater than requested
          maxSeqNr: 20n,
          merkleRoot: '0x5678000000000000000000000000000000000000000000000000000000000000',
        },
      ],
      { tokenPriceUpdates: [], gasPriceUpdates: [] },
    ])

    const log: ChainLog = {
      address: '0xOffRamp',
      blockNumber: 12346,
      transactionHash: '0xTxHash',
      index: 0,
      blockTimestamp: 1234567890,
      topics: encoded.topics,
      data: encoded.data,
    }

    dest.setLogs([log])

    const lane: Lane = {
      sourceChainSelector: 5009297550715157269n,
      destChainSelector: 11155111n,
      onRamp: '0x00000000000000000000000000004f6e52616d70',
      version: CCIPVersion.V1_6,
    }

    const request = {
      lane,
      message: { sequenceNumber: 5n } as any,
      log: { blockTimestamp: 1700000000 },
    }

    const hints = { startBlock: 12345 }

    await assert.rejects(
      async () => await getOnchainCommitReport(dest, '0xOffRamp', request, hints),
      /Could not find commit after 12345 for sequenceNumber=5/,
    )
  })

  it('should skip commits where maxSeqNr is less than requested sequenceNumber', async () => {
    const dest = new MockChain(11155111, 'OffRamp 1.6.0')

    const iface = new Interface(OffRamp_1_6_ABI)

    // First log with maxSeqNr < requested (should skip)
    const encoded1 = iface.encodeEventLog('CommitReportAccepted', [
      [],
      [
        {
          sourceChainSelector: 5009297550715157269n,
          onRampAddress: '0x00000000000000000000000000004f6e52616d70',
          minSeqNr: 1n,
          maxSeqNr: 3n, // Less than requested
          merkleRoot: '0xaaaa000000000000000000000000000000000000000000000000000000000000',
        },
      ],
      { tokenPriceUpdates: [], gasPriceUpdates: [] },
    ])

    // Second log with correct range (should match)
    const encoded2 = iface.encodeEventLog('CommitReportAccepted', [
      [],
      [
        {
          sourceChainSelector: 5009297550715157269n,
          onRampAddress: '0x00000000000000000000000000004f6e52616d70',
          minSeqNr: 4n,
          maxSeqNr: 10n,
          merkleRoot: '0xbbbb000000000000000000000000000000000000000000000000000000000000',
        },
      ],
      { tokenPriceUpdates: [], gasPriceUpdates: [] },
    ])

    const log1: ChainLog = {
      address: '0xOffRamp',
      blockNumber: 12346,
      transactionHash: '0xTxHash1',
      index: 0,
      blockTimestamp: 1234567890,
      topics: encoded1.topics,
      data: encoded1.data,
    }

    const log2: ChainLog = {
      address: '0xOffRamp',
      blockNumber: 12347,
      transactionHash: '0xTxHash2',
      index: 0,
      blockTimestamp: 1234567890,
      topics: encoded2.topics,
      data: encoded2.data,
    }

    dest.setLogs([log1, log2])

    const lane: Lane = {
      sourceChainSelector: 5009297550715157269n,
      destChainSelector: 11155111n,
      onRamp: '0x00000000000000000000000000004f6e52616d70',
      version: CCIPVersion.V1_6,
    }

    const request = {
      lane,
      message: { sequenceNumber: 5n } as any,
      log: { blockTimestamp: 1700000000 },
    }

    const hints = { startBlock: 12345 }
    const result = await getOnchainCommitReport(dest, '0xOffRamp', request, hints)

    assert.ok('report' in result)
    assert.ok(result.report)
    assert.equal(result.report.minSeqNr, 4n)
    assert.equal(result.report.maxSeqNr, 10n)
    assert.equal(
      result.report.merkleRoot,
      '0xbbbb000000000000000000000000000000000000000000000000000000000000',
    )
  })

  it('should use startTime when startBlock is not provided', async () => {
    const dest = new MockChain(11155111, 'OffRamp 1.6.0')

    const iface = new Interface(OffRamp_1_6_ABI)
    const encoded = iface.encodeEventLog('CommitReportAccepted', [
      [],
      [
        {
          sourceChainSelector: 5009297550715157269n,
          onRampAddress: '0x00000000000000000000000000004f6e52616d70',
          minSeqNr: 1n,
          maxSeqNr: 5n,
          merkleRoot: '0xcccc000000000000000000000000000000000000000000000000000000000000',
        },
      ],
      { tokenPriceUpdates: [], gasPriceUpdates: [] },
    ])

    const log: ChainLog = {
      address: '0xOffRamp',
      blockNumber: 12346,
      transactionHash: '0xTxHash',
      index: 0,
      blockTimestamp: 1234567890,
      topics: encoded.topics,
      data: encoded.data,
    }

    dest.setLogs([log])

    const lane: Lane = {
      sourceChainSelector: 5009297550715157269n,
      destChainSelector: 11155111n,
      onRamp: '0x00000000000000000000000000004f6e52616d70',
      version: CCIPVersion.V1_6,
    }

    const requestTimestamp = 1700000000
    const request = {
      lane,
      message: { sequenceNumber: 3n } as any,
      log: { blockTimestamp: requestTimestamp },
    }

    // No hints provided, should use timestamp
    const result = await getOnchainCommitReport(dest, '0xOffRamp', request)

    assert.ok('report' in result)
    assert.ok(result.report)
    assert.equal(result.report.minSeqNr, 1n)
    assert.equal(result.report.maxSeqNr, 5n)
    assert.equal(
      result.report.merkleRoot,
      '0xcccc000000000000000000000000000000000000000000000000000000000000',
    )
  })
})

const MESSAGE_ID = '0x7059dfb1000000000000000000000000000000000000000000000000000000ab'
const INDEXER = 'https://indexer.example'

/** Minimal successful indexer `/v1/verifierresults/:id` payload. */
function indexerPayload(destAddress = '0x345AEDB0988Ff1e897c26f9ad3AE84603Ed517E2') {
  return {
    success: true,
    messageID: MESSAGE_ID,
    results: [
      {
        verifierResult: {
          message_id: MESSAGE_ID,
          message_ccv_addresses: [destAddress],
          ccv_data: '0xdeadbeef',
          timestamp: '2026-08-21T20:37:52.000Z',
          verifier_source_address: '0x1111111111111111111111111111111111111111',
          verifier_dest_address: destAddress,
        },
      },
    ],
  }
}

type FetchArgs = [input: string, init?: RequestInit]

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('fetchVerifications', () => {
  afterEach(() => {
    mock.restoreAll()
  })

  it('should map an indexer response to VerifierResult[]', async () => {
    const fetchFn = mock.fn((..._args: FetchArgs) =>
      Promise.resolve(jsonResponse(indexerPayload())),
    )

    const res = await fetchVerifications(MESSAGE_ID, {
      indexer: [INDEXER],
      apiClient: null,
      fetch: fetchFn as unknown as typeof globalThis.fetch,
    })

    assert.equal(res.length, 1)
    assert.equal(res[0]!.ccvData, '0xdeadbeef')
    assert.equal(res[0]!.destAddress, '0x345AEDB0988Ff1e897c26f9ad3AE84603Ed517E2')
    assert.equal(res[0]!.sourceAddress, '0x1111111111111111111111111111111111111111')
    // timestamp is seconds, not milliseconds
    assert.equal(res[0]!.timestamp, Math.floor(Date.parse('2026-08-21T20:37:52.000Z') / 1000))
  })

  it('should use the injected fetch and hit the documented indexer path', async () => {
    const fetchFn = mock.fn((..._args: FetchArgs) =>
      Promise.resolve(jsonResponse(indexerPayload())),
    )

    await fetchVerifications(MESSAGE_ID, {
      indexer: [`${INDEXER}/`], // trailing slash must be normalised away
      apiClient: null,
      fetch: fetchFn as unknown as typeof globalThis.fetch,
    })

    assert.equal(fetchFn.mock.callCount(), 1)
    const url = fetchFn.mock.calls[0]!.arguments[0]
    assert.equal(url, `${INDEXER}/v1/verifierresults/${MESSAGE_ID}`)
  })

  it('should send no credentials on the public indexer read', async () => {
    const fetchFn = mock.fn((..._args: FetchArgs) =>
      Promise.resolve(jsonResponse(indexerPayload())),
    )

    await fetchVerifications(MESSAGE_ID, {
      indexer: [INDEXER],
      apiClient: null,
      fetch: fetchFn as unknown as typeof globalThis.fetch,
    })

    const init = fetchFn.mock.calls[0]!.arguments[1]
    const headers = new Headers(init?.headers ?? {})
    for (const name of ['authorization', 'x-api-key', 'x-hmac-signature', 'cookie']) {
      assert.equal(headers.get(name), null, `unexpected ${name} header on a public read`)
    }
  })

  it('should throw CCIPMessageNotVerifiedYetError when the indexer has no result', async () => {
    const fetchFn = mock.fn((..._args: FetchArgs) =>
      Promise.resolve(jsonResponse({ success: false, messageID: MESSAGE_ID, results: [] })),
    )

    await assert.rejects(
      fetchVerifications(MESSAGE_ID, {
        indexer: [INDEXER],
        apiClient: null,
        fetch: fetchFn as unknown as typeof globalThis.fetch,
      }),
      CCIPMessageNotVerifiedYetError,
    )
  })

  it('should not poll when no watch signal is supplied', async () => {
    const fetchFn = mock.fn((..._args: FetchArgs) =>
      Promise.resolve(jsonResponse({ success: false, messageID: MESSAGE_ID, results: [] })),
    )

    await assert.rejects(
      fetchVerifications(MESSAGE_ID, {
        indexer: [INDEXER],
        apiClient: null,
        fetch: fetchFn as unknown as typeof globalThis.fetch,
      }),
      CCIPMessageNotVerifiedYetError,
    )
    // exactly one attempt: the poll loop is gated on `watch`
    assert.equal(fetchFn.mock.callCount(), 1)
  })

  it('should retry while watch is live, then give up when it aborts', async () => {
    const fetchFn = mock.fn((..._args: FetchArgs) =>
      Promise.resolve(jsonResponse({ success: false, messageID: MESSAGE_ID, results: [] })),
    )
    const watch = AbortSignal.timeout(120)

    await assert.rejects(
      fetchVerifications(MESSAGE_ID, {
        indexer: [INDEXER],
        apiClient: null,
        watch,
        pollInterval: 20,
        fetch: fetchFn as unknown as typeof globalThis.fetch,
      }),
    )
    // polled more than once before the signal fired
    assert.ok(
      fetchFn.mock.callCount() > 1,
      `expected multiple poll attempts, got ${fetchFn.mock.callCount()}`,
    )
  })

  it('should reject a non-string indexer entry as a non-transient argument error', async () => {
    // `--no-indexer` on the CLI's array-typed option yields [false]. Before the guard this reached
    // `baseUrl.replace` and threw inside an async callback of Promise.any, so it was wrapped into a
    // transient CCIPMessageNotVerifiedYetError: the caller was told to wait and retry on an invalid
    // argument. The guard must fail fast and must NOT be classified as transient.
    await assert.rejects(
      fetchVerifications(MESSAGE_ID, {
        indexer: [false] as unknown as readonly string[],
        apiClient: null,
      }),
      (err: unknown) => {
        assert.ok(
          err instanceof CCIPArgumentInvalidError,
          `expected CCIPArgumentInvalidError, got ${String(err)}`,
        )
        assert.ok(
          !(err instanceof CCIPMessageNotVerifiedYetError),
          'must not be mis-reported as a not-verified-yet error',
        )
        assert.equal(err.isTransient, false, 'must not be retryable')
        return true
      },
    )
  })

  it('should return the first successful source when one indexer fails', async () => {
    const fetchFn = mock.fn((url: string, _init?: RequestInit) =>
      url.includes('bad')
        ? Promise.resolve(jsonResponse({ error: 'boom' }, 500))
        : Promise.resolve(jsonResponse(indexerPayload())),
    )

    const res = await fetchVerifications(MESSAGE_ID, {
      indexer: ['https://bad.example', INDEXER],
      apiClient: null,
      fetch: fetchFn as unknown as typeof globalThis.fetch,
    })

    assert.equal(res.length, 1)
    assert.equal(res[0]!.ccvData, '0xdeadbeef')
  })
})

describe('fetchVerifications against a CCV policy', () => {
  const A = '0x345AEDB0988Ff1e897c26f9ad3AE84603Ed517E2'
  const B = '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB'
  const C = '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC'
  const PROXY_A = 'https://a.verifier.example'
  const PROXY_B = 'https://b.verifier.example'

  /** Indexer serving results for the given dest CCVs. */
  const indexerServing = (...ccvs: string[]) =>
    mock.fn((..._args: FetchArgs) =>
      Promise.resolve(
        jsonResponse({
          ...indexerPayload(),
          results: ccvs.flatMap((ccv) => indexerPayload(ccv).results),
        }),
      ),
    )

  it('merges a partial indexer answer with a verifier, contacting only the verifier it needs', async () => {
    const transport = fakeTransport({ [PROXY_B]: [{ ccvData: '0xbb', destAddress: B }] })
    const res = await fetchVerifications(MESSAGE_ID, {
      indexer: [INDEXER],
      apiClient: null,
      fetch: indexerServing(A) as unknown as typeof globalThis.fetch,
      policy: { requiredCCVs: [A, B], optionalCCVs: [], optionalThreshold: 0 },
      verifiers: [PROXY_B],
      verifierTransport: transport,
    })
    assert.deepEqual(
      res.map((r) => r.destAddress.toLowerCase()),
      [A.toLowerCase(), B.toLowerCase()],
    )
    assert.deepEqual(transport.calls, [PROXY_B])
  })

  it('does not contact the verifiers when the managed sources cover the policy', async () => {
    const transport = fakeTransport({})
    await fetchVerifications(MESSAGE_ID, {
      indexer: [INDEXER],
      apiClient: null,
      fetch: indexerServing(A) as unknown as typeof globalThis.fetch,
      policy: { requiredCCVs: [A], optionalCCVs: [], optionalThreshold: 0 },
      verifiers: [PROXY_A],
      verifierTransport: transport,
    })
    assert.deepEqual(transport.calls, [])
  })

  it('tries verifiers in order and stops once covered (failover)', async () => {
    const transport = fakeTransport({
      'https://primary.example': new Error('connection refused'),
      'https://backup.example': [{ ccvData: '0xaa', destAddress: A }],
    })
    const res = await fetchVerifications(MESSAGE_ID, {
      indexer: [],
      apiClient: null,
      policy: { requiredCCVs: [A], optionalCCVs: [], optionalThreshold: 0 },
      verifiers: ['https://primary.example', 'https://backup.example', 'https://unused.example'],
      verifierTransport: transport,
    })
    assert.equal(res[0]!.ccvData, '0xaa')
    assert.deepEqual(transport.calls, ['https://primary.example', 'https://backup.example'])
  })

  it("never counts one CCV's attestation for another", async () => {
    // a shared endpoint serving only A's blob must leave B missing, not fill it with A's bytes
    const transport = fakeTransport({ [PROXY_A]: [{ ccvData: '0xaa', destAddress: A }] })
    await assert.rejects(
      fetchVerifications(MESSAGE_ID, {
        indexer: [],
        apiClient: null,
        policy: { requiredCCVs: [A, B], optionalCCVs: [], optionalThreshold: 0 },
        verifiers: [PROXY_A],
        verifierTransport: transport,
      }),
      (err: unknown) => {
        assert.ok(err instanceof CCIPMessageNotVerifiedYetError)
        assert.deepEqual(err.context.missingCCVs, [B])
        return true
      },
    )
  })

  it('names each failed verifier in the error context', async () => {
    await assert.rejects(
      fetchVerifications(MESSAGE_ID, {
        indexer: [],
        apiClient: null,
        policy: { requiredCCVs: [A], optionalCCVs: [], optionalThreshold: 0 },
        verifiers: [PROXY_A],
        verifierTransport: fakeTransport({ [PROXY_A]: new Error('connection refused') }),
      }),
      (err: unknown) => {
        assert.ok(err instanceof CCIPMessageNotVerifiedYetError)
        assert.deepEqual(err.context.verifierFailures, [
          { url: `${PROXY_A}/`, reason: 'connection refused' }, // redacted form
        ])
        return true
      },
    )
  })

  it('lets known attestations win, and skips the network when they already cover the policy', async () => {
    const fetchFn = indexerServing(A)
    const res = await fetchVerifications(MESSAGE_ID, {
      indexer: [INDEXER],
      apiClient: null,
      fetch: fetchFn as unknown as typeof globalThis.fetch,
      policy: { requiredCCVs: [A], optionalCCVs: [], optionalThreshold: 0 },
      known: [{ ccvData: '0x5157', destAddress: A.toLowerCase(), sourceAddress: '' }],
    })
    assert.equal(res[0]!.ccvData, '0x5157')
    assert.equal(fetchFn.mock.callCount(), 0)
  })

  it('requires the optional threshold, keeping results for CCVs outside the policy', async () => {
    const transport = fakeTransport({
      [PROXY_A]: [
        { ccvData: '0xcc', destAddress: C },
        { ccvData: '0xdd', destAddress: '0x' + 'dd'.repeat(20) },
      ],
    })
    const policy = { requiredCCVs: [A], optionalCCVs: [B, C], optionalThreshold: 1 }
    await assert.rejects(
      fetchVerifications(MESSAGE_ID, {
        indexer: [INDEXER],
        apiClient: null,
        fetch: indexerServing(A) as unknown as typeof globalThis.fetch,
        policy,
      }),
      CCIPMessageNotVerifiedYetError,
    )
    const res = await fetchVerifications(MESSAGE_ID, {
      indexer: [INDEXER],
      apiClient: null,
      fetch: indexerServing(A) as unknown as typeof globalThis.fetch,
      policy,
      verifiers: [PROXY_A],
      verifierTransport: transport,
    })
    assert.deepEqual(
      res.map((r) => r.ccvData),
      ['0xdeadbeef', '0xcc', '0xdd'],
    )
  })

  it('asks the fallback only for the CCVs still missing, and accepts them as covering', async () => {
    const fallback = mock.fn((missing: readonly string[]) =>
      Promise.resolve([{ ccvData: '0xfb', destAddress: missing[0]!, sourceAddress: '' }]),
    )
    const res = await fetchVerifications(MESSAGE_ID, {
      indexer: [INDEXER],
      apiClient: null,
      fetch: indexerServing(A) as unknown as typeof globalThis.fetch,
      policy: { requiredCCVs: [A, B], optionalCCVs: [], optionalThreshold: 0 },
      fallback,
    })

    assert.deepEqual(
      fallback.mock.calls.map((c) => c.arguments[0]),
      [[B]],
    )
    assert.deepEqual(
      res.map((r) => r.ccvData),
      ['0xdeadbeef', '0xfb'],
    )
  })

  it('does not call the fallback when the managed sources already cover the policy', async () => {
    const fallback = mock.fn(() => Promise.resolve([]))
    await fetchVerifications(MESSAGE_ID, {
      indexer: [INDEXER],
      apiClient: null,
      fetch: indexerServing(A) as unknown as typeof globalThis.fetch,
      policy: { requiredCCVs: [A], optionalCCVs: [], optionalThreshold: 0 },
      fallback,
    })
    assert.equal(fallback.mock.callCount(), 0)
  })

  it('reports a fallback failure in the not-verified error context', async () => {
    await assert.rejects(
      fetchVerifications(MESSAGE_ID, {
        indexer: [],
        apiClient: null,
        policy: { requiredCCVs: [A], optionalCCVs: [], optionalThreshold: 0 },
        fallback: () => Promise.reject(new Error('no attestation yet')),
      }),
      (err: unknown) => {
        assert.ok(err instanceof CCIPMessageNotVerifiedYetError)
        assert.equal(err.context.fallbackError, 'no attestation yet')
        assert.deepEqual(err.context.missingCCVs, [A])
        return true
      },
    )
  })

  it('lets a validator merge partial blobs from several sources', async () => {
    const fetchFn = mock.fn((url: string) => {
      const payload = indexerPayload()
      payload.results[0]!.verifierResult.ccv_data = url.includes('bad')
        ? '0xbad0'
        : url.includes('one')
          ? '0x01'
          : '0x02'
      return Promise.resolve(jsonResponse(payload))
    })
    const res = await fetchVerifications(MESSAGE_ID, {
      indexer: ['https://bad.example', 'https://one.example', 'https://two.example'],
      apiClient: null,
      fetch: fetchFn as unknown as typeof globalThis.fetch,
      policy: { requiredCCVs: [A], optionalCCVs: [], optionalThreshold: 0 },
      validate: (results) => {
        const usable = results.filter((r) => r.ccvData !== '0xbad0')
        return Promise.resolve(
          usable.length >= 2 ? { ...usable[0]!, ccvData: '0xmerged' } : undefined,
        )
      },
    })
    assert.equal(res[0]!.ccvData, '0xmerged')
    assert.equal(fetchFn.mock.callCount(), 3)
  })

  it('throws a transient error when every source fails validation without watch', async () => {
    await assert.rejects(
      fetchVerifications(MESSAGE_ID, {
        indexer: [INDEXER],
        apiClient: null,
        fetch: indexerServing(A) as unknown as typeof globalThis.fetch,
        policy: { requiredCCVs: [A], optionalCCVs: [], optionalThreshold: 0 },
        validate: () => Promise.resolve(undefined),
      }),
      (err: unknown) => {
        assert.ok(err instanceof CCIPMessageNotVerifiedYetError)
        assert.equal(err.isTransient, true)
        assert.deepEqual(err.context.missingCCVs, [A])
        return true
      },
    )
  })

  it('validates each distinct blob once and skips known results', async () => {
    const validated: number[] = []
    const res = await fetchVerifications(MESSAGE_ID, {
      indexer: [INDEXER, INDEXER],
      apiClient: null,
      fetch: indexerServing(A) as unknown as typeof globalThis.fetch,
      policy: { requiredCCVs: [A], optionalCCVs: [], optionalThreshold: 0 },
      known: [{ ccvData: '0x99', destAddress: '0x' + 'ee'.repeat(20), sourceAddress: '' }],
      validate: (results) => {
        validated.push(results.length)
        return Promise.resolve(results[0])
      },
    })
    // the duplicate indexer blob is not validated again; the known result is not validated at all
    assert.deepEqual(validated, [1])
    assert.equal(res.length, 2)
  })
})
