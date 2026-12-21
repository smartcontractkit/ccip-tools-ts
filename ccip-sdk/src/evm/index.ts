import {
  type Block,
  type BlockParams,
  type BytesLike,
  type JsonRpcApiProvider,
  type Log,
  type LogParams,
  type Network,
  type Result,
  type Signer,
  type TransactionReceipt,
  type TransactionReceiptParams,
  type TransactionRequest,
  type TransactionResponse,
  Contract,
  FetchRequest,
  JsonRpcProvider,
  MaxUint256,
  WebSocketProvider,
  ZeroAddress,
  ZeroHash,
  getAddress,
  getNumber,
  hexlify,
  isBytesLike,
  isError,
  isHexString,
  keccak256,
  randomBytes,
  solidityPackedKeccak256,
  toBeHex,
  zeroPadValue,
} from 'ethers'
import type { TypedContract } from 'ethers-abitype'
import { memoize } from 'micro-memoize'
import type { PickDeep, SetFieldType, SetRequired } from 'type-fest'

import {
  type BlockInfo,
  type ChainContext,
  type GetBalanceOpts,
  type LaneRecordType,
  type LaneStatus,
  type LogFilter,
  type RateLimiterState,
  type TokenInfo,
  type TokenPoolConfig,
  type TokenPoolConfigOpts,
  type TokenPoolRemote,
  type TokenPoolRemotesOpts,
  type TokenPrice,
  type TokenTransferFeeConfig,
  type TotalFeesEstimate,
  Chain,
} from '../chain.ts'
import {
  CCIPAddressInvalidError,
  CCIPBlockNotFoundError,
  CCIPChainNotFoundError,
  CCIPContractNotRouterError,
  CCIPContractTypeInvalidError,
  CCIPDataFormatUnsupportedError,
  CCIPDestExecutionRevertError,
  CCIPDestSimulationUnavailableError,
  CCIPError,
  CCIPExecTxNotConfirmedError,
  CCIPExecTxRevertedError,
  CCIPFinalityNotAllowedError,
  CCIPHasherVersionUnsupportedError,
  CCIPInsufficientBalanceError,
  CCIPLaneConfigIncompleteError,
  CCIPLaneNotFoundError,
  CCIPLocalTokenRequiredError,
  CCIPLogDataInvalidError,
  CCIPRateLimitExceededError,
  CCIPSourceChainUnsupportedError,
  CCIPSourcePoolRevertError,
  CCIPTokenDecimalsUnavailableError,
  CCIPTokenNotConfiguredError,
  CCIPTokenNotInRegistryError,
  CCIPTokenPoolChainConfigNotFoundError,
  CCIPTransactionNotFoundError,
  CCIPUIMultiplierInvalidError,
  CCIPVersionRequiresLaneError,
  CCIPVersionUnsupportedError,
  CCIPWalletInvalidError,
} from '../errors/index.ts'
import {
  type ExtraArgs,
  type FinalityAllowed,
  type FinalityRequested,
  NO_EXECUTION_ADDRESS,
  decodeFinalityAllowed,
  encodeFinality,
  intersectFinalityAllowed,
} from '../extra-args.ts'
import { createRateLimitedFetch, fetchProfileForUrl } from '../fetch.ts'
import {
  type EstimateMessageInput,
  type GetRequiredCCVsMessage,
  type GetRequiredCCVsResult,
  getDestTokenAmount,
} from '../gas.ts'
import type { LeafHasher } from '../hasher/common.ts'
import { decodeMessageV1 } from '../messages.ts'
import { type NetworkInfo, ChainFamily, NetworkType, networkInfo } from '../networks.ts'
import {
  type TokenVerifier,
  CCTP_FINALITY_FAST,
  CCTP_V2_CCV_TAG,
  getUsdcBurnFees,
} from '../offchain.ts'
import { buildMessageForDest, decodeMessage } from '../requests.ts'
import { supportedChains } from '../supported-chains.ts'
import {
  type CCIPExecution,
  type CCIPMessage,
  type CCIPRequest,
  type CCIPVerifications,
  type ChainLog,
  type ChainTransaction,
  type CommitReport,
  type ExecutionReceipt,
  type ExecutionState,
  type Lane,
  type LeanNumbers,
  type OffchainTokenData,
  type WithLogger,
  CCIPVersion,
} from '../types.ts'
import {
  MAX_UI_MULTIPLIER,
  decodeAddress,
  decodeOnRampAddress,
  encodeAddressToAny,
  getAddressBytes,
  getBlockNumberAtOrAfter,
  getDataBytes,
  linkAbortSignals,
  memoizeBlockInfo,
  parseTypeAndVersion,
  resolveTokenDecimals,
} from '../utils.ts'
import type Token_ABI from './abi/BurnMintERC677Token.ts'
import type CCTPVerifier_2_0_ABI from './abi/CCTPVerifier_2_0.ts'
import CommitStore_1_2_ABI from './abi/CommitStore_1_2.ts'
import CommitStore_1_5_ABI from './abi/CommitStore_1_5.ts'
import type CommitteeVerifier_2_0_ABI from './abi/CommitteeVerifier_2_0.ts'
import type FeeQuoter_1_6_ABI from './abi/FeeQuoter_1_6.ts'
import type FeeQuoter_2_0_ABI from './abi/FeeQuoter_2_0.ts'
import type TokenPool_1_5_ABI from './abi/LockReleaseTokenPool_1_5.ts'
import type TokenPool_ABI from './abi/LockReleaseTokenPool_1_6_1.ts'
import type MultiTokenPool_2_1_ABI from './abi/MultiTokenPool_2_1.ts'
import EVM2EVMOffRamp_1_2_ABI from './abi/OffRamp_1_2.ts'
import EVM2EVMOffRamp_1_5_ABI from './abi/OffRamp_1_5.ts'
import OffRamp_1_6_ABI from './abi/OffRamp_1_6.ts'
import OffRamp_2_0_ABI from './abi/OffRamp_2_0.ts'
import EVM2EVMOnRamp_1_2_ABI from './abi/OnRamp_1_2.ts'
import EVM2EVMOnRamp_1_5_ABI from './abi/OnRamp_1_5.ts'
import OnRamp_1_6_ABI from './abi/OnRamp_1_6.ts'
import OnRamp_2_0_ABI from './abi/OnRamp_2_0.ts'
import type PoolConfigManager_2_1_ABI from './abi/PoolConfigManager_2_1.ts'
import type PriceRegistry_1_2 from './abi/PriceRegistry_1_2.ts'
import type RMNProxy_ABI from './abi/RMNProxy.ts'
import type Router_ABI from './abi/Router.ts'
import type TokenAdminRegistry_1_5_ABI from './abi/TokenAdminRegistry_1_5.ts'
import type TokenPool_2_0_ABI from './abi/TokenPool_2_0.ts'
import type USDCTokenPoolProxy_2_0_ABI from './abi/USDCTokenPoolProxy_2_0.ts'
import type VersionedVerifierResolver_2_0_ABI from './abi/VersionedVerifierResolver_2_0.ts'
import { createCCVDataValidator } from './ccv-data.ts'
import {
  type TokenPoolAndProxyABI,
  SCALED_UI_AMOUNT_INTERFACE_ID,
  SCALED_UI_AMOUNT_PENDING_INTERFACE_ID,
  ScaledUIAmountABI,
  VersionedContractABI,
  commitsFragments,
  defaultAbiCoder,
  interfaces,
  receiptsFragments,
  requestsFragments,
} from './const.ts'
import { getErrorData, parseData, parseWithFragment } from './errors.ts'
import {
  decodeExtraArgs as decodeExtraArgs_,
  encodeExtraArgs as encodeExtraArgs_,
} from './extra-args.ts'
import { estimateExecGas, findBalancesSlot } from './gas.ts'
import { getV12LeafHasher, getV16LeafHasher } from './hasher.ts'
import { type EVMEndBlockTag, getEvmLogs } from './logs.ts'
import { type MessageV1TokenTransfer, encodeMessageV1 } from './messageCodec.ts'
import type { CCIPMessage_V1_6_EVM, CleanAddressable } from './messages.ts'
import {
  encodeEVMOffchainTokenData,
  encodeEVMTokenCcvData,
  getEVMTokenVerifiers,
} from './offchain.ts'
import {
  type PoolInterfaceVersion,
  describeRevert,
  isTransientReleaseOrMintRevert,
  simulateLockOrBurn as simulateLockOrBurn_,
  simulateReleaseOrMint,
} from './simulate.ts'
import { type UnsignedEVMTx, resultToObject } from './types.ts'
export type { UnsignedEVMTx }

/**
 * `USDCSourcePoolDataCodec.LOCK_RELEASE_FLAG = bytes4(keccak256("NO_CCTP_USE_LOCK_RELEASE"))` —
 * `sourcePoolData` prefix with which USDC-family source pools flag a transfer as lock-release
 * (released from destination liquidity, no CCTP attestation involved).
 */
const USDC_LOCK_RELEASE_FLAG = '0xfa7c07de'

/**
 * Whether a source `lockOrBurn` simulation revert is attributable to the simulation setup rather
 * than a real on-chain gate: the pool's token balance is only best-effort state-overridden (the
 * Router pre-transfers in production), so token balance/allowance reverts — OZ custom errors,
 * legacy `Error(string)` reasons like "burn amount exceeds balance", and arithmetic `Panic`s —
 * prove nothing about the real send. CCIP pool gates all use their own custom errors, never
 * string reverts.
 */
/**
 * Which lockOrBurn/releaseOrMint arity to simulate, mirroring the real dispatch: the RAMP's
 * version decides — v1.x OnRamps/OffRamps always call the 1-arg overloads (they only know
 * CCIP_POOL_V1), even on pools that also implement IPoolV2 (e.g. migrated 2.0 proxies); only
 * 2.0 ramps prefer IPoolV2, and then only when the pool is a 2.0 pool. Returns undefined (→
 * ERC165 probes, which hard-block genuinely incompatible pools with a typed error) whenever the
 * pool doesn't identify as a pool or the versions are unresolved.
 */
function resolvePoolInterfaceHint(
  rampVersion: string | undefined,
  poolTypeAndVersion: readonly [string, string, ...unknown[]] | undefined,
): PoolInterfaceVersion | undefined {
  if (!poolTypeAndVersion?.[0].includes('Pool')) return undefined
  if (rampVersion !== undefined && rampVersion < CCIPVersion.V2_0) return 'IPoolV1'
  return poolTypeAndVersion[1] >= CCIPVersion.V2_0 ? 'IPoolV2' : 'IPoolV1'
}

/**
 * Bytes value treated as "set" only when non-empty and not all-zero — the OnRamp's rule for
 * optional address-ish fields like `tokenReceiver` (empty/zero means "fall back").
 */
function nonZeroBytes<T extends string>(value: T | undefined): T | undefined {
  return value && !hexlify(getDataBytes(value)).match(/^0x0*$/) ? value : undefined
}

function isLockOrBurnSimulationArtifact(data: BytesLike, onRamp: string): boolean {
  const hex = hexlify(getDataBytes(data))
  const selector = hex.slice(0, 10)
  // Error(string) and Panic(uint256) — ERC20 implementations, not pool gates
  if (selector === '0x08c379a0' || selector === '0x4e487b71') return true
  const parsed = parseWithFragment(hex)
  // Hedera RPCs can replace a contract `from` with a default account. A different caller
  // cannot establish that the real OnRamp would fail the pool's caller check.
  if (parsed?.[0].name === 'CallerIsNotARampOnRouter') {
    try {
      const caller = parsed[2]?.[0] as string | undefined
      return caller != null && getAddress(caller) !== getAddress(onRamp)
    } catch {
      return false // malformed caller data does not prove a simulation artifact
    }
  }
  return (
    parsed != null &&
    ['ERC20InsufficientBalance', 'ERC20InsufficientAllowance'].includes(parsed[0].name)
  )
}

/** Raw on-chain TokenBucket struct returned by TokenPool rate limiter queries. */
type RateLimiterBucket = { tokens: bigint; isEnabled: boolean; capacity: bigint; rate: bigint }

/** Converts an on-chain bucket to the public RateLimiterState, stripping `isEnabled`. */
function toRateLimiterState(b: RateLimiterBucket): RateLimiterState {
  return b.isEnabled ? { tokens: b.tokens, capacity: b.capacity, rate: b.rate } : null
}

/** `IPoolConfigManager.LockOrBurnFlavor.Lock`: the pool locks the token on send, in its lock box. */
const MULTI_TOKEN_POOL_LOCK_FLAVOR = 4

/**
 * Whether a pool type serves multiple tokens and keeps their configuration in a PoolConfigManager
 * (e.g. `BurnMintMultiTokenPool`); these pools need the local token for every config read.
 */
function isMultiTokenPoolType(type: string): boolean {
  return type.includes('MultiTokenPool')
}

/**
 * The record types of `PoolConfigManager.getLaneRecordLevelBatch`, in the order of its outputs;
 * a lane level of 0 (`RecordLevel.None`) means the record is missing.
 */
const LANE_RECORD_TYPES = [
  'connection',
  'remotePool',
  'rateLimit',
  'fee',
  'destOverhead',
  'security',
] as const satisfies readonly LaneRecordType[]
/** Record types that an inbound transfer does not need. */
const OUTBOUND_ONLY_RECORD_TYPES: ReadonlySet<LaneRecordType> = new Set(['fee', 'destOverhead'])

/** Pause flags of a `PoolConfigManager.LaneConnection`. */
type LanePauseFlags = {
  isGloballyPaused: boolean
  isTokenOutboundPaused: boolean
  isTokenInboundPaused: boolean
  isChainOutboundPaused: boolean
  isChainInboundPaused: boolean
}

/**
 * The {@link LaneStatus} of a multi-token pool lane in one direction: the broadest pause first
 * (global, then chain, then token), then the records that a transfer in that direction needs.
 * @param pauses - The lane's pause flags from `getLaneConnectionBatch`.
 * @param recordLevels - The lane's `RecordLevel` per {@link LANE_RECORD_TYPES} entry.
 * @param direction - The transfer direction.
 */
function toMultiTokenLaneStatus(
  pauses: LanePauseFlags,
  recordLevels: readonly bigint[],
  direction: 'outbound' | 'inbound',
): LaneStatus {
  const outbound = direction === 'outbound'
  if (pauses.isGloballyPaused) return { status: 'paused', scope: 'global', direction }
  if (outbound ? pauses.isChainOutboundPaused : pauses.isChainInboundPaused)
    return { status: 'paused', scope: 'chain', direction }
  if (outbound ? pauses.isTokenOutboundPaused : pauses.isTokenInboundPaused)
    return { status: 'paused', scope: 'token', direction }
  const missing = LANE_RECORD_TYPES.filter(
    (type, i) => !recordLevels[i] && (outbound || !OUTBOUND_ONLY_RECORD_TYPES.has(type)),
  )
  return missing.length ? { status: 'incomplete', missing } : { status: 'ok' }
}

// remote/alien addresses encoding for EVM
// Addresses <32 bytes (EVM 20B, Aptos/Solana/Sui 32B) are zero-padded to 32 bytes;
// Addresses >32 bytes (e.g., TON 4+32=36B) are used as raw bytes without padding
function encodeAddressToEvm(address: BytesLike): string {
  return hexlify(encodeAddressToAny(address))
}

/** typeguard for ethers Signer interface (used for `wallet`s)  */
export function isSigner(wallet: unknown): wallet is Signer {
  return (
    typeof wallet === 'object' &&
    wallet !== null &&
    'signTransaction' in wallet &&
    'getAddress' in wallet
  )
}

/** Whether a tx that failed with `error` may still have reached the network. */
function mayBeBroadcast(error: unknown): boolean {
  return (
    isError(error, 'TIMEOUT') ||
    isError(error, 'NETWORK_ERROR') ||
    isError(error, 'SERVER_ERROR') ||
    /already known/i.test(String((error as Error | undefined)?.message))
  )
}

/**
 * Submit transaction using best available method.
 * Try sendTransaction() first (works with browser wallets),
 * fallback to signTransaction() + broadcastTransaction() if unsupported or inconclusive.
 */
export async function submitTransaction(
  wallet: Signer,
  tx: TransactionRequest,
  provider: JsonRpcApiProvider,
): Promise<TransactionResponse> {
  try {
    return await wallet.sendTransaction(tx)
  } catch (err) {
    if (isError(err, 'ACTION_REJECTED')) throw err // don't prompt the user twice
    let signed
    try {
      signed = await wallet.signTransaction(tx)
    } catch (signErr) {
      throw mayBeBroadcast(err) ? err : signErr
    }
    // same tx and nonce: at worst a duplicate of the first send, which the node dedups or rejects
    try {
      return await provider.broadcastTransaction(signed)
    } catch (broadcastErr) {
      const sent = await provider.getTransaction(keccak256(signed)).catch(() => null)
      if (sent) return sent
      throw broadcastErr
    }
  }
}

/**
 * Whether an estimate message is a token-only transfer (tokens, empty data, no receive-gas).
 *
 * Mirrors the OffRamp's `_isTokenOnlyTransfer` (`dataLength == 0 && ccipReceiveGasLimit == 0`,
 * `OffRamp.sol`): for a token-only transfer the OffRamp does NOT consult the receiver's finality
 * policy — finality is delegated to the token pool — so the SDK must skip its receiver-finality
 * check too. Otherwise `estimateReceiveExecution` false-positives `CCIPFinalityNotAllowedError` on
 * a token-only transfer at a fast finality to a finalized-only receiver, blocking a send the OffRamp
 * would have executed.
 *
 * The receive-gas value appears under two field names depending on the call path: `gasLimit`
 * (user/CLI input) and `ccipReceiveGasLimit` (decoded MessageV1 on the `getMessageById` branch).
 * BOTH are checked so an empty-data message that still calls the receiver (receive-gas nonzero) is
 * NOT misclassified token-only (which would wrongly skip the finality check, a false negative).
 */
export function isTokenOnlyEstimate(message: {
  data?: BytesLike | null
  ccipReceiveGasLimit?: number | null
  gasLimit?: number | bigint | null
  [key: string]: unknown
}): boolean {
  const dataLength = message.data != null ? getDataBytes(message.data).length : 0
  const receiveGasLimit =
    message.ccipReceiveGasLimit != null
      ? BigInt(message.ccipReceiveGasLimit)
      : message.gasLimit != null
        ? BigInt(message.gasLimit)
        : 0n
  return dataLength === 0 && receiveGasLimit === 0n
}

function destroyOnAbort(abort: AbortSignal, provider: JsonRpcApiProvider): void {
  const ref = new WeakRef(provider)
  abort.addEventListener('abort', () => ref.deref()?.destroy(), { once: true })
}

/** Whether an ERC-8056 UI multiplier is usable: above zero and at most {@link MAX_UI_MULTIPLIER}. */
const isValidUIMultiplier = (value: bigint): boolean => value > 0n && value <= MAX_UI_MULTIPLIER

/**
 * EVM chain implementation supporting Ethereum-compatible networks.
 *
 * Provides methods for sending CCIP cross-chain messages, querying message
 * status, fetching fee quotes, and manually executing pending messages on
 * Ethereum Virtual Machine compatible chains.
 *
 * @example Create from RPC URL
 * ```typescript
 * import { EVMChain } from '@chainlink/ccip-sdk'
 *
 * const chain = await EVMChain.fromUrl('https://rpc.sepolia.org')
 * console.log(`Connected to: ${chain.network.name}`)
 * ```
 *
 * @example Query messages in a transaction
 * ```typescript
 * const requests = await chain.getMessagesInTx('0xabc123...')
 * for (const req of requests) {
 *   console.log(`Message ID: ${req.message.messageId}`)
 * }
 * ```
 */
export class EVMChain extends Chain<typeof ChainFamily.EVM> {
  static {
    supportedChains[ChainFamily.EVM] ??= EVMChain
  }
  static readonly family = ChainFamily.EVM
  static readonly decimals = 18

  provider: JsonRpcApiProvider
  private nonceStates: Record<
    string,
    {
      /** Latest read of the pending tx count, merged into {@link nonces}. */
      sync?: Promise<void>
      syncedAt: number
      /** Never broadcast: reused before new nonces. */
      released: Set<number>
      /** May have been broadcast, with the time they were reported failed. */
      suspects: Map<number, number>
    }
  >
  /**
   * How long {@link nextNonce} trusts {@link nonces} before re-reading the pending tx count, so
   * transactions sent in quick succession cost no RPC. `0` re-reads on every call.
   */
  nonceCacheTtlMs = 10_000
  /**
   * Next nonce to hand out per wallet address.
   * Used internally by {@link sendMessage} and {@link execute} to manage transaction ordering.
   * Can be inspected for debugging or manually adjusted if needed.
   */
  nonces: Record<string, number>

