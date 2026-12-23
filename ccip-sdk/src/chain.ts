import { type BytesLike, dataLength, formatUnits, hexlify, isBytesLike, keccak256 } from 'ethers'
import type { PickDeep } from 'type-fest'

import { type LaneLatencyResponse, CCIPAPIClient } from './api/index.ts'
import type { UnsignedAptosTx } from './aptos/types.ts'
import type { CantonContractSelector, CantonRpcProvider, UnsignedCantonTx } from './canton/types.ts'
import {
  type FetchVerificationsOpts,
  fetchVerifications,
  getOnchainCommitReport,
} from './commits.ts'
import {
  CCIPApiClientNotAvailableError,
  CCIPArgumentInvalidError,
  CCIPChainFamilyMismatchError,
  CCIPExecTxRevertedError,
  CCIPFinalityNotAllowedError,
  CCIPInsufficientBalanceError,
  CCIPLaneConfigIncompleteError,
  CCIPLogsRequiresStartError,
  CCIPMessageNotVerifiedYetError,
  CCIPNotImplementedError,
  CCIPRateLimitExceededError,
  CCIPSourcePoolRevertError,
  CCIPTokenDecimalsInsufficientError,
  CCIPTokenPoolChainConfigNotFoundError,
  CCIPTokenTransferPausedError,
} from './errors/index.ts'
import type { UnsignedEVMTx } from './evm/types.ts'
import { calculateManualExecProof } from './execution.ts'
import {
  type EVMExtraArgsV1,
  type EVMExtraArgsV2,
  type ExtraArgs,
  type FinalityAllowed,
  type FinalityRequested,
  type GenericExtraArgsV3,
  type SVMExtraArgsV1,
  type SuiExtraArgsV1,
  encodeFinality,
  intersectFinalityAllowed,
  isFinalityAllowed,
} from './extra-args.ts'
import type { EstimateMessageInput, GetRequiredCCVsMessage, GetRequiredCCVsResult } from './gas.ts'
import type { LeafHasher } from './hasher/common.ts'
import { decodeMessageV1, decodeMessageV1Raw } from './messages.ts'
import { type NetworkInfo, type NetworkType, ChainFamily, networkInfo } from './networks.ts'
import {
  type GetOffchainTokenDataOpts,
  type TokenVerifier,
  CCTP_V2_CCV_TAG,
  getAttestedVersionTag,
  getLbtcPayloadHash,
  getOffchainTokenData,
  getTokenVerifierData,
  parseCctpV2ExtraData,
} from './offchain.ts'
import {
  getMessagesInBatch,
  getMessagesInRange,
  getMessagesInTx,
  waitFinalized,
} from './requests.ts'
import { DEFAULT_GAS_LIMIT } from './shared/constants.ts'
import type { UnsignedSolanaTx } from './solana/types.ts'
import type { UnsignedSuiTx } from './sui/types.ts'
import type { UnsignedTONTx } from './ton/types.ts'
import {
  type AnyMessage,
  type CCIPExecution,
  type CCIPMessage,
  type CCIPRequest,
  type CCIPVerifications,
  type ChainLog,
  type ChainTransaction,
  type CommitReport,
  type ExecutionInput,
  type ExecutionReceipt,
  type Lane,
  type LeanNumbers,
  type Logger,
  type MessageInput,
  type OffchainTokenData,
  type VerificationPolicy,
  type VerifierResult,
  type WithLogger,
  CCIPVersion,
  ExecutionState,
} from './types.ts'
import {
  getDataBytes,
  getSourceDecimalsFromExtraData,
  linkAbortSignals,
  parseTypeAndVersion,
  resolveTokenDecimals,
  scaleDecimals,
  util,
  withRetry,
} from './utils.ts'
import type { VerifierTransport } from './verifiers/transport.ts'

/** All valid field names for GenericExtraArgsV2. */
const V2_FIELDS = new Set(['gasLimit', 'allowOutOfOrderExecution'])

/** All valid field names for GenericExtraArgsV3. */
const V3_FIELDS = new Set([
  'gasLimit',
  'finality',
  'ccvs',
  'ccvArgs',
  'executor',
  'executorArgs',
  'tokenReceiver',
  'tokenArgs',
])

/** Throw {@link CCIPArgumentInvalidError} if any key in extraArgs is not in the allowed set. */
function assertNoUnknownFields(
  extraArgs: Partial<ExtraArgs>,
  allowed: Set<string>,
  variant: string,
): void {
  const unknown = Object.keys(extraArgs).filter((k) => k !== '_tag' && !allowed.has(k))
  if (unknown.length)
    throw new CCIPArgumentInvalidError(
      'extraArgs',
      `unknown field(s) for ${variant}: ${unknown.map((k) => JSON.stringify(k)).join(', ')}`,
    )
}

/** Check if extraArgs contains any V3-only fields (i.e. fields in V3 but not in V2). */
function hasV3ExtraArgs(extraArgs: Partial<ExtraArgs> | undefined): boolean {
  if (!extraArgs) return false
  return Object.keys(extraArgs).some((k) => V3_FIELDS.has(k) && !V2_FIELDS.has(k))
}

/**
 * Context for Chain class initialization.
 * Extends WithLogger with optional API client configuration.
 *
 * @example Default behavior (auto-create API client)
 * ```typescript
 * const chain = await EVMChain.fromUrl(rpcUrl, { logger })
 * await chain.getLaneLatency(destSelector) // Works - uses production API
 * ```
 *
 * @example Custom API endpoint
 * ```typescript
 * const api = CCIPAPIClient.fromUrl('https://staging-api.example.com', { logger })
 * const chain = await EVMChain.fromUrl(rpcUrl, { apiClient: api, logger })
 * ```
 *
 * @example Explicit opt-out (decentralized mode)
 * ```typescript
 * const chain = await EVMChain.fromUrl(rpcUrl, { apiClient: null, logger })
 * await chain.getLaneLatency(destSelector) // Throws CCIPApiClientNotAvailableError
 * ```
 */
export type ChainContext = WithLogger & {
  /**
   * Custom fetch implementation. When provided, it is used verbatim for all HTTP
   * requests on this chain and the built-in rate-limit/retry wrapper is NOT applied.
   * When omitted, a default per-endpoint rate-limited fetch (with adaptive throttle,
   * 429/Retry-After handling and retries) is installed automatically.
   */
  fetch?: typeof fetch

  /**
   * CCIP API client instance for lane information queries.
   *
   * - `undefined` (default): Creates CCIPAPIClient with {@link DEFAULT_API_BASE_URL}
   * - `string`: Creates CCIPAPIClient with provided URL
   * - `CCIPAPIClient`: Uses provided instance (allows custom URL, fetch, etc.)
   * - `null`: Disables API client entirely (getLaneLatency() will throw)
   *
   * Default: `undefined` (auto-create with production endpoint)
   */
  apiClient?: CCIPAPIClient | string | null

  /**
   * Retry configuration for API fallback operations.
   * Controls exponential backoff behavior for transient errors.
   * Default: DEFAULT_API_RETRY_CONFIG
   */
  apiRetryConfig?: ApiRetryConfig

  /**
   * Default CCIP v2 indexer base URLs for `getVerifications` (commit / CCV verifier
   * lookups), overriding the built-in public per-network defaults
   * ({@link MAINNET_INDEXER_URLS} / {@link TESTNET_INDEXER_URLS}). A per-call
   * `indexer` option still wins over this.
   *
   * Default: `undefined` (use the built-in public indexers for the chain's network)
   */
  verificationsIndexer?: readonly string[]

  /**
   * Transport for reading CCV attestations directly from the verifier endpoints passed as
   * `verifiers` to {@link Chain.getVerifications} / {@link Chain.execute}. The SDK owns the
   * verifier schema and when to call it; the transport only moves one call's bytes. Inject one to
   * reach endpoints the default can't, e.g. a native gRPC client for `grpc://` URLs.
   *
   * Default: `undefined` (use {@link grpcWebTransport}: grpc-web over `fetch`, for `http(s)://`
   * endpoints served by a grpc-web proxy)
   */
  verifierTransport?: VerifierTransport

  /**
   * Abort signal for cancelling in-flight requests and watch loops on this chain.
   * When the signal fires, the provider is destroyed and all active getLogs watch loops exit.
   */
  abort?: AbortSignal
} & WithCantonConfig

/**
 * Configuration for retry behavior with exponential backoff.
 */
export type ApiRetryConfig = {
  /** Maximum number of retry attempts for transient errors.*/
  maxRetries?: number

  /** Initial delay in milliseconds before the first retry. */
  initialDelayMs?: number

  /** Multiplier applied to delay after each retry (exponential backoff). Set to 1 for fixed delays. */
  backoffMultiplier?: number

  /** Maximum delay in milliseconds between retries (caps exponential growth). */
  maxDelayMs?: number

  /** Whether to respect the error's retryAfterMs hint when available. If true, uses max(calculated delay, error.retryAfterMs). */
  respectRetryAfterHint?: boolean
}

export const DEFAULT_API_RETRY_CONFIG: Required<ApiRetryConfig> = {
  maxRetries: 3,
  initialDelayMs: 1000,
  backoffMultiplier: 2,
  maxDelayMs: 30000,
  respectRetryAfterHint: true,
}

/**
 * An options object which may have Canton configuration
 */
export type WithCantonConfig = {
  cantonConfig?: CantonConfig
}

/**
 * SDK-side configuration for connecting to a Canton Ledger API and fetch CCIP
 * disclosures. The SDK consumes only what it's given: the {@link CantonRpcProvider}
 * (constructed by the embedder — the CLI builds one from its own `CantonCliConfig`)
 * plus the operational overrides below.
 */
export type CantonConfig = {
  /**
   * Canton RPC provider, supplying connectivity and JWT-authenticated requests.
   *
   * Required when constructing a chain via {@link CantonChain.fromUrl} — the
   * provider is built by the embedder (the CLI builds one from its own
   * `CantonCliConfig`). Optional when the provider is passed directly to
   * {@link CantonChain.fromProvider}: its context then only carries the
   * operational overrides below.
   */
  provider?: CantonRpcProvider

  /**
   * CCIP operator party.
   * Optional: overrides the network's default CCIP owner party; falls back to
   * the chain default when omitted.
   */
  ccipParty?: string

  /**
   * If enabled, CantonChain will not automatically create contracts and instead
   * throw an error if it encounters a missing contract.
   * CCIPSender, CCIPReceiver, PerPartyRouter
   *
   * Default: `false`
   */
  disableAutomaticContractCreation?: boolean

  /**
   * Optional mapping from a Canton RawInstanceAddress owner party to that
   * owner's EDS base URL, merged over (and overriding, per key) the SDK's
   * built-in per-network defaults. Supported keys:
   *
   * - a party ID, e.g. `'partyOwner::1220deadbeef…' => 'https://eds.other-owner.example.com'`:
   *   dedicated EDS base URL for that party
   * - `'{party}'`, e.g. `'{party}' => 'https://eds.example.com/{party}'`:
   *   URL template applied to any party without an explicit entry; the
   *   `{party}` placeholder is replaced with the resolved party (e.g. for
   *   DA Registry URLs embedding the party)
   * - `'*'`, e.g. `'*' => 'https://eds.example.com'`: plain fallback used when
   *   the party cannot be determined (e.g. an opaque hashed `InstanceAddress`)
   *
   * A value may also be a list of base URLs in failover order, e.g.
   * `'*' => ['https://eds-1.example.com', 'https://eds-2.example.com']`: a
   * request that fails with a network error, a timeout or a 5xx response is
   * retried on the next URL.
   */
  externalEdsUrlsByOwner?: Record<string, string | readonly string[]>

  /**
   * Optional mapping from a Canton instrument admin party to that admin's
   * Token Standard API base URL, merged over (and overriding, per key) the
   * SDK's built-in per-network defaults. Supports the same keys as
   * {@link externalEdsUrlsByOwner}: party IDs, the `'{party}'` URL template
   * (placeholder replaced with the resolved admin party, e.g. for DA Registry
   * URLs embedding the party) and the `'*'` plain fallback.
   */
  externalTokenStandardUrlsByOwner?: Record<string, string>

  /**
   * Optional base URL for a transaction indexer to fetch CCV verifications,
   * overriding the network's built-in default. A per-call `indexer` option
   * still wins over this.
   */
  indexerUrl?: string

  /**
   * Default gas limit for Canton → destination sends when `message.extraArgs.gasLimit` is omitted.
   * ccip-cli `--gas-limit` and `extraArgs.gasLimit` override this.
   */
  defaultSendGasLimit?: number | bigint

  /**
   * Optional Canton CCV instance addresses (hex hashes and/or raw `instanceId@party`).
   * Used for execute (EDS disclosures + receiver matching) and as the default for
   * Canton send `senderRequiredCCVs` when `extraArgs.ccvRawAddresses` is omitted.
   * CLI `-x ccvRawAddresses=…` overrides this list for send.
   */
  ccvs?: string[]
}

/**
 * Filter options for getLogs queries across chains.
 */
export type LogFilter = {
  /** Starting block number (inclusive). Required unless startTime is provided; explicit 0 is allowed. */
  startBlock?: number
  /** Starting Unix timestamp (inclusive). */
  startTime?: number
  /** Ending block number (inclusive). */
  endBlock?: number | 'finalized' | 'latest'
  /** Cursor hint for the exclusive upper end of iteration on chains that support it. */
  endBefore?: string
  /** watch mode: polls for new logs after fetching since start (required), until endBlock finality tag
   *  (e.g. endBlock=finalized polls only finalized logs); can be an AbortSignal to cancel loop
   */
  watch?: boolean | AbortSignal
  /** Contract address to filter logs by. */
  address?: string
  /** Topics to filter logs by. */
  topics?: (string | string[] | null)[]
  /** Page size for pagination. */
  page?: number
  /**
   * Restrict logs to contracts whose {@link Chain.typeAndVersion} matches any of these.
   *
   * Useful when filtering by topic alone (no `address`) would otherwise match logs from
   * many unrelated contract types — e.g. `ConfigSet` is emitted by OnRamp, OffRamp,
   * CommitStore, FeeQuoter, TokenPool, and PriceRegistry alike. Pass e.g. `['OnRamp']` to
   * keep only on-ramps.
   *
   * See {@link passesTypeAndVersion} for the exact matching rule. `undefined`/empty means
   * no restriction (default), and costs nothing — `typeAndVersion` is never called.
   */
  typeAndVersions?: readonly (string | RegExp)[]
  /**
   * Resume hint: the last log emitted by a previous getLogs call on the same
   * address/filter. Any subset of fields may be provided; each chain uses what it
   * can. Two layers of behavior:
   *
   * 1. Start floors (ALL chains — see {@link withSinceStart}): `blockNumber` and
   *    `blockTimestamp` stand in for `startBlock`/`startTime` — each effective floor
   *    is the LARGER of the explicitly requested bound and the hint's — so a `since`
   *    carrying either satisfies the start requirement on its own. Blocks/versions
   *    are always fetched and emitted complete.
   * 2. Block completeness: all chains implementations must guarantee all logs in
   *    some block are yielded in the same call before it returns.
   * 3. Exclusive resume (chains with a native per-log cursor): the hinted log itself
   *    is NOT re-emitted, and other logs in the same block/tx may also not be;
   *    some chains may attempt to yield logs in the same block or transaction, but
   *    from 2., the contract guarantees only that logs from the next block or tx on
   *    are emitted, so for an hermetic poller, it's safer to only ever pass
   *    the *last* finalized log in the previous call as `since` hint.
   *
   * The hint only ever RAISES the start floors — `startBlock` is the scan floor
   * (the scan never starts below it) and, when a `startBlock` exists, `startTime`
   * is evaluated at filter-time just before emitting. A stale, foreign or malformed
   * hint may be ignored (the usual walk runs). At-least-once is the only guarantee
   * all families share: dedupe by `(transactionHash, index)`.
   *
   * Cursors are FILTER-SCOPED: a hint produced by a NARROWER filter must never be
   * replayed on a wider one. Where the cursor is a per-block prefix (EVM), the wider
   * filter's earlier-index logs in the hinted block count as already emitted and are
   * SKIPPED — a loss, not a duplicate. The SDK cannot validate this: the hint carries
   * the log's own `topics`, never the breadth of the filter that produced it, so a
   * wide sweep and a narrow one over the same block hand out a byte-identical hint
   * while requiring opposite resume behavior (an address mismatch IS detectable and
   * is rejected; a topic-subset resume is not). Key each cursor by the filter that
   * produced it, and start a new filter from its own `startBlock`.
   *
   * Per-family resume — EVM/Solana/TON: the hinted block/tx streams whole and logs
   * at/before the hinted `index` are skipped (later same-block/same-tx logs still
   * flow; TON floors its v3 `/messages` fast path at the hint's created_lt). Aptos:
   * event `index` on single-topic streams, `blockNumber + 1` on multi-topic ones.
   * Sui: inclusive checkpoint floors (re-delivered). Canton: unsupported.
   */
  since?: Partial<
    Pick<
      ChainLog,
      'address' | 'blockNumber' | 'blockTimestamp' | 'transactionHash' | 'index' | 'topics'
    >
  >
}

/**
 * Merges a partial {@link LogFilter.since} hint into the requested start bounds:
 * each floor is the LARGER of the explicitly requested bound and the hint's
 * (`since.blockNumber` stands in for or raises `startBlock`, `since.blockTimestamp`
 * for `startTime`), so a `since` carrying either satisfies the start requirement on
 * its own. Non-finite or absent hint fields contribute nothing.
 *
 * The merged `startBlock` is the scan floor — the scan never starts below it — and
 * `startTime` is then evaluated at filter-time just before emitting (families do
 * this at their emission points; Sui floors at the max of both instead). Chain
 * cursor uses of `since` (TON's composite-hash lt, Solana's signature + per-log
 * index, Aptos's event sequence number, EVM's per-block index exclusion) read
 * `opts.since` directly and only ever raise these floors further.
 *
 * The returned `since` carries the hint minus its `tx` backref — never the full
 * {@link ChainLog} with its self-referencing transaction (and sibling logs), so a
 * retained hint doesn't pin whole transactions in memory.
 */
export function withSinceStart<
  T extends {
    startBlock?: number | bigint
    startTime?: number | bigint
    // Callers pass LeanNumbers<LogFilter>, whose mapped numeric fields widen to
    // number | bigint — the constraint must accept them on every field the
    // helper reads or writes (plain LogFilter fields would reject the callers).
    since?: LeanNumbers<LogFilter['since']>
  },
>(opts: T): T {
  if (!opts.since) return opts
  const { tx: _, ...since } = opts.since as NonNullable<LogFilter['since']> & { tx?: unknown }
  const block = Number(since.blockNumber)
  const timestamp = Number(since.blockTimestamp)
  return {
    ...opts,
    since,
    ...(Number.isFinite(block) &&
    block > 0 &&
    (opts.startBlock == null || block > Number(opts.startBlock))
      ? { startBlock: typeof opts.startBlock === 'bigint' ? BigInt(block) : block }
      : null),
    ...(Number.isFinite(timestamp) &&
    timestamp > 0 &&
    (opts.startTime == null || timestamp > Number(opts.startTime))
      ? { startTime: typeof opts.startTime === 'bigint' ? BigInt(timestamp) : timestamp }
      : null),
  }
}

/**
 * Token metadata information.
 */
export type TokenInfo = {
  /** Token symbol (e.g., "LINK"). */
  readonly symbol: string
  /** Number of decimals for the token. */
  readonly decimals: number
  /** Optional human-readable token name. */
  readonly name?: string
  /**
   * The token's UI multiplier, present only when the token supports ERC-8056 (Scaled UI Amount,
   * e.g. tokenized equities after a stock split). Read fresh on every call. Convert amounts with
   * {@link toUIAmount} and {@link fromUIAmount}; transfers, fees and rate limits stay in raw units.
   * CCIP does not synchronize multipliers between chains: convert an amount with the multiplier
   * of the token on the chain that holds it (e.g. the destination token for a received amount).
   */
  readonly uiMultiplier?: TokenUIMultiplier
}

/**
 * An ERC-8056 token's UI multiplier, with 18 decimals (`10n ** 18n` is 1x): the UI amount is
 * `raw * uiMultiplier / 1e18`.
 */
export type TokenUIMultiplier = {
  /** The multiplier in effect now. */
  readonly uiMultiplier: bigint
  /**
   * A scheduled change that has not taken effect yet. After `effectiveAt`, `uiMultiplier` is the
   * new value: read the token info again then. Best-effort: absent when the token does not
   * implement ERC-8056's pending-multiplier extension, or when the scheduled value is invalid.
   */
  readonly next?: {
    /** The scheduled multiplier. */
    readonly uiMultiplier: bigint
    /** When it takes effect, in unix seconds. */
    readonly effectiveAt: number
  }
}

/**
 * Block metadata returned by {@link Chain.getBlockInfo}.
 */
export type BlockInfo = {
  /** Block number (or slot, version, etc. depending on chain family). */
  readonly number: number
  /** Unix timestamp of the block in seconds. */
  readonly timestamp: number
}

/**
 * Per-token transfer fee computed by {@link Chain.getTotalFeesEstimate}.
 */
export type TokenTransferFee = {
  /** Amount deducted from the transferred token by the pool (amount * bps / 10_000).
   *  The recipient receives `amount - feeDeducted` on the destination chain. */
  feeDeducted: bigint
  /** The BPS rate applied (basis points, where 10_000 = 100%). */
  bps: number
}

/**
 * Token price returned by {@link Chain.getTokenPrice}.
 */
export type TokenPrice = {
  /** Price per whole token in the quote currency (USD by default, e.g., 9.11 for LINK at $9.11). */
  price: number
}

/**
 * Total fees estimate returned by {@link Chain.getTotalFeesEstimate}.
 */
export type TotalFeesEstimate = {
  /** Fee from Router.getFee(), denominated in the message's feeToken
   *  (native token when feeToken is omitted). */
  ccipFee: bigint
  /** Token transfer fee, present only when the message includes a token transfer. */
  tokenTransferFee?: TokenTransferFee
}

/**
 * Token transfer fee configuration returned by TokenPool v2.0 contracts.
 *
 * @remarks
 * Contains two fee dimensions per finality mode (default vs custom/FTF):
 * - A flat USD surcharge (in cents) added to the CCIP fee via FeeQuoter
 * - A BPS rate deducted directly from the transferred token amount by the pool
 *
 * "Default" fields apply when `finality` is `0` or `'finalized'` (standard finality).
 * "Custom" fields apply when `finality` is a block depth \> 0 (Faster-Than-Finality).
 */
export type TokenTransferFeeConfig = {
  /** Gas overhead added to the execution cost estimate for token transfers on the destination chain. */
  destGasOverhead: number
  /** Byte overhead added to the data availability cost estimate for token transfers. */
  destBytesOverhead: number
  /** USD surcharge (in cents) added to the CCIP fee under standard finality (`finality = 0` or `'finalized'`). */
  finalityFeeUSDCents: number
  /** USD surcharge (in cents) added to the CCIP fee under FTF (block depth `finality > 0`). */
  fastFinalityFeeUSDCents: number
  /** BPS rate deducted under standard finality (`0..9999`; 1 BPS = 0.01%, 10000 = 100% is invalid). */
  finalityTransferFeeBps: number
  /** BPS rate deducted under FTF (`0..9999`; 1 BPS = 0.01%, 10000 = 100% is invalid). */
  fastFinalityTransferFeeBps: number
  /** Whether token transfer fees are enabled for this pool. */
  isEnabled: boolean
}

/**
 * Options for fetching token transfer fee config as part of {@link Chain.getTokenPoolConfig}.
 */
export type TokenTransferFeeOpts = {
  /** Destination chain selector to query fee config for. */
  destChainSelector: bigint
  /** Requested finality ('finalized', 'safe' or block depth). */
  finality: FinalityRequested
  /** Hex-encoded bytes passed as tokenArgs to the pool contract. */
  tokenArgs: string
}

/**
 * Options for {@link Chain.getTokenPoolConfig}.
 *
 * @remarks
 * Set `destChainSelector` to also fetch the token transfer fee config for that destination;
 * `finality` defaults to `'finalized'` and `tokenArgs` to `'0x'`.
 */
export type TokenPoolConfigOpts = Partial<TokenTransferFeeOpts> & {
  /**
   * The local token whose configuration to read. Required for pools that serve multiple tokens
   * (multi-token pools), which otherwise throw {@link CCIPLocalTokenRequiredError}; ignored by
   * single-token pools.
   */
  token?: string
}

/** Options for {@link Chain.getTokenPoolRemotes} and {@link Chain.getTokenPoolRemote}. */
export type TokenPoolRemotesOpts = {
  /**
   * The local token whose remotes to read. Required for pools that serve multiple tokens
   * (multi-token pools), which otherwise throw {@link CCIPLocalTokenRequiredError}; ignored by
   * single-token pools.
   */
  token?: string
}

/** The `tokenReceiver` in a message's extra args (GenericExtraArgsV3), if set. */
function getExtraArgsTokenReceiver(extraArgs: unknown): string | undefined {
  if (!extraArgs || typeof extraArgs !== 'object' || !('tokenReceiver' in extraArgs)) return
  const { tokenReceiver } = extraArgs
  return typeof tokenReceiver === 'string' && tokenReceiver ? tokenReceiver : undefined
}

/**
 * The requested finality and token args in a message's extra args, as the pool reads them.
 * @param extraArgs - The message's extra args, if any.
 * @returns `finality` (default `'finalized'`) and hex `tokenArgs` (default `'0x'`).
 */
function getRequestedFinality(extraArgs: unknown): {
  finality: FinalityRequested
  tokenArgs: string
} {
  let finality: FinalityRequested = 'finalized'
  let tokenArgs = '0x'
  if (extraArgs && typeof extraArgs === 'object') {
    if ('finality' in extraArgs && extraArgs.finality != null)
      finality = extraArgs.finality as FinalityRequested
    if ('tokenArgs' in extraArgs && extraArgs.tokenArgs)
      tokenArgs = hexlify(extraArgs.tokenArgs as BytesLike)
  }
  return { finality, tokenArgs }
}

/**
 * Available lane feature keys.
 * These represent features or thresholds that can be configured per-lane.
 */
export const LaneFeature = {
  /**
   * Minimum block confirmations for Faster-Than-Finality (FTF).
   * - **absent**: the lane does not support FTF (pre-v2.0 lane).
   * - **0**: the lane supports FTF, but it is not enabled for this
   *   token (e.g. the token pool predates FTF, or FTF is configured
   *   to use default finality only).
   * - **\> 0**: FTF is enabled; this is the minimum number of block
   *   confirmations required to use it.
   */
  FINALITY_FAST: 'FINALITY_FAST',
  /**
   * Token supports "safe" finality option, aka Fast Confirmation Rule
   */
  FINALITY_SAFE: 'FINALITY_SAFE',
  /**
   * Rate limiter bucket state for the lane/token with default finality.
   */
  RATE_LIMITS: 'RATE_LIMITS',
  /**
   * Rate limiter bucket state when using a non-default finality mode (FTF or FCR).
   * Only meaningful when a non-default mode is available on this lane, i.e.
   * {@link LaneFeature.FINALITY_FAST} \> 0 OR {@link LaneFeature.FINALITY_SAFE} === true.
   * If absent, the default rate limits ({@link LaneFeature.RATE_LIMITS}) apply even when using a non-default finality mode.
   */
  FAST_RATE_LIMITS: 'FAST_RATE_LIMITS',
  /**
   * Whether the token's pool lets a transfer on this lane go through now: `'ok'`, `'paused'` (with
   * the pause scope and direction) or `'incomplete'` (with the missing config record types).
   * Present only when a `token` is given and it has a pool. Pools without lane-level pauses or
   * config records (single-token pools) always report `'ok'`; multi-token pools report their pauses
   * and missing records.
   */
  LANE_STATUS: 'LANE_STATUS',
} as const
/** Type representing one of the lane feature keys. */
export type LaneFeature = (typeof LaneFeature)[keyof typeof LaneFeature]

/**
 * Lane features record.
 * Maps feature keys to their values.
 */
export interface LaneFeatures extends Record<LaneFeature, unknown> {
  /** Minimum block confirmations for FTF. */
  FINALITY_FAST: number
  /** FCR/safe finality. */
  FINALITY_SAFE: true
  /** Rate limiter bucket state for the lane/token with default finality. */
  RATE_LIMITS: RateLimiterState
  /**
   * Rate limiter bucket state when using a non-default finality mode (FTF or FCR).
   * If absent, the default rate limits ({@link LaneFeatures.RATE_LIMITS}) apply even when using a non-default finality mode.
   */
  FAST_RATE_LIMITS: RateLimiterState
  /** Whether the token's pool lets a transfer on this lane go through now. */
  LANE_STATUS: LaneStatus
}

/**
 * A configuration record type of a token lane on a multi-token pool. A transfer needs one record of
 * each type for its lane; inbound transfers do not need `'fee'` and `'destOverhead'`.
 */
export type LaneRecordType =
  | 'connection'
  | 'remotePool'
  | 'rateLimit'
  | 'fee'
  | 'destOverhead'
  | 'security'

/**
 * Whether a token pool lets a transfer of a token on a lane go through now, for one direction.
 *
 * @remarks
 * - `'ok'`: no pause and no missing config record stops the transfer. Rate limits, finality and
 *   the token's own checks (e.g. a blocklist) can still reject it.
 * - `'paused'`: a pause stops it. `scope` is the broadest pause that applies: `'global'` (every
 *   token and chain of the pool's stores), `'chain'` (every token to or from the remote chain) or
 *   `'token'` (this token on every chain).
 * - `'incomplete'`: the lane lacks the listed config records, so the transfer reverts.
 */
export type LaneStatus =
  | { status: 'ok' }
  | {
      status: 'paused'
      scope: 'global' | 'token' | 'chain'
      direction: 'outbound' | 'inbound'
    }
  | { status: 'incomplete'; missing: LaneRecordType[] }

/** Compile-time helpers to keep {@link LaneFeature} and {@link LaneFeatures} in sync. */
type LaneFeatureKeysMatch_ = [LaneFeature] extends [keyof LaneFeatures]
  ? [keyof LaneFeatures] extends [LaneFeature]
    ? true
    : Exclude<keyof LaneFeatures, LaneFeature>
  : Exclude<LaneFeature, keyof LaneFeatures>
const _laneFeatureKeysMatch: LaneFeatureKeysMatch_ = true

/**
 * Ensure LaneFeatures remains assignable to Record\<LaneFeature, unknown\>
 * and does not declare extra keys beyond LaneFeature.
 */
const _laneFeaturesTypeCheck = null as unknown as LaneFeatures satisfies Record<
  LaneFeature,
  unknown
>

/**
 * Options for getBalance query.
 */
export type GetBalanceOpts = {
  /** Token address. Use null/undefined for native token balance. */
  token?: string | null
  /** Holder address to query balance for. */
  holder: string
}

/**
 * Rate limiter state for token pool configurations.
 *
 * @remarks
 * - Returns the rate limiter bucket state when rate limiting is **enabled**
 * - Returns `null` when rate limiting is **disabled** (unlimited throughput)
 *
 * @example Handling nullable state
 * ```typescript
 * const remote = await chain.getTokenPoolRemotes(poolAddress)
 * const state = remote['ethereum-mainnet'].inboundRateLimiterState
 *
 * if (state === null) {
 *   console.log('Rate limiting disabled - unlimited throughput')
 * } else {
 *   console.log(`Capacity: ${state.capacity}, Available: ${state.tokens}`)
 * }
 * ```
 */
export type RateLimiterState = {
  /** Current token balance in the rate limiter bucket. */
  tokens: bigint
  /** Maximum capacity of the rate limiter bucket. */
  capacity: bigint
  /** Rate at which tokens are replenished (tokens per second). */
  rate: bigint
} | null

/**
 * Remote token pool configuration for a specific destination chain.
 *
 * @remarks
 * Each entry represents the configuration needed to transfer tokens
 * from the current chain to a specific destination chain.
 *
 * The `fastOutboundRateLimiterState` and
 * `fastInboundRateLimiterState` fields are present only for
 * TokenPool v2.0+ contracts. These provide separate rate limits applied when
 * Faster-Than-Finality (FTF) or FCR (safe finality) is used.
 */
export type TokenPoolRemote = {
  /** Address of the remote token on the destination chain. */
  remoteToken: string
  /**
   * Addresses of remote token pools on the destination chain.
   *
   * @remarks
   * Multiple pools may exist for:
   * - Redundancy (failover if one pool is unavailable)
   * - Capacity aggregation across pools
   * - Version management (different pool implementations)
   */
  remotePools: string[]
  /** Outbound rate limiter state for tokens leaving this chain. */
  outboundRateLimiterState: RateLimiterState
  /** Inbound rate limiter state for tokens coming into this chain. */
  inboundRateLimiterState: RateLimiterState
  /**
   * Whether the pool lets transfers of the token go out to this remote chain now. Only pools with
   * lane-level pauses and config records (multi-token pools) report it.
   */
  outboundStatus?: LaneStatus
  /**
   * Whether the pool lets transfers of the token come in from this remote chain now. Only pools
   * with lane-level pauses and config records (multi-token pools) report it.
   */
  inboundStatus?: LaneStatus
} & (
  | {
      /** Outbound rate limiter state for tokens leaving this chain (FTF/FCR/v2). */
      fastOutboundRateLimiterState: RateLimiterState
      /** Inbound rate limiter state for tokens coming into this chain (FTF/FCR/v2). */
      fastInboundRateLimiterState: RateLimiterState
    }
  | object
)

/**
 * Token pool configuration returned by {@link Chain.getTokenPoolConfig}.
 *
 * @remarks
 * Contains the core configuration of a token pool including the token it manages,
 * the router it's registered with, and optionally its version identifier.
 */