  /**
   * Creates a new EVMChain instance.
   * @param provider - JSON-RPC provider for the EVM network.
   * @param network - Network information for this chain.
   */
  constructor(provider: JsonRpcApiProvider, network: NetworkInfo, ctx?: ChainContext) {
    super(network, ctx)

    this.nonceStates = {}
    this.nonces = {}

    this.provider = provider
    destroyOnAbort(this.abort, this.provider)

    const getBlockInfo = memoizeBlockInfo(this.getBlockInfo.bind(this))
    this.getBlockInfo = getBlockInfo

    /** ethers doesn't support logs' new `blockTimestamp` property; to workaround having to do
     * another roundtrip for it, we hook in these Provider methods, which have access to the 'raw'
     * payloads of getTransactionReceipts and getLogs, cache the timestamps, and populate from
     * cached this.getBlockInfo inside getTransaction and getEvmLogs */
    type RawLog = { blockNumber: number | string; blockTimestamp?: string | number }
    // some RPCs return the field as a `0x0` placeholder in eth_getLogs (e.g. Arbitrum Nitro
    // chains: Arbitrum Sepolia, Robinhood Chain testnet); caching it would date the block to
    // 1970, so that getLogs' startTime filter drops its logs: only a positive timestamp is
    // cached, else getBlockInfo reads the block
    const cacheLogTimestamp = (log: RawLog | undefined) => {
      if (!log?.blockTimestamp) return
      const timestamp = getNumber(log.blockTimestamp)
      if (timestamp <= 0) return
      const number = getNumber(log.blockNumber)
      getBlockInfo.cache.set([number], Promise.resolve({ number, timestamp }))
    }
    this.provider._wrapTransactionReceipt = (
      value: TransactionReceiptParams,
      network: Network,
    ): TransactionReceipt => {
      // on provider.getTransactionReceipt, cache logs block timestamp, hidden by ethers
      cacheLogTimestamp(value.logs[0] as RawLog | undefined)
      return (
        this.provider.constructor as typeof JsonRpcApiProvider
      ).prototype._wrapTransactionReceipt.call(this.provider, value, network)
    }
    this.provider._wrapLog = (value: LogParams, network: Network): Log => {
      // on provider.getLogs, cache logs block timestamp, hidden by ethers
      cacheLogTimestamp(value as RawLog)
      return (this.provider.constructor as typeof JsonRpcApiProvider).prototype._wrapLog.call(
        this.provider,
        value,
        network,
      )
    }
    // fix tron-* evm chains returning `stateRoot="0x"` and breaking ethers
    provider._wrapBlock = (value: BlockParams, network: Network): Block => {
      if (
        typeof value.stateRoot === 'string' &&
        value.stateRoot !== ZeroHash &&
        value.stateRoot.match(/^0x0*$/)
      ) {
        value.stateRoot = ZeroHash
      }
      return (this.provider.constructor as typeof JsonRpcApiProvider).prototype._wrapBlock.call(
        this.provider,
        value,
        network,
      )
    }

    this.typeAndVersion = memoize(this.typeAndVersion.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 100,
      expires: 600e3,
    })