export type TokenPoolConfig = {
  /** Address of the token managed by this pool. */
  token: string
  /** Address of the CCIP router this pool is registered with. */
  router: string
  /**
   * Version identifier string (e.g., "BurnMintTokenPool 1.5.1").
   *
   * @remarks
   * May be undefined for older pool implementations that don't expose this method.
   */
  typeAndVersion?: string
  /**
   * The decimals the pool declares for its token (`getTokenDecimals()`, pool v1.5.1+).
   *
   * @remarks
   * The authoritative source when the token doesn't implement the optional ERC-20
   * `decimals()` view — the pool uses exactly these decimals for its own conversion. Absent
   * for pools that predate `getTokenDecimals()` (v1.5.0 and earlier), which stay readable
   * without it.
   */
  decimals?: number
  /**
   * Token transfer fee configuration from the pool contract.
   * Only present when {@link TokenPoolConfigOpts.destChainSelector} is provided to
   * {@link Chain.getTokenPoolConfig} and the pool supports it (v2.0+).
   */
  tokenTransferFeeConfig?: TokenTransferFeeConfig
  /**
   * For Proxy TokenPools, the address of the previous pool implementation (if any).
   */
  previousPool?: string
  /**
   * For Proxy TokenPools, the typeAndVersion() string of the previous pool implementation (if any).
   */
  previousPoolTypeAndVersion?: string
  /**
   * For LockReleaseTokenPool v2+, the address of the associated LockBox contract; for a multi-token
   * pool, the lock box of a token with the Lock flavor.
   */
  lockBox?: string
  /**
   * For multi-token pools, the PoolConfigManager that holds the configuration of each token.
   */
  poolConfigManager?: string
  /**
   * For multi-token pools, the ConnectionPolicyStore behind {@link TokenPoolConfig.poolConfigManager}.
   * It stores the connection and remote pool records, token profiles and pauses, and emits their
   * configuration events.
   */
  connectionPolicyStore?: string
  /**
   * For multi-token pools, the FeePolicyStore behind {@link TokenPoolConfig.poolConfigManager}.
   * It stores the fee and destination overhead records, and emits their configuration events.
   */
  feePolicyStore?: string
  /**
   * For multi-token pools, the SecurityPolicyStore behind {@link TokenPoolConfig.poolConfigManager}.
   * It stores the rate limit and security (CCV and hook) records, and emits their configuration
   * and rate limit consumption events.
   */
  securityPolicyStore?: string
  /**
   * Min finalityDepth and finality flags for Faster-Than-Finality (FTF) and FCR (safe),
   * if TokenPool version \>= v2.0.0 and FTF is supported on this lane.
   * `finalityDepth=0` indicates FTF is supported but not enabled for this token;
   * `>0` indicates FTF is enabled with this many minimum confirmations.
   * `finalitySafe=true` indicates support for FCR/safe finality.
   */
} & Partial<FinalityAllowed>

/**
 * Token configuration from a TokenAdminRegistry, returned by {@link Chain.getRegistryTokenConfig}.
 *
 * @remarks
 * The TokenAdminRegistry tracks which administrator controls each token
 * and which pool is authorized to handle transfers.
 */
export type RegistryTokenConfig = {
  /** Address of the current administrator for this token. */
  administrator: string
  /** Address of pending administrator (if ownership transfer is in progress). */
  pendingAdministrator?: string
  /** Address of the token pool authorized to handle this token's transfers. */
  tokenPool?: string
}

/**
 * Minimum shape of the OnRamp configuration returned by {@link Chain.getOnRampConfig}.
 *
 * @remarks
 * Concrete subclasses return richer objects containing every field exposed by
 * the underlying contract (static config, dynamic config, and the per-destination
 * config) preserving the contract-native field names where possible. This base
 * interface only states the bare minimum properties guaranteed to be present
 * across all chain families.
 */
export interface OnRampConfig {
  /** Original (unparsed) typeAndVersion() string. */
  typeAndVersion: string
  /** selector of onramp's dest config */
  destChainSelector: bigint
  /** Router address connected to this OnRamp on the source chain. */
  router: string
  /** Address of the FeeQuoter contract for this OffRamp. */
  feeQuoter: string
}

/**
 * Minimum shape of the OffRamp configuration returned by {@link Chain.getOffRampConfig}.
 *
 * @remarks
 * Concrete subclasses return richer objects containing every field exposed by
 * the underlying contract (static config, dynamic config, and the per-source
 * config) preserving the contract-native field names where possible. This base
 * interface only states the bare minimum properties guaranteed to be present
 * across all chain families. Subclasses where the OffRamp accepts multiple
 * OnRamps (e.g. EVM v2.0) should additionally expose an `onRamps: string[]`
 * field; `onRamp` is then the most recent/canonical OnRamp in that list.
 */
export interface OffRampConfig {
  /** Original (unparsed) typeAndVersion() string. */
  typeAndVersion: string
  /** selector of offramp's source config */
  sourceChainSelector: bigint
  /** Router address connected to this OffRamp for this source chain. */
  router: string
  /**
   * Source OnRamp address (in source-family format) accepted by this OffRamp.
   * Concrete subclasses that support multiple OnRamps per source chain
   * (e.g. EVM v2.0) additionally expose `onRamps: string[]`.
   */
  onRamps: string[]
}

/**
 * Maps chain family to respective unsigned transaction type.
 */
export type UnsignedTx = {
  [ChainFamily.EVM]: UnsignedEVMTx
  [ChainFamily.Solana]: UnsignedSolanaTx
  [ChainFamily.Aptos]: UnsignedAptosTx
  [ChainFamily.TON]: UnsignedTONTx
  [ChainFamily.Sui]: UnsignedSuiTx
  [ChainFamily.Canton]: UnsignedCantonTx
  [ChainFamily.Unknown]: never
}

/**
 * Common options for {@link Chain.getFee}, {@link Chain.generateUnsignedSendMessage} and {@link Chain.sendMessage} methods.
 */
export type SendMessageOpts = {
  /** Router address on this chain */
  router: string
  /** Destination network selector. */
  destChainSelector: bigint
  /** Message to send. If `fee` is omitted, it'll be calculated */
  message: MessageInput
  /** Approve the maximum amount of tokens to transfer */
  approveMax?: boolean
}

/**
 * Extra sources of CCV verifications for a CCIP v2.0 message, beyond the CCIP API and indexers.
 * Consulted only where those leave the destination's CCV policy uncovered.
 */
export type VerificationSourcesOpts = {
  /**
   * Verifier endpoint URLs to read attestations from directly, tried in order until the policy is
   * covered. Each URL is passed verbatim to {@link ChainContext.verifierTransport}; the default
   * accepts `http(s)://` endpoints served by a grpc-web proxy in front of the verifier.
   */
  verifiers?: readonly string[]
  /**
   * Attestations obtained out of band, keyed by destination CCV address. They win over fetched
   * ones; the CCV's `verifyMessage` still decides their validity onchain.
   */
  ccvData?: Readonly<Record<string, BytesLike>>
}

/**
 * Common options for {@link Chain.generateUnsignedExecute} and {@link Chain.execute} methods.
 */
export type ExecuteOpts = (
  | {
      /** address of the OffRamp contract */
      offRamp: string
      /** input payload to execute message; contains proofs for v1 and verifications for v2 */
      input: ExecutionInput
    }
  | ({
      /**
       * messageId of message to execute; requires `apiClient`.
       * The SDK will fetch execution inputs (offRamp, proofs/verifications) from the CCIP API; for
       * a v2.0 message given `verifiers` or `ccvData`, it instead collects the verifications
       * against this destination's CCV policy (see {@link Chain.getVerifications}).
       */
      messageId: string
    } & VerificationSourcesOpts)
) & {
  /** gasLimit or computeUnits limit override for the ccipReceive call */
  gasLimit?: number
  /** For EVM (v1.5..v1.6), overrides gasLimit on tokenPool call */
  tokensGasLimit?: number
  /** Force execute transaction gasLimit/computeUnits (instead of estimating) */
  txGasLimit?: number
  /** For Solana, send report in chunks to OffRamp, to later execute */
  forceBuffer?: boolean
  /** For Solana, create and extend addresses in a lookup table before executing */
  forceLookupTable?: boolean
  /**
   * Canton destination only: explicit selector for the receiver contract that
   * executes the message (an `ICCIPReceiver` implementation).
   *
   * - `{ type: 'contractId', value }` — use the given ledger contract ID as-is.
   * - `{ type: 'instanceAddress', value }` — resolve by listing active
   *   `ICCIPReceiver` implementations and matching the interface view's
   *   `owner`/`instanceId` (accepts raw `instanceId@party` or hashed hex).
   * - `{ type: 'global' }` — use the Chainlink-operated
   *   `GlobalTokenSenderReceiver` contract (disclosures fetched from the EDS);
   *   only valid for pure token transfers.
   *
   * A plain string is also accepted as a shorthand (`#…` contract ID or
   * instance address). When omitted, the receiver is resolved automatically
   * from the message's finality and required CCVs.
   */
  receiverContract?: CantonContractSelector
}

/**
 * Works like an interface for a base Chain class, but provides implementation (which can be
 * specialized) for some basic methods
 */
export abstract class Chain<F extends ChainFamily = ChainFamily> {
  readonly network: NetworkInfo<F>
  logger: Logger
  /** CCIP API client (null if opted out) */
  readonly apiClient: CCIPAPIClient | null
  /** Retry configuration for API fallback operations (null if API client is disabled) */
  readonly apiRetryConfig: Required<ApiRetryConfig> | null
  /** Default CCIP v2 indexer base URLs for getVerifications (undefined → network defaults) */
  readonly verificationsIndexer?: readonly string[]
  /** Transport for direct verifier reads (undefined → grpc-web over `fetch`) */
  readonly verifierTransport?: VerifierTransport
  /**
   * Fires when the chain should tear down: either {@link Chain.destroy} was
   * called, or the ChainContext abort signal fired. Listeners registered with
   * `{ once: true }` therefore self-unregister on whichever condition happens
   * first, so no listener ever outlives its chain on a long-lived context.
   */
  readonly abort: AbortSignal

  /**
   * Base constructor for Chain class.
   * @param network - NetworkInfo object for the Chain instance
   * @param ctx - Optional context with logger and API client configuration
   * @throws {@link CCIPChainFamilyMismatchError} if network family doesn't match the Chain subclass
   */
  constructor(network: NetworkInfo, ctx?: ChainContext) {
    const {
      logger = console,
      apiClient,
      apiRetryConfig,
      verificationsIndexer,
      verifierTransport,
      abort,
    } = ctx ?? {}

    if (network.family !== (this.constructor as ChainStatic).family)
      throw new CCIPChainFamilyMismatchError(
        this.constructor.name,
        (this.constructor as ChainStatic).family,
        network.family,
      )
    this.network = network as NetworkInfo<F>
    this.logger = logger
    this.verificationsIndexer = verificationsIndexer
    this.verifierTransport = verifierTransport

    const ac = new AbortController()
    // Composite: `destroy()` aborts the inner controller, the context abort
    // fires the same signal directly. `once` listeners registered on
    // `this.abort` (e.g. provider teardown) are unregistered by EITHER path,
    // so a destroyed chain is not kept alive by a listener on a long-lived
    // context signal (see the reload-churn retention in ccip-o11y workers).
    this.abort = abort ? AbortSignal.any([ac.signal, abort]) : ac.signal
    this.destroy = ac.abort.bind(ac)

    // API client initialization: default enabled, null = explicit opt-out
    if (apiClient === null) {
      this.apiClient = null // Explicit opt-out
      this.apiRetryConfig = null // No retry config needed without API client
    } else if (apiClient && typeof apiClient !== 'string') {
      this.apiClient = apiClient // Use provided instance
      this.apiRetryConfig = { ...DEFAULT_API_RETRY_CONFIG, ...apiRetryConfig }
    } else {
      this.apiClient = CCIPAPIClient.fromUrl(apiClient, ctx) // default=undefined or provided string as URL
      this.apiRetryConfig = { ...DEFAULT_API_RETRY_CONFIG, ...apiRetryConfig }
    }
  }

  /** Cleanup method to release resources (e.g., close connections). */
  destroy: (reason?: unknown) => void;

  /** Custom inspector for Node.js util.inspect. */
  [util.inspect.custom]() {
    return `${this.constructor.name} { ${this.network.name} }`
  }

  /**
   * Fetch info (number and timestamp) for a given block or finality tag.
   * @param block - Block number, or tag like `'finalized'` or `'latest'`
   * @returns Block info with number and timestamp
   *
   * @throws {@link CCIPBlockNotFoundError} if block does not exist
   *
   * @example Get finalized block info
   * ```typescript
   * const chain = await EVMChain.fromUrl('https://eth-mainnet.example.com')
   * const info = await chain.getBlockInfo('finalized')
   * console.log(`Finalized block ${info.number} at ${new Date(info.timestamp * 1000).toISOString()}`)
   * ```
   */
  abstract getBlockInfo(block: number | bigint | 'finalized' | 'latest'): Promise<BlockInfo>

  /**
   * Fetch the timestamp of a given block.
   * @param block - Block number or finality tag
   * @returns Unix timestamp in seconds
   * @deprecated Use {@link Chain.getBlockInfo} instead.
   */
  async getBlockTimestamp(block: number | bigint | 'finalized' | 'latest'): Promise<number> {
    return (await this.getBlockInfo(block)).timestamp
  }

  /**
   * Fetch a transaction by its hash.
   *
   * @param hash - Transaction hash
   * @returns Promise resolving to generic transaction details
   *
   * @throws {@link CCIPTransactionNotFoundError} if transaction does not exist (transient)
   *
   * @example Fetch transaction details
   * ```typescript
   * const chain = await EVMChain.fromUrl('https://eth-mainnet.example.com')
   * try {
   *   const tx = await chain.getTransaction('0xabc123...')
   *   console.log(`Block: ${tx.blockNumber}, Timestamp: ${tx.timestamp}`)
   * } catch (err) {
   *   if (err instanceof CCIPTransactionNotFoundError && err.isTransient) {
   *     // Transaction may be pending
   *   }
   * }
   * ```
   */
  abstract getTransaction(hash: string): Promise<ChainTransaction>

  /**
   * Confirm a log tx is finalized or wait for it to be finalized.
   *
   * @param opts - Options containing the request, finality level, and optional cancel promise
   * @returns Some block info at or after tx finalization
   *
   * @throws {@link CCIPTransactionNotFinalizedError} if the transaction is not included (e.g., due to a reorg)
   *
   * @example Wait for message finality
   * ```typescript
   * const request = await source.getMessagesInTx(txHash)
   * try {
   *   await source.waitFinalized({ request: request[0] })
   *   console.log('Transaction finalized')
   * } catch (err) {
   *   if (err instanceof CCIPTransactionNotFinalizedError) {
   *     console.log('Transaction not yet finalized')
   *   }
   * }
   * ```
   */
  async waitFinalized(
    opts: {
      finality?: Parameters<Chain['getBlockInfo']>[0]
      abort?: AbortSignal
      /** How many blocks past the original tx blockNumber must be finalized
       *  without the tx reappearing before we declare it reorged out. Default: 10 */
      reorgSafetyBlocks?: number
      /** Delay in ms between block-height poller iterations. Default: 5000 */
      pollInterval?: number
    } & (
      | {
          /** @deprecated Prefer passing `log` directly to `opts` */
          request: LeanNumbers<
            PickDeep<
              CCIPRequest,
              `log.${'address' | 'blockNumber' | 'transactionHash' | 'topics' | 'blockTimestamp'}`
            >
          >
        }
      | {
          log: LeanNumbers<
            Pick<
              ChainLog,
              'address' | 'blockNumber' | 'transactionHash' | 'topics' | 'blockTimestamp'
            >
          >
        }
    ),
  ): Promise<Awaited<ReturnType<Chain['getBlockInfo']>> | undefined> {
    return waitFinalized(this, opts)
  }

  /**
   * An async generator that yields logs based on the provided options.
   * @param opts - Options object containing:
   *   - `startBlock`: fetch and generate logs forward starting from this block;
   *        required unless startTime is provided; explicit 0 is allowed
   *   - `startTime`: instead of a startBlock, a start timestamp may be provided;
   *        if either is provided, fetch logs forward from this starting point
   *   - `since`: a previous log (preferably the *last* finalized from a previous call),
   *        as log cursor; may be more efficient in some chains for paginating, and may
   *        replace `startTime` or `startBlock`
   *   - `endBlock`: a fixed block height, finality tag or negative finality depth to stop iteration
   *        at; defaults to `latest`
   *   - `endBefore`: optional hint signature for end of iteration, instead of endBlock
   *   - `address`: if provided, fetch logs for this address only (may be required in some
   *     networks/implementations)
   *   - `topics`: if provided, fetch logs for these topics only;
   *     if string[], it's assumed to be a list of topic0s (i.e. string[] or string[][0], event_ids);
   *     some networks/implementations may not be able to filter topics other than topic0s, so one may
   *     want to assume those are optimization hints, instead of hard filters, and verify results
   *   - `page`: if provided, try to use this page/range for batches
   *   - `watch`: true or cancellation promise, stream logs after initial catch-up until endBlock
   *       finality tag (e.g. 'finalized'); requires endBlock to be a finality tag
   * @returns An async iterable iterator of logs.
   * @throws {@link CCIPLogsWatchRequiresFinalityError} if watch mode is used without a finality endBlock tag
   * @throws {@link CCIPLogsRequiresStartError} if used without startBlock or startTime
   * @throws {@link CCIPLogsAddressRequiredError} if address is required but not provided (chain-specific)
   */
  abstract getLogs(opts: LeanNumbers<LogFilter>): AsyncIterableIterator<ChainLog>

  /**
   * Fetch all CCIP requests in a transaction.
   *
   * @param tx - ChainTransaction or txHash to fetch requests from
   * @returns Promise resolving to CCIP messages in the transaction (at least one)
   *
   * @throws {@link CCIPTransactionNotFoundError} if transaction does not exist
   * @throws {@link CCIPMessageNotFoundInTxError} if no CCIPSendRequested events in tx
   *
   * @example Get messages from transaction
   * ```typescript
   * const chain = await EVMChain.fromUrl('https://eth-mainnet.example.com')
   * const requests = await chain.getMessagesInTx('0xabc123...')
   * for (const req of requests) {
   *   console.log(`Message ID: ${req.message.messageId}`)
   * }
   * ```
   */
  async getMessagesInTx(tx: string | ChainTransaction): Promise<CCIPRequest[]> {
    const txHash = typeof tx === 'string' ? tx : tx.hash
    try {
      if (typeof tx === 'string') tx = await this.getTransaction(tx)
      return getMessagesInTx(this, tx)
    } catch (err) {
      // if getTransaction or decoding fails, try API if available with retry
      // apiClient and apiRetryConfig are coupled: both exist or both are null
      if (this.apiClient && this.apiRetryConfig) {
        const apiRequests = await withRetry(
          async () => {
            const messageIds = await this.apiClient!.getMessageIdsInTx(txHash)
            if (messageIds.length === 0) {
              // Treat empty results as the original error condition
              throw err
            }
            return Promise.all(messageIds.map((id) => this.apiClient!.getMessageById(id)))
          },
          { ...this.apiRetryConfig, logger: this.logger },
        )
        if (apiRequests.length > 0) {
          return apiRequests
        }
      }
      throw err
    }
  }

  /**
   * Discover and decode CCIP messages within a block/slot/checkpoint range.
   *
   * @remarks
   * This is the range-scanning equivalent of {@link getMessagesInTx}. Results are
   * yielded in native log order (block number + log index for EVM, slot order for Solana).
   * Non-CCIP logs in the range are silently skipped.
   *
   * On Solana, the `address` parameter is required (router program address).
   * On EVM, it is optional but recommended for public RPCs that require address filtering.
   *
   * @param opts - {@link LogFilter} options (startBlock, endBlock, address, topics, page)
   * @returns Async iterator of {@link CCIPRequest} objects in native log order
   * @throws {@link CCIPChainFamilyUnsupportedError} if a pre-v1.6 message is found on a non-EVM chain
   * @throws {@link CCIPLogsAddressRequiredError} on Solana if `address` is not provided (thrown by underlying {@link Chain.getLogs})
   *
   * @see {@link getMessagesInBatch} - Batch discovery by sequence number range
   *
   * @example Scan a block range on EVM
   * ```typescript
   * for await (const request of chain.getMessagesInRange({
   *   startBlock: 1000000,
   *   endBlock: 1001000,
   *   address: '0xOnRampAddress...', // optional on EVM
   * })) {
   *   console.log(`seqNr=${request.message.sequenceNumber} dest=${request.lane.destChainSelector}`)
   * }
   * ```
   *
   * @see {@link getMessagesInTx} - Per-transaction message discovery
   */
  async *getMessagesInRange(
    opts: Parameters<Chain['getLogs']>[0],
  ): AsyncIterableIterator<CCIPRequest> {
    yield* getMessagesInRange(this, opts)
  }

  /**
   * Fetch a CCIP message by its unique message ID.
   *
   * @remarks
   * Uses the CCIP API to retrieve message details. The returned request includes
   * a `metadata` field with API-specific information.
   *
   * @example
   * ```typescript
   * const request = await chain.getMessageById(messageId)
   * console.log(`Sender: ${request.message.sender}`)
   *
   * if (request.metadata) {
   *   console.log(`Status: ${request.metadata.status}`)
   *   if (request.metadata.deliveryTime) {
   *     console.log(`Delivered in ${request.metadata.deliveryTime}ms`)
   *   }
   * }
   * ```
   *
   * @param messageId - The unique message ID (0x + 64 hex chars)
   * @param _opts - Optional: `onRamp` hint for non-EVM chains
   * @returns CCIPRequest with `metadata` populated from API
   * @throws {@link CCIPApiClientNotAvailableError} if API disabled
   * @throws {@link CCIPMessageIdNotFoundError} if message not found
   * @throws {@link CCIPOnRampRequiredError} if onRamp is required but not provided
   * @throws {@link CCIPHttpError} if API request fails
   */
  async getMessageById(
    messageId: string,
    _opts?: { page?: number; onRamp?: string },
  ): Promise<CCIPRequest> {
    if (!this.apiClient) throw new CCIPApiClientNotAvailableError()
    // apiClient and apiRetryConfig are coupled: both exist or neither does
    return withRetry(() => this.apiClient!.getMessageById(messageId), {
      ...this.apiRetryConfig!,
      logger: this.logger,
    })
  }

  /**
   * Fetches all CCIP messages contained in a given commit batch.
   * To be implemented for chains supporting CCIPVersion v1.6.0 and earlier
   *
   * @param request - CCIPRequest to fetch batch for
   * @param range - batch range \{ minSeqnr, maxSeqNr \}, e.g. from {@link CommitReport}
   * @param opts - Optional parameters (e.g., `page` for pagination width)
   * @returns Array of messages in the batch
   *
   * @throws {@link CCIPMessageBatchIncompleteError} if not all messages in range could be fetched
   *
   * @example Get all messages in a batch
   * ```typescript
   * const verifications = await dest.getVerifications({ offRamp, request })
   * const messages = await source.getMessagesInBatch(request, verifications.report)
   * console.log(`Found ${messages.length} messages in batch`)
   * ```
   */
  getMessagesInBatch<
    R extends PickDeep<
      CCIPRequest,
      | 'lane'
      | `log.${'topics' | 'address' | 'blockNumber' | 'blockTimestamp'}`
      | 'message.sequenceNumber'
    >,
  >(
    request: R,
    range: Pick<CommitReport, 'minSeqNr' | 'maxSeqNr'>,
    opts?: { page?: number },
  ): Promise<R['message'][]> {
    return getMessagesInBatch(this, request, range, opts)
  }

  /**
   * Fetch input data needed for executing messages
   * Should be called on the *source* instance
   * @param opts - getExecutionInput options containing request and verifications
   * @returns `input` payload to be passed to {@link execute}
   * @see {@link execute} - method to execute a message
   */
  async getExecutionInput({
    request,
    verifications,
    ...opts
  }: {
    request: CCIPRequest
    verifications: CCIPVerifications
  } & Pick<LogFilter, 'page'>): Promise<ExecutionInput> {
    if ('verifications' in verifications) {
      // >=v2 verifications is enough for execution
      return { encodedMessage: await this.resolveEncodedMessage(request), ...verifications }
    }
    // other messages in same batch are available from `source` side;
    // not needed for chain families supporting only >=v2
    const messagesInBatch = await this.getMessagesInBatch(request, verifications.report, opts)
    const execReportProof = calculateManualExecProof(
      messagesInBatch,
      request.lane,
      request.message.messageId,
      verifications.report.merkleRoot,
      this,
    )
    const offchainTokenData = await this.getOffchainTokenData(request)
    return {
      ...execReportProof,
      message: request.message,
      offchainTokenData,
    } as ExecutionInput
  }

  /**
   * Fetch typeAndVersion for a given CCIP contract address.
   *
   * @param address - CCIP contract address
   * @returns Promise resolving to tuple:
   *   - `type` - Parsed type of the contract, e.g. `OnRamp`
   *   - `version` - Parsed version of the contract, e.g. `1.6.0`
   *   - `typeAndVersion` - Original (unparsed) typeAndVersion() string
   *   - `suffix` - Suffix of the version, if any (e.g. `-dev`)
   *
   * @throws {@link CCIPTypeVersionInvalidError} if typeAndVersion string cannot be parsed
   *
   * @example Check contract version
   * ```typescript
   * const [type, version] = await chain.typeAndVersion(contractAddress)
   * console.log(`Contract: ${type} v${version}`)
   * if (version < '1.6.0') {
   *   console.log('Legacy contract detected')
   * }
   * ```
   */
  abstract typeAndVersion(
    address: string,
  ): Promise<[type: string, version: string, typeAndVersion: string, suffix?: string]>

  /**
   * Fetch the full OnRamp configuration for a given destination chain.
   *
   * @remarks
   * Returns a merged object containing every static (per-contract) and per-destination
   * field exposed by the underlying contract. Concrete subclasses (e.g. {@link EVMChain})
   * preserve the contract-native field names and return richer objects than the
   * {@link OnRampConfig} base interface declares — they may include extra fields
   * available only on specific versions.
   *
   * One OnRamp can serve more than one lane version to the same destination: a Solana 2.0
   * Router keeps its 1.6 lane config next to the 2.0 one. Give `opts.version` to select
   * the lane; families whose OnRamp serves one version only ignore it. The lane version is
   * not the contract version: the returned `typeAndVersion` always identifies the contract.
   *
   * @param onRamp - OnRamp contract address.
   * @param destChainSelector - Destination chain selector.
   * @param opts - Optional lane selection: `version` is the CCIP protocol version of the
   *   lane (e.g. `request.lane.version`). Default: the contract's own version.
   * @returns Merged OnRamp config — at minimum `router`, `type`, `version`, `typeAndVersion`.
   *
   * @throws {@link CCIPContractTypeInvalidError} if address is not an OnRamp.
   */
  abstract getOnRampConfig(
    onRamp: string,
    destChainSelector: bigint,
    opts?: { version?: CCIPVersion },
  ): Promise<OnRampConfig>

  /**
   * Fetch the full OffRamp configuration for a given source chain.
   *
   * @remarks
   * Returns a merged object containing every static (per-contract) and per-source
   * field exposed by the underlying contract. Concrete subclasses preserve the
   * contract-native field names and return richer objects than the
   * {@link OffRampConfig} base interface declares — they may include extra fields
   * available only on specific versions (e.g. EVM v2.0 exposes `onRamps: string[]`).
   *
   * @param offRamp - OffRamp contract address.
   * @param sourceChainSelector - Source chain selector.
   * @returns Merged OffRamp config — at minimum `router`, `onRamp`, `type`, `version`, `typeAndVersion`.
   *
   * @throws {@link CCIPContractTypeInvalidError} if address is not an OffRamp.
   */
  abstract getOffRampConfig(offRamp: string, sourceChainSelector: bigint): Promise<OffRampConfig>

  /**
   * Fetch the Router address set in OnRamp config.
   * Used to discover OffRamp connected to OnRamp.
   *
   * @remarks
   * Default implementation reads `.router` from {@link Chain.getOnRampConfig}; subclasses
   * generally need not override this.
   *
   * @param onRamp - OnRamp contract address
   * @param destChainSelector - Destination chain selector
   * @returns Promise resolving to Router address
   *
   * @throws {@link CCIPContractTypeInvalidError} if address is not an OnRamp
   *
   * @example Get router from onRamp
   * ```typescript
   * const router = await chain.getRouterForOnRamp(onRampAddress, destSelector)
   * console.log(`Router: ${router}`)
   * ```
   */
  async getRouterForOnRamp(onRamp: string, destChainSelector: bigint): Promise<string> {
    return (await this.getOnRampConfig(onRamp, destChainSelector)).router
  }

  /**
   * Fetch the Router address set in OffRamp config.
   *
   * @remarks
   * Default implementation reads `.router` from {@link Chain.getOffRampConfig}; subclasses
   * generally need not override this.
   *
   * @param offRamp - OffRamp contract address
   * @param sourceChainSelector - Source chain selector
   * @returns Promise resolving to Router address
   *
   * @throws {@link CCIPContractTypeInvalidError} if address is not an OffRamp
   *
   * @example Get router from offRamp
   * ```typescript
   * const router = await chain.getRouterForOffRamp(offRampAddress, sourceSelector)
   * console.log(`Router: ${router}`)
   * ```
   */
  async getRouterForOffRamp(offRamp: string, sourceChainSelector: bigint): Promise<string> {
    return (await this.getOffRampConfig(offRamp, sourceChainSelector)).router
  }

  /**
   * Get the native token address for a Router.
   *
   * @param router - Router contract address
   * @returns Promise resolving to native token address (usually wrapped)
   *
   * @example Get wrapped native token
   * ```typescript
   * const weth = await chain.getNativeTokenForRouter(routerAddress)
   * console.log(`Wrapped native: ${weth}`)
   * ```
   */
  abstract getNativeTokenForRouter(router: string): Promise<string>

  /**
   * Fetch the OffRamps allowlisted in a Router.
   * Used to discover OffRamp connected to an OnRamp.
   *
   * @param router - Router contract address
   * @param sourceChainSelector - Source chain selector
   * @returns Promise resolving to array of OffRamp addresses
   *
   * @example Get offRamps for a source chain
   * ```typescript
   * const offRamps = await dest.getOffRampsForRouter(routerAddress, sourceSelector)
   * console.log(`Found ${offRamps.length} offRamp(s)`)
   * ```
   */
  abstract getOffRampsForRouter(router: string, sourceChainSelector: bigint): Promise<string[]>

  /**
   * Fetch the OnRamp registered in a Router for a destination chain.
   *
   * @param router - Router contract address
   * @param destChainSelector - Destination chain selector
   * @returns Promise resolving to OnRamp address
   *
   * @throws {@link CCIPLaneNotFoundError} if no lane exists to destination
   *
   * @example Get onRamp for destination
   * ```typescript
   * const onRamp = await source.getOnRampForRouter(routerAddress, destSelector)
   * console.log(`OnRamp: ${onRamp}`)
   * ```
   */
  abstract getOnRampForRouter(router: string, destChainSelector: bigint): Promise<string>

  /**
   * Fetch the OnRamps addresses set in OffRamp config.
   * Used to discover OffRamp connected to an OnRamp.
   *
   * @remarks
   * Default implementation reads from {@link Chain.getOffRampConfig}; if the concrete
   * config exposes an `onRamps: string[]` (e.g. EVM v2.0 with multiple historical
   * OnRamps), it is returned as-is; otherwise `[cfg.onRamp]` is returned.
   *
   * @param offRamp - OffRamp contract address
   * @param sourceChainSelector - Source chain selector
   * @returns Promise resolving to OnRamps addresses
   *
   * @example Get onRamp from offRamp config
   * ```typescript
   * const [onRamp] = await dest.getOnRampsForOffRamp(offRampAddress, sourceSelector)
   * console.log(`OnRamp: ${onRamp}`)
   * ```
   */
  async getOnRampsForOffRamp(offRamp: string, sourceChainSelector: bigint): Promise<string[]> {
    const cfg = await this.getOffRampConfig(offRamp, sourceChainSelector)
    return cfg.onRamps
  }

  /**
   * Fetch the TokenPool's token/mint.
   *
   * @param tokenPool - TokenPool address
   * @returns Promise resolving to token or mint address
   * @throws {@link CCIPLocalTokenRequiredError} if the pool serves multiple tokens, since a
   *   pool address alone does not select one of them
   *
   * @example Get token for pool
   * ```typescript
   * const token = await chain.getTokenForTokenPool(tokenPoolAddress)
   * console.log(`Token: ${token}`)
   * ```
   */
  async getTokenForTokenPool(tokenPool: string): Promise<string> {
    return (await this.getTokenPoolConfig(tokenPool)).token
  }

  /**
   * Fetch token metadata.
   *
   * @param token - Token address
   * @returns Promise resolving to token symbol, decimals, and optionally name
   *
   * @example Get token info
   * ```typescript
   * const info = await chain.getTokenInfo(tokenAddress)
   * console.log(`${info.symbol}: ${info.decimals} decimals`)
   * ```
   */
  abstract getTokenInfo(token: string): Promise<TokenInfo>

  /**
   * Query token balance for an address.
   *
   * @param opts - Balance query options
   * @returns Token balance information including raw and formatted values
   * @throws {@link CCIPNotImplementedError} if chain family doesn't support this method
   *
   * @example Query native token balance
   * ```typescript
   * const balance = await chain.getBalance({ holder: '0x123...' })
   * console.log(`Native balance: ${balance}`) // balance in wei
   * ```
   *
   * @example Query ERC20 token balance
   * ```typescript
   * const balance = await chain.getBalance({
   *   holder: '0x123...',
   *   token: '0xLINK...'
   * })
   * console.log(`LINK balance: ${balance}`) // balance in smallest units
   * ```
   */
  abstract getBalance(opts: GetBalanceOpts): Promise<bigint>

  /**
   * Fetch TokenAdminRegistry configured in a given OnRamp, Router, etc.
   * Needed to map a source token to its dest counterparts.
   *
   * @param address - Contract address (OnRamp, Router, etc.)
   * @param destChainSelector - Some dest chain connected to this address/router
   * @returns Promise resolving to TokenAdminRegistry address
   *
   * @example Get token registry
   * ```typescript
   * const registry = await chain.getTokenAdminRegistryFor(onRampAddress)
   * console.log(`Registry: ${registry}`)
   * ```
   */
  abstract getTokenAdminRegistryFor(address: string, destChainSelector?: bigint): Promise<string>