    this.getTransaction = memoize(this.getTransaction.bind(this), {
      async: true,
      maxSize: 100,
      expires: 5e3, // 5 seconds, to allow for confirmed->finalized transition
      transformKey: ([tx]: [TransactionReceipt | string]) =>
        typeof tx !== 'string' ? [tx.hash] : [tx],
    })
    this.getTokenForTokenPool = memoize(this.getTokenForTokenPool.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 100,
      expires: 600e3,
    })
    this.getNativeTokenForRouter = memoize(this.getNativeTokenForRouter.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 10,
      expires: 600e3,
    })
    // only the token's constants are cached: getTokenInfo reads an ERC-8056 multiplier fresh
    this.getTokenMetadata = memoize(this.getTokenMetadata.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 100,
      expires: 600e3,
    })
    this.getTokenAdminRegistryFor = memoize(this.getTokenAdminRegistryFor.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 100,
      expires: 600e3,
    })
    this.getFeeTokens = memoize(this.getFeeTokens.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 10,
      expires: 600e3,
    })
    this.detectUsdcDomains = memoize(this.detectUsdcDomains.bind(this), { async: true })
    this.resolveVerifier = memoize(this.resolveVerifier.bind(this), { async: true })
    this.getFeeQuoterFor = memoize(this.getFeeQuoterFor.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 100,
      expires: 600e3,
    })
    this.getOnRampConfig = memoize(this.getOnRampConfig.bind(this), {
      async: true,
      maxArgs: 2,
      maxSize: 10,
      expires: 60e3,
    })
    this.getOffRampConfig = memoize(this.getOffRampConfig.bind(this), {
      async: true,
      maxArgs: 2,
      maxSize: 10,
      expires: 60e3,
    })
    this._getFeeQuoterDest = memoize(this._getFeeQuoterDest.bind(this), {
      async: true,
      maxArgs: 2,
      maxSize: 10,
      expires: 60e3,
    })
  }

  /**
   * Expose ethers provider's `listAccounts`, if provider supports it
   */
  async listAccounts(): Promise<string[]> {
    return (await this.provider.listAccounts()).map(({ address }) => address)
  }

  private nonceState(address: string) {
    return (this.nonceStates[address] ??= { syncedAt: 0, released: new Set(), suspects: new Map() })
  }

  /**
   * Reserve the next nonce for a wallet address.
   * Reads the pending transaction count at most once per {@link nonceCacheTtlMs}, never moving
   * the counter back, so neither SDK nor external pending transactions are replaced.
   * Nonces released by {@link rollbackNonce} are reused first.
   * @param address - Wallet address to get nonce for
   * @returns The reserved nonce
   */
  async nextNonce(address: string): Promise<number> {
    const state = this.nonceState(address)
    if (!state.sync || Date.now() - state.syncedAt >= this.nonceCacheTtlMs) {
      state.syncedAt = Date.now()
      const sync: Promise<void> = (state.sync = this.provider
        .getTransactionCount(address, 'pending')
        .then(
          (pending) => this.syncNonce(address, pending),
          (err) => {
            if (state.sync === sync) state.sync = undefined
            throw err
          },
        ))
    }
    await state.sync
    // synchronous from here on, so concurrent callers can't interleave
    if (state.released.size) {
      const n = Math.min(...state.released)
      state.released.delete(n)
      return n
    }
    return this.nonces[address]!++
  }

  /** Merges a pending tx count read from the network into the cache. */
  private syncNonce(address: string, pending: number): void {
    const { released, suspects } = this.nonceState(address)
    this.nonces[address] = Math.max(this.nonces[address] ?? 0, pending)
    for (const n of released) if (n < pending) released.delete(n) // filled outside the SDK
    for (const [n, since] of suspects) {
      if (n < pending) {
        suspects.delete(n) // the network has it
      } else if (n === pending && Date.now() - since >= this.nonceCacheTtlMs) {
        // still the network's next nonce: never broadcast, or dropped before being mined
        suspects.delete(n)
        this.rollbackNonce(address, n)
      }
    }
  }

  /**
   * Report that the transaction using a nonce from {@link nextNonce} failed, so the nonce can be
   * reused to fill the gap it would otherwise leave. Later nonces are never re-issued.
   * - `error` proves the tx never reached the network (or no `error`): `nonce` is released now.
   * - `error` is inconclusive (e.g. a timeout while broadcasting or waiting to be mined): `nonce`
   *   is released only once the network shows it as its next nonce after {@link nonceCacheTtlMs}.
   * - `nonce` was taken outside the SDK, or the tx was mined or replaced: the cache re-reads the
   *   pending count on next use.
   * @param address - Wallet address the nonce was reserved for
   * @param nonce - The nonce returned by {@link nextNonce}; defaults to the latest one
   * @param error - Why the transaction failed
   */
  rollbackNonce(address: string, nonce = (this.nonces[address] ?? 0) - 1, error?: unknown): void {
    const next = this.nonces[address]
    if (next == null || nonce < 0 || nonce >= next) return
    const state = this.nonceState(address)
    if (
      isError(error, 'NONCE_EXPIRED') ||
      isError(error, 'REPLACEMENT_UNDERPRICED') ||
      (error as { receipt?: unknown } | undefined)?.receipt
    ) {
      state.syncedAt = 0
      return
    }
    if (mayBeBroadcast(error)) {
      state.suspects.set(nonce, Date.now())
      return
    }
    if (nonce !== next - 1) {
      state.released.add(nonce)
      return
    }
    // latest reservation: step back, collapsing any released nonces now at the top
    let top = nonce
    while (state.released.delete(top - 1)) top--
    this.nonces[address] = top
  }

  /**
   * Creates a JSON-RPC provider from a URL.
   * @param url - WebSocket (wss://) or HTTP (https://) endpoint URL.
   * @returns The ready JSON-RPC provider plus an optional `detach` that removes
   * its mid-handshake abort listener once the provider is owned by a chain
   * (the chain's composite abort then owns teardown).
   */
  static async _getProvider(
    url: string,
    ctx?: { abort?: AbortSignal; fetch?: typeof fetch } & Parameters<
      typeof createRateLimitedFetch
    >[1],
  ): Promise<[JsonRpcApiProvider, (() => void) | undefined]> {
    const abort = ctx?.abort
    if (url.startsWith('ws')) {
      const provider = new WebSocketProvider(url, undefined, { staticNetwork: true })
      // Destroy the socket when the caller aborts — during the handshake AND
      // while a hanging request still has no owning chain (e.g. `getNetwork` in
      // fromProvider). The listener is removed only once the chain is installed
      // (the detach, in fromUrl's finally) or the handshake fails (below): a
      // dangling one on a long-lived signal would root the provider — and via
      // its _wrap* hooks the whole chain — forever.
      const onAbort = () => void provider.destroy()
      abort?.addEventListener('abort', onAbort, { once: true })
      const providerReady = new Promise<JsonRpcApiProvider>((resolve, reject) => {
        provider.websocket.onerror = reject
        provider
          ._waitUntilReady()
          .then(() => resolve(provider))
          .catch(reject)
      }).catch((err) => {
        // No chain will own this provider: drop the listener so a long-lived
        // caller signal does not root the failed provider.
        abort?.removeEventListener('abort', onAbort)
        throw err as Error
      })
      return [
        await providerReady,
        abort ? () => abort.removeEventListener('abort', onAbort) : undefined,
      ]
    } else if (url.startsWith('http')) {
      const fetchFn = ctx?.fetch ?? createRateLimitedFetch(fetchProfileForUrl(url), ctx)
      const req = new FetchRequest(url)
      req.getUrlFunc = async (r, signal) => {
        // Bound each logical request (all retry attempts of the rate-limited
        // fetch included). Without this, an endpoint that accepts the
        // connection but never responds hangs on undici's 300s headers timeout
        // per attempt — one black-holed public endpoint could wedge a whole
        // CLI invocation far past any caller's patience. ethers' cancel
        // signal (a FetchCancelSignal, not an AbortSignal) is bridged onto an
        // AbortController so it actually preempts the in-flight fetch.
        // 90s comfortably exceeds any legitimate slow call (a chunked
        // eth_getLogs under active pacing).
        const timeoutSignal = AbortSignal.timeout(90_000)
        // The cancel bridge and the 90s bound are followed through a LINK, not
        // composed into a fresh AbortSignal.any composite: a composite over a
        // kTimeout source is never listened to directly (undici attaches to the
        // downstream merge), so its following never activates and it pins in
        // Node's gcPersistentSignals for the process's lifetime — one composite
        // per RPC request. The `using` link detaches on return instead (see
        // linkAbortSignals).
        let linkSource: AbortSignal | undefined
        if (signal) {
          const cancel = new AbortController()
          try {
            signal.addListener(() => cancel.abort())
            linkSource = cancel.signal
          } catch {
            linkSource = AbortSignal.abort() // already cancelled by ethers
          }
        }
        using link = linkSource ? linkAbortSignals([linkSource, timeoutSignal]) : null
        const resp = await fetchFn(r.url, {
          method: r.method || 'POST',
          headers: Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k, String(v)])),
          body: r.body ?? undefined,
          signal: link?.signal ?? timeoutSignal,
        })
        const headers: Record<string, string> = {}
        resp.headers.forEach((v, k) => {
          headers[k] = v
        })
        const body = new Uint8Array(await resp.arrayBuffer())
        return { statusCode: resp.status, statusMessage: resp.statusText, headers, body }
      }
      req.retryFunc = () => Promise.resolve(false) // our wrapper owns retries
      const provider = new JsonRpcProvider(req, undefined, {
        staticNetwork: true,
        batchMaxCount: 20,
      })
      // Tear down an unresponsive provider while it has no owning chain yet
      // (e.g. `getNetwork` hanging during construction) when the caller aborts.
      // Detached once the chain is installed: from then on the chain's
      // composite `this.abort` — firing on `destroy()` AND the context abort —
      // owns teardown, and a listener left on a long-lived signal would root
      // the provider (and via its _wrap* hooks the whole chain) forever.
      const onAbort = () => void provider.destroy()
      abort?.addEventListener('abort', onAbort, { once: true })
      return [provider, abort ? () => abort.removeEventListener('abort', onAbort) : undefined]
    } else {
      throw new CCIPDataFormatUnsupportedError(url)
    }
  }

  /**
   * Creates an EVMChain instance from an existing provider.
   * @param provider - JSON-RPC provider instance.
   * @param ctx - context containing logger.
   * @returns A new EVMChain instance.
   */
  static async fromProvider(provider: JsonRpcApiProvider, ctx?: ChainContext): Promise<EVMChain> {
    try {
      return new this(provider, networkInfo(Number((await provider.getNetwork()).chainId)), ctx)
    } catch (err) {
      provider.destroy()
      throw err
    }
  }

  /**
   * Creates an EVMChain instance from an RPC URL.
   *
   * @param url - WebSocket (wss://) or HTTP (https://) endpoint URL.
   * @param ctx - Optional context containing logger and API client configuration.
   * @returns A new EVMChain instance connected to the specified network.
   * @throws {@link CCIPChainNotFoundError} if chain cannot be identified from chainId
   *
   * @example
   * ```typescript
   * // HTTP connection
   * const chain = await EVMChain.fromUrl('https://rpc.sepolia.org')
   *
   * // With custom logger
   * const chain = await EVMChain.fromUrl(url, { logger: customLogger })
   * ```
   */
  static async fromUrl(url: string, ctx?: ChainContext): Promise<EVMChain> {
    const [provider, detach] = await this._getProvider(url, ctx)
    try {
      return await this.fromProvider(provider, ctx)
    } finally {
      // Chain installed (or construction failed and the provider destroyed):
      // the chain's composite `this.abort` owns provider teardown from here.
      detach?.()
    }
  }

  /** {@inheritDoc Chain.getBlockInfo} */
  async getBlockInfo(block: number | bigint | EVMEndBlockTag): Promise<BlockInfo> {
    const res = await this.provider.getBlock(block)
    if (!res) throw new CCIPBlockNotFoundError(block, { context: { network: this.network.name } })
    return { number: res.number, timestamp: res.timestamp }
  }

  /** {@inheritDoc Chain.getTransaction} */
  async getTransaction(hash: string | TransactionReceipt): Promise<ChainTransaction> {
    const tx = typeof hash === 'string' ? await this.provider.getTransactionReceipt(hash) : hash
    if (!tx)
      throw new CCIPTransactionNotFoundError(hash as string, {
        context: { network: this.network.name },
      })
    const { timestamp } = await this.getBlockInfo(tx.blockNumber)
    const chainTx = {
      ...tx, // oxlint-disable-line typescript/no-misused-spread
      timestamp,
      logs: [] as ChainLog[],
    }
    // oxlint-disable-next-line typescript/no-misused-spread
    const logs: ChainLog[] = tx.logs.map((l) => ({ ...l, blockTimestamp: timestamp, tx: chainTx }))
    chainTx.logs = logs
    return chainTx
  }

  /** {@inheritDoc Chain.getLogs} */
  async *getLogs(
    filter: SetFieldType<LeanNumbers<LogFilter>, 'endBlock', EVMEndBlockTag | bigint | undefined>,
  ) {
    if (filter.watch) {
      filter = {
        ...filter,
        watch:
          filter.watch instanceof AbortSignal
            ? AbortSignal.any([filter.watch, this.abort])
            : this.abort,
      }
    }
    yield* getEvmLogs(filter, this)
  }

  /** {@inheritDoc Chain.getMessagesInBatch} */
  override getMessagesInBatch<
    R extends PickDeep<
      CCIPRequest,
      | 'lane'
      | `log.${'topics' | 'address' | 'blockNumber' | 'blockTimestamp'}`
      | 'message.sequenceNumber'
    >,
  >(
    request: R,
    range: Pick<CommitReport, 'minSeqNr' | 'maxSeqNr'>,
    opts?: Pick<LogFilter, 'page'>,
  ): Promise<R['message'][]> {
    let opts_: Parameters<EVMChain['getLogs']>[0] | undefined
    if (request.lane.version >= CCIPVersion.V1_6) {
      // specialized getLogs filter for v1.6 CCIPMessageSent events, to filter by dest
      opts_ = {
        ...opts,
        topics: [[request.log.topics[0]!], [toBeHex(request.lane.destChainSelector, 32)]],
      }
    }
    return super.getMessagesInBatch(request, range, opts_ as { page?: number })
  }

  /** {@inheritDoc Chain.typeAndVersion} */
  async typeAndVersion(address: string) {
    const contract = new Contract(
      address,
      VersionedContractABI,
      this.provider,
    ) as unknown as TypedContract<typeof VersionedContractABI>
    const res = parseTypeAndVersion(await contract.typeAndVersion())
    return res
  }

  /**
   * Decodes a CCIP message from a log event.
   * @param log - Log event with topics and data.
   * @returns Decoded CCIPMessage or undefined if not a valid CCIP message.
   * @throws {@link CCIPLogDataInvalidError} if log data is not valid bytes
   * @throws {@link CCIPMessageDecodeError} if message cannot be decoded
   * @throws {@link CCIPChainNotFoundError} if the message's chain selectors can't be resolved;
   *   add unbundled chains (e.g. a local devnet) to `SELECTORS`
   */
  static decodeMessage(log: {
    topics?: readonly string[]
    data: unknown
  }): CCIPMessage | undefined {
    if (!isBytesLike(log.data)) throw new CCIPLogDataInvalidError(log.data)
    let fragments
    if (log.topics?.[0]) {
      const f = requestsFragments[log.topics[0] as `0x${string}`]
      if (!f) return
      fragments = [f]
    } else {
      fragments = Object.values(requestsFragments)
    }
    let message
    for (const fragment of fragments) {
      try {
        // The fragment is authoritative; any valid Interface works as a passthrough because
        // ethers' decodeEventLog is fragment-driven. The v1.6 reference is incidental —
        // v2.0 CCIPMessageSent events decode through this same path (see requestsFragments).
        const result = interfaces.OnRamp_v1_6.decodeEventLog(fragment, log.data, log.topics)
        message = resultToObject(result) as Record<string, unknown>
        if (message.message) message = message.message as Record<string, unknown> | undefined
        else if (message.encodedMessage) {
          Object.assign(message, decodeMessageV1(message.encodedMessage as BytesLike))
        }
        if (message) break
      } catch (err) {
        // a selector we can't resolve is a real failure ONLY when this fragment definitely matched
        // (topic-selected, so `fragments` holds exactly it): surfacing it as-is avoids it resurfacing
        // downstream as a misleading MESSAGE_INVALID. On the topic-less path we try every fragment,
        // so a garbage decode yielding an unresolvable selector must fall through to the next one.
        if (err instanceof CCIPChainNotFoundError && fragments.length === 1) throw err
        message = undefined // discard a partial decode from a non-matching fragment
        // try next fragment
      }
    }
    if (!message) return
    return decodeMessage(message)
  }

  /**
   * Decodes commit reports from a log event.
   * @param log - Log event with topics and data.
   * @param lane - Lane info (required for CCIP v1.5 and earlier).
   * @returns Array of CommitReport or undefined if not a valid commit event.
   * @throws {@link CCIPLogDataInvalidError} if log data is not valid bytes
   * @throws {@link CCIPVersionRequiresLaneError} if CCIP v1.5 event but no lane provided
   */
  static decodeCommits(
    log: { topics?: readonly string[]; data: unknown },
    lane?: Omit<Lane, 'destChainSelector'>,
  ): CommitReport[] | undefined {
    if (!isBytesLike(log.data)) throw new CCIPLogDataInvalidError(log.data)
    let fragments
    if (log.topics?.[0]) {
      const fragment = commitsFragments[log.topics[0] as `0x${string}`]
      if (!fragment) return
      const isCcipV15 = fragment.name === 'ReportAccepted'
      // CCIP<=1.5 doesn't have lane info in event, so we need lane to be provided (e.g. from CommitStore's configs)
      if (isCcipV15 && !lane) throw new CCIPVersionRequiresLaneError('v1.5')
      fragments = [fragment]
    } else fragments = Object.values(commitsFragments)
    for (const fragment of fragments) {
      let result
      try {
        result = interfaces.OffRamp_v1_6.decodeEventLog(fragment, log.data, log.topics)
      } catch {
        continue
      }
      if (result.length === 1) result = result[0] as Result
      const isCcipV15 = fragment.name === 'ReportAccepted'
      if (isCcipV15) {
        return [
          {
            merkleRoot: result.merkleRoot as `0x${string}`,
            minSeqNr: (result.interval as Result).min as bigint,
            maxSeqNr: (result.interval as Result).max as bigint,
            sourceChainSelector: lane!.sourceChainSelector,
            onRampAddress: lane!.onRamp,
          },
        ]
      } else {
        const reports: CommitReport[] = []
        for (const c of [...(result[0] as Result[]), ...(result[1] as Result[])]) {
          // if ccip>=v1.6 and lane is provided, use it to filter reports; otherwise, include all
          if (lane && c.sourceChainSelector !== lane.sourceChainSelector) continue
          const onRampAddress = decodeOnRampAddress(
            c.onRampAddress as string,
            networkInfo(c.sourceChainSelector as bigint).family,
          )
          if (lane && onRampAddress !== lane.onRamp) continue
          reports.push({ ...c.toObject(), onRampAddress } as CommitReport)
        }
        if (reports.length) return reports
      }
    }
  }

  /**
   * Decodes an execution receipt from a log event.
   * @param log - Log event with topics and data.
   * @returns ExecutionReceipt or undefined if not a valid execution event.
   * @throws {@link CCIPLogDataInvalidError} if log data is not valid bytes
   */
  static decodeReceipt(log: {
    topics?: readonly string[]
    data: unknown
  }): ExecutionReceipt | undefined {
    if (!isBytesLike(log.data)) throw new CCIPLogDataInvalidError(log.data)
    let fragments
    if (log.topics?.[0]) {
      const f = receiptsFragments[log.topics[0] as `0x${string}`]
      if (!f) return
      fragments = [f]
    } else fragments = Object.values(receiptsFragments)
    for (const fragment of fragments) {
      try {
        const result = resultToObject(
          interfaces.OffRamp_v1_6.decodeEventLog(fragment, log.data, log.topics),
        ) as unknown as {
          [k: string]: unknown
          state: bigint
          messageNumber?: bigint
          sequenceNumber: bigint
        }
        result.sequenceNumber = result.messageNumber ?? result.sequenceNumber
        return {
          ...result,
          state: Number(result.state) as ExecutionState,
        } as ExecutionReceipt
      } catch {
        // continue
      }
    }
  }

  /**
   * Decodes extra arguments from a CCIP message.
   * @param extraArgs - Encoded extra arguments bytes.
   * @returns Decoded extra arguments with tag, or undefined if unknown format.
   */
  static decodeExtraArgs(extraArgs: BytesLike) {
    return decodeExtraArgs_(extraArgs)
  }

  /**
   * Encodes extra arguments for a CCIP message.
   * @param args - Extra arguments to encode.
   * @returns Encoded extra arguments as hex string.
   */
  static encodeExtraArgs(args: ExtraArgs | undefined): string {
    return encodeExtraArgs_(args)
  }

  /**
   * Converts bytes to a checksummed EVM address.
   * @param bytes - Bytes to convert (must be 20 bytes or 32 bytes with leading zeros).
   * @returns Checksummed EVM address.
   * @throws {@link CCIPAddressInvalidEvmError} if bytes cannot be converted to a valid EVM address
   */
  static getAddress(bytes: BytesLike): string {
    if (isHexString(bytes, 20)) return getAddress(bytes)
    let bytes_ = getAddressBytes(bytes)
    if (bytes_.length < 20) throw new CCIPAddressInvalidError(bytes, this.family)
    else if (bytes_.length > 20) {
      if (bytes_.slice(0, bytes_.length - 20).every((b) => b === 0)) {
        bytes_ = bytes_.slice(-20)
      } else {
        throw new CCIPAddressInvalidError(hexlify(bytes_), this.family)
      }
    }
    return getAddress(hexlify(bytes_))
  }

  /**
   * Validates a transaction hash format for EVM
   */
  static isTxHash(v: unknown): v is `0x${string}` {
    return typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v)
  }

  /**
   * Gets lane configuration from an OnRamp contract.
   * @param onRamp - OnRamp contract address.
   * @returns Lane configuration.
   * @throws {@link CCIPContractTypeInvalidError} if contract doesn't have destChainSelector
   */
  async getLaneForOnRamp(onRamp: string): Promise<Lane> {
    const [, version] = await this.typeAndVersion(onRamp)
    const onRampABI = version === CCIPVersion.V1_2 ? EVM2EVMOnRamp_1_2_ABI : EVM2EVMOnRamp_1_5_ABI
    const contract = new Contract(onRamp, onRampABI, this.provider) as unknown as TypedContract<
      typeof onRampABI
    >
    // TODO: memo this call
    const staticConfig = await contract.getStaticConfig()
    if (!staticConfig.destChainSelector)
      throw new CCIPContractTypeInvalidError(onRamp, 'missing destChainSelector', ['OnRamp'])
    return {
      sourceChainSelector: this.network.chainSelector,
      destChainSelector: staticConfig.destChainSelector,
      version: version as CCIPVersion,
      onRamp,
    }
  }

  /**
   * Fetch FeeQuoter dest state for a given contract and remote chainSelector
   */
  async _getFeeQuoterDest(feeQuoter: string, destChainSelector: bigint) {
    const [type, version, typeAndVersion] = await this.typeAndVersion(feeQuoter)
    if (type !== 'FeeQuoter' && type !== 'PriceRegistry')
      throw new CCIPContractTypeInvalidError(feeQuoter, type, ['FeeQuoter', 'PriceRegistry'], {
        context: { type, version, typeAndVersion },
      })
    let contract
    if (type === 'PriceRegistry') {
      contract = new Contract(
        feeQuoter,
        interfaces.PriceRegistry_v1_2,
        this.provider,
      ) as unknown as TypedContract<typeof PriceRegistry_1_2>
      const [destChainGasPrice, stalenessThreshold] = await Promise.all([
        contract.getDestinationChainGasPrice(destChainSelector),
        contract.getStalenessThreshold(),
      ])
      return resultToObject({
        destChainGasPrice,
        stalenessThreshold,
        typeAndVersion,
      })
    }
    if (version < CCIPVersion.V2_0) {
      contract = new Contract(
        feeQuoter,
        interfaces.FeeQuoter_v1_6,
        this.provider,
      ) as unknown as TypedContract<typeof FeeQuoter_1_6_ABI>
    } else {
      contract = new Contract(
        feeQuoter,
        interfaces.FeeQuoter_v2_0,
        this.provider,
      ) as unknown as TypedContract<typeof FeeQuoter_2_0_ABI>
    }
    return {
      ...(await resultToObject(contract.getStaticConfig())),
      ...(await resultToObject(contract.getDestChainConfig(destChainSelector))),
      typeAndVersion,
    }
  }

  /** {@inheritDoc Chain.getOnRampConfig} */
  async getOnRampConfig(onRamp: string, destChainSelector?: bigint) {
    const [, version, typeAndVersion] = await this.typeAndVersion(onRamp)
    let onRampABI
    switch (version) {
      case CCIPVersion.V1_2:
        onRampABI = EVM2EVMOnRamp_1_2_ABI
      // falls through
      case CCIPVersion.V1_5: {
        onRampABI ??= EVM2EVMOnRamp_1_5_ABI
        const contract = new Contract(onRamp, onRampABI, this.provider) as unknown as TypedContract<
          typeof onRampABI
        >
        const [staticConfig, dynamicConfig] = await Promise.all([
          resultToObject(contract.getStaticConfig()),
          resultToObject(contract.getDynamicConfig()),
        ])
        if (destChainSelector && staticConfig.destChainSelector !== destChainSelector) {
          throw new CCIPSourceChainUnsupportedError(destChainSelector, {
            context: {
              network: this.network.name,
              onRamp,
              actualDestChainSelector: staticConfig.destChainSelector,
            },
          })
        }
        return {
          feeQuoter: dynamicConfig.priceRegistry,
          ...staticConfig,
          ...dynamicConfig,
          priceRegistryConfig: await this._getFeeQuoterDest(
            dynamicConfig.priceRegistry,
            staticConfig.destChainSelector,
          ),
          typeAndVersion,
        }
      }
      case CCIPVersion.V1_6: {
        const contract = new Contract(
          onRamp,
          interfaces.OnRamp_v1_6,
          this.provider,
        ) as unknown as TypedContract<typeof OnRamp_1_6_ABI>
        const [staticConfig, dynamicConfig, destChainConfigRaw] = await Promise.all([
          resultToObject(contract.getStaticConfig()),
          resultToObject(contract.getDynamicConfig()),
          contract.getDestChainConfig(destChainSelector!),
        ])
        const [_, allowlistEnabled, router] = destChainConfigRaw
        const destChainConfig = { allowlistEnabled, router }
        return {
          ...staticConfig,
          ...dynamicConfig,
          destChainSelector: destChainSelector!,
          ...resultToObject(destChainConfig),
          feeQuoterConfig: await this._getFeeQuoterDest(
            dynamicConfig.feeQuoter,
            destChainSelector!,
          ),
          typeAndVersion,
        }
      }
      case CCIPVersion.V2_0: {
        const contract = new Contract(
          onRamp,
          interfaces.OnRamp_v2_0,
          this.provider,
        ) as unknown as TypedContract<typeof OnRamp_2_0_ABI>
        const [staticConfig, dynamicConfig, destChainConfig] = await Promise.all([
          resultToObject(contract.getStaticConfig()),
          resultToObject(contract.getDynamicConfig()),
          resultToObject(contract.getDestChainConfig(destChainSelector!)),
        ])
        return {
          ...staticConfig,
          ...dynamicConfig,
          destChainSelector: destChainSelector!,
          ...destChainConfig,
          feeQuoterConfig: await this._getFeeQuoterDest(
            dynamicConfig.feeQuoter,
            destChainSelector!,
          ),
          typeAndVersion,
        }
      }
      default:
        throw new CCIPVersionUnsupportedError(version)
    }
  }

  /** {@inheritDoc Chain.getLaneFinality} */
  protected override async getLaneFinality(
    onRamp: string,
    destChainSelector: bigint,
  ): Promise<Partial<FinalityAllowed> | undefined> {
    const onRampContract = new Contract(
      onRamp,
      interfaces.OnRamp_v2_0,
      this.provider,
    ) as unknown as TypedContract<typeof OnRamp_2_0_ABI>
    const laneConfig = resultToObject(
      await onRampContract.getDestChainConfig(destChainSelector),
    ) as {
      laneMandatedCCVs?: readonly string[]
      defaultCCVs?: readonly string[]
      defaultExecutor?: string
    }

    const { defaultExecutor } = laneConfig
    // The default executor participates unless absent or the no-execution sentinel stored
    // on-chain (NO_EXECUTION_TAG left-aligned in a 20-byte address).
    const executor =
      defaultExecutor && defaultExecutor !== ZeroAddress && defaultExecutor !== NO_EXECUTION_ADDRESS
        ? defaultExecutor
        : undefined

    let combined: Partial<FinalityAllowed> | undefined
    for (const address of new Set([
      ...(laneConfig.laneMandatedCCVs ?? []),
      ...(laneConfig.defaultCCVs ?? []),
      ...(executor ? [executor] : []),
    ])) {
      const finality = await this.getContractFinality(address, destChainSelector)
      if (finality) combined = intersectFinalityAllowed(combined, finality)
    }
    return combined
  }

  /**
   * Allowed finality of one lane contract. A VersionedVerifierResolver is resolved to its outbound
   * implementation first; any implementation exposing `getAllowedFinalityConfig` participates.
   * Participants without code (e.g. sentinel or EOA addresses) contribute no constraint.
   */
  private async getContractFinality(
    address: string,
    destChainSelector: bigint,
  ): Promise<FinalityAllowed | undefined> {
    let target = address
    let type: string
    try {
      ;[type] = await this.typeAndVersion(target)
    } catch (err) {
      if (isError(err, 'CALL_EXCEPTION') || isError(err, 'BAD_DATA')) return undefined
      throw err
    }
    if (type === 'VersionedVerifierResolver') {
      const resolver = new Contract(
        target,
        interfaces.VersionedVerifierResolver_v2_0,
        this.provider,
      ) as unknown as TypedContract<typeof VersionedVerifierResolver_2_0_ABI>
      target = (await resolver.getOutboundImplementation(destChainSelector, '0x')) as string
    }
    const contract = new Contract(
      target,
      interfaces.CommitteeVerifier_v2_0,
      this.provider,
    ) as unknown as TypedContract<typeof CommitteeVerifier_2_0_ABI>
    try {
      return decodeFinalityAllowed(await contract.getAllowedFinalityConfig())
    } catch (err) {
      if (isError(err, 'CALL_EXCEPTION') || isError(err, 'BAD_DATA')) return undefined
      throw err
    }
  }

  /** {@inheritDoc Chain.getNativeTokenForRouter} */
  async getNativeTokenForRouter(router: string): Promise<string> {
    const contract = new Contract(
      router,
      interfaces.Router,
      this.provider,
    ) as unknown as TypedContract<typeof Router_ABI>
    return contract.getWrappedNative() as Promise<string>
  }

  /** {@inheritDoc Chain.getOffRampsForRouter} */
  async getOffRampsForRouter(router: string, sourceChainSelector: bigint): Promise<string[]> {
    const contract = new Contract(
      router,
      interfaces.Router,
      this.provider,
    ) as unknown as TypedContract<typeof Router_ABI>
    const offRamps = await contract.getOffRamps()
    return offRamps
      .filter((offRamp) => offRamp.sourceChainSelector === sourceChainSelector)
      .map(({ offRamp }) => offRamp) as string[]
  }

  /** {@inheritDoc Chain.getOnRampForRouter} */
  async getOnRampForRouter(router: string, destChainSelector: bigint): Promise<string> {
    const contract = new Contract(
      router,
      interfaces.Router,
      this.provider,
    ) as unknown as TypedContract<typeof Router_ABI>
    return contract.getOnRamp(destChainSelector) as Promise<string>
  }

  /** {@inheritDoc Chain.getOffRampConfig} */
  async getOffRampConfig(offRamp: string, sourceChainSelector?: bigint) {
    const [, version, typeAndVersion] = await this.typeAndVersion(offRamp)
    const sourceFamily = sourceChainSelector
      ? networkInfo(sourceChainSelector).family
      : ChainFamily.EVM

    const getRmn = async (rmnProxy: string): Promise<{ rmn?: string }> => {
      if (!rmnProxy || rmnProxy === ZeroAddress) return {}
      const proxyContract = new Contract(
        rmnProxy,
        interfaces.RMNProxy,
        this.provider,
      ) as unknown as TypedContract<typeof RMNProxy_ABI>
      const rmn = await proxyContract.getARM()
      if (rmn === ZeroAddress) return {}
      return { rmn: rmn as CleanAddressable<typeof rmn> }
    }

    let offRampABI, commitStoreABI
    switch (version) {
      case CCIPVersion.V1_2:
        offRampABI = EVM2EVMOffRamp_1_2_ABI
        commitStoreABI = CommitStore_1_2_ABI
      // falls through
      case CCIPVersion.V1_5: {
        offRampABI ??= EVM2EVMOffRamp_1_5_ABI
        commitStoreABI ??= CommitStore_1_5_ABI
        const contract = new Contract(
          offRamp,
          offRampABI,
          this.provider,
        ) as unknown as TypedContract<typeof offRampABI>
        const [staticConfig, dynamicConfig] = await Promise.all([
          resultToObject(contract.getStaticConfig()),
          resultToObject(contract.getDynamicConfig()),
        ])
        const csContract = new Contract(
          staticConfig.commitStore,
          commitStoreABI,
          this.provider,
        ) as unknown as TypedContract<typeof commitStoreABI>
        const [csStaticConfig, csDynamicConfig] = await Promise.all([
          resultToObject(csContract.getStaticConfig()),
          resultToObject(csContract.getDynamicConfig()),
        ])
        if (sourceChainSelector && staticConfig.sourceChainSelector !== sourceChainSelector) {
          throw new CCIPSourceChainUnsupportedError(sourceChainSelector, {
            context: {
              network: this.network.name,
              offRamp,
              actualSourceChainSelector: staticConfig.sourceChainSelector,
            },
          })
        }
        return {
          ...csStaticConfig,
          ...csDynamicConfig,
          ...staticConfig,
          ...dynamicConfig,
          ...(await getRmn(
            'armProxy' in staticConfig ? staticConfig.armProxy : staticConfig.rmnProxy,
          )),
          onRamps: [staticConfig.onRamp],
          typeAndVersion,
        }
      }
      case CCIPVersion.V1_6: {
        offRampABI = OffRamp_1_6_ABI
        const contract = new Contract(
          offRamp,
          offRampABI,
          this.provider,
        ) as unknown as TypedContract<typeof OffRamp_1_6_ABI>
        const [staticConfig, dynamicConfig, { onRamp, ...sourceChainConfig }] = await Promise.all([
          resultToObject(contract.getStaticConfig()),
          resultToObject(contract.getDynamicConfig()),
          resultToObject(contract.getSourceChainConfig(sourceChainSelector!)),
        ])
        const onRamps = []
        try {
          onRamps.push(decodeOnRampAddress(onRamp, sourceFamily))
        } catch {
          // ignore
        }
        return {
          ...staticConfig,
          ...dynamicConfig,
          ...(await getRmn(staticConfig.rmnRemote)),
          sourceChainSelector: sourceChainSelector!,
          ...sourceChainConfig,
          onRamps,
          typeAndVersion,
        }
      }
      case CCIPVersion.V2_0: {
        offRampABI = OffRamp_2_0_ABI
        const contract = new Contract(
          offRamp,
          offRampABI,
          this.provider,
        ) as unknown as TypedContract<typeof OffRamp_2_0_ABI>
        const [staticConfig, sourceChainConfig] = await Promise.all([
          resultToObject(contract.getStaticConfig()),
          resultToObject(contract.getSourceChainConfig(sourceChainSelector!)),
        ])
        const onRamps = []
        for (const onRamp of sourceChainConfig.onRamps) {
          try {
            onRamps.push(decodeOnRampAddress(onRamp, sourceFamily, CCIPVersion.V2_0))
          } catch {
            // ignore
          }
        }
        return {
          ...staticConfig,
          ...(await getRmn(staticConfig.rmnRemote)),
          sourceChainSelector: sourceChainSelector!,
          ...sourceChainConfig,
          onRamps,
          typeAndVersion,
        }
      }
      default:
        throw new CCIPVersionUnsupportedError(version)
    }
  }

  /**
   * {@inheritDoc Chain.getTokenInfo}
   *
   * @remarks
   * The token's constants (symbol, decimals, name and ERC-8056 support) are cached; an ERC-8056
   * token's UI multiplier is read on every call. A scheduled change is best-effort: `next` is
   * omitted when the token does not declare the pending-multiplier extension, when its views
   * revert, or when the scheduled value is out of range.
   * @throws {@link CCIPTokenDecimalsUnavailableError} if the token does not implement `decimals()`
   * @throws {@link CCIPUIMultiplierInvalidError} if the current ERC-8056 multiplier is zero or
   *   above 1e24
   */
  async getTokenInfo(token: string): Promise<TokenInfo & { name: string }> {
    const { isScaledUI, hasPendingUIMultiplier, ...info } = await this.getTokenMetadata(token)
    if (!isScaledUI) return info
    const contract = new Contract(
      token,
      ScaledUIAmountABI,
      this.provider,
    ) as unknown as TypedContract<typeof ScaledUIAmountABI>
    const [current, next] = await Promise.all([
      contract.uiMultiplier(),
      hasPendingUIMultiplier
        ? Promise.all([contract.newUIMultiplier(), contract.effectiveAt()]).then(
            ([uiMultiplier, effectiveAt]) =>
              isValidUIMultiplier(uiMultiplier)
                ? { uiMultiplier, effectiveAt: Number(effectiveAt) }
                : undefined,
            // a reverting or unusable schedule must not hide the current multiplier
            (err: unknown) => {
              if (isError(err, 'CALL_EXCEPTION') || isError(err, 'BAD_DATA')) return undefined
              throw err
            },
          )
        : undefined,
    ])
    if (!isValidUIMultiplier(current))
      throw new CCIPUIMultiplierInvalidError(token, current, {
        context: { network: this.network.name },
      })
    // `uiMultiplier()` already resolves the scheduled value once it is due, so a different
    // `newUIMultiplier()` is a change that has not taken effect yet — no clock comparison needed
    return {
      ...info,
      uiMultiplier: {
        uiMultiplier: current,
        ...(next && next.uiMultiplier !== current && { next }),
      },
    }
  }

  /**
   * The token's constants, cached: symbol, decimals, name, and its ERC-8056 interfaces.
   * @param token - Token address.
   * @returns The token's symbol, decimals, name (empty when absent), `isScaledUI` (ERC-8056), and
   *   `hasPendingUIMultiplier` (its pending-multiplier extension).
   * @throws {@link CCIPTokenDecimalsUnavailableError} if the token does not implement `decimals()`
   */
  protected async getTokenMetadata(token: string): Promise<{
    symbol: string
    decimals: number
    name: string
    isScaledUI: boolean
    hasPendingUIMultiplier: boolean
  }> {
    const contract = new Contract(
      token,
      interfaces.Token,
      this.provider,
    ) as unknown as TypedContract<typeof Token_ABI>
    const scaled = new Contract(
      token,
      ScaledUIAmountABI,
      this.provider,
    ) as unknown as TypedContract<typeof ScaledUIAmountABI>
    // ERC-165 detection; a token without supportsInterface (CALL_EXCEPTION) or with an unusable
    // answer (BAD_DATA) does not support the interface, while transport errors propagate
    const supports = (interfaceId: string) =>
      scaled.supportsInterface(interfaceId).catch((err: unknown) => {
        if (isError(err, 'CALL_EXCEPTION') || isError(err, 'BAD_DATA')) return false
        throw err
      })
    // one Promise.all, so that a rejection after the first one is never left unhandled
    const [symbol, decimals, name, isScaledUI] = await Promise.all([
      contract.symbol(),
      // `decimals()` is OPTIONAL in ERC-20: a CALL_EXCEPTION revert means the token doesn't
      // implement it, and a BAD_DATA result means it answered something unusable as the
      // expected return — both are recognized unavailable cases and surface as the typed
      // error. Anything else (TIMEOUT, NETWORK_ERROR, ... transport) propagates as-is, so
      // retry/transient handling still sees it.
      contract.decimals().catch((err: unknown) => {
        if (!isError(err, 'CALL_EXCEPTION') && !isError(err, 'BAD_DATA')) throw err
        throw new CCIPTokenDecimalsUnavailableError(token, {
          cause: err,
          context: { network: this.network.name },
        })
      }),
      // `name()` stays best-effort for the same optional-view reason
      contract.name().catch(() => ''),
      supports(SCALED_UI_AMOUNT_INTERFACE_ID),
    ])
    // probed only for ERC-8056 tokens, and cached: getTokenInfo skips the schedule views of a
    // token that does not declare them
    const hasPendingUIMultiplier =
      isScaledUI && (await supports(SCALED_UI_AMOUNT_PENDING_INTERFACE_ID))
    return { symbol, decimals: Number(decimals), name, isScaledUI, hasPendingUIMultiplier }
  }

  /** {@inheritDoc Chain.getBalance} */
  async getBalance(opts: GetBalanceOpts): Promise<bigint> {
    const { holder, token } = opts

    if (!token) {
      return this.provider.getBalance(holder)
    }

    const contract = new Contract(
      token,
      interfaces.Token,
      this.provider,
    ) as unknown as TypedContract<typeof Token_ABI>
    return contract.balanceOf(holder)
  }

  /**
   * Gets the leaf hasher for computing Merkle proofs on the destination chain.
   * @param lane - Lane configuration.
   * @param ctx - Context object containing logger.
   * @returns Leaf hasher function.
   * @throws {@link CCIPSourceChainUnsupportedError} if source chain is not EVM for v1.2/v1.5
   * @throws {@link CCIPHasherVersionUnsupportedError} if lane version is not supported
   */
  static getDestLeafHasher(
    { sourceChainSelector, destChainSelector, onRamp, version }: Lane,
    ctx?: WithLogger,
  ): LeafHasher {
    switch (version) {
      case CCIPVersion.V1_2:
      case CCIPVersion.V1_5:
        if (networkInfo(sourceChainSelector).family !== ChainFamily.EVM)
          throw new CCIPSourceChainUnsupportedError(sourceChainSelector)
        return getV12LeafHasher(sourceChainSelector, destChainSelector, onRamp)
      case CCIPVersion.V1_6:
        return getV16LeafHasher(sourceChainSelector, destChainSelector, onRamp, ctx)
      default:
        throw new CCIPHasherVersionUnsupportedError('EVM', version)
    }
  }

  /**
   * Gets any available OnRamp for the given router.
   * @param address - Router or OnRamp contract address.
   * @returns OnRamp contract address.
   * @throws {@link CCIPLaneNotFoundError} if no `destChainSelector` is given and the router
   *   has no OnRamp to any chain it lists an OffRamp from
   */
  async _getSomeOnRampFor(address: string, destChainSelector?: bigint): Promise<string> {
    const [type, , typeAndVersion] = await this.typeAndVersion(address)
    if (type.includes('OnRamp')) return address
    else if (type !== 'Router') throw new CCIPContractNotRouterError(address, typeAndVersion)
    // when given a router, we take any onRamp we can find, as usually they all use same registry
    if (destChainSelector) return this.getOnRampForRouter(address, destChainSelector)
    // usually, we're handed a destChainSelector hint;
    // but if not, assume this router is connected to one of the ethereum networks (or to Avalanche, if Ethereum)
    const someOtherNetwork =
      this.network.networkType === NetworkType.Testnet
        ? this.network.name === 'ethereum-testnet-sepolia'
          ? 'avalanche-testnet-fuji'
          : 'ethereum-testnet-sepolia'
        : this.network.name === 'ethereum-mainnet'
          ? 'avalanche-mainnet'
          : 'ethereum-mainnet'
    const guess = networkInfo(someOtherNetwork).chainSelector
    const onRamp = await this.getOnRampForRouter(address, guess)
    if (onRamp && onRamp !== ZeroAddress) return onRamp
    // a router without that lane (e.g. a new chain's first lanes): lanes are bidirectional, so the
    // source chains it lists OffRamps from are the chains it most likely has OnRamps to
    const router = new Contract(
      address,
      interfaces.Router,
      this.provider,
    ) as unknown as TypedContract<typeof Router_ABI>
    const selectors = new Set((await router.getOffRamps()).map((o) => o.sourceChainSelector))
    selectors.delete(guess)
    for (const selector of selectors) {
      const laneOnRamp = await this.getOnRampForRouter(address, selector)
      if (laneOnRamp && laneOnRamp !== ZeroAddress) return laneOnRamp
    }
    throw new CCIPLaneNotFoundError(this.network.chainSelector, guess, {
      context: { router: address },
    })
  }

  /**
   * {@inheritDoc Chain.getTokenAdminRegistryFor}
   * @throws {@link CCIPContractNotRouterError} if address is not a Router, OnRamp, or OffRamp
   */
  async getTokenAdminRegistryFor(address: string, destChainSelector?: bigint): Promise<string> {
    const [type, version] = await this.typeAndVersion(address)
    if (type === 'TokenAdminRegistry') {
      return address
    } else if (isMultiTokenPoolType(type)) {
      // a multi-token pool needs a token for its config, but not for its registry: its
      // PoolConfigManager names the registry, with no lane to guess. Best-effort, since
      // getStaticConfig is not part of IPoolConfigManager; else the pool's router resolves it.
      const pool = new Contract(
        address,
        interfaces.MultiTokenPool_v2_1,
        this.provider,
      ) as unknown as TypedContract<typeof MultiTokenPool_2_1_ABI>
      const pcm = new Contract(
        (await pool.getPoolConfigManager()) as string,
        interfaces.PoolConfigManager_v2_1,
        this.provider,
      ) as unknown as TypedContract<typeof PoolConfigManager_2_1_ABI>
      const registry = await pcm.getStaticConfig().then(
        ([tokenAdminRegistry]) => tokenAdminRegistry as string,
        (err) => {
          if (isError(err, 'CALL_EXCEPTION')) return undefined
          throw CCIPError.from(err)
        },
      )
      if (registry && registry !== ZeroAddress) return registry
      address = (await pool.getRouter()) as string
      return this.getTokenAdminRegistryFor(address, destChainSelector)
    } else if (type.includes('TokenPool') || type === 'CrossChainPoolToken') {
      address = (await this.getTokenPoolConfig(address)).router
      return this.getTokenAdminRegistryFor(address, destChainSelector)
    } else if (type === 'Router') {
      address = await this._getSomeOnRampFor(address, destChainSelector)
      return this.getTokenAdminRegistryFor(address, destChainSelector)
    } else if (!type.includes('Ramp')) {
      const [, , typeAndVersion] = await this.typeAndVersion(address)
      throw new CCIPContractNotRouterError(address, typeAndVersion)
    }
    const isOnRamp = type.includes('OnRamp')
    const contract = new Contract(
      address,
      version < CCIPVersion.V1_6
        ? isOnRamp
          ? interfaces.EVM2EVMOnRamp_v1_5
          : interfaces.EVM2EVMOffRamp_v1_5
        : version < CCIPVersion.V2_0
          ? isOnRamp
            ? interfaces.OnRamp_v1_6
            : interfaces.OffRamp_v1_6
          : isOnRamp
            ? interfaces.OnRamp_v2_0
            : interfaces.OffRamp_v2_0,
      this.provider,
    ) as unknown as TypedContract<
      | typeof EVM2EVMOnRamp_1_5_ABI
      | typeof EVM2EVMOffRamp_1_5_ABI
      | typeof OnRamp_1_6_ABI
      | typeof OffRamp_1_6_ABI
      | typeof OnRamp_2_0_ABI
      | typeof OffRamp_2_0_ABI
    >
    return (await resultToObject(contract.getStaticConfig())).tokenAdminRegistry
  }

  /**
   * Gets the FeeQuoter contract address for a given Router or Ramp.
   * @internal
   * @param address - Router or Ramp contract address.
   * @returns FeeQuoter contract address.
   * @throws {@link CCIPContractNotRouterError} if address is not a Router, OnRamp, or OffRamp
   * @throws {@link CCIPVersionFeatureUnavailableError} if contract version is below v1.6
   */
  async getFeeQuoterFor(address: string): Promise<string> {
    const [type, version, typeAndVersion] = await this.typeAndVersion(address)
    if (type === 'FeeQuoter' || type === 'PriceRegistry') {
      return address
    } else if (type === 'Router') {
      address = await this._getSomeOnRampFor(address)
      return this.getFeeQuoterFor(address) // use cache
    } else if (!type.includes('Ramp')) {
      throw new CCIPContractNotRouterError(address, typeAndVersion)
    }
    const isOnRamp = type.includes('OnRamp')

    if (version < CCIPVersion.V1_6) {
      const rampAbi =
        version < CCIPVersion.V1_5
          ? isOnRamp
            ? EVM2EVMOnRamp_1_2_ABI
            : EVM2EVMOffRamp_1_2_ABI
          : isOnRamp
            ? EVM2EVMOnRamp_1_5_ABI
            : EVM2EVMOffRamp_1_5_ABI
      const contract = new Contract(address, rampAbi, this.provider) as unknown as TypedContract<
        typeof rampAbi
      >
      const { priceRegistry } = await resultToObject(contract.getDynamicConfig())
      return priceRegistry
    }

    const rampAbi =
      version < CCIPVersion.V2_0
        ? isOnRamp
          ? OnRamp_1_6_ABI
          : OffRamp_1_6_ABI
        : isOnRamp
          ? OnRamp_2_0_ABI
          : OffRamp_2_0_ABI
    const contract = new Contract(address, rampAbi, this.provider) as unknown as TypedContract<
      typeof rampAbi
    >
    return (await resultToObject(contract.getDynamicConfig())).feeQuoter
  }

  /** {@inheritDoc Chain.getFee} */
  async getFee(opts: Parameters<Chain['getFee']>[0]): Promise<bigint> {
    await this.checkSendMessage(opts)
    const { router, destChainSelector, message } = opts
    const populatedMessage = buildMessageForDest(message, networkInfo(destChainSelector).family)
    const contract = new Contract(
      router,
      interfaces.Router,
      this.provider,
    ) as unknown as TypedContract<typeof Router_ABI>
    return contract
      .getFee(destChainSelector, {
        receiver: encodeAddressToEvm(populatedMessage.receiver),
        data: hexlify(populatedMessage.data ?? '0x'),
        tokenAmounts: populatedMessage.tokenAmounts ?? [],
        feeToken: populatedMessage.feeToken || ZeroAddress,
        extraArgs: hexlify(
          (this.constructor as typeof EVMChain).encodeExtraArgs(populatedMessage.extraArgs),
        ),
      })
      .catch((err: unknown) => {
        // a multi-token pool has no FeeQuoter fallback: its getFee reverts when the lane lacks
        // fee records. The preflight above reports this first; this covers a change in between.
        const revert = getErrorData(err)
        const parsed = revert ? parseWithFragment(revert) : undefined
        if (parsed?.[0].name === 'LaneFeeNotFound' && parsed[2]) {
          throw new CCIPLaneConfigIncompleteError(
            ['fee', 'destOverhead'],
            {
              token: getAddress(parsed[2][0] as string),
              sourceChainSelector: this.network.chainSelector,
              destChainSelector,
            },
            { cause: err instanceof Error ? err : undefined, context: { revert } },
          )
        }
        throw err
      })
  }

  /**
   * Detect whether a token pool is a USDC/CCTP pool via typeAndVersion, then resolve
   * the CCTPVerifier address and fetch source/dest CCTP domain IDs.
   *
   * @param tokenPool - The token pool address to check.
   * @param destChainSelector - Destination chain selector for getDomain().
   * @param ccvs - Cross-chain verifier addresses from extraArgs (fallback for verifier discovery).
   * @returns Source and dest CCTP domain IDs, or undefined if not a USDC pool.
   */
  private async detectUsdcDomains(
    tokenPool: string,
    destChainSelector: bigint,
    ccvs: string[] = [],
  ): Promise<{ sourceDomain: number; destDomain: number } | undefined> {
    // 1. Check if pool is USDCTokenPoolProxy
    let poolType: string
    try {
      ;[poolType] = await this.typeAndVersion(tokenPool)
    } catch {
      return undefined
    }
    if (poolType !== 'USDCTokenPoolProxy') return undefined

    // 2. Find CCTPVerifier address
    let verifierAddress: string | undefined

    // 2a. Try pool's getStaticConfig (returns resolver/verifier address)
    try {
      const proxy = new Contract(
        tokenPool,
        interfaces.USDCTokenPoolProxy_v2_0,
        this.provider,
      ) as unknown as TypedContract<typeof USDCTokenPoolProxy_2_0_ABI>
      const [, , cctpVerifier] = await proxy.getStaticConfig()
      const candidate = cctpVerifier as string
      if (candidate && candidate !== ZeroAddress) {
        verifierAddress = await this.resolveVerifier(candidate, destChainSelector)
      }
    } catch {
      /* proxy may not be initialized */
    }

    // 2b. Fall back to scanning ccvs from extraArgs
    if (!verifierAddress) {
      for (const ccv of ccvs) {
        if (!ccv) continue
        try {
          const resolved = await this.resolveVerifier(ccv, destChainSelector)
          if (resolved) {
            verifierAddress = resolved
            break
          }
        } catch {
          /* not a valid contract */
        }
      }
    }

    if (!verifierAddress) return undefined

    // 3. Fetch source and dest CCTP domain IDs from verifier
    try {
      const verifier = new Contract(
        verifierAddress,
        interfaces.CCTPVerifier_v2_0,
        this.provider,
      ) as unknown as TypedContract<typeof CCTPVerifier_2_0_ABI>
      const staticConfig = await verifier.getStaticConfig()
      const domainResult = await verifier.getDomain(destChainSelector)
      return {
        sourceDomain: Number(staticConfig[3]), // localDomainIdentifier
        destDomain: Number(domainResult.domainIdentifier),
      }
    } catch (err) {
      if (isError(err, 'CALL_EXCEPTION')) return undefined
      throw CCIPError.from(err)
    }
  }

  /**
   * Given a candidate address, check if it's a CCTPVerifier or VersionedVerifierResolver
   * and return the actual verifier address (resolving through the resolver if needed).
   */
  private async resolveVerifier(
    candidate: string,
    destChainSelector: bigint,
  ): Promise<string | undefined> {
    try {
      const [candidateType] = await this.typeAndVersion(candidate)
      if (candidateType === 'VersionedVerifierResolver') {
        const resolver = new Contract(
          candidate,
          interfaces.VersionedVerifierResolver_v2_0,
          this.provider,
        ) as unknown as TypedContract<typeof VersionedVerifierResolver_2_0_ABI>
        return (await resolver.getOutboundImplementation(destChainSelector, '0x')) as string
      }
      if (candidateType === 'CCTPVerifier') return candidate
    } catch {
      /* not a valid versioned contract */
    }
    return undefined
  }

  /** {@inheritDoc Chain.getTokenPrice} */
  override async getTokenPrice(opts: {
    router: string
    token: string
    timestamp?: number
  }): Promise<TokenPrice> {
    let { token } = opts

    // Resolve native token (ZeroAddress) to wrapped native
    if (token === ZeroAddress) {
      token = await this.getNativeTokenForRouter(opts.router)
    }

    const priceContractAddress = await this.getFeeQuoterFor(opts.router)

    // Both PriceRegistry (v1.2/v1.5) and FeeQuoter (v1.6+) expose
    // getTokenPrice(address) → { value: uint224, timestamp: uint32 }
    const contract = new Contract(
      priceContractAddress,
      interfaces.FeeQuoter_v1_6,
      this.provider,
    ) as unknown as TypedContract<typeof FeeQuoter_1_6_ABI>

    // If timestamp provided, resolve to block number for historical query
    let blockTag: number | undefined
    if (opts.timestamp != null) {
      const { number: latestBlock } = (await this.provider.getBlock('latest'))!
      blockTag = await getBlockNumberAtOrAfter(
        async (block: number) => (await this.provider.getBlock(block))!.timestamp,
        latestBlock,
        opts.timestamp,
        this,
      )
    }

    const result =
      blockTag != null
        ? await contract.getTokenPrice.staticCall(token, { blockTag })
        : await contract.getTokenPrice(token)
    const { decimals } = await this.getTokenMetadata(token)

    const rawPrice = BigInt(result.value)
    return { price: Number(rawPrice) * 10 ** (decimals - 36) }
  }

  /** {@inheritDoc Chain.getTotalFeesEstimate} */
  override async getTotalFeesEstimate(
    opts: Parameters<Chain['getTotalFeesEstimate']>[0],
  ): Promise<TotalFeesEstimate> {
    const tokenAmounts = opts.message.tokenAmounts

    if (!tokenAmounts?.length) {
      return { ccipFee: await this.getFee(opts) }
    }

    const { token, amount } = tokenAmounts[0]!

    // Determine finality and tokenArgs from extraArgs
    const extraArgs = opts.message.extraArgs
    let finality: FinalityRequested = 0
    let tokenArgs: string = '0x'
    if (extraArgs && 'finality' in extraArgs && extraArgs.finality != null) {
      finality = extraArgs.finality
      if (extraArgs.tokenArgs) tokenArgs = hexlify(extraArgs.tokenArgs)
    }

    // Skip pool-level fee lookup for pre-v2.0 lanes
    const onRamp = await this.getOnRampForRouter(opts.router, opts.destChainSelector)
    const [, version] = await this.typeAndVersion(onRamp)
    if (version < CCIPVersion.V2_0) {
      return { ccipFee: await this.getFee(opts) }
    }

    const onRampContract = new Contract(
      onRamp,
      interfaces.OnRamp_v2_0,
      this.provider,
    ) as unknown as TypedContract<typeof OnRamp_2_0_ABI>

    const poolAddress = (await onRampContract.getPoolBySourceToken(
      opts.destChainSelector,
      token,
    )) as string

    const ccipFee = await this.getFee(opts)
    const { tokenTransferFeeConfig } = await this.getTokenPoolConfig(poolAddress, {
      token,
      destChainSelector: opts.destChainSelector,
      finality,
      tokenArgs,
    })
    const usdcDomains = await this.detectUsdcDomains(
      poolAddress,
      opts.destChainSelector,
      extraArgs && 'ccvs' in extraArgs ? extraArgs.ccvs : [],
    )

    // USDC path: use Circle CCTP burn fees
    if (usdcDomains) {
      const burnFees = await getUsdcBurnFees(
        usdcDomains.sourceDomain,
        usdcDomains.destDomain,
        this.network.networkType,
      )
      const fast = encodeFinality(finality) !== 0
      // Tiers are sorted ascending by finalityThreshold; findLast for fast ensures
      // we pick the highest tier still within the fast threshold.
      const tier = fast
        ? burnFees.findLast((t) => t.finalityThreshold <= CCTP_FINALITY_FAST)
        : burnFees.find((t) => t.finalityThreshold > CCTP_FINALITY_FAST)
      if (tier && tier.minimumFee > 0) {
        return {
          ccipFee,
          tokenTransferFee: {
            feeDeducted:
              (BigInt(amount) * BigInt(Math.round(tier.minimumFee * 1000))) / 10_000_000n,
            bps: tier.minimumFee,
          },
        }
      }
      return { ccipFee }
    }

    // Non-USDC path: use on-chain tokenTransferFeeConfig
    if (!tokenTransferFeeConfig || !tokenTransferFeeConfig.isEnabled) {
      return { ccipFee }
    }

    // 'finalized' encodes to 0 like a 0 depth: only a depth or 'safe' takes the fast-finality fee
    const useCustom = encodeFinality(finality) !== 0
    const bps = useCustom
      ? tokenTransferFeeConfig.fastFinalityTransferFeeBps
      : tokenTransferFeeConfig.finalityTransferFeeBps

    return {
      ccipFee,
      tokenTransferFee: {
        feeDeducted: (BigInt(amount) * BigInt(bps)) / 10_000n,
        bps,
      },
    }
  }

  /**
   * Generates unsigned EVM transactions for sending a CCIP message.
   *
   * @param opts - Send message options with sender address for populating transaction fields.
   * @returns Unsigned EVM transaction set containing 0 or more token approval txs
   *   (if needed at the time of generation), followed by a ccipSend TransactionRequest.
   *
   * @remarks
   * When a token in `tokenAmounts` has `ZeroAddress` as its address, the corresponding
   * amount is included as native `value` in the `ccipSend` transaction instead of
   * going through the ERC-20 approve flow.
   */
  async generateUnsignedSendMessage(
    opts: Parameters<Chain['generateUnsignedSendMessage']>[0],
  ): Promise<UnsignedEVMTx> {
    const { sender, router, destChainSelector } = opts
    const populatedMessage = buildMessageForDest(
      opts.message,
      networkInfo(destChainSelector).family,
    )
    // getFee runs checkSendMessage with these opts, `sender` included, so the source pools'
    // lockOrBurn simulation runs too; a given fee skips getFee, so run the check directly
    let fee = opts.message.fee
    if (fee == null) fee = await this.getFee({ ...opts, message: populatedMessage })
    else await this.checkSendMessage({ ...opts, message: populatedMessage })
    const message = { ...populatedMessage, fee }
    if (this.network.name.startsWith('hedera-') && (message.feeToken || '').match(/^(0x)?0*$/i))
      message.fee *= BigInt(10) ** BigInt(10) // hedera's tinybar to weibar for msg.value native fee

    const feeToken = message.feeToken || ZeroAddress
    const receiver = encodeAddressToEvm(message.receiver)
    const data = hexlify(message.data ?? '0x')
    const extraArgs = hexlify(
      (this.constructor as typeof EVMChain).encodeExtraArgs(message.extraArgs),
    )

    // make sure to approve once per token, for the total amount (including fee, if needed)
    const amountsToApprove = (message.tokenAmounts ?? [])
      .filter(({ token }) => token && token !== ZeroAddress)
      .reduce(
        (acc, { token, amount }) => ({ ...acc, [token]: (acc[token] ?? 0n) + amount }),
        {} as { [token: string]: bigint },
      )
    if (feeToken !== ZeroAddress)
      amountsToApprove[feeToken] = (amountsToApprove[feeToken] ?? 0n) + message.fee

    const approveTxs = (
      await Promise.all(
        Object.entries(amountsToApprove).map(async ([token, amount]) => {
          const contract = new Contract(
            token,
            interfaces.Token,
            this.provider,
          ) as unknown as TypedContract<typeof Token_ABI>
          const allowance = await contract.allowance(sender, router)
          if (allowance >= amount) return
          const amnt = opts.approveMax ? MaxUint256 : amount
          return contract.approve.populateTransaction(router, amnt, { from: sender })
        }),
      )
    ).filter((tx) => tx != null)

    const contract = new Contract(
      router,
      interfaces.Router,
      this.provider,
    ) as unknown as TypedContract<typeof Router_ABI>

    // if `token` is ZeroAddress, send its `amount` as `value` to router/EtherSenderReceiver (plus possibly native fee)
    // if native fee, include it in value; otherwise, it's transferedFrom feeToken
    const value = (message.tokenAmounts ?? [])
      .filter(({ token }) => token === ZeroAddress)
      .reduce((acc, { amount }) => acc + amount, feeToken === ZeroAddress ? message.fee : 0n)

    const sendTx = await contract.ccipSend.populateTransaction(
      destChainSelector,
      {
        receiver,
        data,
        tokenAmounts: message.tokenAmounts ?? [],
        extraArgs,
        feeToken,
      },
      { from: sender, ...(value > 0n ? { value } : {}) },
    )
    const txRequests = [...approveTxs, sendTx] as SetRequired<typeof sendTx, 'from'>[]
    return {
      family: ChainFamily.EVM,
      transactions: txRequests,
    }
  }

  /**
   * {@inheritDoc Chain.sendMessage}
   * @throws {@link CCIPWalletInvalidError} if wallet is not a valid Signer
   */
  async sendMessage(opts: Parameters<Chain['sendMessage']>[0]): Promise<CCIPRequest> {
    const wallet = opts.wallet
    if (!isSigner(wallet)) throw new CCIPWalletInvalidError(wallet)

    const sender = await wallet.getAddress()
    const txs = await this.generateUnsignedSendMessage({ ...opts, sender })
    if (opts.txGasLimit) {
      txs.transactions = txs.transactions.map((tx) => ({
        ...tx,
        gasLimit: opts.txGasLimit,
      }))
    }
    const approveTxs = txs.transactions.slice(0, txs.transactions.length - 1)
    let sendTx: TransactionRequest = txs.transactions[txs.transactions.length - 1]!

    // approve all tokens (including feeToken, if needed) in parallel
    const responses = await Promise.all(
      approveTxs.map(async (tx: TransactionRequest) => {
        tx.nonce = await this.nextNonce(sender)
        try {
          tx = await wallet.populateTransaction(tx)
          tx.from = undefined
          const response = await submitTransaction(wallet, tx, this.provider)
          this.logger.debug('approve =>', response.hash)
          return response
        } catch (err) {
          this.rollbackNonce(sender, tx.nonce!, err)
          throw err
        }
      }),
    )
    const lastApprove = responses[responses.length - 1]
    if (lastApprove)
      await lastApprove.wait(1, 60_000).catch((err: unknown) => {
        this.rollbackNonce(sender, lastApprove.nonce, err)
        throw err
      }) // wait last tx nonce to be mined

    sendTx.nonce = await this.nextNonce(sender)
    let response
    try {
      // sendTx.gasLimit = await this.provider.estimateGas(sendTx)
      sendTx = await wallet.populateTransaction(sendTx)
      sendTx.from = undefined // some signers don't like receiving pre-populated `from`
      response = await submitTransaction(wallet, sendTx, this.provider)
    } catch (err) {
      this.rollbackNonce(sender, sendTx.nonce!, err)
      throw err
    }
    this.logger.debug('ccipSend =>', response.hash)
    const tx = (await response.wait(1, 60_000).catch((err: unknown) => {
      this.rollbackNonce(sender, response.nonce, err)
      throw err
    }))!
    return (await this.getMessagesInTx(await this.getTransaction(tx)))[0]!
  }

  /**
   * {@inheritDoc Chain.generateUnsignedExecute}
   * @returns array containing one unsigned `manuallyExecute` TransactionRequest object
   * @throws {@link CCIPVersionUnsupportedError} if OffRamp version is not supported
   */
  async generateUnsignedExecute(
    opts: Parameters<Chain['generateUnsignedExecute']>[0],
  ): Promise<UnsignedEVMTx> {
    const { offRamp, input, gasLimit, tokensGasLimit } = await this.resolveExecuteOpts(opts)
    if ('verifications' in input) {
      const contract = new Contract(
        offRamp,
        interfaces.OffRamp_v2_0,
        this.provider,
      ) as unknown as TypedContract<typeof OffRamp_2_0_ABI>

      const message = decodeMessageV1(input.encodedMessage)
      const ccvs = input.verifications.map(({ destAddress }) => destAddress)
      const verifierResults = input.verifications.map(({ ccvData }) => hexlify(ccvData))
      const gasLimitOverride = BigInt(gasLimit ?? 0)
      const execTx = await contract.execute.populateTransaction(
        input.encodedMessage,
        ccvs,
        verifierResults,
        gasLimitOverride,
      )
      // `execute()` swallows inner failures on first-exec; floor at executionGasLimit*1.2.
      // On estimateGas failure, leave gasLimit unset and still return the tx so wallets
      // can run their own estimation and surface the native revert reason (mirrors v1.x below).
      try {
        const estimated = await contract.execute.estimateGas(
          input.encodedMessage,
          ccvs,
          verifierResults,
          gasLimitOverride,
        )
        const declaredBudget = BigInt(message.executionGasLimit)
        const bufferedFloor = (declaredBudget * 120n) / 100n
        execTx.gasLimit = estimated > bufferedFloor ? estimated : bufferedFloor
      } catch (err) {
        this.logger.warn(
          'Gas estimation for execute failed, returning tx without gasLimit. Error:',
          err,
        )
      }
      return { family: ChainFamily.EVM, transactions: [execTx] }
    }

    let manualExecTx
    const [_, version] = await this.typeAndVersion(offRamp)
    const offchainTokenData = input.offchainTokenData.map(encodeEVMOffchainTokenData)

    switch (version) {
      case CCIPVersion.V1_2: {
        const contract = new Contract(
          offRamp,
          interfaces.EVM2EVMOffRamp_v1_2,
          this.provider,
        ) as unknown as TypedContract<typeof EVM2EVMOffRamp_1_2_ABI>
        const gasOverride = BigInt(gasLimit ?? 0)
        manualExecTx = await contract.manuallyExecute.populateTransaction(
          {
            ...input,
            proofs: input.proofs.map((d) => hexlify(d)),
            messages: [input.message as CCIPMessage<typeof CCIPVersion.V1_2>],
            offchainTokenData: [offchainTokenData],
          },
          [gasOverride],
        )
        break
      }
      case CCIPVersion.V1_5: {
        const contract = new Contract(
          offRamp,
          interfaces.EVM2EVMOffRamp_v1_5,
          this.provider,
        ) as unknown as TypedContract<typeof EVM2EVMOffRamp_1_5_ABI>
        manualExecTx = await contract.manuallyExecute.populateTransaction(
          {
            ...input,
            proofs: input.proofs.map((d) => hexlify(d)),
            messages: [input.message as CCIPMessage<typeof CCIPVersion.V1_5>],
            offchainTokenData: [offchainTokenData],
          },
          [
            {
              receiverExecutionGasLimit: BigInt(gasLimit ?? 0),
              tokenGasOverrides: input.message.tokenAmounts.map(() => BigInt(tokensGasLimit ?? 0)),
            },
          ],
        )
        break
      }
      case CCIPVersion.V1_6: {
        const sender = encodeAddressToEvm(input.message.sender)
        const tokenAmounts = (input.message as CCIPMessage_V1_6_EVM).tokenAmounts.map((ta) => ({
          ...ta,
          sourcePoolAddress: encodeAddressToEvm(ta.sourcePoolAddress),
          extraData: hexlify(getDataBytes(ta.extraData)),
        }))
        const message = {
          ...(input.message as CCIPMessage_V1_6_EVM),
          sender,
          data: hexlify(getDataBytes(input.message.data || '0x')),
          tokenAmounts,
        }
        const contract = new Contract(
          offRamp,
          interfaces.OffRamp_v1_6,
          this.provider,
        ) as unknown as TypedContract<typeof OffRamp_1_6_ABI>
        manualExecTx = await contract.manuallyExecute.populateTransaction(
          [
            {
              ...input,
              proofs: input.proofs.map((p) => hexlify(p)),
              sourceChainSelector: input.message.sourceChainSelector,
              messages: [
                {
                  ...message,
                  header: {
                    messageId: message.messageId,
                    sourceChainSelector: message.sourceChainSelector,
                    destChainSelector: message.destChainSelector,
                    sequenceNumber: message.sequenceNumber,
                    nonce: message.nonce,
                  },
                },
              ],
              offchainTokenData: [offchainTokenData],
            },
          ],
          [
            [
              {
                receiverExecutionGasLimit: BigInt(gasLimit ?? 0),
                tokenGasOverrides: input.message.tokenAmounts.map(() =>
                  BigInt(tokensGasLimit ?? 0),
                ),
              },
            ],
          ],
        )
        break
      }
      default:
        throw new CCIPVersionUnsupportedError(version)
    }

    /* Executing a message for the first time has some hard try/catches on-chain
     * so we need to ensure some lower-bounds gasLimits */
    try {
      let txGasLimit = await this.provider.estimateGas(manualExecTx)
      if (
        'gasLimit' in input.message &&
        input.message.gasLimit &&
        txGasLimit < input.message.gasLimit + 100000n
      )
        // if message requested gasLimit, ensure execution more than 100k above requested, otherwise it's clearly a try/catch fail
        txGasLimit = BigInt(input.message.gasLimit) + 200000n
      else if ('gasLimit' in input.message && !input.message.gasLimit && txGasLimit < 240000n)
        // if message didn't request gasLimit, ensure execution gasLimit is above 240k (empiric)
        txGasLimit = 240000n
      manualExecTx.gasLimit = txGasLimit
    } catch (err) {
      this.logger.warn(
        'Gas estimation for manuallyExecute failed, using default fallback. Error:',
        err,
      )
    }

    return { family: ChainFamily.EVM, transactions: [manualExecTx] }
  }

  /**
   * {@inheritDoc Chain.execute}
   * @throws {@link CCIPWalletInvalidError} if wallet is not a valid Signer.
   * @throws {@link CCIPExecTxNotConfirmedError} if execution transaction fails to confirm.
   * @throws {@link CCIPExecTxRevertedError} if execution transaction reverts.
   */
  async execute(opts: Parameters<Chain['execute']>[0]) {
    const wallet = opts.wallet
    if (!isSigner(wallet)) throw new CCIPWalletInvalidError(wallet)

    const unsignedTxs = await this.generateUnsignedExecute({
      ...opts,
      payer: await wallet.getAddress(),
    })
    if (opts.txGasLimit) {
      unsignedTxs.transactions = unsignedTxs.transactions.map((tx) => ({
        ...tx,
        gasLimit: opts.txGasLimit,
      }))
    }

    const unsignedTx: TransactionRequest = unsignedTxs.transactions[0]!
    const payer = await wallet.getAddress()
    unsignedTx.nonce = await this.nextNonce(payer)
    let populatedTx, response
    try {
      populatedTx = await wallet.populateTransaction(unsignedTx)
      populatedTx.from = undefined // some signers don't like receiving pre-populated `from`
      response = await submitTransaction(wallet, populatedTx, this.provider)
    } catch (err) {
      this.rollbackNonce(payer, unsignedTx.nonce, err)
      throw err
    }
    this.logger.debug('manuallyExecute =>', response.hash)

    let receipt = await response.wait(0)
    if (!receipt)
      receipt = await response.wait(1, 240_000).catch((err: unknown) => {
        this.rollbackNonce(payer, response.nonce, err)
        throw err
      })
    if (!receipt?.hash) throw new CCIPExecTxNotConfirmedError(response.hash)
    if (!receipt.status) throw new CCIPExecTxRevertedError(response.hash)
    const tx = await this.getTransaction(receipt)
    return this.getExecutionReceiptInTx(tx, { offRamp: populatedTx.to })
  }

  /**
   * Parses raw data into typed structures.
   * @param data - Raw data to parse.
   * @returns Parsed data.
   */
  static parse(data: unknown) {
    return parseData(data)
  }

  /**
   * Get the supported tokens for a given contract address.
   * @param registry - Router, OnRamp, OffRamp or TokenAdminRegistry contract address.
   * @param opts - Optional parameters.
   * @returns An array of supported token addresses.
   */
  async getSupportedTokens(registry: string, opts?: { page?: number }): Promise<string[]> {
    const contract = new Contract(
      registry,
      interfaces.TokenAdminRegistry,
      this.provider,
    ) as unknown as TypedContract<typeof TokenAdminRegistry_1_5_ABI>

    const limit = (opts?.page ?? 1000) || Number.MAX_SAFE_INTEGER
    const res = []
    let page
    do {
      page = await contract.getAllConfiguredTokens(BigInt(res.length), BigInt(limit))
      res.push(...page)
    } while (page.length === limit)
    return res as string[]
  }

  /**
   * {@inheritDoc Chain.getRegistryTokenConfig}
   * @throws {@link CCIPTokenNotConfiguredError} if token is not configured in registry
   */
  async getRegistryTokenConfig(
    registry: string,
    token: string,
  ): Promise<{
    administrator: string
    pendingAdministrator?: string
    tokenPool?: string
  }> {
    const contract = new Contract(
      registry,
      interfaces.TokenAdminRegistry,
      this.provider,
    ) as unknown as TypedContract<typeof TokenAdminRegistry_1_5_ABI>

    const config = (await resultToObject(contract.getTokenConfig(token))) as CleanAddressable<
      Partial<Awaited<ReturnType<(typeof contract)['getTokenConfig']>>>
    >
    if (!config.administrator || config.administrator === ZeroAddress)
      throw new CCIPTokenNotConfiguredError(token, registry)
    if (!config.pendingAdministrator || config.pendingAdministrator === ZeroAddress)
      delete config.pendingAdministrator
    if (!config.tokenPool || config.tokenPool === ZeroAddress) delete config.tokenPool
    return {
      ...config,
      administrator: config.administrator,
    }
  }

  /**
   * Fetches the token pool configuration for an EVM token pool contract.
   *
   * @param tokenPool - Token pool contract address.
   * @param opts - Optional parameters:
   *   - `token` — the local token; required for multi-token pools, ignored by others.
   *   - `destChainSelector` — destination chain selector, to also fetch token transfer fee config.
   *   - `finality` — requested finality ('finalized', 'safe', or block depth number); default
   *     'finalized'.
   *   - `tokenArgs` — hex-encoded bytes passed to the pool contract; default '0x'.
   * @returns Token pool config containing token, router, typeAndVersion, and optionally
   *          finalityDepth, finalitySafe, tokenTransferFeeConfig, and `decimals` (v1.5.1+).
   *          LockReleaseV2 TPs also return its `lockBox` address; multi-token pools their
   *          `poolConfigManager`, and its `connectionPolicyStore`, `feePolicyStore` and
   *          `securityPolicyStore`
   * @throws {@link CCIPLocalTokenRequiredError} if the pool serves multiple tokens and
   *   `opts.token` is not given
   * @throws {@link CCIPTokenNotConfiguredError} if a multi-token pool's PoolConfigManager does
   *   not register `opts.token`
   *
   * @remarks
   * For pools with version \>= 2.0, also returns `finalityDepth` and `finalitySafe` for
   * Faster-Than-Finality (FTF) and FCR support. Pre-2.0 pools omit these fields.
   * When `opts.destChainSelector` is provided and the pool is v2.0+, also fetches token transfer
   * fee config.
   * v1.5.1+ pools also return `decimals` — the decimals the pool declares for its token
   * (`getTokenDecimals()`); v1.5.0 pools predate it and fall back to the token's own
   * (optional) `decimals()` view, so they stay readable without it.
   * Multi-token pools read the token's resolved configuration from their PoolConfigManager.
   */
  async getTokenPoolConfig(
    tokenPool: string,
    opts?: TokenPoolConfigOpts,
  ): Promise<SetRequired<TokenPoolConfig, 'typeAndVersion'>> {
    const [type, version, typeAndVersion] = await this.typeAndVersion(tokenPool)
    if (isMultiTokenPoolType(type)) return this.getMultiTokenPoolConfig(tokenPool, opts)

    let token,
      router,
      allowedFinality,
      tokenTransferFeeConfig,
      decimals: Promise<number | undefined> | undefined,
      previousPool: string | undefined,
      lockBox: string | undefined
    if (version < CCIPVersion.V2_0) {
      const contract = new Contract(
        tokenPool,
        interfaces.TokenPool_v1_6,
        this.provider,
      ) as unknown as TypedContract<typeof TokenPool_ABI>
      token = contract.getToken()
      router = contract.getRouter()
      // v1.5.1+ pools declare their token's decimals; v1.5.0 predates getTokenDecimals and
      // reverts — swallowed so those pools stay readable without it. Anything else
      // (transport) propagates, exactly like getAllowedFinalityConfig below
      decimals = contract
        .getTokenDecimals()
        .then(Number)
        .catch((err) => {
          if (isError(err, 'CALL_EXCEPTION')) return undefined
          throw err
        })
      if (type.endsWith('AndProxy')) {
        const proxy = new Contract(
          tokenPool,
          interfaces.TokenPoolAndProxy,
          this.provider,
        ) as unknown as TypedContract<typeof TokenPoolAndProxyABI>
        const previousPool_ = await proxy.getPreviousPool().catch(() => null)
        if (previousPool_ && previousPool_ !== ZeroAddress)
          previousPool = previousPool_ as CleanAddressable<typeof previousPool_>
      }
    } else {
      if (type === 'USDCTokenPoolProxy') {
        const proxy = new Contract(
          tokenPool,
          interfaces.USDCTokenPoolProxy_v2_0,
          this.provider,
        ) as unknown as TypedContract<typeof USDCTokenPoolProxy_2_0_ABI>
        const pools = await proxy.getPools()
        previousPool = pools['cctpV2PoolWithCCV'] as CleanAddressable<
          typeof pools
        >['cctpV2PoolWithCCV']
      }
      const contract = new Contract(
        previousPool ?? tokenPool,
        interfaces.TokenPool_v2_0,
        this.provider,
      ) as unknown as TypedContract<typeof TokenPool_2_0_ABI>
      token = contract.getToken()
      router = contract.getDynamicConfig().then(([router]) => router)
      // the decimals the pool declares for its token — the authoritative source when the
      // token doesn't implement the optional ERC-20 `decimals()` view (the pool converts
      // with exactly these)
      decimals = contract.getTokenDecimals().then(Number)
      if (type.includes('LockRelease')) {
        const lockBox_ = await resultToObject(contract.getLockBox().catch(() => null))
        if (lockBox_ && !lockBox_.match(/^(0x)?0*$/)) lockBox = lockBox_
      }
      allowedFinality = contract.getAllowedFinalityConfig().catch((err) => {
        this.logger.debug(
          typeAndVersion,
          'threw when fetching getAllowedFinalityConfig, defaulting to 0:',
          err,
        )
        if (isError(err, 'CALL_EXCEPTION')) return 0
        throw CCIPError.from(err)
      })
      if (opts?.destChainSelector != null) {
        const feeOpts = { ...opts, destChainSelector: opts.destChainSelector }
        tokenTransferFeeConfig = token.then((tokenAddr) =>
          this.getPoolTokenTransferFeeConfig(
            previousPool ?? tokenPool,
            tokenAddr as string,
            feeOpts,
          ),
        )
      }
    }
    let previousTypeAndVersion
    if (previousPool)
      // best-effort: some deployed pools point at a previousPool that doesn't answer
      // typeAndVersion (e.g. legacy proxies) — that must not make the whole pool unreadable
      previousTypeAndVersion = this.typeAndVersion(previousPool).catch(() => undefined)

    return Promise.all([
      token,
      router,
      allowedFinality,
      tokenTransferFeeConfig,
      decimals,
      previousTypeAndVersion,
    ]).then(
      ([
        token,
        router,
        allowedFinality,
        tokenTransferFeeConfig,
        decimals,
        previousTypeAndVersion,
      ]) => {
        return {
          token: token as CleanAddressable<typeof token>,
          router: router as CleanAddressable<typeof router>,
          typeAndVersion,
          ...(allowedFinality != null && decodeFinalityAllowed(allowedFinality)),
          ...(tokenTransferFeeConfig != null && { tokenTransferFeeConfig }),
          ...(decimals != null && { decimals }),
          ...(previousPool != null && {
            previousPool,
            ...(previousTypeAndVersion != null && {
              previousTypeAndVersion: previousTypeAndVersion[2],
            }),
          }),
          ...(!!lockBox && { lockBox }),
        }
      },
    )
  }

  /**
   * Reads a v2.0+ pool's `getTokenTransferFeeConfig` for one token and destination.
   * @returns The fee config, or `undefined` when the pool reverts (no fee config).
   */
  private async getPoolTokenTransferFeeConfig(
    tokenPool: string,
    token: string,
    {
      destChainSelector,
      finality = 'finalized',
      tokenArgs = '0x',
    }: Pick<TokenPoolConfigOpts, 'finality' | 'tokenArgs'> & { destChainSelector: bigint },
  ): Promise<TokenTransferFeeConfig | undefined> {
    // the multi-token pool keeps TokenPool 2.0's getTokenTransferFeeConfig signature
    const contract = new Contract(
      tokenPool,
      interfaces.TokenPool_v2_0,
      this.provider,
    ) as unknown as TypedContract<typeof TokenPool_2_0_ABI>
    return contract
      .getTokenTransferFeeConfig(
        token,
        destChainSelector,
        toBeHex(encodeFinality(finality), 4),
        tokenArgs,
      )
      .then((result) => ({
        destGasOverhead: Number(result.destGasOverhead),
        destBytesOverhead: Number(result.destBytesOverhead),
        finalityFeeUSDCents: Number(result.finalityFeeUSDCents),
        fastFinalityFeeUSDCents: Number(result.fastFinalityFeeUSDCents),
        finalityTransferFeeBps: Number(result.finalityTransferFeeBps),
        fastFinalityTransferFeeBps: Number(result.fastFinalityTransferFeeBps),
        isEnabled: result.isEnabled,
      }))
      .catch((err) => {
        if (isError(err, 'CALL_EXCEPTION')) return undefined
        throw CCIPError.from(err, 'UNKNOWN')
      })
  }

  /**
   * Reads a multi-token pool's PoolConfigManager and its resolved config for one token.
   * @throws {@link CCIPLocalTokenRequiredError} if `token` is not given
   * @throws {@link CCIPTokenNotConfiguredError} if the PoolConfigManager does not register `token`
   */
  private async getMultiTokenPoolTokenConfig(tokenPool: string, token: string | undefined) {
    if (!token)
      throw new CCIPLocalTokenRequiredError(tokenPool, (await this.typeAndVersion(tokenPool))[2])
    const pool = new Contract(
      tokenPool,
      interfaces.MultiTokenPool_v2_1,
      this.provider,
    ) as unknown as TypedContract<typeof MultiTokenPool_2_1_ABI>
    const poolConfigManager = (await pool.getPoolConfigManager()) as string
    const pcm = new Contract(
      poolConfigManager,
      interfaces.PoolConfigManager_v2_1,
      this.provider,
    ) as unknown as TypedContract<typeof PoolConfigManager_2_1_ABI>
    const [tokenConfig] = await resultToObject(pcm.getTokenConfigBatch([token]))
    if (!tokenConfig?.isRegistered) throw new CCIPTokenNotConfiguredError(token, poolConfigManager)
    return { pool, pcm, poolConfigManager, tokenConfig }
  }

  /** {@link EVMChain.getTokenPoolConfig} for multi-token pools, read through the PoolConfigManager. */
  private async getMultiTokenPoolConfig(
    tokenPool: string,
    opts: TokenPoolConfigOpts | undefined,
  ): Promise<SetRequired<TokenPoolConfig, 'typeAndVersion'>> {
    const { pool, pcm, poolConfigManager, tokenConfig } = await this.getMultiTokenPoolTokenConfig(
      tokenPool,
      opts?.token,
    )
    const token = getAddress(opts!.token!)
    const [router, typeAndVersion, stores, tokenTransferFeeConfig] = await Promise.all([
      pool.getRouter() as Promise<string>,
      this.typeAndVersion(tokenPool).then(([, , typeAndVersion]) => typeAndVersion),
      // best-effort: getStaticConfig is not part of IPoolConfigManager, so a PCM without it
      // stays readable, only without its stores; anything else (transport) propagates
      pcm.getStaticConfig().then(
        ([, connectionStore, feeStore, securityStore]) => ({
          connectionPolicyStore: connectionStore as string,
          feePolicyStore: feeStore as string,
          securityPolicyStore: securityStore as string,
        }),
        (err) => {
          if (isError(err, 'CALL_EXCEPTION')) return undefined
          throw CCIPError.from(err)
        },
      ),
      opts?.destChainSelector != null
        ? this.getPoolTokenTransferFeeConfig(tokenPool, token, {
            ...opts,
            destChainSelector: opts.destChainSelector,
          })
        : undefined,
    ])
    return {
      token,
      router,
      typeAndVersion,
      decimals: Number(tokenConfig.localDecimals),
      poolConfigManager,
      ...stores,
      // a token with the Lock flavor keeps its liquidity in its own lock box
      ...(Number(tokenConfig.lockOrBurnFlavor) === MULTI_TOKEN_POOL_LOCK_FLAVOR &&
        !tokenConfig.lockOrBurnAddress.match(/^(0x)?0*$/) && {
          lockBox: tokenConfig.lockOrBurnAddress,
        }),
      ...decodeFinalityAllowed(tokenConfig.allowedFinalityConfig),
      ...(tokenTransferFeeConfig != null && { tokenTransferFeeConfig }),
    }
  }

  /**
   * Fetches remote chain configurations for an EVM token pool contract.
   *
   * @param tokenPool - Token pool address on the current chain.
   * @param remoteChainSelector - Optional chain selector to filter results to a single destination.
   * @param opts - Optional `token`: the local token; required for multi-token pools, ignored by others.
   * @returns Record mapping chain names to {@link TokenPoolRemote} configs.
   *
   * @remarks
   * Handles 3 pool version branches:
   * - v1.5: single remote pool via `getRemotePool`, standard rate limiters.
   * - v1.6: multiple remote pools via `getRemotePools`, standard rate limiters.
   * - v2.0+: multiple remote pools plus FTF (Faster-Than-Finality) rate limiters
   *   (`fastOutboundRateLimiterState` / `fastInboundRateLimiterState`).
   * Multi-token pools read the token's resolved lanes from their PoolConfigManager.
   *
   * @throws {@link CCIPTokenPoolChainConfigNotFoundError} if remote token is not configured for a chain.
   * @throws {@link CCIPLocalTokenRequiredError} if the pool serves multiple tokens and
   *   `opts.token` is not given
   */
  async getTokenPoolRemotes(
    tokenPool: string,
    remoteChainSelector?: bigint,
    opts?: TokenPoolRemotesOpts,
  ): Promise<Record<string, TokenPoolRemote>> {
    const [poolType] = await this.typeAndVersion(tokenPool)
    if (isMultiTokenPoolType(poolType))
      return this.getMultiTokenPoolRemotes(tokenPool, remoteChainSelector, opts?.token)

    const { typeAndVersion, previousPool } = await this.getTokenPoolConfig(tokenPool, opts)
    const [type, version] = parseTypeAndVersion(typeAndVersion)

    // all versions share the same getSupportedChains() interface (except CCTPv2 Proxy), and >=v1.5 getRemoteToken
    const contract = new Contract(
      tokenPool,
      interfaces.TokenPool_v2_0,
      this.provider,
    ) as unknown as TypedContract<typeof TokenPool_2_0_ABI>

    const cctpPools:
      | CleanAddressable<
          Awaited<ReturnType<TypedContract<typeof USDCTokenPoolProxy_2_0_ABI>['getPools']>>
        >
      | undefined =
      type === 'USDCTokenPoolProxy' && version >= CCIPVersion.V2_0
        ? await (async () => {
            const proxy = new Contract(
              tokenPool,
              interfaces.USDCTokenPoolProxy_v2_0,
              this.provider,
            ) as unknown as TypedContract<typeof USDCTokenPoolProxy_2_0_ABI>
            return resultToObject(proxy.getPools())
          })()
        : undefined
    const supportedChainSelectors: Promise<readonly bigint[]> = remoteChainSelector
      ? Promise.resolve([remoteChainSelector])
      : cctpPools
        ? (async () => {
            // CCTP v2 Proxy need to query supported chains from the underlying pools
            return [
              ...new Set(
                (
                  await Promise.all(
                    Object.values(cctpPools).map(async (pool) => {
                      if (!pool || pool.match(/^(0x)?0*$/)) return []
                      const contract = new Contract(
                        pool,
                        interfaces.TokenPool_v2_0,
                        this.provider,
                      ) as unknown as TypedContract<typeof TokenPool_2_0_ABI>
                      return contract.getSupportedChains()
                    }),
                  )
                ).flat(),
              ),
            ]
          })()
        : contract.getSupportedChains()
    const supportedChains: Promise<NetworkInfo[]> = supportedChainSelectors.then((sels) =>
      sels.map(networkInfo),
    )

    const remoteTokens: Promise<string[]> = supportedChains.then((chains) =>
      Promise.all(
        chains.map((chain) =>
          contract.getRemoteToken(chain.chainSelector).then((remoteToken) => {
            if (!remoteToken || remoteToken.match(/^(0x)?0*$/))
              throw new CCIPTokenPoolChainConfigNotFoundError(tokenPool, tokenPool, chain.name)
            return decodeAddress(remoteToken, chain.family)
          }),
        ),
      ),
    )

    const remotePools: Promise<string[][]> = supportedChains.then((chains) => {
      let remotePools
      if (version < '1.5.1') {
        const contract = new Contract(
          tokenPool,
          interfaces.TokenPool_v1_5,
          this.provider,
        ) as unknown as TypedContract<typeof TokenPool_1_5_ABI>
        // all versions >=v1.5.1 supports getRemotePools, but v1.5.0, which returns single pool
        remotePools = Promise.all(
          chains.map(async (chain) => [await contract.getRemotePool(chain.chainSelector)]),
        )
      } else {
        remotePools = Promise.all(
          chains.map((chain) => contract.getRemotePools(chain.chainSelector)),
        )
      }
      return remotePools.then((remotePools) =>
        remotePools.map((pools, i) =>
          pools
            .filter((pool) => pool && !pool.match(/^(0x)?0*$/))
            .map((pool) => decodeAddress(pool, chains[i]!.family)),
        ),
      )
    })

    const remoteRateLimits = supportedChains.then(
      (
        chains,
      ): Promise<
        {
          outbound: RateLimiterBucket
          inbound: RateLimiterBucket
          fastOutbound?: RateLimiterBucket
          fastInbound?: RateLimiterBucket
        }[]
      > => {
        if (version < CCIPVersion.V2_0) {
          // <v2 == v1.4..v1.6 TPs have compatible getCurrent(Out|In)boundRateLimiterState methods;
          // v1 *AndProxy (i.e. non-null previousPool) usually keeps them on the previousPool —
          // but some deployed pools wrap a pre-v1.4 previousPool without these getters, so fall
          // back to the pool itself when the previousPool doesn't answer
          const contract = new Contract(
            previousPool ?? tokenPool,
            interfaces.TokenPool_v1_6,
            this.provider,
          ) as unknown as TypedContract<typeof TokenPool_ABI>
          const fallback = previousPool
            ? (new Contract(
                tokenPool,
                interfaces.TokenPool_v1_6,
                this.provider,
              ) as unknown as TypedContract<typeof TokenPool_ABI>)
            : undefined
          return Promise.all(
            chains.map((chain) =>
              Promise.all([
                contract.getCurrentOutboundRateLimiterState(chain.chainSelector),
                contract.getCurrentInboundRateLimiterState(chain.chainSelector),
              ] as const)
                .catch((err) => {
                  if (!fallback) throw err
                  return Promise.all([
                    fallback.getCurrentOutboundRateLimiterState(chain.chainSelector),
                    fallback.getCurrentInboundRateLimiterState(chain.chainSelector),
                  ] as const)
                })
                .then(([outbound, inbound]) => ({ outbound, inbound })),
            ),
          )
        } else if (cctpPools) {
          const proxy = new Contract(
            tokenPool,
            interfaces.USDCTokenPoolProxy_v2_0,
            this.provider,
          ) as unknown as TypedContract<typeof USDCTokenPoolProxy_2_0_ABI>
          return Promise.all(
            chains.map(
              async (
                chain,
              ): Promise<{
                outbound: RateLimiterBucket
                inbound: RateLimiterBucket
                fastOutbound?: RateLimiterBucket
                fastInbound?: RateLimiterBucket
              }> => {
                const pools = [
                  undefined,
                  'cctpV1Pool',
                  'cctpV2Pool',
                  'siloedLockReleasePool',
                  'cctpV2PoolWithCCV',
                ] as const
                const mechanism =
                  pools[Number(await proxy.getLockOrBurnMechanism(chain.chainSelector))]
                if (!mechanism || !cctpPools[mechanism] || cctpPools[mechanism] === ZeroAddress)
                  throw new CCIPTokenPoolChainConfigNotFoundError(
                    tokenPool,
                    previousPool!,
                    chain.name,
                  )
                const poolAddr = cctpPools[mechanism]
                const [, version, typeAndVersion] = await this.typeAndVersion(poolAddr)
                if (version < CCIPVersion.V2_0) {
                  const contract = new Contract(
                    poolAddr,
                    interfaces.TokenPool_v1_6,
                    this.provider,
                  ) as unknown as TypedContract<typeof TokenPool_ABI>
                  return Promise.all([
                    contract.getCurrentOutboundRateLimiterState(chain.chainSelector),
                    contract.getCurrentInboundRateLimiterState(chain.chainSelector),
                    contract.getRouter(),
                  ] as const).then(([outbound, inbound, router]) => ({
                    outbound,
                    inbound,
                    // populate some more useful fields from previousPool
                    tokenPool: poolAddr,
                    typeAndVersion,
                    router,
                  }))
                } else {
                  const contract = new Contract(
                    poolAddr,
                    interfaces.TokenPool_v2_0,
                    this.provider,
                  ) as unknown as TypedContract<typeof TokenPool_2_0_ABI>

                  const filterDynamicConfig = (dynamicConfig: { router: string }) => {
                    return Object.fromEntries(
                      Object.entries(resultToObject(dynamicConfig)).filter(
                        ([, v]) => v && v !== ZeroAddress,
                      ),
                    )
                  }
                  return Promise.all([
                    contract.getCurrentRateLimiterState(chain.chainSelector, false),
                    contract.getCurrentRateLimiterState(chain.chainSelector, true),
                    contract.getDynamicConfig(),
                  ] as const).then(
                    ([[outbound, inbound], [fastOutbound, fastInbound], dynamicConfig]) => ({
                      outbound,
                      inbound,
                      fastOutbound,
                      fastInbound,
                      // populate some more useful fields from previousPool
                      tokenPool: poolAddr,
                      typeAndVersion,
                      ...filterDynamicConfig(dynamicConfig as unknown as { router: string }),
                    }),
                  )
                }
              },
            ),
          )
        }
        return Promise.all(
          chains.map((chain) =>
            Promise.all([
              contract.getCurrentRateLimiterState(chain.chainSelector, false),
              contract.getCurrentRateLimiterState(chain.chainSelector, true),
            ] as const).then(([[outbound, inbound], [fastOutbound, fastInbound]]) => ({
              outbound,
              inbound,
              fastOutbound,
              fastInbound,
            })),
          ),
        )
      },
    )

    return Promise.all([supportedChains, remotePools, remoteTokens, remoteRateLimits]).then(
      ([supportedChains, remotePoolss, remoteTokens, remoteRateLimits]) =>
        Object.fromEntries(
          supportedChains.map((chain, i) => {
            const remoteToken = remoteTokens[i]!,
              remotePools = remotePoolss[i]!
            const { outbound, inbound, fastOutbound, fastInbound, ...rest } = remoteRateLimits[i]!
            return [
              chain.name,
              {
                remoteToken,
                remotePools,
                outboundRateLimiterState: toRateLimiterState(outbound),
                inboundRateLimiterState: toRateLimiterState(inbound),
                ...(fastOutbound != null && {
                  fastOutboundRateLimiterState: toRateLimiterState(fastOutbound),
                  fastInboundRateLimiterState: toRateLimiterState(fastInbound!),
                }),
                ...rest,
              },
            ] as const
          }),
        ),
    )
  }

  /**
   * {@link EVMChain.getTokenPoolRemotes} for multi-token pools: the token's resolved lanes, rate
   * limiter buckets and record levels, read in one batch each from the PoolConfigManager. Each
   * remote also has the lane's {@link TokenPoolRemote.outboundStatus} and
   * {@link TokenPoolRemote.inboundStatus}.
   */
  private async getMultiTokenPoolRemotes(
    tokenPool: string,
    remoteChainSelector: bigint | undefined,
    token: string | undefined,
  ): Promise<Record<string, TokenPoolRemote>> {
    const { pcm, tokenConfig } = await this.getMultiTokenPoolTokenConfig(tokenPool, token)
    const chains = (
      remoteChainSelector != null ? [remoteChainSelector] : tokenConfig.supportedChains
    ).map(networkInfo)
    if (!chains.length) return {}
    const lanes = chains.map((chain) => ({
      localToken: token!,
      remoteChainSelector: chain.chainSelector,
    }))
    const [connections, rateLimits, recordLevels] = await Promise.all([
      resultToObject(pcm.getLaneConnectionBatch(lanes)),
      resultToObject(pcm.getCurrentRateLimiterStateBatch(lanes)),
      pcm.getLaneRecordLevelBatch(lanes).then((levels) => levels.map((l) => [...l] as bigint[])),
    ])
    return Object.fromEntries(
      chains.map((chain, i) => {
        const connection = connections[i]!
        const buckets = rateLimits[i]!
        if (
          !connection.hasConnection ||
          !connection.remoteToken ||
          connection.remoteToken.match(/^(0x)?0*$/)
        )
          throw new CCIPTokenPoolChainConfigNotFoundError(tokenPool, tokenPool, chain.name)
        const levels = recordLevels.map((byType) => byType[i] ?? 0n)
        return [
          chain.name,
          {
            remoteToken: decodeAddress(connection.remoteToken, chain.family),
            remotePools: connection.remotePools
              .map(({ remotePoolAddress }) => remotePoolAddress)
              .filter((pool) => !pool.match(/^(0x)?0*$/))
              .map((pool) => decodeAddress(pool, chain.family)),
            outboundRateLimiterState: toRateLimiterState(buckets.outbound),
            inboundRateLimiterState: toRateLimiterState(buckets.inbound),
            fastOutboundRateLimiterState: toRateLimiterState(buckets.fastFinalityOutbound),
            fastInboundRateLimiterState: toRateLimiterState(buckets.fastFinalityInbound),
            outboundStatus: toMultiTokenLaneStatus(connection, levels, 'outbound'),
            inboundStatus: toMultiTokenLaneStatus(connection, levels, 'inbound'),
          },
        ] as const
      }),
    )
  }

  /**
   * {@inheritDoc Chain.getFeeTokens}
   * @throws {@link CCIPVersionUnsupportedError} if OnRamp version is not supported
   */
  async getFeeTokens(address: string) {
    const feeQuoter = await this.getFeeQuoterFor(address)
    const contract = new Contract(
      feeQuoter,
      interfaces.FeeQuoter_v1_6,
      this.provider,
    ) as unknown as TypedContract<typeof FeeQuoter_1_6_ABI>
    const tokens = await contract.getFeeTokens()

    const entries: Array<readonly [string, Awaited<ReturnType<typeof this.getTokenInfo>>]> = []
    for (const token of tokens) {
      const address = token as string
      entries.push([address, await this.getTokenInfo(address)] as const)
    }

    return Object.fromEntries(entries)
  }

  /** {@inheritDoc Chain.getVerifications} */
  override async getVerifications(
    opts: Parameters<Chain['getVerifications']>[0],
  ): Promise<CCIPVerifications> {
    const { offRamp, request } = opts
    if (request.lane.version >= CCIPVersion.V2_0) {
      // the policy is computed from the message exactly as emitted (token transfer, extraArgs,
      // finality); reconstructing it from decoded fields can drop the transfer's pool CCVs
      const encodedMessage = await this.resolveEncodedMessage(request)
      const contract = new Contract(
        offRamp,
        interfaces.OffRamp_v2_0,
        this.provider,
      ) as unknown as TypedContract<typeof OffRamp_2_0_ABI>
      const ccvs = await contract.getCCVsForMessage(encodedMessage)
      const [requiredCCVs, optionalCCVs, optionalThreshold] = ccvs.map(
        resultToObject,
      ) as unknown as CleanAddressable<typeof ccvs>
      const verificationPolicy = {
        requiredCCVs,
        optionalCCVs,
        optionalThreshold: Number(optionalThreshold),
      }

      const verifications = await this.fetchCCVResults(
        request.message.messageId,
        verificationPolicy,
        opts,
        createCCVDataValidator({
          provider: this.provider,
          messageId: request.message.messageId,
          sourceChainSelector: request.lane.sourceChainSelector,
          logger: this.logger,
        }),
      )
      return { verificationPolicy, verifications }
    } else if (request.lane.version < CCIPVersion.V1_6) {
      // v1.2..v1.5 EVM (only) have separate CommitStore
      const { commitStore } = (await this.getOffRampConfig(
        opts.offRamp,
        request.lane.sourceChainSelector,
      )) as Extract<Awaited<ReturnType<EVMChain['getOffRampConfig']>>, { commitStore: unknown }>
      opts.offRamp = commitStore
    }
    // fallback <=v1.6
    return super.getVerifications(opts)
  }

  /** {@inheritDoc Chain.getTokenVerifiers} */
  protected override getTokenVerifiers(
    ccv: string,
    sourceChainSelector: bigint,
  ): Promise<TokenVerifier[]> {
    return getEVMTokenVerifiers(this, ccv, sourceChainSelector)
  }

  /** {@inheritDoc Chain.encodeTokenCcvData} */
  protected override encodeTokenCcvData(
    versionTag: string,
    data: NonNullable<OffchainTokenData>,
  ): string {
    return encodeEVMTokenCcvData(versionTag, data)
  }

  /** {@inheritDoc Chain.getExecutionReceipts} */
  override async *getExecutionReceipts(
    opts: Parameters<Chain['getExecutionReceipts']>[0],
  ): AsyncIterableIterator<CCIPExecution> {
    const { messageId, sourceChainSelector } = opts
    const [, version] = await this.typeAndVersion(opts.offRamp)
    let opts_: Parameters<Chain['getExecutionReceipts']>[0] & Parameters<EVMChain['getLogs']>[0]
    if (version < CCIPVersion.V1_6) {
      opts_ = {
        ...opts,
        topics: [
          interfaces.EVM2EVMOffRamp_v1_5.getEvent('ExecutionStateChanged')!.topicHash,
          null,
          messageId ?? null,
        ],
      }
    } else /* >= V1.6 */ {
      const topicHash =
        version === CCIPVersion.V1_6
          ? interfaces.OffRamp_v1_6.getEvent('ExecutionStateChanged')!.topicHash
          : interfaces.OffRamp_v2_0.getEvent('ExecutionStateChanged')!.topicHash
      opts_ = {
        ...opts,
        topics: [
          topicHash,
          sourceChainSelector ? toBeHex(sourceChainSelector, 32) : null,
          null,
          messageId ?? null,
        ],
      }
    }
    yield* super.getExecutionReceipts(opts_)
  }

  /**
   * Whether this destination pool's `releaseOrMint` consumes offchain token data (a CCTP
   * attestation or bridge proof) for the given `sourcePoolData` — data that only exists after a
   * message is sent, making a pre-send simulation fundamentally impossible (the pool would revert
   * decoding empty bytes, which is not a verdict on the real transfer).
   *
   * Classification is by the pool's (memoized) `typeAndVersion` plus the `sourcePoolData` in hand
   * — no extra RPC probes:
   * - USDC/CCTP v1.x family (`USDCTokenPool`, `USDCTokenPoolCCTPV2`,
   *   `HybridLockReleaseUSDCTokenPool`, `USDCTokenPoolProxy` \< 2.0) decode a
   *   `MessageAndAttestation` from `offchainTokenData` — EXCEPT on the lock-release branch,
   *   selected when `bytes4(sourcePoolData) == LOCK_RELEASE_FLAG`. Note deployed 1.5.1 hybrid
   *   pools report `"USDCTokenPool 1.5.1"` (constant not overridable before 1.6.2), so the
   *   branch flag — not the type string — is the reliable discriminator.
   * - Lombard v1.x (`LombardTokenPoolV2` 1.6.x, `LombardTokenPool` \< 2.0) `abi.decode`s
   *   `(bytes rawPayload, bytes proof)` and delivers to the bridge mailbox.
   * - v2.0 pools never consume it: the 2.0 OffRamp hardcodes `offchainTokenData: ""`
   *   (`LombardTokenPool` 2.0's IPoolV2 leg is a no-op — minting is verifier-side; USDC 2.0
   *   proxies route to `CCTPThroughCCVTokenPool`, whose mint is also verifier-side).
   */
  private static destPoolRequiresOffchainTokenData(
    offRampVersion: string | undefined,
    [type, poolVersion]: readonly [string, string, ...unknown[]],
    sourcePoolData: BytesLike,
  ): boolean {
    // The consumer of offchainTokenData is selected by the OFFRAMP's dispatch, not the pool
    // alone: 2.0 OffRamps hardcode it empty (so the simulation matches reality), while v1.x
    // OffRamps always call the 1-arg releaseOrMint — where USDC-family pools decode a CCTP
    // attestation (any pool version: 2.0 proxies keep a legacy branch for v1.x lanes) and
    // Lombard pools decode a bridge proof.
    if (offRampVersion !== undefined && offRampVersion >= CCIPVersion.V2_0) return false
    // unknown OffRamp version: best-effort by pool generation (a 2.0 pool most likely sits
    // behind a 2.0 OffRamp)
    if (offRampVersion === undefined && poolVersion >= CCIPVersion.V2_0) return false
    if (
      type === 'USDCTokenPool' ||
      type === 'USDCTokenPoolCCTPV2' ||
      type === 'HybridLockReleaseUSDCTokenPool' ||
      type === 'USDCTokenPoolProxy'
    ) {
      // hybrid pools release from local liquidity (no attestation) when the source pool flagged
      // the transfer as lock-release
      return hexlify(getDataBytes(sourcePoolData)).slice(0, 10) !== USDC_LOCK_RELEASE_FLAG
    }
    return type === 'LombardTokenPool' || type === 'LombardTokenPoolV2'
  }

  /**
   * Stand-in `sourcePoolData` for a transfer into a `USDCTokenPoolProxy` 2.0 over an IPoolV2
   * dispatch, used when the source pool's real data is not in hand. The proxy routes on the
   * payload's 4-byte tag: `CCTP_V2_CCV_TAG` to `CCTPThroughCCVTokenPool`, `LOCK_RELEASE_FLAG` to
   * the siloed lock-release pool. The tag follows the mechanism the proxy has configured for the
   * source chain, which also picks the child whose `getRemotePools` supplies the source-pool
   * wiring, so the simulation enters that child's full `_validateReleaseOrMint`. Neither child
   * reads past the tag. Each payload has the shape the matching source pool emits.
   *
   * @returns the tagged payload, or `undefined` when the configured mechanism has no 2.0 inbound
   *   route (none set, or a legacy CCTP v1/v2 mechanism)
   */
  private async getUsdcProxyInboundPoolData(
    tokenPool: string,
    sourceChainSelector: bigint,
  ): Promise<string | undefined> {
    const proxy = new Contract(
      tokenPool,
      interfaces.USDCTokenPoolProxy_v2_0,
      this.provider,
    ) as unknown as TypedContract<typeof USDCTokenPoolProxy_2_0_ABI>
    // USDCTokenPoolProxy.LockOrBurnMechanism: 3 = LOCK_RELEASE, 4 = CCV
    switch (Number(await proxy.getLockOrBurnMechanism(sourceChainSelector))) {
      case 3:
        return defaultAbiCoder.encode(['bytes4'], [USDC_LOCK_RELEASE_FLAG])
      case 4:
        return CCTP_V2_CCV_TAG
    }
  }

  /**
   * Pre-flight check that the token transfers in a message can execute on this (destination)
   * chain: a simulation of each destination pool's `releaseOrMint` (`eth_call` with `from` set to
   * the registered OffRamp; the registry-registered pool is the OffRamp's own callee, so proxy
   * pools — e.g. `USDCTokenPoolProxy` — are entered exactly like a real execution and forward to
   * their authorized-caller-gated children themselves). The pool runs its full
   * `_validateReleaseOrMint` before releasing, so this single simulation covers token support,
   * the inbound rate limit, RMN curses, source-pool wiring, mint/burn authority and liquidity
   * (see {@link simulateReleaseOrMint}). If the simulation reverts the message would strand on
   * the destination, so the send is blocked: a recognized revert becomes a specific typed error
   * and an unrecognized one becomes {@link CCIPDestExecutionRevertError}. Two cases are neither
   * pass nor block, surfaced as {@link CCIPDestSimulationUnavailableError}: an RPC/transport
   * failure that prevents a check from running (`'transport'`, transient — retry), and pools
   * whose `releaseOrMint` consumes offchain token data (CCTP attestation / bridge proof) that
   * doesn't exist pre-send (`'attestation-required'`, not transient — the check becomes possible
   * post-send, when `message.offchainTokenData` carries the real attestations).
   *
   * @throws {@link CCIPDestExecutionRevertError} when the `releaseOrMint` simulation reverts (the
   *   raw encoded revert is in `context.revert`; `isTransient` is set when the revert is one that
   *   recovers on its own — liquidity, rate/bridge limit, or RMN curse)
   * @throws {@link CCIPContractTypeInvalidError} when the registered pool is not CCIP-compatible
   * @throws {@link CCIPDestSimulationUnavailableError} when a check could not be performed at all
   *   (RPC/transport error, or attestation-consuming pool pre-send)
   */
  override async checkExecute(opts: {
    offRamp: string
    message: Pick<EstimateMessageInput, 'sourceChainSelector' | 'tokenAmounts' | 'finality'> &
      Partial<
        Pick<
          EstimateMessageInput,
          'receiver' | 'sender' | 'offchainTokenData' | 'tokenReceiver' | 'onRampAddress'
        >
      >
  }): Promise<true> {
    const { offRamp, message } = opts

    // OffRamp lane gates first — cheap view reads, definitive on-chain conditions the pool-direct
    // simulation bypasses (it never enters the OffRamp): source lane enabled, and the sending
    // OnRamp among the OffRamp's allowed onRamps. 1.2/1.5 configs carry no `isEnabled` (lane
    // existence was already proven by resolving this offRamp) — the gate no-ops there.
    const offRampConfig = await this.getOffRampConfig(offRamp, message.sourceChainSelector).catch(
      (err: unknown) => {
        // 1.2/1.5 configs raise this typed error when the offRamp serves a DIFFERENT source
        // chain — a definitive wrong-lane verdict, not a transport failure
        if (err instanceof CCIPSourceChainUnsupportedError) throw err
        return undefined // best-effort: transport failures don't outweigh the sim's own checks
      },
    )
    if (offRampConfig) {
      if ('isEnabled' in offRampConfig && offRampConfig.isEnabled === false)
        throw new CCIPSourceChainUnsupportedError(message.sourceChainSelector, {
          context: {
            offRamp,
            reason: 'SourceChainNotEnabled',
            network: this.network.name,
          },
        })
      if (
        message.onRampAddress &&
        offRampConfig.onRamps.length &&
        !offRampConfig.onRamps.some((o) => o.toLowerCase() === message.onRampAddress!.toLowerCase())
      )
        throw new CCIPSourceChainUnsupportedError(message.sourceChainSelector, {
          context: {
            offRamp,
            reason: 'InvalidOnRamp',
            onRampAddress: message.onRampAddress,
            allowedOnRamps: offRampConfig.onRamps,
            network: this.network.name,
          },
        })
    }

    // generic layer: inbound rate limits + LockRelease liquidity, with their own typed errors
    // (CCIPRateLimitExceededError, CCIPInsufficientBalanceError, CCIPTokenPoolChainConfigNotFoundError)
    let deferred: CCIPError | undefined
    try {
      await super.checkExecute(opts)
    } catch (err) {
      // The generic LockRelease check reads the wrong holder for *AndProxy pools
      // (liquidity lives on the previousPool). The releaseOrMint simulation uses the
      // pool's own liquidity and rate-limit rules, so defer both verdicts to it.
      // Re-raise the generic error if the simulation cannot check that token.
      if (
        (err instanceof CCIPInsufficientBalanceError ||
          err instanceof CCIPRateLimitExceededError) &&
        message.receiver
      ) {
        deferred = err
      } else if (err instanceof CCIPError) {
        // typed SDK errors are definitive verdicts of their own — never "transient unavailable"
        throw err
      } else {
        const revertData = getErrorData(err)
        if (!revertData)
          throw new CCIPDestSimulationUnavailableError('transport', {
            cause: err instanceof Error ? err : undefined,
            context: { offRamp, stage: 'config-read', network: this.network.name },
          })
        throw new CCIPDestExecutionRevertError(describeRevert(revertData), {
          cause: err instanceof Error ? err : undefined,
          isTransient: false,
          context: {
            revert: revertData,
            offRamp,
            stage: 'config-read',
            sourceChainSelector: message.sourceChainSelector.toString(),
            network: this.network.name,
          },
        })
      }
    }

    // without a receiver the ReleaseOrMintInV1 input is not constructible; nothing more to check
    if (!message.receiver) return true

    // The OFFRAMP's version decides the releaseOrMint dispatch the real execution will use:
    // v1.x OffRamps always call the 1-arg overload (they only probe CCIP_POOL_V1), regardless of
    // what the pool additionally implements; only 2.0 OffRamps prefer IPoolV2. Memoized (already
    // fetched by getOffRampConfig above); tolerate failure.
    const offRampVersion = message.tokenAmounts?.length
      ? (await this.typeAndVersion(offRamp).catch(() => undefined))?.[1]
      : undefined

    let registry
    for (const [i, ta] of (message.tokenAmounts ?? []).entries()) {
      const token = 'destTokenAddress' in ta ? ta.destTokenAddress : ta.token
      if (!token || token.match(/^(0x)?0*$/i)) continue
      // Resolve the pool from the TokenAdminRegistry — both to simulate against and as the
      // token-support check: a token with no registered pool can never be released on this
      // destination, so the transfer would strand. Hard block rather than skip.
      registry ??= await this.getTokenAdminRegistryFor(offRamp)
      const { tokenPool } = await this.getRegistryTokenConfig(registry, token)
      if (!tokenPool) throw new CCIPTokenNotInRegistryError(token, registry)
      // Memoized; tolerate failure (non-contract, transport) — downstream ERC165 probing and its
      // typed errors then decide, exactly as if no typeAndVersion were available.
      const poolTypeAndVersion = await this.typeAndVersion(tokenPool).catch(() => undefined)

      // sourcePoolData: real messages carry the source pool's `destPoolData` in `extraData`
      // (paired with a source-denominated amount); otherwise declare the amount as being in the
      // dest token's own decimals — the identity conversion, correct for every base-TokenPool
      // pool (their `_parseRemoteDecimals` treats it as the source decimals declaration).
      let sourcePoolData =
        'extraData' in ta && ta.extraData && getDataBytes(ta.extraData).length
          ? ta.extraData
          : undefined
      if (sourcePoolData === undefined) {
        // A multi-token pool checks the source token and the token identity metadata that only
        // the source pool's real pool data carries (the base checks above already read its
        // pauses, records and inbound bucket): a synthesized payload would false-block. Skip its
        // simulation; a verdict deferred for this token stands
        if (poolTypeAndVersion && isMultiTokenPoolType(poolTypeAndVersion[0])) continue
        if (
          poolTypeAndVersion?.[0] === 'USDCTokenPoolProxy' &&
          resolvePoolInterfaceHint(offRampVersion, poolTypeAndVersion) === 'IPoolV2'
        ) {
          // A 2.0 USDC proxy routes the 2-arg releaseOrMint on the payload's 4-byte tag and
          // reverts `InvalidMessageVersion` on anything else (e.g. the decimals default), so
          // without the source's real data (non-EVM sources; failed source simulation) the
          // payload is synthesized for the mechanism this proxy runs for the source chain.
          try {
            sourcePoolData = await this.getUsdcProxyInboundPoolData(
              tokenPool,
              message.sourceChainSelector,
            )
          } catch (err) {
            if (!getErrorData(err))
              throw (
                deferred ??
                new CCIPDestSimulationUnavailableError('transport', {
                  cause: err instanceof Error ? err : undefined,
                  context: { tokenPool, token, offRamp, network: this.network.name },
                })
              )
          }
          // no 2.0 inbound route to infer: skip the simulation rather than false-block (base
          // checks already ran; a verdict deferred for this token stands)
          if (sourcePoolData === undefined) continue
        } else {
          // the dest token's own (optional) view, else the pool's declared decimals, else the
          // family default — see resolveTokenDecimals
          const decimals = await resolveTokenDecimals(this, token, tokenPool!)
          sourcePoolData = defaultAbiCoder.encode(['uint256'], [decimals])
        }
      }

      // Attestation-consuming pools (USDC/CCTP v1.x, Lombard v1.x) decode offchain token data
      // that only exists after the send — simulating them with empty bytes would revert and
      // false-block a perfectly valid transfer. Without the real data the check is fundamentally
      // unavailable pre-send; with it (post-send/manual-exec, via `message.offchainTokenData`)
      // the simulation runs the real release path.
      const offchainTokenData = message.offchainTokenData?.[i]
        ? encodeEVMOffchainTokenData(message.offchainTokenData[i])
        : '0x'
      if (
        offchainTokenData === '0x' &&
        poolTypeAndVersion &&
        (this.constructor as typeof EVMChain).destPoolRequiresOffchainTokenData(
          offRampVersion,
          poolTypeAndVersion,
          sourcePoolData,
        )
      ) {
        // a deferred definitive verdict must never be downgraded to "inconclusive"
        if (deferred) throw deferred
        throw new CCIPDestSimulationUnavailableError('attestation-required', {
          context: {
            tokenPool,
            token,
            offRamp,
            typeAndVersion: poolTypeAndVersion[2],
            network: this.network.name,
          },
        })
      }

      // source pool: the message's own when present (proves the real wiring), else a remote pool
      // configured on the dest pool for this lane (v1.5.0 single-getRemotePool handled inside).
      // If the dest "pool" is not a real pool (no getRemotePools) the read throws — don't crash:
      // fall through to the simulation, whose ERC165 probe hard-blocks an incompatible pool.
      // Resolve the source pool address for the simulation. Prefer a caller-supplied one (the
      // wrapper fills it from source.simulateLockOrBurn for EVM sources); otherwise derive it from
      // the dest pool's configured remote pools.
      let knownSourcePool: string
      if ('sourcePoolAddress' in ta && ta.sourcePoolAddress) {
        knownSourcePool = ta.sourcePoolAddress
      } else {
        let remotePools: readonly string[] | undefined
        try {
          remotePools = (
            await this.getTokenPoolRemote(tokenPool, message.sourceChainSelector, { token })
          ).remotePools
        } catch (err) {
          // typed SDK errors (e.g. CCIPTokenPoolChainConfigNotFoundError — a definitive config
          // absence) are verdicts of their own, never transient transport failures
          if (err instanceof CCIPError) throw err
          const revertData = getErrorData(err)
          // No revert data => an RPC/transport failure; executability is undetermined => transient
          // so the caller retries — unless a definitive verdict was deferred to this simulation.
          if (!revertData)
            throw (
              deferred ??
              new CCIPDestSimulationUnavailableError('transport', {
                cause: err instanceof Error ? err : undefined,
                context: { tokenPool, token, offRamp, network: this.network.name },
              })
            )
          // On-chain revert reading the remote-pool config: the pool the registry points at cannot
          // resolve its source pools, so it can never release this transfer. Block now with the
          // actual revert — no point simulating releaseOrMint against a pool already known to be
          // unusable, nor fabricating a placeholder source pool just to make that sim fail.
          throw new CCIPDestExecutionRevertError(describeRevert(revertData), {
            cause: err instanceof Error ? err : undefined,
            isTransient: false,
            context: {
              revert: revertData,
              tokenPool,
              token,
              offRamp,
              amount: ta.amount.toString(),
              sourceChainSelector: message.sourceChainSelector.toString(),
              network: this.network.name,
            },
          })
        }
        const sourcePool = remotePools.at(-1)
        // Fail fast on a genuinely unwired lane: the read succeeded but no source pool is configured
        // on this dest pool for the source chain, so `releaseOrMint` would revert
        // `InvalidSourcePoolAddress`. Block now (same verdict, one fewer eth_call), carrying a
        // synthetic `InvalidSourcePoolAddress` revert so the raised error keeps the uniform shape
        // (raw revert in `context.revert`, parseable by the caller).
        if (!sourcePool) {
          const revert = interfaces.TokenPool_v2_0.encodeErrorResult('InvalidSourcePoolAddress', [
            ZeroHash,
          ])
          throw new CCIPDestExecutionRevertError(describeRevert(revert), {
            isTransient: false,
            context: {
              revert,
              tokenPool,
              token,
              offRamp,
              amount: ta.amount.toString(),
              sourceChainSelector: message.sourceChainSelector.toString(),
              network: this.network.name,
            },
          })
        }
        knownSourcePool = sourcePool
      }
      const bytes = getAddressBytes(knownSourcePool)
      const sourcePoolAddress = bytes.length < 32 ? zeroPadValue(bytes, 32) : hexlify(bytes)

      const poolInterface = resolvePoolInterfaceHint(offRampVersion, poolTypeAndVersion)
      try {
        await simulateReleaseOrMint({
          provider: this.provider,
          pool: tokenPool,
          offRamp,
          finality: message.finality,
          poolInterface,
          input: {
            originalSender: message.sender,
            remoteChainSelector: message.sourceChainSelector,
            // the OffRamp releases to the token receiver (per-token on v2.0 messages, else the
            // v3 extraArgs tokenReceiver), not the message receiver, when one is set
            receiver:
              ('tokenReceiver' in ta && nonZeroBytes(ta.tokenReceiver)) ||
              nonZeroBytes(message.tokenReceiver) ||
              message.receiver,
            sourceDenominatedAmount: ta.amount,
            localToken: token,
            sourcePoolAddress,
            sourcePoolData,
            offchainTokenData,
          },
        })
      } catch (err) {
        // Typed SDK errors pass through untouched — notably CCIPContractTypeInvalidError: a pool
        // supporting neither IPoolV2 nor CCIP_POOL_V1 means the dest OffRamp would revert
        // `NotACompatiblePool` on execution, a guaranteed stuck. Hard block.
        if (err instanceof CCIPError) throw err

        const revertData = getErrorData(err)
        // No revert data => the eth_call could not be performed at all (RPC/transport failure),
        // not a destination-execution verdict. Executability is undetermined, so surface a
        // transient error telling the caller to retry — never fabricate a pass or a hard block —
        // unless a definitive verdict was deferred to this simulation.
        if (!revertData)
          throw (
            deferred ??
            new CCIPDestSimulationUnavailableError('transport', {
              cause: err instanceof Error ? err : undefined,
              context: { tokenPool, token, offRamp, network: this.network.name },
            })
          )

        // The releaseOrMint eth_call reverted, so the message would NOT execute on the
        // destination — a revert is a revert, so the send is always blocked regardless of whether
        // the SDK recognizes the error. One typed error carries the raw encoded revert (for the
        // caller to parse with EVMChain.parse) plus a best-effort decoded name in the message;
        // isTransient flags reverts that recover on their own (liquidity/rate-limit/curse).
        throw new CCIPDestExecutionRevertError(describeRevert(revertData), {
          cause: err instanceof Error ? err : undefined,
          isTransient: isTransientReleaseOrMintRevert(revertData),
          context: {
            revert: revertData,
            tokenPool,
            token,
            offRamp,
            amount: ta.amount.toString(),
            sourceChainSelector: message.sourceChainSelector.toString(),
            network: this.network.name,
          },
        })
      }
      // this token's simulation passed — the oracle superseded any verdict deferred for it
      if (deferred?.context['token'] === token) deferred = undefined
    }
    // a deferred verdict whose token never reached a passing simulation stands
    if (deferred) throw deferred
    return true
  }

  /** {@inheritDoc Chain.simulateLockOrBurn} */
  override async simulateLockOrBurn(opts: {
    onRamp: string
    destChainSelector: bigint
    token: string
    amount: bigint
    originalSender?: string
    receiver?: string
    tokenReceiver?: string
    tokenArgs?: string
    finality?: FinalityRequested
  }): Promise<{
    sourcePoolAddress: string
    destTokenAddress: string
    destPoolData: string
    destTokenAmount: bigint
  }> {
    const registry = await this.getTokenAdminRegistryFor(opts.onRamp, opts.destChainSelector)
    const { tokenPool } = await this.getRegistryTokenConfig(registry, opts.token)
    if (!tokenPool) throw new CCIPTokenNotInRegistryError(opts.token, registry)
    const poolTypeAndVersion = await this.typeAndVersion(tokenPool).catch(() => undefined)
    // The ONRAMP's version decides the lockOrBurn dispatch the real send will use: v1.x OnRamps
    // always call the 1-arg overload (a migrated 2.0 proxy pool then routes its legacy
    // mechanism), only 2.0 OnRamps use IPoolV2. Memoized; tolerate failure.
    const onRampVersion = (await this.typeAndVersion(opts.onRamp).catch(() => undefined))?.[1]
    // OnRamp rule: `lockOrBurnIn.receiver = tokenReceiver.length > 0 ? tokenReceiver : receiver`
    const receiverBytes = getAddressBytes(
      nonZeroBytes(opts.tokenReceiver) ?? opts.receiver ?? opts.originalSender ?? opts.onRamp,
    )
    const simOpts = {
      provider: this.provider,
      pool: tokenPool,
      onRamp: opts.onRamp,
      finality: opts.finality,
      tokenArgs: opts.tokenArgs,
      poolInterface: resolvePoolInterfaceHint(onRampVersion, poolTypeAndVersion),
      input: {
        receiver:
          receiverBytes.length < 32 ? zeroPadValue(receiverBytes, 32) : hexlify(receiverBytes),
        remoteChainSelector: opts.destChainSelector,
        originalSender: opts.originalSender ?? opts.onRamp,
        amount: opts.amount,
        localToken: opts.token,
      },
    }
    // In production the Router transfers the tokens to the pool before calling lockOrBurn, so the
    // pool holds the amount when it locks/burns. Simulate that by overriding the pool's token
    // balance up front — running without it reproduces an empty-pool state that never occurs
    // on-chain (and burn pools burn from their own balance). `findBalancesSlot` resolves standard
    // ERC20 (slot 0), USDC (slot 9) and OpenZeppelin ERC-7201 / proxy layouts; best-effort — if a
    // token's balance slot is outside all of those, proceed without the override.
    const balancesSlot = await findBalancesSlot(opts.token, this.provider).catch(() => undefined)
    let result
    try {
      result = await simulateLockOrBurn_({
        ...simOpts,
        ...(balancesSlot !== undefined && {
          stateOverrides: {
            [opts.token]: {
              stateDiff: {
                [solidityPackedKeccak256(['uint256', 'uint256'], [tokenPool, balancesSlot])]:
                  toBeHex(opts.amount, 32),
              },
            },
          },
        }),
      })
    } catch (err) {
      // A decoded on-chain revert from `_validateLockOrBurn` is a definitive source-side verdict:
      // the real ccipSend would revert the same way (sender allowlist, outbound rate limit,
      // finality gate, chain not allowed). Surface it typed so callers block the send. EXCEPT
      // balance/allowance reverts: the pool's token balance is only best-effort state-overridden
      // (`findBalancesSlot` can miss exotic layouts), so those prove nothing about the real send
      // — rethrow raw for the caller's best-effort fallback, as for an RPC-rewritten caller.
      // Same for transport errors (no revert data) and typed SDK errors (already verdicts).
      if (err instanceof CCIPError) throw err
      const revertData = getErrorData(err)
      if (revertData && !isLockOrBurnSimulationArtifact(revertData, opts.onRamp)) {
        throw new CCIPSourcePoolRevertError(describeRevert(revertData), {
          cause: err instanceof Error ? err : undefined,
          isTransient: isTransientReleaseOrMintRevert(revertData),
          context: {
            revert: revertData,
            tokenPool,
            token: opts.token,
            onRamp: opts.onRamp,
            amount: opts.amount.toString(),
            destChainSelector: opts.destChainSelector.toString(),
            network: this.network.name,
          },
        })
      }
      throw err
    }
    return {
      sourcePoolAddress: tokenPool,
      destTokenAddress: result.destTokenAddress,
      destPoolData: result.destPoolData,
      destTokenAmount: result.destTokenAmount,
    }
  }

  /**
   * Resolve the CCVs the destination OffRamp will require for a candidate message, and whether its
   * finality is accepted, via the on-chain `getCCVsForMessage(bytes)` view (a read; no send). Builds the
   * MessageV1 candidate with {@link encodeMessageV1}; a rejected finality throws
   * {@link CCIPFinalityNotAllowedError} (decoded from the resolver's `InvalidRequestedFinality`).
   *
   * The required set is sender-scoped: pass the real `sender`, or an omitted one yields the lane-default
   * view. CCIP v2.0 lanes only.
   *
   * @param opts - Destination OffRamp (v2.0) address and the candidate message.
   * @returns `{ requiredCCVs, optionalCCVs, optionalThreshold }`.
   */
  override async getRequiredCCVs(opts: {
    offRamp: string
    message: GetRequiredCCVsMessage
  }): Promise<GetRequiredCCVsResult> {
    const { offRamp, message } = opts
    const firstToken = message.destTokenAmounts?.[0]
    let tokenTransfer: MessageV1TokenTransfer | undefined
    if (firstToken) {
      const destTokenAddress = firstToken.token ?? firstToken.destTokenAddress
      if (destTokenAddress != null) {
        tokenTransfer = {
          amount: firstToken.amount,
          destTokenAddress: getAddress(destTokenAddress),
          extraData: firstToken.extraData,
        }
      }
    }
    const encoded = encodeMessageV1({
      sourceChainSelector: message.sourceChainSelector,
      destChainSelector: this.network.chainSelector,
      ccipReceiveGasLimit: Number(message.ccipReceiveGasLimit ?? message.gasLimit ?? 0),
      finality: toBeHex(encodeFinality(message.finality ?? 'finalized'), 4),
      // Source-side addresses are in the source family's format, left-padded to 32 bytes (EVM
      // abi.encode(address), Solana/Aptos/Sui raw 32B, TON 36B unpadded); dest-side receiver is raw 20 bytes.
      sender: message.sender ? encodeAddressToEvm(message.sender) : ZeroHash,
      receiver: getAddress(message.receiver),
      data: message.data != null ? hexlify(message.data) : '0x',
      tokenTransfer,
    })
    const contract = new Contract(
      offRamp,
      interfaces.OffRamp_v2_0,
      this.provider,
    ) as unknown as TypedContract<typeof OffRamp_2_0_ABI>
    try {
      const ccvs = await contract.getCCVsForMessage(encoded)
      const [requiredCCVs, optionalCCVs, optionalThreshold] = ccvs.map(
        resultToObject,
      ) as unknown as CleanAddressable<typeof ccvs>
      return { requiredCCVs, optionalCCVs, optionalThreshold: Number(optionalThreshold) }
    } catch (err) {
      if (isError(err, 'CALL_EXCEPTION')) {
        const parsed = err.data ? interfaces.OffRamp_v2_0.parseError(err.data) : null
        if ((err.revert?.name ?? parsed?.name) === 'InvalidRequestedFinality') {
          const args = err.revert?.args ?? parsed?.args
          const receiverAllowed = args ? String(args[1]) : '0x00000000'
          throw new CCIPFinalityNotAllowedError(
            message.finality ?? 'finalized',
            decodeFinalityAllowed(receiverAllowed),
            {
              context: {
                source: networkInfo(message.sourceChainSelector).name,
                sender: message.sender,
                dest: this.network.name,
                receiver: message.receiver,
              },
            },
          )
        }
        // getCCVsForMessage exists only on a v2.0 OffRamp; an older OffRamp reverts with no data.
        // Probe the version to surface a clear error rather than a raw CALL_EXCEPTION.
        const tv = await this.typeAndVersion(offRamp).catch(() => null)
        if (tv && (!tv[0].includes('OffRamp') || tv[1] < CCIPVersion.V2_0))
          throw new CCIPVersionUnsupportedError(tv[2] || offRamp, {
            context: { offRamp, dest: this.network.name },
          })
      }
      throw err
    }
  }

  /** {@inheritDoc Chain.estimateReceiveExecution} */
  override async estimateReceiveExecution(
    opts: Parameters<NonNullable<Chain['estimateReceiveExecution']>>[0],
  ): Promise<number> {
    let opts_, destRouter
    if (!('offRamp' in opts)) {
      const { message, metadata } = await this.getMessageById(opts.messageId)

      const offRamp =
        ('offRampAddress' in message && message.offRampAddress) ||
        metadata?.offRamp ||
        (await this.apiClient!.getExecutionInput(opts.messageId)).offRamp
      destRouter = await this.getRouterForOffRamp(offRamp, message.sourceChainSelector)
      opts_ = {
        offRamp,
        message: {
          ...message,
          destTokenAmounts: await Promise.all(
            message.tokenAmounts.map((tokenAmount) =>
              getDestTokenAmount({ dest: this, offRamp, tokenAmount }),
            ),
          ),
        },
      }
    } else {
      destRouter = await this.getRouterForOffRamp(opts.offRamp, opts.message.sourceChainSelector)
      opts_ = {
        ...opts,
        message: {
          messageId: hexlify(randomBytes(32)),
          ...opts.message,
          destTokenAmounts: await Promise.all(
            (opts.message.tokenAmounts ?? []).map((tokenAmount) =>
              getDestTokenAmount({ dest: this, offRamp: opts.offRamp, tokenAmount }),
            ),
          ),
        },
      }
    }

    // v2 finality gate via the OffRamp getCCVsForMessage resolver. Skipped for token-only transfers
    // (OffRamp._isTokenOnlyTransfer delegates their finality to the pool). Best-effort: the finality
    // rejection propagates; any other failure (non-v2 lane, transient RPC) is swallowed so the estimate
    // still returns.
    if (
      'finality' in opts_.message &&
      opts_.message.finality &&
      opts_.message.finality !== 'finalized' &&
      !isTokenOnlyEstimate(opts_.message)
    ) {
      try {
        await this.getRequiredCCVs({ offRamp: opts_.offRamp, message: opts_.message })
      } catch (err) {
        if (err instanceof CCIPFinalityNotAllowedError) throw err
        this.logger.debug(
          'CCV/finality preflight unavailable; continuing with gas estimate. Error:',
          err,
        )
      }
    }

    // token-only transfers never reach `ccipReceive`, so there is no execution gas to buy:
    // estimateExecGas would bill the calldata of a call that never happens, and the caller pays
    // for it when the estimate goes back out as extraArgs.gasLimit
    if (isTokenOnlyEstimate(opts_.message)) return 0

    return estimateExecGas({ provider: this.provider, router: destRouter, ...opts_ })
  }
}