  /**
   * Pre-flight check that the token transfers in a message can go out on a lane: each token has a
   * pool with a config for the destination, and its outbound rate limit has enough tokens.
   *
   * @remarks
   * For pools that report a lane status (multi-token pools, see
   * {@link TokenPoolRemote.outboundStatus}), it checks, in this order: pauses, missing config
   * records, the requested finality (`message.extraArgs.finality`) against the token's allowed
   * finality, and the rate limit bucket of the requested finality class for the amount after the
   * token fee, as the pool consumes it. Other pools keep the check of the default outbound bucket
   * for the full amount.
   *
   * With a `sender`, it then simulates each source pool's `lockOrBurn` (families with
   * {@link Chain.simulateLockOrBurn}), so the pool's own checks, such as an RMN curse, a hook or a
   * sender or receiver blocklist, block the send too. Only a decoded pool revert blocks
   * ({@link CCIPSourcePoolRevertError}); a simulation that cannot run is skipped. Without a
   * `sender` (e.g. from `getFee`), the simulation is skipped, as allowlists and blocklists depend
   * on it.
   *
   * @param opts - The router, destination and message (`tokenAmounts`, and optional `extraArgs`).
   * @throws {@link CCIPRateLimitExceededError} if amount exceeds the rate limit (capacity or available) for remote
   * @throws {@link CCIPTokenPoolChainConfigNotFoundError} if tokenPool or remote config for the lane is not found
   * @throws {@link CCIPTokenTransferPausedError} if a pause stops the token's outbound transfers
   * @throws {@link CCIPLaneConfigIncompleteError} if the token's lane lacks a config record that a send requires
   * @throws {@link CCIPFinalityNotAllowedError} if the token's pool does not allow the requested finality
   * @throws {@link CCIPSourcePoolRevertError} if a source pool's `lockOrBurn` simulation reverts
   * @returns true if all token transfers are supported and within the rate limit
   * @internal
   */
  async checkSendMessage({
    router,
    destChainSelector,
    message,
    sender,
  }: PickDeep<
    SendMessageOpts,
    'router' | 'destChainSelector' | 'message.tokenAmounts' | 'message.extraArgs'
  > & {
    /** Receiver of the prospective message, passed to the `lockOrBurn` simulation */
    message: { receiver?: string }
    /** Sender of the prospective message; enables the source pool `lockOrBurn` simulation */
    sender?: string
  }): Promise<true> {
    let onRamp: string | undefined
    let registry
    for (const { token, amount } of message.tokenAmounts ?? []) {
      // Native value transfers aren't pool-managed (no registry entry / rate limiter),
      // and `router` may be a sender helper (e.g. EtherSenderReceiver) rather than a
      // Router/Ramp — skip the token-pool preflight for them.
      if (!token || token.match(/^(0x)?0*$/i)) continue
      registry ??= await this.getTokenAdminRegistryFor(router, destChainSelector)
      const { tokenPool } = await this.getRegistryTokenConfig(registry, token)
      const remote = await this.getTokenPoolRemote(tokenPool!, destChainSelector, { token })
      const lane = {
        token,
        tokenPool: tokenPool!,
        sourceChainSelector: this.network.chainSelector,
        destChainSelector,
      }
      let bucket = remote.outboundRateLimiterState
      let bucketAmount = amount
      const status = remote.outboundStatus
      if (status) {
        if (status.status === 'paused') throw new CCIPTokenTransferPausedError(status, lane)
        if (status.status === 'incomplete')
          throw new CCIPLaneConfigIncompleteError(status.missing, lane)
        const { finality, tokenArgs } = getRequestedFinality(message.extraArgs)
        const { finalityDepth, finalitySafe, tokenTransferFeeConfig } =
          await this.getTokenPoolConfig(tokenPool!, {
            token,
            destChainSelector,
            finality,
            tokenArgs,
          })
        const allowed = { finalityDepth: finalityDepth ?? 0, ...(finalitySafe && { finalitySafe }) }
        if (!isFinalityAllowed(finality, allowed))
          throw new CCIPFinalityNotAllowedError(finality, allowed, { context: lane })
        // a non-default finality consumes the fast bucket; a disabled one falls back to the
        // default bucket, as the pool does
        const fast = encodeFinality(finality) !== 0
        if (fast && 'fastOutboundRateLimiterState' in remote && remote.fastOutboundRateLimiterState)
          bucket = remote.fastOutboundRateLimiterState
        const bps = !tokenTransferFeeConfig?.isEnabled
          ? 0
          : fast
            ? tokenTransferFeeConfig.fastFinalityTransferFeeBps
            : tokenTransferFeeConfig.finalityTransferFeeBps
        bucketAmount = amount - (amount * BigInt(bps)) / 10_000n
      }
      if (bucket && bucketAmount > bucket.tokens) {
        throw new CCIPRateLimitExceededError('OUTBOUND', bucket, {
          ...lane,
          amount: bucketAmount,
          registry,
        })
      }

      if (!sender || !this.simulateLockOrBurn) continue
      const { finality, tokenArgs } = getRequestedFinality(message.extraArgs)
      try {
        onRamp ??= await this.getOnRampForRouter(router, destChainSelector)
        await this.simulateLockOrBurn({
          onRamp,
          destChainSelector,
          token,
          amount,
          originalSender: sender,
          receiver: message.receiver,
          tokenReceiver: getExtraArgsTokenReceiver(message.extraArgs),
          tokenArgs,
          finality,
        })
      } catch (err) {
        // a decoded pool revert is the verdict the real send would get; anything else
        // (transport, state-override artifacts) leaves the send to the checks above
        if (err instanceof CCIPSourcePoolRevertError) throw err
        this.logger.debug(`lockOrBurn simulation unavailable for token=${token}:`, err)
      }
    }
    return true
  }

  /**
   * Pre-flight check if the token transfers in a message is supported for dest given lane, and have enough rate limit
   * For LockRelease TPs, also check it has enough liquidity
   * @param opts - Execution options
   * @throws {@link CCIPRateLimitExceededError} if amount exceeds the rate limit (capacity or available) for remote
   * @throws {@link CCIPTokenPoolChainConfigNotFoundError} if tokenPool or remote config for the lane is not found
   * @throws {@link CCIPInsufficientBalanceError} if a LockRelease pool (or its lockbox) lacks liquidity
   * @throws {@link CCIPTokenTransferPausedError} if a pause stops the token's inbound transfers
   * @throws {@link CCIPLaneConfigIncompleteError} if the token's lane lacks a config record that a receive requires
   * @returns true if all token transfers are supported and within the rate limit
   * @internal
   */
  async checkExecute({
    offRamp,
    message,
  }: {
    offRamp: string
    message: Pick<EstimateMessageInput, 'sourceChainSelector' | 'tokenAmounts' | 'finality'> &
      Partial<
        Pick<
          EstimateMessageInput,
          'receiver' | 'sender' | 'offchainTokenData' | 'tokenReceiver' | 'onRampAddress'
        >
      >
  }): Promise<true> {
    let registry
    for (const ta of message.tokenAmounts ?? []) {
      const token = 'destTokenAddress' in ta ? ta.destTokenAddress : ta.token
      // Native value transfers aren't pool-managed — skip the token-pool preflight.
      if (!token || token.match(/^(0x)?0*$/i)) continue
      registry ??= await this.getTokenAdminRegistryFor(offRamp)
      const { tokenPool } = await this.getRegistryTokenConfig(registry, token)
      const { typeAndVersion, lockBox } = await this.getTokenPoolConfig(tokenPool!, { token })

      // `ta.amount` is source-denominated whenever `extraData` declares the source decimals.
      // Convert for the comparisons below, but never touch `ta.amount`: EVMChain's override
      // forwards it to releaseOrMint as sourceDenominatedAmount.
      // `typeAndVersion` is the raw string from getTokenPoolConfig and may be kebab-case
      // (e.g. Solana's `foo-lock-release 1.5.0`); normalize via parseTypeAndVersion first.
      const [poolType, poolVersion] = typeAndVersion ? parseTypeAndVersion(typeAndVersion) : []
      // a lock box also marks a multi-token pool's token with the Lock flavor
      const isLockRelease = Boolean(poolType?.includes('LockRelease') || lockBox)
      const sourceDecimals = getSourceDecimalsFromExtraData(ta.extraData)
      // dest decimals, read only when a conversion or liquidity comparison needs them: the
      // token's own (optional) view, else the pool's declared decimals, else the family
      // default — see resolveTokenDecimals
      const destDecimals =
        sourceDecimals != null || isLockRelease
          ? await resolveTokenDecimals(this, token, tokenPool!)
          : undefined
      let localAmount = ta.amount
      let scaled
      if (sourceDecimals != null) {
        localAmount = scaleDecimals(ta.amount, sourceDecimals, destDecimals!)
        scaled = { sourceAmount: ta.amount, sourceDecimals, destDecimals: destDecimals! }
        // the dest token cannot represent the transfer at all — the pool would release nothing
        if (localAmount === 0n && ta.amount > 0n)
          throw new CCIPTokenDecimalsInsufficientError(
            token,
            destDecimals!,
            this.network.name,
            formatUnits(ta.amount, sourceDecimals),
          )
      }

      // pool balances are in local units in every pool version
      if (isLockRelease) {
        const balance = await this.getBalance({ holder: lockBox || tokenPool!, token })
        if (balance < localAmount) {
          // best-effort symbol for the error report: a token without the `decimals()` view may
          // equally lack `symbol()`, and a missing symbol must not fail the check
          const symbol = await this.getTokenInfo(token)
            .then((info) => info.symbol)
            .catch(() => undefined)
          throw new CCIPInsufficientBalanceError(
            balance.toString(),
            localAmount.toString(),
            symbol,
            {
              context: { tokenPool, token, typeAndVersion, network: this.network.name, ...scaled },
            },
          )
        }
      }

      const remote = await this.getTokenPoolRemote(tokenPool!, message.sourceChainSelector, {
        token,
      })
      const status = remote.inboundStatus
      if (status && status.status !== 'ok') {
        const lane = {
          token,
          tokenPool: tokenPool!,
          sourceChainSelector: message.sourceChainSelector,
          destChainSelector: this.network.chainSelector,
        }
        if (status.status === 'paused') throw new CCIPTokenTransferPausedError(status, lane)
        throw new CCIPLaneConfigIncompleteError(status.missing, lane)
      }
      // a non-default finality consumes the fast bucket; a disabled one falls back to the
      // default bucket, as the pool does (mirrors the outbound selection in checkSend)
      const fast = message.finality != null && encodeFinality(message.finality) !== 0
      const bucket =
        fast && 'fastInboundRateLimiterState' in remote && remote.fastInboundRateLimiterState
          ? remote.fastInboundRateLimiterState
          : remote.inboundRateLimiterState
      if (!bucket) continue
      // EVM pools debit the inbound bucket in local units only from 1.6.1
      // (TokenPool._validateReleaseOrMint); 1.5.1 and 1.6.0 consume the source-denominated
      // amount. Every other family debits local units at all versions.
      const bucketAmount =
        this.network.family === ChainFamily.EVM && poolVersion != null && poolVersion < '1.6.1'
          ? ta.amount
          : localAmount
      if (bucketAmount > bucket.tokens) {
        throw new CCIPRateLimitExceededError('INBOUND', bucket, {
          token,
          amount: bucketAmount,
          tokenPool: tokenPool!,
          registry,
          sourceChainSelector: message.sourceChainSelector,
          destChainSelector: this.network.chainSelector,
          ...(bucketAmount === localAmount ? scaled : undefined),
        })
      }
    }
    return true
  }

  /**
   * Fetch the current fee for a given intended message.
   *
   * @param opts - {@link SendMessageOpts} without approveMax
   * @returns Fee amount in the feeToken's smallest units
   *
   * @example Calculate message fee
   * ```typescript
   * const fee = await chain.getFee({
   *   router: routerAddress,
   *   destChainSelector: destSelector,
   *   message: { receiver: '0x...', data: '0x' },
   * })
   * console.log(`Fee: ${fee} wei`)
   * ```
   */
  abstract getFee(opts: Omit<SendMessageOpts, 'approveMax'>): Promise<bigint>

  /**
   * Generate unsigned txs for ccipSend'ing a message.
   *
   * @param opts - {@link SendMessageOpts} with sender address
   * @returns Promise resolving to chain-family specific unsigned txs
   *
   * @example Generate unsigned transaction
   * ```typescript
   * const unsignedTx = await chain.generateUnsignedSendMessage({
   *   router: routerAddress,
   *   destChainSelector: destSelector,
   *   message: { receiver: '0x...', data: '0x1337' },
   *   sender: walletAddress,
   * })
   * // Sign and send with external wallet
   * ```
   */
  abstract generateUnsignedSendMessage(
    opts: SendMessageOpts & {
      /** Sender address (address of wallet which will send the message) */
      sender: string
    },
  ): Promise<UnsignedTx[F]>

  /**
   * Send a CCIP message through a router using provided wallet.
   *
   * @param opts - {@link SendMessageOpts} with chain-specific wallet for signing
   * @returns Promise resolving to CCIP request with message details
   *
   * @throws {@link CCIPWalletNotSignerError} if wallet is not a valid signer
   * @throws {@link CCIPLaneNotFoundError} if no lane exists to destination
   *
   * @example Send cross-chain message
   * ```typescript
   * const request = await chain.sendMessage({
   *   router: '0x...',
   *   destChainSelector: 4949039107694359620n,
   *   message: {
   *     receiver: '0x...',
   *     data: '0x1337',
   *     tokenAmounts: [{ token: '0x...', amount: 100n }],
   *     feeToken: '0xLinkToken',
   *   },
   *   wallet: signer,
   * })
   * console.log(`Message ID: ${request.message.messageId}`)
   * ```
   */
  abstract sendMessage(
    opts: SendMessageOpts & {
      /** Signer instance (chain-dependent) */
      wallet: unknown
      /** Force send transaction gas limit (instead of estimating) */
      txGasLimit?: number
    },
  ): Promise<CCIPRequest>

  /**
   * Fetch supported offchain token data for a request from this network.
   * It logs but doesn't throw in case it can't fetch attestation, as the transfers may not be
   * from the expected attestation providers. It returns default offchainData=undefined for those.
   *
   * @param request - CCIP request, with tx.hash and message
   * @returns Promise resolving to array with one offchain token data for each token transfer
   *
   * @example Get offchain token data for USDC transfer
   * ```typescript
   * const offchainData = await source.getOffchainTokenData(request)
   * // Use in execution report
   * ```
   */
  async getOffchainTokenData(
    request: PickDeep<CCIPRequest, 'log.transactionHash' | `message`>,
    opts: GetOffchainTokenDataOpts = {},
  ): Promise<OffchainTokenData[]> {
    if (!(opts.watch instanceof AbortSignal)) {
      const watch = opts.watch && this.abort
      return getOffchainTokenData(request, { logger: this.logger, ...opts, watch })
    }
    // Link rather than compose with AbortSignal.any: a composite over the chain-lifetime
    // `this.abort` can pin in Node's gcPersistentSignals (see linkAbortSignals).
    const link = linkAbortSignals([opts.watch, this.abort])
    try {
      return await getOffchainTokenData(request, {
        logger: this.logger,
        ...opts,
        watch: link.signal,
      })
    } finally {
      link.unlink()
    }
  }

  /**
   * Collect a CCIP v2.0 message's execution input by resolving this destination's CCV policy and
   * fetching the verifications that cover it (API, indexers, extra sources, then the token-verifier
   * fallback). Used when the API's own execution input cannot be taken as final.
   *
   * @param messageId - The v2.0 message id
   * @param sources - Extra verification sources (`verifiers`, `ccvData`)
   * @returns The destination OffRamp and the execution input
   * @throws {@link CCIPApiClientNotAvailableError} if the API client is disabled
   * @throws {@link CCIPNotImplementedError} if this destination's `getVerifications` is not v2-aware
   */
  private async resolveV2ExecuteInput(
    messageId: string,
    sources: VerificationSourcesOpts = {},
  ): Promise<{
    offRamp: string
    input: { encodedMessage: string; verifications: VerifierResult[] }
  }> {
    if (!this.apiClient) throw new CCIPApiClientNotAvailableError()
    const [request, { offRamp, encodedMessage }] = await Promise.all([
      this.apiClient.getMessageById(messageId),
      this.apiClient.getEncodedMessage(messageId),
    ])
    const collected = await this.getVerifications({
      offRamp,
      request: { ...request, message: { ...request.message, encodedMessage } as CCIPMessage },
      verifiers: sources.verifiers,
      ccvData: sources.ccvData,
    })
    if (!('verifications' in collected))
      throw new CCIPNotImplementedError(`${this.constructor.name}.getVerifications for v2.0`)
    return { offRamp, input: { encodedMessage, verifications: collected.verifications } }
  }

  /**
   * Resolves {@link ExecuteOpts} that may contain a `messageId` (API shorthand) into the
   * canonical `{ offRamp, input }` form required by {@link generateUnsignedExecute}.
   *
   * When `opts` already contains `input` the method is a no-op and returns it unchanged.
   * When `opts` contains only a `messageId` it calls `apiClient.getExecutionInput` and merges
   * the result back with any extra opts fields (e.g. `gasLimit`).
   * If opts.gasLimit is undefined and `estimateReceiveExecution` is available, try to estimate gasLimitOverride
   *
   * @throws {@link CCIPApiClientNotAvailableError} if `messageId` is provided but no apiClient
   * @throws {@link CCIPArgumentInvalidError} if an explicit `offRamp` differs from the resolved one
   */
  protected async resolveExecuteOpts(
    opts: ExecuteOpts,
  ): Promise<Extract<ExecuteOpts, { input: unknown }>> {
    let opts_: Extract<typeof opts, { input: unknown }>
    if (
      'input' in opts &&
      ('encodedMessage' in opts.input || // v2
        'feeValueJuels' in opts.input.message || // v1.6
        'strict' in opts.input.message) // <=v1.5 with all required fields (API /messages lack some)
    ) {
      // a copy: the gasLimit estimated below goes in the returned opts only, not the caller's
      opts_ = { ...opts }
    } else if (!this.apiClient) {
      throw new CCIPApiClientNotAvailableError()
    } else if (
      'messageId' in opts &&
      (opts.verifiers?.length || Object.keys(opts.ccvData ?? {}).length)
    ) {
      // v2 with extra verification sources: collect the verifications against this destination's
      // CCV policy (API, indexers, then those sources) rather than taking the API's as final
      opts_ = { ...opts, ...(await this.resolveV2ExecuteInput(opts.messageId, opts)) }
    } else {
      const messageId =
        'messageId' in opts
          ? opts.messageId
          : 'message' in opts.input
            ? opts.input.message.messageId
            : keccak256(getDataBytes(opts.input.encodedMessage))
      try {
        const { offRamp, ...input } = await this.apiClient.getExecutionInput(messageId)
        if (
          'offchainTokenData' in input &&
          input.message.tokenAmounts.length &&
          !input.offchainTokenData[0]
        ) {
          // sometimes, attestation data may not be available on API, so try again to getOffchainTokenData from attestation providers;
          const req = await this.apiClient.getMessageById(messageId)
          input.offchainTokenData = await this.getOffchainTokenData({
            log: req.log,
            message: input.message,
          })
        }
        opts_ = { ...opts, offRamp, input }
      } catch (err) {
        if (!(err instanceof CCIPMessageNotVerifiedYetError)) throw err
        // The API has the message but not a set of verifications covering its CCV policy (e.g. a
        // token verifier has published nothing yet). Collect them ourselves; that path includes
        // the token-verifier fallback, which composes USDC/CCTP and LBTC/Lombard data from the
        // issuer's own attestation service.
        this.logger.debug(
          'execute: API execution input is not verified yet; collecting verifications locally:',
          err.message,
        )
        opts_ = {
          ...opts,
          ...(await this.resolveV2ExecuteInput(messageId, opts as VerificationSourcesOpts)),
        }
      }
    }

    if ('offRamp' in opts && opts.offRamp) {
      let sameOffRamp = opts.offRamp === opts_.offRamp
      if (!sameOffRamp) {
        try {
          const chain = this.constructor as ChainStatic
          sameOffRamp = chain.getAddress(opts.offRamp) === chain.getAddress(opts_.offRamp)
        } catch {
          sameOffRamp = false
        }
      }
      if (!sameOffRamp) {
        throw new CCIPArgumentInvalidError(
          'offRamp',
          'does not match the OffRamp resolved from execution inputs',
          {
            context: {
              requestedOffRamp: opts.offRamp,
              resolvedOffRamp: opts_.offRamp,
            },
          },
        )
      }
    }

    if (
      opts_.gasLimit == null &&
      this.estimateReceiveExecution &&
      (!('message' in opts_.input) ||
        !opts_.input.message.tokenAmounts.length ||
        opts_.input.message.tokenAmounts.every((ta) => 'destTokenAddress' in ta))
    ) {
      let message
      if ('message' in opts_.input) {
        message = {
          ...opts_.input.message,
          // pass `tokenAmount` with `destTokenAddress` to estimate
          tokenAmounts: opts_.input.message.tokenAmounts,
        }
      } else {
        const encodedMessage = hexlify(getDataBytes(opts_.input.encodedMessage))
        const decoded = decodeMessageV1(encodedMessage)
        message = {
          ...decoded,
          messageId: keccak256(encodedMessage),
          tokenAmounts: decoded.tokenTransfer,
        }
      }
      try {
        const estimated = await this.estimateReceiveExecution({
          offRamp: opts_.offRamp,
          message,
        })
        this.logger.debug('Estimated receiver execution:', estimated)
        if (
          this.network.family === ChainFamily.Solana &&
          'ccipReceiveGasLimit' in message &&
          estimated > message.ccipReceiveGasLimit
        ) {
          // a 2.0 message to Solana signs its receiver budget, and the OffRamp has no override for
          // it: `execute` ignores `gasLimit`, so report the shortfall instead of setting one
          this.logger.warn(
            'Estimated receiver computeUnits =',
            estimated,
            '> signed ccipReceiveGasLimit =',
            message.ccipReceiveGasLimit,
            "; a CCIP 2.0 message to Solana can't override its signed receiver budget",
          )
        } else if (
          ('gasLimit' in message && estimated > message.gasLimit) ||
          ('ccipReceiveGasLimit' in message && estimated > message.ccipReceiveGasLimit)
        ) {
          opts_.gasLimit = Math.ceil(Number(estimated) * 1.1)
          opts_.tokensGasLimit ??= 0
        }
      } catch (err) {
        // ignore if receiver fails, let estimation of execute method itself throw if needed
        this.logger.debug('Failed to auto-estimateReceiveExecution for:', opts, err)
      }
    }

    return opts_
  }

  /**
   * Generate unsigned tx to manuallyExecute a message.
   *
   * @param opts - {@link ExecuteOpts} with payer address which will send the exec tx
   * @returns Promise resolving to chain-family specific unsigned txs
   *
   * @example Generate unsigned execution tx
   * ```typescript
   * const unsignedTx = await dest.generateUnsignedExecute({
   *   offRamp: offRampAddress,
   *   input,
   *   payer: walletAddress,
   * })
   * // Sign and send with external wallet
   * ```
   */
  abstract generateUnsignedExecute(
    opts: ExecuteOpts & {
      /** address which will be used to send the report tx */
      payer: string
    },
  ): Promise<UnsignedTx[F]>

  /**
   * Execute messages in report in an offRamp.
   *
   * @param opts - {@link ExecuteOpts} with chain-specific wallet to sign and send tx.
   * @returns Promise resolving to transaction of the execution.
   *
   * @throws {@link CCIPWalletNotSignerError} if wallet is not a valid signer.
   * @throws {@link CCIPExecTxNotConfirmedError} if execution transaction fails to confirm.
   * @throws {@link CCIPExecTxRevertedError} if execution transaction reverts.
   * @throws {@link CCIPMerkleRootMismatchError} if merkle proof is invalid.
   *
   * @example Manual execution using message ID (simplified, requires API)
   * ```typescript
   * const receipt = await dest.execute({ messageId: '0x...', wallet })
   * ```
   *
   * @example Manual execution using transaction hash
   * ```typescript
   * const input = await source.getExecutionInput({ request, verifications })
   * const receipt = await dest.execute({ offRamp, input, wallet })
   * ```
   */
  abstract execute(
    opts: ExecuteOpts & {
      // Signer instance (chain-dependent)
      wallet: unknown
    },
  ): Promise<CCIPExecution>

  /**
   * Look for a CommitReport at dest for given CCIP request.
   * May be specialized by some subclasses.
   *
   * @param opts - getVerifications options
   * @returns CCIPVerifications
   *
   * @throws {@link CCIPCommitNotFoundError} if no commit found for the request (transient)
   *
   * @example Get commit for a request
   * ```typescript
   * const verifications = await dest.getVerifications({
   *   offRamp: offRampAddress,
   *   request,
   * })
   * console.log(`Committed at block: ${verifications.log.blockNumber}`)
   * ```
   *
   * @example CCIP v2.0: fall back to a verifier the indexers don't carry
   * ```typescript
   * const { verificationPolicy, verifications } = await dest.getVerifications({
   *   offRamp,
   *   request,
   *   verifiers: ['https://verifier.example'], // grpc-web proxy in front of its aggregator
   * })
   * ```
   */
  async getVerifications({
    offRamp,
    request,
    verifiers: _verifiers,
    ccvData: _ccvData,
    ...hints
  }: {
    /** address of offRamp or commitStore contract */
    offRamp: string
    /** CCIPRequest subset object */
    request: PickDeep<
      CCIPRequest,
      'lane' | `message.${'sequenceNumber' | 'messageId'}` | 'log.blockTimestamp'
    >
    /** Optional list of CCIP v2 indexer base URLs to query for CCV verifications, or a NetworkType to use default URLs */
    indexer?: readonly string[] | NetworkType
  } & VerificationSourcesOpts &
    Pick<LogFilter, 'page' | 'watch' | 'startBlock'>): Promise<CCIPVerifications> {
    return getOnchainCommitReport(this, offRamp, request, hints)
  }

  /**
   * The MessageV1Codec-encoded form of a CCIP v2.0 request's message: taken from the request when
   * it carries one (decoded from source logs), else fetched from the CCIP API (whose
   * `getMessageById` requests don't).
   *
   * @param request - The v2.0 request
   * @returns The 0x-prefixed encoded message
   * @throws {@link CCIPApiClientNotAvailableError} if it must be fetched and the API is disabled
   */
  protected async resolveEncodedMessage(
    request: PickDeep<CCIPRequest, 'message.messageId'>,
  ): Promise<string> {
    const { encodedMessage } = request.message as Partial<CCIPMessage<typeof CCIPVersion.V2_0>>
    if (encodedMessage) return hexlify(getDataBytes(encodedMessage))
    if (!this.apiClient) throw new CCIPApiClientNotAvailableError()
    return (await this.apiClient.getEncodedMessage(request.message.messageId)).encodedMessage
  }

  /**
   * Collect a CCIP v2.0 message's CCV results against the destination `policy`, from every source:
   * `opts.ccvData`, then the CCIP API raced against the indexers, then `opts.verifiers` (read via
   * {@link ChainContext.verifierTransport}), then the token-verifier fallback. For families'
   * `getVerifications` implementations.
   *
   * @param messageId - The message id
   * @param policy - This destination's CCV policy for the message
   * @param opts - The `getVerifications` options
   * @param validate - Optional per-CCV validation/rebuild callback, rerun as sources arrive
   * @returns The results covering `policy`
   * @throws {@link CCIPMessageNotVerifiedYetError} if the sources can't cover `policy`
   */
  protected fetchCCVResults(
    messageId: string,
    policy: VerificationPolicy,
    opts: Parameters<Chain['getVerifications']>[0],
    validate?: FetchVerificationsOpts['validate'],
  ): Promise<VerifierResult[]> {
    const getAddress = (address: BytesLike) => (this.constructor as ChainStatic).getAddress(address)
    return fetchVerifications(messageId, {
      policy,
      validate,
      known: Object.entries(opts.ccvData ?? {}).map(([ccv, data]) => ({
        ccvData: hexlify(getDataBytes(data)),
        destAddress: getAddress(ccv),
        sourceAddress: '',
      })),
      apiClient: this.apiClient,
      indexer: opts.indexer ?? this.verificationsIndexer ?? this.network.networkType,
      verifiers: opts.verifiers,
      fallback: (missingCCVs) => this.getTokenVerifierFallback(opts, missingCCVs),
      verifierTransport: this.verifierTransport,
      getAddress,
      watch:
        opts.watch instanceof AbortSignal
          ? AbortSignal.any([opts.watch, this.abort])
          : opts.watch
            ? this.abort
            : undefined,
    })
  }

  /**
   * Compose verification results for token CCVs that the managed sources left uncovered, from the
   * token issuer's offchain attestation: Circle's for CCTP (USDC), Lombard's for LBTC.
   *
   * This is the last source {@link Chain.getVerifications} tries. It is safe because the composed
   * bytes are not trusted here: the destination CCV's onchain `verifyMessage` validates them, so
   * wrong or incomplete data can only waste gas. Families take part by implementing
   * {@link Chain.getTokenVerifiers} and {@link Chain.encodeTokenCcvData}.
   *
   * @param opts - The `getVerifications` options
   * @param missingCCVs - Required CCVs still missing, as policy addresses
   * @returns At most one result, for the token verifier of the message's token transfer
   */
  protected async getTokenVerifierFallback(
    { request }: Parameters<Chain['getVerifications']>[0],
    missingCCVs: readonly string[],
  ): Promise<VerifierResult[]> {
    if (request.lane.version < CCIPVersion.V2_0 || !missingCCVs.length) return []
    const message = decodeMessageV1Raw(await this.resolveEncodedMessage(request))
    // a CCIP v2 message carries at most one token transfer, so at most one issuer is involved
    if (message.tokenTransfer.length !== 1) return []
    const { extraData } = message.tokenTransfer[0]!
    // CCTP-through-CCV pools tag their transfers; Lombard's carry no marker (only decimals)
    const tag = parseCctpV2ExtraData(extraData)?.tag === CCTP_V2_CCV_TAG ? 'usdc' : 'lbtc'
    const verifiers = (
      await Promise.all(
        missingCCVs.map((ccv) => this.getTokenVerifiers(ccv, message.sourceChainSelector)),
      )
    )
      .flat()
      .filter((v) => v.tag === tag)
    if (!verifiers.length) return []
    // a resolver may register several versions; prefer the newest
    verifiers.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))

    const { messageId } = request.message
    // requests read from source logs carry the tx hash, and the `receipts` and `verifierBlobs`
    const source = request as {
      log: { transactionHash?: string }
      message: Parameters<typeof getLbtcPayloadHash>[0]
    }
    const txHash =
      source.log.transactionHash ??
      (await this.apiClient?.getMessageById(messageId))?.log.transactionHash
    if (!txHash) return []
    const data = await getTokenVerifierData(tag, {
      logger: this.logger,
      messageId,
      sourceChainSelector: message.sourceChainSelector,
      extraData,
      txHash,
      lbtcPayloadHash: getLbtcPayloadHash(
        source.message,
        verifiers.map((v) => v.ccv),
      ),
      cctpSourceDomain: verifiers.find((v) => v.cctpSourceDomain != null)?.cctpSourceDomain,
    })
    if (!data) return []

    // the attested data binds the version tag the source used to this message; it picks the
    // implementation among a resolver's versions
    const attestedTag = getAttestedVersionTag(
      data._tag === 'usdc' ? data.message! : data.attestation!,
      messageId,
    )
    const verifier = verifiers.find((v) => v.versionTag === attestedTag) ?? verifiers[0]!
    return [
      {
        ccvData: this.encodeTokenCcvData(attestedTag ?? verifier.versionTag, data),
        destAddress: verifier.ccv,
        sourceAddress: '',
      },
    ]
  }

  /**
   * List the token verifier implementations behind a destination CCV (resolving a versioned
   * verifier resolver), for {@link Chain.getTokenVerifierFallback}.
   *
   * The base implementation finds none; families with CCTP or Lombard verifiers override it.
   *
   * @param _ccv - A destination CCV address, from the message's verification policy
   * @param _sourceChainSelector - The message's source chain
   * @returns The token verifiers behind `_ccv`, possibly empty
   */
  protected getTokenVerifiers(
    _ccv: string,
    _sourceChainSelector: bigint,
  ): Promise<TokenVerifier[]> {
    return Promise.resolve([])
  }

  /**
   * Encode a token issuer's offchain data as this destination's token verifier `ccvData`, for
   * {@link Chain.getTokenVerifierFallback}.
   *
   * @param _versionTag - The 4-byte tag of the verifier implementation to route to
   * @param _data - The issuer's offchain data, from {@link getTokenVerifierData}
   * @returns The encoded `ccvData`
   * @throws {@link CCIPNotImplementedError} unless the family overrides it
   */
  protected encodeTokenCcvData(
    _versionTag: string,
    _data: NonNullable<OffchainTokenData>,
  ): BytesLike {
    throw new CCIPNotImplementedError(`${this.constructor.name}.encodeTokenCcvData`)
  }

  /**
   * Fetches estimated lane latency to a destination chain.
   * Uses this chain's selector as the source.
   *
   * @param destChainSelector - Destination CCIP chain selector (bigint)
   * @param numberOfBlocks - Optional number of block confirmations to use for latency
   *   calculation. When omitted or 0, uses the lane's default finality. When provided
   *   as a positive integer, the API returns latency for that custom finality value.
   * @returns Promise resolving to {@link LaneLatencyResponse} containing:
   *   - `totalMs` - Estimated delivery time in milliseconds
   *
   * @throws {@link CCIPApiClientNotAvailableError} if apiClient was disabled (set to `null`)
   * @throws {@link CCIPLaneLatencyInsufficientDataError} if the API has too little history for the lane
   * @throws {@link CCIPHttpError} if API request fails (network error, 4xx, 5xx status)
   *
   * @remarks
   * Each call makes a fresh API request. Consider caching results if making
   * frequent calls for the same lane.
   *
   * @example Get estimated delivery time
   * ```typescript
   * const chain = await EVMChain.fromUrl('https://eth-mainnet.example.com')
   * try {
   *   const latency = await chain.getLaneLatency(4949039107694359620n) // Arbitrum
   *   console.log(`Estimated delivery: ${Math.round(latency.totalMs / 60000)} minutes`)
   * } catch (err) {
   *   if (err instanceof CCIPHttpError) {
   *     console.error(`API error: ${err.context.apiErrorCode}`)
   *   }
   * }
   * ```
   *
   * @example Get latency with custom block confirmations
   * ```typescript
   * const latency = await chain.getLaneLatency(4949039107694359620n, 10)
   * console.log(`Latency with 10 confirmations: ${Math.round(latency.totalMs / 60000)} minutes`)
   * ```
   */
  async getLaneLatency(
    destChainSelector: bigint,
    numberOfBlocks?: number,
  ): Promise<LaneLatencyResponse> {
    if (!this.apiClient) {
      throw new CCIPApiClientNotAvailableError()
    }
    return this.apiClient.getLaneLatency(
      this.network.chainSelector,
      destChainSelector,
      numberOfBlocks,
    )
  }

  /**
   * Retrieve features for a lane (router/destChainSelector/token triplet).
   *
   * @param _opts - Options containing router address, destChainSelector, and optional token
   *   address (the token to be transferred in a hypothetical message on this lane)
   * @returns Promise resolving to partial lane features record
   *
   * @throws {@link CCIPNotImplementedError} if not implemented for this chain family
   *
   * @example Get lane features
   * ```typescript
   * const features = await chain.getLaneFeatures({
   *   router: '0x...',
   *   destChainSelector: 4949039107694359620n,
   * })
   * // FINALITY_FAST has three states:
   * // - undefined: FTF is not supported on this lane (pre-v2.0)
   * // - 0: the lane supports FTF, but it is not enabled for this token
   * // - > 0: FTF is enabled with this many block confirmations
   * const ftf = features[LaneFeature.FINALITY_FAST]
   * if (ftf != null && ftf > 0) {
   *   console.log(`FTF enabled with ${ftf} block confirmations`)
   * } else if (ftf === 0) {
   *   console.log('FTF supported on this lane but not enabled for this token')
   * }
   * ```
   */
  async getLaneFeatures(opts: {
    router: string
    destChainSelector: bigint
    token?: string
  }): Promise<Partial<LaneFeatures>> {
    const onRamp = await this.getOnRampForRouter(opts.router, opts.destChainSelector)

    // A v2.0 token pool may report a finalityDepth/finalitySafe even on a lane that
    // can't carry it (partial upgrade) — surfacing it there advertises a capability
    // getFee can't fulfil. Decide once, up front.
    const supportsFastFinality = await this.laneSupportsFastFinality(onRamp, opts.destChainSelector)
    // The lane's CCVs and default executor are the baseline: the pool must not advertise a
    // finality any lane participant disallows.
    const laneFinality = supportsFastFinality
      ? await this.getLaneFinality?.(onRamp, opts.destChainSelector)
      : undefined

    const result: Partial<LaneFeatures> = {}

    // Default FTF value for V2_0+ lanes if no lane participant exposes a finality config.
    if (supportsFastFinality) {
      if (laneFinality?.finalityDepth != null) {
        result[LaneFeature.FINALITY_FAST] = laneFinality.finalityDepth
        if (laneFinality.finalitySafe) result[LaneFeature.FINALITY_SAFE] = true
      } else {
        result[LaneFeature.FINALITY_FAST] = 1
        result[LaneFeature.FINALITY_SAFE] = true
      }
    }

    if (opts.token) {
      const { tokenPool } = await this.getRegistryTokenConfig(
        await this.getTokenAdminRegistryFor(onRamp, opts.destChainSelector),
        opts.token,
      )
      if (tokenPool) {
        // Only read/apply pool-level finality on lanes that can use it; on <2.0
        // lanes FINALITY_FAST stays undefined ("pre-v2.0 / not supported").
        let fastRateLimitsApply = false
        if (supportsFastFinality) {
          const poolFinality = await this.getTokenPoolFinality(
            tokenPool,
            opts.destChainSelector,
            opts.token,
          )
          // A pool without a finality config (pre-v2.0) cannot carry FTF/FCR.
          if (poolFinality.finalityDepth == null) {
            delete result[LaneFeature.FINALITY_FAST]
            delete result[LaneFeature.FINALITY_SAFE]
          } else {
            const finality = intersectFinalityAllowed(laneFinality, poolFinality)
            if (finality.finalityDepth != null)
              result[LaneFeature.FINALITY_FAST] = finality.finalityDepth
            else delete result[LaneFeature.FINALITY_FAST]
            if (finality.finalitySafe) result[LaneFeature.FINALITY_SAFE] = true
            else delete result[LaneFeature.FINALITY_SAFE]
            fastRateLimitsApply = Boolean(finality.finalityDepth || finality.finalitySafe)
          }
        }

        const remote = await this.getTokenPoolRemote(tokenPool, opts.destChainSelector, {
          token: opts.token,
        })
        result[LaneFeature.RATE_LIMITS] = remote.outboundRateLimiterState
        // a disabled fast bucket is absent, not unlimited: the pool then consumes the default one
        if (
          fastRateLimitsApply &&
          'fastOutboundRateLimiterState' in remote &&
          remote.fastOutboundRateLimiterState
        ) {
          result[LaneFeature.FAST_RATE_LIMITS] = remote.fastOutboundRateLimiterState
        }
        result[LaneFeature.LANE_STATUS] = remote.outboundStatus ?? { status: 'ok' }
      }
    }

    return result
  }

  /**
   * Whether a lane can carry fast finality (FINALITY_FAST/SAFE), for {@link Chain.getLaneFeatures}.
   *
   * @param onRamp - OnRamp of the lane.
   * @param _destChainSelector - Destination chain selector of the lane.
   * @returns Whether the OnRamp can carry GenericExtraArgsV3 extra args, i.e. is \>= v2.0;
   *   families whose OnRamp serves lanes of several versions narrow it to the lane's.
   */
  protected async laneSupportsFastFinality(
    onRamp: string,
    _destChainSelector: bigint,
  ): Promise<boolean> {
    const [, version] = await this.typeAndVersion(onRamp)
    return version >= CCIPVersion.V2_0
  }

  /**
   * Finality the lane's CCVs and default executor allow, for {@link Chain.getLaneFeatures}.
   *
   * Families that expose these lane finality configs implement this member.
   *
   * @param onRamp - OnRamp of the lane.
   * @param destChainSelector - Destination chain selector of the lane.
   * @returns The combined allowed finality of the lane's participants, or undefined when the
   *   family does not expose one (the pool config then stands alone).
   */
  protected getLaneFinality?(
    onRamp: string,
    destChainSelector: bigint,
  ): Promise<Partial<FinalityAllowed> | undefined>

  /**
   * Finality a token pool allows for transfers on a lane, for {@link Chain.getLaneFeatures}.
   *
   * @param tokenPool - Token pool address.
   * @param _destChainSelector - Destination chain selector of the lane.
   * @param token - The local token, for pools that serve multiple tokens.
   * @returns The pool's `finalityDepth`/`finalitySafe` from {@link Chain.getTokenPoolConfig},
   *   pool-wide by default; families configuring finality per remote chain read the lane's.
   */
  protected async getTokenPoolFinality(
    tokenPool: string,
    _destChainSelector: bigint,
    token?: string,
  ): Promise<Partial<FinalityAllowed>> {
    const { finalityDepth, finalitySafe } = await this.getTokenPoolConfig(tokenPool, { token })
    return { finalityDepth, finalitySafe }
  }

  /**
   * Default/generic implementation of getExecutionReceipts.
   * Yields execution receipts for a given offRamp.
   *
   * @param opts - getExecutionReceipts options
   * @returns Async generator of CCIPExecution receipts
   *
   * @example Watch for execution receipts
   * ```typescript
   * for await (const exec of dest.getExecutionReceipts({
   *   offRamp: offRampAddress,
   *   messageId: request.message.messageId,
   *   startBlock: commit.log.blockNumber,
   * })) {
   *   console.log(`State: ${exec.receipt.state}`)
   *   if (exec.receipt.state === ExecutionState.Success) break
   * }
   * ```
   */
  async *getExecutionReceipts({
    offRamp,
    sourceChainSelector,
    messageId,
    sequenceNumber,
    verifications,
    ...hints
  }: {
    /** address of OffRamp contract */
    offRamp: string
    /** filter: yield only executions for this source chain */
    sourceChainSelector?: bigint
    /** filter: yield only executions for this message */
    messageId?: string
    /** filter: narrow the scan to this message's own commit batch; used by SVM chains to
     *  locate the `commit_report` PDA without prior verifications */
    sequenceNumber?: bigint
    /** optional commit associated with the request, can be used for optimizations in some families */
    verifications?: CCIPVerifications
  } & Pick<
    LogFilter,
    'page' | 'watch' | 'startBlock' | 'startTime' | 'since'
  >): AsyncIterableIterator<CCIPExecution> {
    if (verifications && 'log' in verifications) hints.startBlock ??= verifications.log.blockNumber
    if (hints.startTime == null && hints.startBlock == null && hints.since == null)
      throw new CCIPLogsRequiresStartError()
    for await (const log of this.getLogs({
      address: offRamp,
      topics: ['ExecutionStateChanged'],
      ...hints,
    })) {
      const receipt = (this.constructor as ChainStatic).decodeReceipt(log)
      // filters
      if (
        !receipt ||
        (messageId && receipt.messageId !== messageId) ||
        (sequenceNumber != null && receipt.sequenceNumber !== sequenceNumber) ||
        (sourceChainSelector &&
          receipt.sourceChainSelector &&
          receipt.sourceChainSelector !== sourceChainSelector)
      )
        continue
      let error
      if (
        receipt.state !== ExecutionState.Success &&
        receipt.returnData &&
        (!isBytesLike(receipt.returnData) || dataLength(receipt.returnData) > 0)
      ) {
        if (!isBytesLike(receipt.returnData)) error = receipt.returnData
        try {
          const parsed = (this.constructor as ChainStatic).parse?.(receipt.returnData)
          if (parsed) error = parsed
        } catch {
          // ignore
        }
      }
      yield { receipt, log, ...(!!error && { error }) }
      if (receipt.state === ExecutionState.Success) break
    }
  }

  /**
   * Fetch all execution receipts inside a transaction.
   *
   * @internal
   * @param tx - Transaction hash or transaction object
   * @param filter - Source, messageId or sequenceNumber filters to apply on receipts
   * @returns CCIP executions array
   */
  async getExecutionReceiptsInTx(
    tx: string | ChainTransaction,
    filters?: {
      offRamp?: string | null
      sourceChainSelector?: bigint
      messageId?: string
      sequenceNumber?: bigint
    },
  ): Promise<CCIPExecution[]> {
    if (typeof tx === 'string') tx = await this.getTransaction(tx)
    const results = []
    for (const log of tx.logs) {
      if (filters?.offRamp && log.address !== filters.offRamp) continue
      let receipt
      try {
        receipt = (this.constructor as ChainStatic).decodeReceipt(log)
      } catch {
        // continue
      }
      if (
        !receipt ||
        (filters?.messageId && receipt.messageId !== filters.messageId) ||
        (filters?.sequenceNumber &&
          BigInt(receipt.sequenceNumber) !== BigInt(filters.sequenceNumber))
      )
        continue
      if (filters?.sourceChainSelector) {
        // <=v1.5 => EVM only => falsy sourceChainSelector => per-source OffRamp
        receipt.sourceChainSelector ??= (
          await this.getOffRampConfig(log.address, 0n)
        ).sourceChainSelector
        if (receipt.sourceChainSelector !== filters.sourceChainSelector) continue
      }

      let error
      if (
        receipt.state !== ExecutionState.Success &&
        receipt.returnData &&
        (!isBytesLike(receipt.returnData) || dataLength(receipt.returnData) > 0)
      ) {
        try {
          error = (this.constructor as ChainStatic).parse?.(receipt.returnData)
        } catch {
          // ignore
        }
      }

      results.push({ receipt, log, ...(!!error && { error }) })
    }
    return results
  }

  /**
   * Fetch first execution receipt matching filters inside a transaction.
   *
   * @internal
   * @param tx - Transaction hash or transaction object
   * @returns CCIP execution object
   *
   * @throws {@link CCIPExecTxRevertedError} if no execution receipt found in transaction
   *
   * @example Get receipt from execution tx
   * ```typescript
   * const exec = await dest.getExecutionReceiptInTx(execTxHash)
   * console.log(`State: ${exec.receipt.state}`)
   * ```
   */
  async getExecutionReceiptInTx(
    tx: string | ChainTransaction,
    filters?: Parameters<Chain['getExecutionReceiptsInTx']>[1],
  ): Promise<CCIPExecution> {
    const receipts = await this.getExecutionReceiptsInTx(tx, filters)
    if (receipts.length) return receipts[0]!
    throw new CCIPExecTxRevertedError(typeof tx === 'string' ? tx : tx.hash)
  }

  /**
   * List tokens supported by given TokenAdminRegistry contract.
   *
   * @param address - Usually TokenAdminRegistry, but chain may support receiving Router, OnRamp, etc.
   * @param opts - Optional parameters (e.g., `page` for pagination range)
   * @returns Promise resolving to array of supported token addresses
   *
   * @example Get all supported tokens
   * ```typescript
   * const tokens = await chain.getSupportedTokens(registryAddress)
   * console.log(`${tokens.length} tokens supported`)
   * ```
   */
  abstract getSupportedTokens(address: string, opts?: { page?: number }): Promise<string[]>

  /**
   * Fetch token configuration from a TokenAdminRegistry.
   *
   * @remarks
   * The TokenAdminRegistry is a contract that tracks token administrators and their
   * associated pools. Each token has an administrator who can update pool configurations.
   *
   * @example Query a token's registry configuration
   * ```typescript
   * const config = await chain.getRegistryTokenConfig(registryAddress, tokenAddress)
   * console.log(`Administrator: ${config.administrator}`)
   * if (config.tokenPool) {
   *   console.log(`Pool: ${config.tokenPool}`)
   * }
   * ```
   *
   * @param registry - TokenAdminRegistry contract address.
   * @param token - Token address to query.
   * @returns {@link RegistryTokenConfig} containing administrator and pool information.
   * @throws {@link CCIPTokenNotInRegistryError} if token is not registered.
   */
  abstract getRegistryTokenConfig(registry: string, token: string): Promise<RegistryTokenConfig>

  /**
   * Fetch configuration of a token pool.
   *
   * @remarks
   * Return type varies by chain:
   * - **EVM**: `typeAndVersion` is always present (required)
   * - **Solana**: Includes extra `tokenPoolProgram` field
   * - **Aptos**: Standard fields only
   * - **Sui/TON**: Throws {@link CCIPNotImplementedError}
   *
   * @example Type-safe access to chain-specific fields
   * ```typescript
   * // Use instanceof to narrow the chain type
   * if (chain instanceof SolanaChain) {
   *   const config = await chain.getTokenPoolConfig(poolAddress)
   *   console.log(config.tokenPoolProgram) // TypeScript knows this exists!
   * } else if (chain instanceof EVMChain) {
   *   const config = await chain.getTokenPoolConfig(poolAddress)
   *   console.log(config.typeAndVersion) // TypeScript knows this is required!
   * }
   * ```
   *
   * @example Multi-token pool
   * ```typescript
   * // a pool that serves multiple tokens needs the local token to select its configuration
   * const config = await chain.getTokenPoolConfig(poolAddress, { token: tokenAddress })
   * ```
   *
   * @param tokenPool - Token pool contract address.
   * @param opts - Optional parameters:
   *   - `token` — the local token; required for multi-token pools, ignored by others.
   *   - `destChainSelector` (with optional `finality` and `tokenArgs`) — to also fetch the token
   *     transfer fee config for that destination.
   * @returns {@link TokenPoolConfig} containing token, router, version info, and optionally fee config.
   * @throws {@link CCIPNotImplementedError} on Sui or TON chains
   * @throws {@link CCIPLocalTokenRequiredError} if the pool serves multiple tokens and
   *   `opts.token` is not given
   */
  abstract getTokenPoolConfig(
    tokenPool: string,
    opts?: TokenPoolConfigOpts,
  ): Promise<TokenPoolConfig>

  /**
   * Fetch remote chain configurations for a token pool.
   *
   * @remarks
   * A token pool maintains configurations for each destination chain it supports.
   * The returned Record maps chain names to their respective configurations.
   *
   * @example Get all supported destinations
   * ```typescript
   * const remotes = await chain.getTokenPoolRemotes(poolAddress)
   * // Returns: {
   * //   "ethereum-mainnet": { remoteToken: "0x...", remotePools: [...], ... },
   * //   "ethereum-mainnet-arbitrum-1": { remoteToken: "0x...", remotePools: [...], ... },
   * //   "solana-mainnet": { remoteToken: "...", remotePools: [...], ... }
   * // }
   *
   * // Access a specific chain's config
   * const arbConfig = remotes['ethereum-mainnet']
   * console.log(`Remote token: ${arbConfig.remoteToken}`)
   * ```
   *
   * @example Filter to a specific destination
   * ```typescript
   * import { networkInfo } from '@chainlink/ccip-sdk'
   *
   * const arbitrumSelector = 4949039107694359620n
   * const remotes = await chain.getTokenPoolRemotes(poolAddress, arbitrumSelector)
   * // Returns only: { "arbitrum-mainnet": { ... } }
   *
   * const chainName = networkInfo(arbitrumSelector).name
   * const config = remotes[chainName]
   * ```
   *
   * @param tokenPool - Token pool address on the current chain.
   * @param remoteChainSelector - Optional chain selector to filter results to a single destination.
   * @param opts - Optional `token`: the local token; required for multi-token pools, ignored by others.
   * @returns Record where keys are chain names (e.g., "ethereum-mainnet") and values are {@link TokenPoolRemote} configs.
   * @throws {@link CCIPTokenPoolChainConfigNotFoundError} if remoteChainSelector is specified but not configured.
   * @throws {@link CCIPLocalTokenRequiredError} if the pool serves multiple tokens and
   *   `opts.token` is not given
   */
  abstract getTokenPoolRemotes(
    tokenPool: string,
    remoteChainSelector?: bigint,
    opts?: TokenPoolRemotesOpts,
  ): Promise<Record<string, TokenPoolRemote>>

  /**
   * Fetch remote chain configuration for a token pool for a specific destination.
   *
   * @remarks
   * Convenience wrapper around {@link getTokenPoolRemotes} that returns a single
   * configuration instead of a Record. Use this when you need configuration for
   * a specific destination chain.
   *
   * @example
   * ```typescript
   * const arbitrumSelector = 4949039107694359620n
   * const remote = await chain.getTokenPoolRemote(poolAddress, arbitrumSelector)
   * console.log(`Remote token: ${remote.remoteToken}`)
   * console.log(`Remote pools: ${remote.remotePools.join(', ')}`)
   * ```
   *
   * @param tokenPool - Token pool address on the current chain.
   * @param remoteChainSelector - Chain selector of the desired remote chain.
   * @param opts - Optional `token`: the local token; required for multi-token pools, ignored by others.
   * @returns TokenPoolRemote config for the specified remote chain.
   * @throws {@link CCIPTokenPoolChainConfigNotFoundError} if no configuration found for the specified remote chain.
   * @throws {@link CCIPLocalTokenRequiredError} if the pool serves multiple tokens and
   *   `opts.token` is not given
   */
  async getTokenPoolRemote(
    tokenPool: string,
    remoteChainSelector: bigint,
    opts?: TokenPoolRemotesOpts,
  ): Promise<TokenPoolRemote> {
    const remotes = await this.getTokenPoolRemotes(tokenPool, remoteChainSelector, opts)
    const network = networkInfo(remoteChainSelector)
    const remoteConfig = remotes[network.name]
    if (!remoteConfig) {
      throw new CCIPTokenPoolChainConfigNotFoundError(tokenPool, tokenPool, network.name)
    }
    return remoteConfig
  }

  /**
   * Fetch list and info of supported feeTokens.
   *
   * @param router - Router address on this chain
   * @returns Promise resolving to mapping of token addresses to TokenInfo objects
   *
   * @example Get available fee tokens
   * ```typescript
   * const feeTokens = await chain.getFeeTokens(routerAddress)
   * for (const [addr, info] of Object.entries(feeTokens)) {
   *   console.log(`${info.symbol}: ${addr}`)
   * }
   * ```
   */
  abstract getFeeTokens(router: string): Promise<Record<string, TokenInfo>>

  /**
   * Returns a copy of a message, populating missing fields like `extraArgs` with defaults.
   * It's expected to return a message suitable at least for basic token transfers.
   *
   * @param message - AnyMessage (from source), containing at least `receiver`.
   * @returns A message suitable for `sendMessage` to this destination chain family.
   *
   * @remarks
   * V3 (GenericExtraArgsV3) is auto-detected when any V3-only field is present
   * (e.g. `finality`, `ccvs`, `ccvArgs`, `executor`, `executorArgs`,
   * `tokenReceiver`, `tokenArgs`). Otherwise defaults to V2 (EVMExtraArgsV2).
   *
   * @throws {@link CCIPArgumentInvalidError} if extraArgs contains unknown fields for the detected version.
   */
  static buildMessageForDest(
    this: ChainStatic,
    message: Parameters<ChainStatic['buildMessageForDest']>[0],
  ): AnyMessage {
    const receiver = this.getAddress(message.receiver) // validate receiver address for dest chain family
    const gasLimit = message.data && dataLength(message.data) ? DEFAULT_GAS_LIMIT : 0n

    // Detect if user wants V3 by checking for any V3-only field
    if (hasV3ExtraArgs(message.extraArgs)) {
      if (message.extraArgs)
        assertNoUnknownFields(message.extraArgs, V3_FIELDS, 'GenericExtraArgsV3')
      let tokenReceiver = ''
      if (
        message.extraArgs &&
        'tokenReceiver' in message.extraArgs &&
        message.extraArgs.tokenReceiver
      ) {
        tokenReceiver = this.getAddress(message.extraArgs.tokenReceiver) // validate
      }
      let finality: FinalityRequested = 'finalized'
      if (
        message.extraArgs &&
        'finality' in message.extraArgs &&
        message.extraArgs.finality != null
      ) {
        const finality_ = Number(message.extraArgs.finality)
        if (!isNaN(finality_)) finality = finality_
        else if (!['safe', 'finalized'].includes(message.extraArgs.finality as string))
          throw new CCIPArgumentInvalidError(
            'extraArgs.finality',
            'finality must be "safe", "finalized", or a numeric block depth',
            { context: { finality: message.extraArgs.finality } },
          )
        else finality = message.extraArgs.finality
      }
      // V3 defaults (GenericExtraArgsV3)
      return {
        ...message,
        receiver,
        extraArgs: {
          gasLimit,
          ccvs: [],
          ccvArgs: [],
          executor: '',
          executorArgs: '0x',
          tokenArgs: '0x',
          ...message.extraArgs,
          tokenReceiver,
          finality,
        },
      }
    }

    if (message.extraArgs) assertNoUnknownFields(message.extraArgs, V2_FIELDS, 'EVMExtraArgsV2')
    // Default to V2 (GenericExtraArgsV2, aka EVMExtraArgsV2)
    return {
      ...message,
      receiver,
      extraArgs: {
        gasLimit,
        allowOutOfOrderExecution: true,
        ...message.extraArgs,
      },
    }
  }

  /**
   * Estimate total fees for a cross-chain message.
   *
   * Returns two components:
   * - **ccipFee**: from `Router.getFee()`, denominated in the message's
   *   `feeToken` (native token if omitted). Includes gas, DON costs, and
   *   FeeQuoter-level token transfer overhead (all CCIP versions).
   * - **tokenTransferFee**: pool-level BPS fee deducted from the transferred
   *   token amount (v2.0+ only). The recipient receives
   *   `amount - feeDeducted` on the destination chain. Absent on pre-v2.0
   *   lanes or data-only messages.
   *
   * @param _opts - {@link SendMessageOpts} without approveMax
   * @returns Promise resolving to {@link TotalFeesEstimate}
   * @throws {@link CCIPNotImplementedError} if not implemented for this chain family
   */
  getTotalFeesEstimate(_opts: Omit<SendMessageOpts, 'approveMax'>): Promise<TotalFeesEstimate> {
    return Promise.reject(new CCIPNotImplementedError('getTotalFeesEstimate'))
  }

  /**
   * Fetch the on-chain USD price of a token from the FeeQuoter or PriceRegistry.
   *
   * @remarks
   * On EVM, the price contract is resolved via the Router's OnRamp:
   * PriceRegistry for v1.2/v1.5 lanes, FeeQuoter for v1.6+ lanes.
   * When `timestamp` is provided on EVM, the price is read at the
   * block closest to that timestamp (requires archive node).
   * On Solana and Aptos, the FeeQuoter is resolved directly from the
   * Router config; `timestamp` is not yet supported and will be ignored.
   *
   * @param opts - Options identifying the token:
   *   - `router` — Router address on this chain.
   *   - `token` — Token address. Pass `ZeroAddress` for the native token
   *     (auto-resolved to the wrapped native via {@link Chain.getNativeTokenForRouter}).
   *   - `timestamp` — *(optional)* Unix timestamp in seconds. When provided
   *     on EVM, returns the price at the block closest to this time.
   *     Ignored on Solana and Aptos.
   * @returns Promise resolving to {@link TokenPrice} with the USD price per whole token.
   * @throws {@link CCIPNotImplementedError} if not implemented for this chain family
   *
   * @example
   * ```typescript
   * const { price } = await chain.getTokenPrice({
   *   router: routerAddress,
   *   token: linkAddress,
   * })
   * console.log(`LINK: $${price.toFixed(2)}`)
   * ```
   */
  getTokenPrice(_opts: { router: string; token: string; timestamp?: number }): Promise<TokenPrice> {
    return Promise.reject(new CCIPNotImplementedError('getTokenPrice'))
  }

  /**
   * Simulate the source pool's `lockOrBurn` for a prospective token transfer and return the
   * pool-reported `destTokenAddress`, `destPoolData` (the value the destination pool's
   * `releaseOrMint` consumes as `sourcePoolData`) and `destTokenAmount` (the post-fee amount the
   * OnRamp writes into the emitted message), plus the resolved source pool address.
   *
   * Optional; implemented for EVM and Solana chains. Used by `estimateReceiveExecution` to feed
   * the destination-liquidity simulation the same source pool data a real transfer would carry.
   *
   * @param opts - lane (`onRamp`, `destChainSelector`), `token` and `amount` (source decimals),
   *   and optionally `originalSender`, `receiver`, `tokenReceiver`, `tokenArgs`, and the
   *   requested `finality`
   * @returns resolved `sourcePoolAddress`, `destTokenAddress` + `destPoolData` as returned by
   *   the pool, and the post-fee `destTokenAmount`
   */
  simulateLockOrBurn?(opts: {
    /** OnRamp registered on the source Router for the destination chain */
    onRamp: string
    /** Destination chain selector */
    destChainSelector: bigint
    /** Source token address */
    token: string
    /** Amount in the source token's decimals */
    amount: bigint
    /** Sender of the prospective message */
    originalSender?: string
    /** Receiver on the destination chain */
    receiver?: string
    /**
     * Token receiver on the destination chain (v3 extraArgs); when set, takes precedence over
     * `receiver` as the pool's `lockOrBurnIn.receiver`, mirroring the OnRamp
     */
    tokenReceiver?: string
    /** Message-level `GenericExtraArgsV3.tokenArgs`, passed through to IPoolV2 pools */
    tokenArgs?: string
    /** Requested finality (v2 pools take it as the 2nd `lockOrBurn` argument) */
    finality?: FinalityRequested
  }): Promise<{
    sourcePoolAddress: string
    destTokenAddress: string
    destPoolData: string
    destTokenAmount: bigint
  }>

  /**
   * Estimate `ccipReceive` execution cost (gas, computeUnits) for this destination chain.
   *
   * @param opts - Either:
   *   - `{ offRamp, message }` — estimate from message fields directly. `message` must include
   *     `sourceChainSelector`, `messageId`, `receiver`, and optionally `sender`, `data`,
   *     `destTokenAmounts`.
   *   - `{ messageId }` — fetch the message from the CCIP API via `getMessageById`, resolve
   *     the offRamp from the message metadata or `getExecutionInput`, then estimate.
   *     Requires `apiClient` to be available.
   * @returns Estimated execution cost (gas for EVM, compute units for Solana)
   */
  estimateReceiveExecution?(
    opts:
      | {
          offRamp: string
          message: Omit<EstimateMessageInput, 'onRampAddress' | 'offRampAddress'>
        }
      | { messageId: string },
  ): Promise<number>

  /**
   * Resolve the CCV set the destination OffRamp will require for a candidate message, and whether its
   * finality is accepted (a rejection throws `CCIPFinalityNotAllowedError`). A read via the
   * `getCCVsForMessage` resolver; EVM destinations only. The set is informative and sender-scoped.
   *
   * @param opts - Destination OffRamp (v2.0) address and the candidate message
   *   ({@link GetRequiredCCVsMessage}).
   * @returns `{ requiredCCVs, optionalCCVs, optionalThreshold }`.
   */
  getRequiredCCVs?(opts: {
    offRamp: string
    message: GetRequiredCCVsMessage
  }): Promise<GetRequiredCCVsResult>
}

/**
 * Static methods and properties available on Chain class constructors.
 *
 * @example Using static methods
 * ```typescript
 * // Create chain from URL
 * const chain = await EVMChain.fromUrl('https://eth-mainnet.example.com')
 *
 * // Decode message from log
 * const message = EVMChain.decodeMessage(log)
 *
 * // Validate address format
 * const normalized = EVMChain.getAddress('0xABC...')
 * ```
 */
export type ChainStatic<F extends ChainFamily = ChainFamily> = Function & {
  readonly family: F
  readonly decimals: number
  /**
   * Async constructor: builds a Chain from an RPC endpoint URL.
   *
   * @param url - RPC endpoint URL
   * @param ctx - Optional context with logger and API client configuration
   * @returns Promise resolving to Chain instance
   *
   * @throws {@link CCIPChainNotFoundError} if chain cannot be identified
   *
   * @example Create chain from RPC
   * ```typescript
   * const chain = await EVMChain.fromUrl('https://eth-mainnet.example.com')
   * console.log(`Connected to: ${chain.network.name}`)
   * ```
   */
  fromUrl(url: string, ctx?: ChainContext): Promise<Chain<F>>
  /**
   * Try to decode a CCIP message from a log/event originated from this source chain.
   * The parsing is specific to this chain family, but content may target other chains.
   *
   * @param log - Chain generic log
   * @returns Decoded CCIP message with merged extraArgs, or undefined if not a CCIP message
   *
   * @example Decode message from log
   * ```typescript
   * const message = EVMChain.decodeMessage(log)
   * if (message) {
   *   console.log(`Message ID: ${message.messageId}`)
   * }
   * ```
   */
  decodeMessage(log: Pick<ChainLog, 'data'>): CCIPMessage | undefined
  /**
   * Try to decode an extraArgs array serialized for this chain family.
   *
   * @param extraArgs - Extra args bytes (Uint8Array, HexString or base64)
   * @returns Object containing decoded extraArgs and their tag, or undefined
   *
   * @throws {@link CCIPExtraArgsParseError} if bytes cannot be decoded
   *
   * @example Decode extra args
   * ```typescript
   * const decoded = EVMChain.decodeExtraArgs(message.extraArgs)
   * if (decoded?._tag === 'EVMExtraArgsV2') {
   *   console.log(`Gas limit: ${decoded.gasLimit}`)
   * }
   * ```
   */
  decodeExtraArgs(
    extraArgs: BytesLike,
  ):
    | (EVMExtraArgsV1 & { _tag: 'EVMExtraArgsV1' })
    | (EVMExtraArgsV2 & { _tag: 'EVMExtraArgsV2' })
    | (GenericExtraArgsV3 & { _tag: 'GenericExtraArgsV3' })
    | (SVMExtraArgsV1 & { _tag: 'SVMExtraArgsV1' })
    | (SuiExtraArgsV1 & { _tag: 'SuiExtraArgsV1' })
    | undefined
  /**
   * Encode extraArgs for this chain family.
   *
   * @param extraArgs - Extra args object to encode
   * @returns Encoded hex string
   *
   * @example Encode extra args
   * ```typescript
   * const encoded = EVMChain.encodeExtraArgs({
   *   gasLimit: 200000n,
   *   strict: false,
   * })
   * ```
   */
  encodeExtraArgs(extraArgs: ExtraArgs): string
  /**
   * Decode a commit (CommitReportAccepted) event.
   *
   * @param log - Chain generic log
   * @param lane - If passed, filter or validate reports by lane
   * @returns Array of commit reports contained in the log, or undefined
   *
   * @example Decode commit from log
   * ```typescript
   * const commits = EVMChain.decodeCommits(log, lane)
   * if (commits) {
   *   console.log(`Found ${commits.length} commit(s)`)
   * }
   * ```
   */
  decodeCommits(log: Pick<ChainLog, 'data'>, lane?: Lane): CommitReport[] | undefined
  /**
   * Decode a receipt (ExecutionStateChanged) event.
   *
   * @param log - Chain generic log
   * @returns ExecutionReceipt or undefined if not a recognized receipt
   *
   * @example Decode execution receipt
   * ```typescript
   * const receipt = EVMChain.decodeReceipt(log)
   * if (receipt) {
   *   console.log(`State: ${receipt.state}, Message: ${receipt.messageId}`)
   * }
   * ```
   */
  decodeReceipt(log: Pick<ChainLog, 'data'>): ExecutionReceipt | undefined
  /**
   * Receive a bytes array and try to decode and normalize it as an address of this chain family.
   *
   * @param bytes - Bytes array (Uint8Array, HexString or Base64)
   * @returns Address in this chain family's format
   *
   * @throws {@link CCIPAddressInvalidEvmError} if invalid EVM address
   * @throws {@link CCIPDataFormatUnsupportedError} if invalid Aptos/Sui address
   *
   * @example Normalize address
   * ```typescript
   * const normalized = EVMChain.getAddress('0xABC123...')
   * console.log(normalized) // checksummed address
   * ```
   */
  getAddress(bytes: BytesLike): string
  /**
   * Validates a transaction hash format for this chain family.
   *
   * @param v - Value to validate
   * @returns True if value is a valid transaction hash format
   *
   * @example Validate transaction hash
   * ```typescript
   * if (EVMChain.isTxHash(userInput)) {
   *   const tx = await chain.getTransaction(userInput)
   * }
   * ```
   */
  isTxHash(v: unknown): v is string
  /**
   * Format an address for human-friendly display.
   * Defaults to getAddress if not overridden.
   *
   * @param address - Address string in any recognized format
   * @returns Human-friendly address string for display
   *
   * @example Format address for display
   * ```typescript
   * const display = EVMChain.formatAddress?.(rawAddress) ?? rawAddress
   * console.log(display)
   * ```
   */
  formatAddress?(address: string): string
  /**
   * Format a transaction hash for human-friendly display.
   *
   * @param hash - Transaction hash string
   * @returns Human-friendly hash string for display
   *
   * @example Format tx hash for display
   * ```typescript
   * const display = EVMChain.formatTxHash?.(rawHash) ?? rawHash
   * console.log(display)
   * ```
   */
  formatTxHash?(hash: string): string
  /**
   * Create a leaf hasher for this dest chain and lane.
   *
   * @param lane - Source, dest and onramp lane info
   * @param ctx - Context object containing logger
   * @returns LeafHasher function that takes a message and returns its hash
   *
   * @throws {@link CCIPHasherVersionUnsupportedError} if hasher version unsupported
   *
   * @example Create leaf hasher
   * ```typescript
   * const hasher = EVMChain.getDestLeafHasher(lane, { logger })
   * const leafHash = hasher(message)
   * ```
   */
  getDestLeafHasher(lane: Lane, ctx?: WithLogger): LeafHasher
  /**
   * Try to parse an error or bytearray generated by this chain family.
   *
   * @param data - Caught object, string or bytearray
   * @returns Ordered record with messages/properties, or undefined/null if not recognized
   *
   * @example Parse contract error
   * ```typescript
   * try {
   *   await chain.sendMessage(opts)
   * } catch (err) {
   *   const parsed = EVMChain.parse?.(err)
   *   if (parsed) console.log('Contract error:', parsed)
   * }
   * ```
   */
  parse?(data: unknown): Record<string, unknown> | undefined | null
  /**
   * Returns a copy of a message, populating missing fields like `extraArgs` with defaults
   * It's expected to return a message suitable at least for basic token transfers
   * @param message - AnyMessage (from source), containing at least `receiver`
   * @returns A message suitable for `sendMessage` to this destination chain family
   */
  buildMessageForDest(message: MessageInput): AnyMessage
}

/** Function type for getting a Chain instance by ID, selector, or name. */
export type ChainGetter = (idOrSelectorOrName: number | string | bigint) => Promise<Chain>
