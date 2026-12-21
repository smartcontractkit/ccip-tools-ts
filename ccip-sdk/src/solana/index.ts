import { Buffer } from 'buffer'

import { type IdlTypes, BorshAccountsCoder } from '@coral-xyz/anchor'
import { NATIVE_MINT } from '@solana/spl-token'
import {
  type Commitment,
  type ConnectionConfig,
  type VersionedTransactionResponse,
  Connection,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
} from '@solana/web3.js'
import bs58 from 'bs58'
import {
  type BytesLike,
  ZeroHash,
  dataLength,
  dataSlice,
  encodeBase58,
  encodeBase64,
  hexlify,
  isHexString,
  randomBytes,
  toBeHex,
  toBigInt,
  zeroPadValue,
} from 'ethers'
import { type Memoized, memoize } from 'micro-memoize'
import type { PickDeep } from 'type-fest'

import {
  type BlockInfo,
  type ChainContext,
  type ChainStatic,
  type GetBalanceOpts,
  type LogFilter,
  type TokenInfo,
  type TokenPoolConfig,
  type TokenPoolConfigOpts,
  type TokenPoolRemote,
  type TokenPoolRemotesOpts,
  type TokenPrice,
  type TotalFeesEstimate,
  Chain,
} from '../chain.ts'
import {
  CCIPAddressInvalidError,
  CCIPArgumentInvalidError,
  CCIPBlockTimeNotFoundError,
  CCIPCommitHistoryPrunedError,
  CCIPContractNotRouterError,
  CCIPDataFormatUnsupportedError,
  CCIPExecutionReportChainMismatchError,
  CCIPExecutionStateInvalidError,
  CCIPExtraArgsInvalidError,
  CCIPExtraArgsLengthInvalidError,
  CCIPFinalityNotAllowedError,
  CCIPLogDataMissingError,
  CCIPLogsAddressRequiredError,
  CCIPPartialTransactionSubmissionError,
  CCIPSolanaOffRampEventsNotFoundError,
  CCIPSplTokenInvalidError,
  CCIPTokenAccountNotFoundError,
  CCIPTokenDataParseError,
  CCIPTokenPoolChainConfigNotFoundError,
  CCIPTokenPoolStateNotFoundError,
  CCIPTopicsInvalidError,
  CCIPTransactionNotFoundError,
  CCIPWalletInvalidError,
} from '../errors/index.ts'
import { encodeMessageV1 } from '../evm/messageCodec.ts'
import {
  type EVMExtraArgsV2,
  type ExtraArgs,
  type FinalityAllowed,
  type FinalityRequested,
  type GenericExtraArgsV3,
  type SVMExtraArgsV1,
  type SuiExtraArgsV1,
  EVMExtraArgsV2Tag,
  GenericExtraArgsV3Tag,
  SuiExtraArgsV1Tag,
  encodeFinality,
} from '../extra-args.ts'
import { createRateLimitedFetch, fetchProfileForUrl } from '../fetch.ts'
import {
  type GetRequiredCCVsMessage,
  type GetRequiredCCVsResult,
  getDestTokenAmount,
} from '../gas.ts'
import type { LeafHasher } from '../hasher/common.ts'
import { decodeMessageV1 } from '../messages.ts'
import { type NetworkInfo, ChainFamily, networkInfo } from '../networks.ts'
import { buildMessageForDest, decodeMessage, normalizeDeep } from '../requests.ts'
import SELECTORS from '../selectors.ts'
import { DEFAULT_GAS_LIMIT } from '../shared/constants.ts'
import { supportedChains } from '../supported-chains.ts'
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
  type MergeArrayElements,
  type WithLogger,
  CCIPVersion,
  ExecutionState,
} from '../types.ts'
import {
  bytesToBuffer,
  decodeAddress,
  decodeOnRampAddress,
  getAddressBytes,
  getDataBytes,
  leToBigInt,
  memoizeBlockInfo,
  parseTypeAndVersion,
  passesTypeAndVersion,
  toLeArray,
  util,
} from '../utils.ts'
import { cleanUpBuffers } from './cleanup.ts'
import { newProgram, sizedCoder } from './coder.ts'
import {
  executeV2,
  generateUnsignedExecuteBufferV2,
  generateUnsignedExecuteV2,
  getVerificationPolicyV2,
} from './exec-v2.ts'
import { generateUnsignedExecuteReport } from './exec.ts'
import {
  type SVMTokenReceiverUsage,
  decodeSVMExecutorArgsV1,
  decodeSolanaGenericExtraArgsV3,
  decodeSolanaSuiExtraArgsV1,
  encodeSVMExecutorArgsV1,
  encodeSolanaExtraArgs,
} from './extra-args.ts'
import { type SolanaReceiverVersion, estimateExecComputeUnits, getReceiverVersion } from './gas.ts'
import { getV16SolanaLeafHasher } from './hasher.ts'
import { IDL as CCIP_OFFRAMP_IDL } from './idl/1.6.0/CCIP_OFFRAMP.ts'
import { IDL as CCIP_ROUTER_IDL } from './idl/1.6.0/CCIP_ROUTER.ts'
import { IDL as FEE_QUOTER_IDL } from './idl/1.6.0/FEE_QUOTER.ts'
import { IDL as CCIP_OFFRAMP_V2_IDL } from './idl/2.0.0/CCIP_OFFRAMP.ts'
import { IDL as CCIP_ROUTER_V2_IDL } from './idl/2.0.0/CCIP_ROUTER.ts'
import { simulateLockOrBurn as simulateLockOrBurnSolana } from './lock-or-burn.ts'
import { getTransactionsForAddress } from './logs.ts'
import {
  type SolanaSendLane,
  generateUnsignedCcipSendV2,
  getFeeV2,
  observeDestChainV2,
  selectSendLane,
  v2LaneUnavailableReason,
} from './send-v2.ts'
import { generateUnsignedCcipSend, getFee } from './send.ts'
import { cacheGetSignaturesForAddress } from './signatures-cache.ts'
import {
  type TokenAccountResolution,
  decodeTokenAdminRegistryConfig,
  getTokenAdminRegistryConfig,
} from './token-admin-registry.ts'
import {
  decodeCctpVerifierFastFinalityBps,
  decodeTokenPoolChainConfig,
  decodeTokenPoolChainConfigOverride,
  decodeTokenPoolChainConfigV2,
  decodeTokenPoolFinality,
  decodeTokenPoolStateConfig,
  deriveCctpVerifierConfigPda,
  deriveTokenPoolChainConfigOverridePda,
  deriveTokenPoolChainConfigV2Pda,
} from './token-pool.ts'
import {
  type CCIPMessage_V1_6_Solana,
  type SolanaSendMessageOpts,
  type UnsignedSolanaTx,
  isWallet,
} from './types.ts'
import {
  type SolanaSentSlice,
  type SolanaSplitMode,
  convertRateLimiter,
  getErrorFromLogs,
  hexDiscriminator,
  isTransactionTooLargeError,
  parseSolanaLogs,
  resolveATA,
  simulateAndSendTxs,
  simulationProvider,
} from './utils.ts'
export type { SolanaSendMessageOpts, SolanaSentSlice, SolanaSplitMode, UnsignedSolanaTx }

const routerCoder = sizedCoder(CCIP_ROUTER_IDL)
const routerV2Coder = sizedCoder(CCIP_ROUTER_V2_IDL)
const offrampCoder = sizedCoder(CCIP_OFFRAMP_IDL)
const offrampV2Coder = sizedCoder(CCIP_OFFRAMP_V2_IDL)
// const commonCoder = sizedCoder(CCIP_COMMON_IDL)

interface ParsedTokenInfo {
  name?: string
  symbol?: string
  decimals: number
  extensions?: Array<{
    extension: string
    state: { name?: string; symbol?: string; [key: string]: unknown }
  }>
}

// hardcoded symbols for tokens without metadata
const unknownTokens: { [mint: string]: string } = {
  '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU': 'USDC', // devnet
}

/** Solana-specific log structure with transaction reference and log level. */
export type SolanaLog = ChainLog & {
  tx?: SolanaTransaction
  data: string
  level: number
  type: 'log' | 'data' | 'cpi'
}
/** Solana-specific transaction structure with versioned transaction response. */
export type SolanaTransaction = MergeArrayElements<
  ChainTransaction,
  {
    tx: VersionedTransactionResponse
    logs: readonly SolanaLog[]
  }
>

/**
 * Solana chain implementation supporting Solana networks.
 *
 * Provides methods for sending CCIP cross-chain messages, querying message
 * status, fetching fee quotes, and manually executing pending messages on
 * Solana networks.
 *
 * @remarks
 * Solana uses CCIP v1.6+ protocol only.
 *
 * @example Create from RPC URL
 * ```typescript
 * import { SolanaChain } from '@chainlink/ccip-sdk'
 *
 * const chain = await SolanaChain.fromUrl('https://api.devnet.solana.com')
 * console.log(`Connected to: ${chain.network.name}`)
 * ```
 *
 * @example Query messages in a transaction
 * ```typescript
 * const requests = await chain.getMessagesInTx('5abc123...')
 * for (const req of requests) {
 *   console.log(`Message ID: ${req.message.messageId}`)
 * }
 * ```
 */
export class SolanaChain extends Chain<typeof ChainFamily.Solana> {
  static {
    supportedChains[ChainFamily.Solana] ??= SolanaChain
  }
  static readonly family = ChainFamily.Solana
  static readonly decimals = 9

  connection: Connection
  commitment: Commitment = 'confirmed'

  /**
   * Creates a new SolanaChain instance.
   * @param connection - Solana connection instance.
   * @param network - Network information for this chain.
   */
  constructor(connection: Connection, network: NetworkInfo, ctx?: ChainContext) {
    super(network, ctx)

    this.connection = connection

    // Memoize expensive operations
    this.typeAndVersion = memoize(this.typeAndVersion.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 100,
    })
    // cache whole signature lists per address (up to 30min), to speed up consecutive
    // paginations over the same address
    this.connection.getSignaturesForAddress = cacheGetSignaturesForAddress(this.connection)
    this.getBlockInfo = memoizeBlockInfo(this.getBlockInfo.bind(this))
    this.getTransaction = memoize(this.getTransaction.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 100,
      expires: 5e3,
    })
    this.getTokenForTokenPool = memoize(this.getTokenForTokenPool.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 100,
      expires: 600e3,
    })
    this.getTokenInfo = memoize(this.getTokenInfo.bind(this), {
      async: true,
      maxArgs: 1,
      maxSize: 100,
      expires: 600e3,
    })
    // cache account info for 5 seconds
    this.connection.getAccountInfo = memoize(this.connection.getAccountInfo.bind(this.connection), {
      maxArgs: 2,
      maxSize: 100,
      expires: 5e3,
      transformKey: ([address, commitment]) =>
        [(address as PublicKey).toString(), commitment] as const,
    })

    this._getRouterConfig = memoize(this._getRouterConfig.bind(this), {
      async: true,
      maxArgs: 1,
      expires: 60e3,
    })
    this._getOffRampReferenceAddresses = memoize(this._getOffRampReferenceAddresses.bind(this), {
      async: true,
      maxArgs: 1,
      expires: 60e3,
    })
    this.getOnRampConfig = memoize(this.getOnRampConfig.bind(this), {
      async: true,
      maxArgs: 3,
      // the lane version selects the 1.6 or the 2.0 lane config of a 2.0 router; key on it, not
      // on the options object's identity (a new literal on every call)
      transformKey: ([onRamp, destChainSelector, opts]) =>
        [onRamp, destChainSelector, opts?.version] as const,
      expires: 60e3,
    })
    this.getOffRampConfig = memoize(this.getOffRampConfig.bind(this), {
      async: true,
      maxArgs: 2,
      expires: 60e3,
    })

    // the lane observation decides the lane version every method sees: getFee and the send it
    // quotes for, lane features and the default lane config agree for 10min
    this._observeDestChainV2 = memoize(this._observeDestChainV2.bind(this), {
      async: true,
      maxArgs: 2,
      maxSize: 100,
      expires: 600e3,
    })
    this.getFeeTokens = memoize(this.getFeeTokens.bind(this), { async: true, maxArgs: 1 })
    this.getOffRampsForRouter = memoize(this.getOffRampsForRouter.bind(this), {
      async: true,
      maxArgs: 2,
      maxSize: 10,
    })
  }

  /**
   * Creates a Solana connection from a URL.
   * @param url - RPC endpoint URL (https://, http://, wss://, or ws://).
   * @param ctx - context containing logger.
   * @returns Solana Connection instance.
   * @throws {@link CCIPDataFormatUnsupportedError} if URL format is invalid
   */
  static _getConnection(
    url: string,
    ctx?: WithLogger & { fetch?: typeof fetch; abort?: AbortSignal },
  ): Connection {
    if (!url.startsWith('http') && !url.startsWith('ws')) {
      throw new CCIPDataFormatUnsupportedError(
        `Invalid Solana RPC URL format (should be https://, http://, wss://, or ws://): ${url}`,
      )
    }

    const config: ConnectionConfig = { commitment: 'confirmed' }
    config.fetch = ctx?.fetch ?? createRateLimitedFetch(fetchProfileForUrl(url), ctx)

    return new Connection(url, config)
  }

  /**
   * Creates a SolanaChain instance from an existing connection.
   * @param connection - Solana Connection instance.
   * @param ctx - context containing logger.
   * @returns A new SolanaChain instance.
   */
  static async fromConnection(connection: Connection, ctx?: ChainContext): Promise<SolanaChain> {
    // Get genesis hash to use as chainId
    return new this(connection, networkInfo(await connection.getGenesisHash()), ctx)
  }

  /**
   * Creates a SolanaChain instance from an RPC URL.
   *
   * @param url - RPC endpoint URL (https://, http://, wss://, or ws://).
   * @param ctx - Optional context containing logger and API client configuration.
   * @returns A new SolanaChain instance connected to the specified network.
   * @throws {@link CCIPChainNotFoundError} if chain cannot be identified from genesis hash
   *
   * @example
   * ```typescript
   * // Create from devnet URL
   * const chain = await SolanaChain.fromUrl('https://api.devnet.solana.com')
   *
   * // With custom logger
   * const chain = await SolanaChain.fromUrl(url, { logger: customLogger })
   * ```
   */
  static async fromUrl(url: string, ctx?: ChainContext): Promise<SolanaChain> {
    const connection = this._getConnection(url, ctx)
    return this.fromConnection(connection, ctx)
  }

  // cached
  /**
   * {@inheritDoc Chain.getBlockInfo}
   * @throws {@link CCIPBlockTimeNotFoundError} if block time cannot be retrieved
   */
  async getBlockInfo(block: number | 'latest' | 'finalized'): Promise<BlockInfo> {
    if (typeof block !== 'number') {
      const slot = await this.connection.getSlot(block === 'latest' ? 'confirmed' : block)
      const blockTime = await this.connection.getBlockTime(slot)
      if (blockTime === null) {
        throw new CCIPBlockTimeNotFoundError(`finalized slot ${slot}`)
      }
      return { number: slot, timestamp: blockTime }
    } else if (block <= 0) {
      block = (await this.connection.getSlot('confirmed')) + block
    }

    const blockTime = await this.connection.getBlockTime(block)
    if (blockTime === null) {
      throw new CCIPBlockTimeNotFoundError(block)
    }
    return { number: block, timestamp: blockTime }
  }

  /**
   * {@inheritDoc Chain.getTransaction}
   * @throws {@link CCIPTransactionNotFoundError} if transaction not found
   */
  async getTransaction(hash: string): Promise<SolanaTransaction> {
    const tx = await this.connection.getTransaction(hash, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 1,
    })
    if (!tx)
      throw new CCIPTransactionNotFoundError(hash, { context: { network: this.network.name } })
    if (tx.blockTime) {
      ;(this.getBlockInfo as Memoized<typeof this.getBlockInfo, { async: true }>).cache.set(
        [tx.slot],
        Promise.resolve({ number: tx.slot, timestamp: tx.blockTime }),
      )
    } else {
      tx.blockTime = (await this.getBlockInfo(tx.slot)).timestamp
    }

    // Parse logs from transaction using helper function
    const logs_ = tx.meta
      ? parseSolanaLogs(tx.meta.logMessages ?? [], tx).map((l) => ({
          ...l,
          transactionHash: hash,
          blockNumber: tx.slot,
        }))
      : []

    const chainTx: SolanaTransaction = {
      hash,
      logs: [] as SolanaLog[],
      blockNumber: tx.slot,
      timestamp: tx.blockTime,
      from: tx.transaction.message.staticAccountKeys[0]!.toString(),
      error: tx.meta?.err,
      tx, // specialized solana transaction
    }
    // solana logs include circular reference to tx
    chainTx.logs = logs_.map((l) =>
      Object.assign(l, { blockTimestamp: tx.blockTime!, tx: chainTx }),
    )
    return chainTx
  }

  /**
   * Internal method to get transactions for an address with pagination.
   * @param opts - Log filter options.
   * @returns Async generator of Solana transactions.
   */
  async *getTransactionsForAddress(
    opts: LeanNumbers<Omit<LogFilter, 'topics'>> & {
      pollInterval?: number
      excludeAddresses?: string[]
    },
  ): AsyncGenerator<SolanaTransaction> {
    if (opts.watch) {
      opts = {
        ...opts,
        watch:
          opts.watch instanceof AbortSignal
            ? AbortSignal.any([opts.watch, this.abort])
            : this.abort,
      }
    }
    yield* getTransactionsForAddress(opts, this)
  }

  /**
   * Retrieves logs from Solana transactions with enhanced chronological ordering.
   *
   * Behavior:
   * - If opts.startBlock or opts.startTime is provided:
   *   * Fetches ALL signatures for the address going back in time
   *   * Continues fetching until finding signatures older than the start target
   *   * Filters out signatures older than start criteria
   *   * Returns logs in chronological order (oldest first)
   *
   * - If opts.startBlock and opts.startTime are omitted:
   *   * Uses slot 0 as the forward start for non-watch queries
   *
   * @param opts - Log filter options containing:
   *   - `startBlock`: Starting slot number (inclusive)
   *       Solana's special case: if startBlock=0, fetch only one page of getSignaturesForAddress
   *   - `startTime`: Starting Unix timestamp (inclusive)
   *   - `endBlock`: Ending slot number (inclusive)
   *   - `endBefore`: Fetch signatures before this transaction
   *   - `address`: Program address to filter logs by (required for Solana)
   *   - `topics`: Array of topics to filter logs by (optional); either 0x-8B discriminants or event names
   *   - `watch`: Watch for new logs
   *   - `programs`: Special option to allow querying by address of interest, but yielding matching
   *     logs from specific (string address) program or any (true)
   * @returns AsyncIterableIterator of parsed ChainLog objects.
   * @throws {@link CCIPLogsAddressRequiredError} if address is not provided
   * @throws {@link CCIPTopicsInvalidError} if topics contain invalid values
   */
  async *getLogs(
    opts: LeanNumbers<LogFilter> & { programs?: string[] | true },
  ): AsyncGenerator<SolanaLog> {
    let programs: true | string[]
    let excludeAddresses
    if (!opts.address) {
      throw new CCIPLogsAddressRequiredError()
    } else if (!opts.programs) {
      programs = [opts.address]
      if (opts.topics?.length === 1 && opts.topics[0] === 'ExecutionStateChanged') {
        // optimization: when querying offramp's execs, exclude txs including `fee_billing_signer` (used only in commits)
        const [pdaAddr] = PublicKey.findProgramAddressSync(
          [Buffer.from('fee_billing_signer')],
          new PublicKey(/* OffRamp */ opts.address),
        )
        excludeAddresses = [pdaAddr.toBase58()]
      }
    } else {
      programs = opts.programs
    }
    let topics
    if (opts.topics?.length) {
      if (!opts.topics.every((topic) => typeof topic === 'string'))
        throw new CCIPTopicsInvalidError(opts.topics)
      // append events discriminants (if not 0x-8B already), but keep OG topics
      topics = [
        ...opts.topics,
        ...opts.topics.filter((t) => !isHexString(t, 8)).map((t) => hexDiscriminator(t)),
      ]
    }

    // Process signatures and yield logs
    const since = opts.since
    for await (const tx of this.getTransactionsForAddress({ ...opts, excludeAddresses })) {
      for (const log of tx.logs) {
        // Per-log resume exclusivity: the hinted tx streams WHOLE (the node's
        // `until` cursor is transaction-granular and would drop its same-tx
        // followers), so within the hinted tx logs at/before the hinted index —
        // which the previous run emitted — are skipped, while later same-tx
        // logs (batch executions, multi-topic streams) still flow.
        if (
          since?.transactionHash != null &&
          since.index != null &&
          log.transactionHash === since.transactionHash &&
          log.index <= since.index
        )
          continue
        // Filter and yield logs from the specified program, and which match event discriminant or log prefix
        if (
          (programs !== true && !programs.includes(log.address)) ||
          (topics &&
            !topics.some(
              (t) =>
                t === log.topics[0] || (typeof log.data === 'string' && log.data.startsWith(t)),
            ))
        )
          continue
        if (!(await passesTypeAndVersion(this, log.address, opts.typeAndVersions))) continue
        yield log
      }
    }
  }

  /** {@inheritDoc Chain.getMessagesInBatch} */
  override async getMessagesInBatch<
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
    const [destChainStatePda] = PublicKey.findProgramAddressSync(
      [Buffer.from('dest_chain_state'), toLeArray(request.lane.destChainSelector, 8)],
      new PublicKey(request.log.address),
    )
    // getMessagesInBatch pass opts back to getLogs; use it to narrow getLogs filter only to
    // txs touching destChainStatePda
    const opts_: Parameters<SolanaChain['getLogs']>[0] = {
      ...opts,
      programs: [request.log.address],
      address: destChainStatePda.toBase58(),
    }
    return super.getMessagesInBatch(request, range, opts_ as { page?: number })
  }

  /** {@inheritDoc Chain.typeAndVersion} */
  async typeAndVersion(address: string) {
    const program = newProgram(
      CCIP_OFFRAMP_IDL, // `typeVersion` schema should be the same
      new PublicKey(address),
      simulationProvider(this),
    )

    // Create the typeVersion instruction
    const returnDataString = (await program.methods
      .typeVersion()
      .accounts({ clock: SYSVAR_CLOCK_PUBKEY })
      .view()) as string
    const res = parseTypeAndVersion(returnDataString.trim())
    if (res[1].startsWith('0.1.')) res[1] = CCIPVersion.V1_6
    return res
  }

  /**
   * On Solana, Router is OnRamp
   */
  override async getRouterForOnRamp(onRamp: string, _destChainSelector: bigint): Promise<string> {
    return onRamp
  }

  /**
   * {@inheritDoc Chain.getOnRampConfig}
   *
   * A 2.0 Router serves a 1.6 lane (`ccip_send`, `dest_chain_state` PDA) and a 2.0 lane
   * (`ccip_send_v2`, `dest_chain_state_v2` PDA) to the same destination. `opts.version`
   * selects which lane config to read; without it, the lane messages are sent over: on a 2.0
   * Router, the 2.0 lane only if it's configured and without its sender allowlist enabled, or if
   * the Router has no 1.6 lane to fall back to (see {@link SolanaChain.getFee}).
   */
  async getOnRampConfig(
    onRamp: string,
    destChainSelector: bigint,
    opts?: { version?: CCIPVersion },
  ) {
    const [, version, typeAndVersion] = await this.typeAndVersion(onRamp)
    // the lane version is the send interface, not the Router build: a 2.x Router (e.g. 2.1.0)
    // serves the 2.0 lane
    const laneVersion =
      opts?.version ??
      (version < CCIPVersion.V2_0
        ? (version as CCIPVersion)
        : v2LaneUnavailableReason(await this._observeDestChainV2(onRamp, destChainSelector))
          ? CCIPVersion.V1_6
          : CCIPVersion.V2_0)
    const routerConfig = await this._getRouterConfig(onRamp)

    // CCIP v2 router (`ccip-router 2.0.0-dev`) stores the per-lane dest chain state under a
    // different PDA seed (`dest_chain_state_v2`) and account type (`DestChainCcipV2`), and folds
    // the lane fee config into that account instead of a separate FeeQuoter dest_chain account
    // (fees are quoted by a committee-verifier CCV at send time). Handle it separately; the rest
    // of the router (Config account) stays byte-compatible with the 1.6 IDL.
    if (laneVersion >= CCIPVersion.V2_0) {
      const program = newProgram(CCIP_ROUTER_V2_IDL, new PublicKey(onRamp), {
        connection: this.connection,
      })
      const [destChainStatePda] = PublicKey.findProgramAddressSync(
        [Buffer.from('dest_chain_state_v2'), toLeArray(destChainSelector, 8)],
        new PublicKey(onRamp),
      )
      const destChainState = await program.account.destChainCcipV2.fetch(destChainStatePda)
      const config = normalizeDeep(
        {
          ...routerConfig,
          destChainSelector,
          rmn: routerConfig.rmnRemote,
          ...destChainState.config,
          router: onRamp,
          typeAndVersion,
        },
        {
          sourceFamily: (this.constructor as typeof SolanaChain).family,
          destFamily: networkInfo(destChainSelector).family,
        },
      )
      return { ...config, laneVersion }
    }

    const program = newProgram(CCIP_ROUTER_IDL, new PublicKey(onRamp), {
      connection: this.connection,
    })

    const [destChainStatePda] = PublicKey.findProgramAddressSync(
      [Buffer.from('dest_chain_state'), toLeArray(destChainSelector, 8)],
      new PublicKey(onRamp),
    )
    const destChainState = await program.account.destChain.fetch(destChainStatePda)

    const feeQuoter = newProgram(FEE_QUOTER_IDL, routerConfig.feeQuoter, {
      connection: this.connection,
    })
    const [feeQuoterConfigAddress] = PublicKey.findProgramAddressSync(
      [Buffer.from('config')],
      routerConfig.feeQuoter,
    )
    const [feeQuoterDestAddress] = PublicKey.findProgramAddressSync(
      [Buffer.from('dest_chain'), toLeArray(destChainSelector, 8)],
      routerConfig.feeQuoter,
    )
    const [feeQuoterConfig, feeQuoterDestConfig] = await Promise.all([
      feeQuoter.account.config.fetch(feeQuoterConfigAddress),
      feeQuoter.account.destChain.fetch(feeQuoterDestAddress),
    ])
    const config = normalizeDeep(
      {
        ...routerConfig,
        destChainSelector,
        ...destChainState.config,
        feeQuoterConfig: { ...feeQuoterConfig, ...feeQuoterDestConfig },
        router: onRamp,
        typeAndVersion,
      },
      {
        sourceFamily: (this.constructor as typeof SolanaChain).family,
        destFamily: networkInfo(destChainSelector).family,
      },
    )
    return { ...config, laneVersion }
  }

  /**
   * Fetch `reference_addresses` PDA for the OffRamp.
   *
   * The layout differs between v1.6 (no `bump` byte) and v2 (`bump` between `version` and
   * `router`), so we load the matching IDL after `typeAndVersion`:
   *   - v1.6  → `CCIP_OFFRAMP_IDL.referenceAddresses` (version + router + …)
   *   - v2    → `CCIP_OFFRAMP_V2_IDL.referenceAddresses` (version + bump + router + …)
   */
  private async _getOffRampReferenceAddresses(offRamp: string) {
    const offRamp_ = new PublicKey(offRamp)
    const [, version] = await this.typeAndVersion(offRamp)
    const program = newProgram(
      version.startsWith('2.') ? CCIP_OFFRAMP_V2_IDL : CCIP_OFFRAMP_IDL,
      offRamp_,
      { connection: this.connection },
    )
    const [referenceAddressesPda] = PublicKey.findProgramAddressSync(
      [Buffer.from('reference_addresses')],
      offRamp_,
    )
    return program.account.referenceAddresses.fetch(referenceAddressesPda)
  }

  /**
   * {@inheritDoc Chain.getOffRampConfig}
   */
  async getOffRampConfig(offRamp: string, sourceChainSelector: bigint) {
    const offRamp_ = new PublicKey(offRamp)
    const [, version, typeAndVersion] = await this.typeAndVersion(offRamp)

    // referenceAddresses is byte-identical across 1.6 and 2.0, so read it with the 1.6 IDL always.
    const refAddresses = await this._getOffRampReferenceAddresses(offRamp)

    // The `source_chain_state` PDA seed is unchanged in v2, but the `SourceChain` account layout
    // differs: v2 dropped the `state` (minSeqNr) field and reshaped `SourceChainConfig`. Decode
    // with the matching IDL.
    const isV2 = version.startsWith('2.')
    const program = newProgram(isV2 ? CCIP_OFFRAMP_V2_IDL : CCIP_OFFRAMP_IDL, offRamp_, {
      connection: this.connection,
    })

    // Read source_chain_state PDA for onRamp and other config fields
    const [statePda] = PublicKey.findProgramAddressSync(
      [Buffer.from('source_chain_state'), toLeArray(sourceChainSelector, 8)],
      offRamp_,
    )
    const sourceChain = await program.account.sourceChain.fetch(statePda)
    // v1 carries a per-lane `state` (minSeqNr); v2 has none.
    const state = 'state' in sourceChain ? sourceChain.state : undefined

    // v1 exposes a single `onRamp`; v2 exposes a `onRamps` Vec. Normalize both to `onRamps`.
    const sourceFamily = networkInfo(sourceChainSelector).family
    const decodeOnRampField = (
      onRampField: { bytes: readonly number[]; len: number },
      version?: CCIPVersion,
    ) =>
      decodeOnRampAddress(
        getAddressBytes(onRampField.bytes).subarray(0, onRampField.len),
        sourceFamily,
        version,
      )
    const onRamps = Array.isArray(sourceChain.config.onRamps)
      ? sourceChain.config.onRamps.map((onRamp) => decodeOnRampField(onRamp, CCIPVersion.V2_0))
      : [decodeOnRampField(sourceChain.config.onRamp)]
    const { onRamp: _onRamp, onRamps: _onRamps, ...sourceConfig } = sourceChain.config

    return normalizeDeep(
      {
        ...refAddresses,
        rmn: refAddresses.rmnRemote,
        sourceChainSelector,
        ...sourceConfig,
        ...state,
        onRamps,
        typeAndVersion,
      },
      {
        sourceFamily,
        destFamily: (this.constructor as typeof SolanaChain).family,
      },
    )
  }

  /** {@inheritDoc Chain.getNativeTokenForRouter} */
  getNativeTokenForRouter(_router: string): Promise<string> {
    return Promise.resolve(NATIVE_MINT.toBase58())
  }

  /**
   * {@link Chain.getOffRampsForRouter}
   *
   * Both 1.6 and v2 routers maintain `allowed_offramp` marker PDAs per
   * `(sourceChainSelector, offRamp)` pair, seeded as `[allowed_offramp, selectorLE, offRamp]`.
   * The offRamp pubkey lives only in the seeds (marker data is just the 8-byte
   * discriminator), so we:
   *  1. enumerate all `allowed_offramp` marker accounts owned by the router
   *     (filtered by 8-byte data length),
   *  2. read a marker's transaction history (offRamps reference their marker
   *     when executing),
   *  3. for every program invoked in those txs, re-derive its markers for every known source
   *     chain (of the router's network type): matches prove the program is an offRamp, and the
   *     markers explained this way are skipped in step 2,
   *  4. keep the offRamps whose marker for our `sourceChainSelector` exists; as a fallback, any
   *     account key that reproduces a marker for `sourceChainSelector` is one too.
   * All matching offRamps are returned (not just the first), so lanes with more than one offRamp
   * (e.g. a 2.0 router's 1.6 and 2.0 offRamps, or historical ones) are fully discovered. Only a
   * few markers need RPC calls: one for each offRamp program, plus markers of unknown chains.
   *
   * @throws {@link CCIPSolanaOffRampEventsNotFoundError} if no OffRamp markers
   *         match for this source chain.
   */
  async getOffRampsForRouter(router: string, sourceChainSelector: bigint): Promise<string[]> {
    const [, version] = await this.typeAndVersion(router)
    if (version.startsWith('1.')) {
      // feeQuoter is present in router's config, and has a DestChainState account which is updated by
      // the offramps, so we can use it to narrow the search for the offramp
      const { feeQuoter } = await this._getRouterConfig(router)

      const [feeQuoterDestChainStateAccountAddress] = PublicKey.findProgramAddressSync(
        [Buffer.from('dest_chain'), toLeArray(sourceChainSelector, 8)],
        feeQuoter,
      )

      for await (const log of this.getLogs({
        programs: true,
        address: feeQuoterDestChainStateAccountAddress.toBase58(),
        startBlock: 0, // use getLogs special-case to do a single getSignaturesForAddress pass
        endBlock: 'finalized',
        topics: ['ExecutionStateChanged', 'CommitReportAccepted', 'Transmitted'],
      })) {
        return [log.address] // assume single offramp per router/deployment on Solana
      }
    }

    const routerPk = new PublicKey(router)
    // `allowed_offramp` markers are 8-byte accounts (discriminator only) on both
    // 1.6 and v2 routers. Filter by data length to find them without needing a
    // Program/IDL instance.
    const markers = await this.connection.getProgramAccounts(routerPk, {
      filters: [{ dataSize: 8 }],
      encoding: 'base64',
    })
    const markerSet = new Set(markers.map(({ pubkey }) => pubkey.toBase58()))
    const markerFor = (selector: bigint, offRamp: PublicKey) =>
      PublicKey.findProgramAddressSync(
        [Buffer.from('allowed_offramp'), toLeArray(selector, 8), offRamp.toBuffer()],
        routerPk,
      )[0].toBase58()

    // A router has one marker per (source chain, offRamp) pair, but few offRamp programs (e.g. a
    // 2.0 router serves a 1.6 and a 2.0 offRamp, each allowed for many source chains). Once a tx
    // shows an offRamp program, derive its markers for every known source chain of this network
    // type: the markers that this explains need no RPC calls. Fetching every marker's history in
    // parallel instead made public RPCs throttle (HTTP 429) for minutes on a 32-marker router.
    const knownSelectors = new Set([sourceChainSelector])
    for (const { selector, network_type } of Object.values(SELECTORS))
      if (network_type === this.network.networkType) knownSelectors.add(selector)
    const offRamps = new Set<string>()
    const explained = new Set<string>()
    const testedPrograms = new Set<string>()
    const testProgram = (program: PublicKey) => {
      const programAddr = program.toBase58()
      if (testedPrograms.has(programAddr)) return
      testedPrograms.add(programAddr)
      for (const selector of knownSelectors) {
        const marker = markerFor(selector, program)
        if (!markerSet.has(marker)) continue
        explained.add(marker)
        if (selector === sourceChainSelector) offRamps.add(programAddr)
      }
    }

    for (const { pubkey } of markers) {
      const marker = pubkey.toBase58()
      if (explained.has(marker)) continue
      const sigs = await this.connection.getSignaturesForAddress(pubkey, { limit: 10 })
      for (const { signature } of sigs) {
        const tx = await this.connection.getTransaction(signature, {
          maxSupportedTransactionVersion: 1,
          commitment: 'confirmed',
        })
        if (!tx) continue
        const accountKeys = tx.transaction.message.getAccountKeys({
          accountKeysFromLookups: tx.meta?.loadedAddresses,
        })
        // the offRamp runs the instruction (execute) that references its marker, at the top
        // level or through a CPI
        for (const { programIdIndex } of [
          ...tx.transaction.message.compiledInstructions,
          ...(tx.meta?.innerInstructions ?? []).flatMap(({ instructions }) => instructions),
        ]) {
          const program = accountKeys.get(programIdIndex)
          if (program) testProgram(program)
        }
        // fallback: any key that reproduces a marker for our source chain is an offRamp for it
        for (const key of accountKeys.keySegments().flat()) {
          const keyMarker = markerFor(sourceChainSelector, key)
          if (!markerSet.has(keyMarker)) continue
          explained.add(keyMarker)
          offRamps.add(key.toBase58())
        }
        if (explained.has(marker)) break
      }
    }
    this.logger.debug('getOffRampsForRouter: scanned allowed_offramp markers', {
      router,
      sourceChainSelector,
      markers: markers.length,
      unexplained: [...markerSet].filter((m) => !explained.has(m)),
      offRamps: [...offRamps],
    })

    if (!offRamps.size) throw new CCIPSolanaOffRampEventsNotFoundError(router)
    return [...offRamps]
  }

  /** {@inheritDoc Chain.getOnRampForRouter} */
  getOnRampForRouter(router: string, _destChainSelector: bigint): Promise<string> {
    return Promise.resolve(router) // solana's Router is also the OnRamp
  }

  /**
   * {@inheritDoc Chain.getTokenInfo}
   * @throws {@link CCIPSplTokenInvalidError} if token is not a valid SPL token
   * @throws {@link CCIPTokenDataParseError} if token data cannot be parsed
   */
  async getTokenInfo(token: string): Promise<TokenInfo> {
    const mint = new PublicKey(token)
    const mintInfo = await this.connection.getParsedAccountInfo(mint)

    if (
      !mintInfo.value ||
      (typeof mintInfo.value.data === 'object' &&
        'program' in mintInfo.value.data &&
        mintInfo.value.data.program !== 'spl-token' &&
        mintInfo.value.data.program !== 'spl-token-2022')
    ) {
      throw new CCIPSplTokenInvalidError(token)
    }

    if (typeof mintInfo.value.data === 'object' && 'parsed' in mintInfo.value.data) {
      const parsed = mintInfo.value.data.parsed as { info: ParsedTokenInfo }
      const data = parsed.info

      // Token-2022 tokens may embed metadata in extensions
      const tokenMetadataExt = data.extensions?.find((e) => e.extension === 'tokenMetadata')
      const extSymbol = tokenMetadataExt?.state.symbol
      const extName = tokenMetadataExt?.state.name
      const rawSymbol = data.symbol || extSymbol

      // Track whether we have an on-chain authoritative symbol/name (parsed fields or T-2022 extension).
      // unknownTokens / 'UNKNOWN' are fallbacks — Metaplex can still override them.
      let symbol = rawSymbol || unknownTokens[token] || 'UNKNOWN'
      let name = data.name || extName

      const hasAuthoritativeSymbol = !!rawSymbol && rawSymbol !== 'UNKNOWN'
      const hasAuthoritativeName = !!name

      // If symbol or name is missing, try to fetch from Metaplex metadata
      if (!hasAuthoritativeSymbol || !hasAuthoritativeName) {
        try {
          const metadata = await this._fetchTokenMetadata(mint)
          if (metadata) {
            if (metadata.symbol && !hasAuthoritativeSymbol) {
              symbol = metadata.symbol
            }
            if (metadata.name && !name) {
              name = metadata.name
            }
          }
        } catch (error) {
          // Metaplex metadata fetch failed, keep the default values
          this.logger.debug(`Failed to fetch Metaplex metadata for token ${token}:`, error)
        }
      }

      return {
        name,
        symbol,
        decimals: data.decimals,
      }
    } else {
      throw new CCIPTokenDataParseError(token)
    }
  }

  /**
   * {@inheritDoc Chain.getBalance}
   * @throws {@link CCIPTokenAccountNotFoundError} if token account not found
   */
  async getBalance(opts: GetBalanceOpts): Promise<bigint> {
    const { holder, token } = opts
    const holderPubkey = new PublicKey(holder)

    if (!token) {
      return BigInt(await this.connection.getBalance(holderPubkey))
    }

    const tokenPubkey = new PublicKey(token)
    const resolved = await resolveATA(this.connection, tokenPubkey, holderPubkey)

    // Check if ATA exists on-chain
    const ataAccountInfo = await this.connection.getAccountInfo(resolved.ata)
    if (!ataAccountInfo) {
      throw new CCIPTokenAccountNotFoundError(token, holder)
    }

    const accountInfo = await this.connection.getTokenAccountBalance(resolved.ata)
    return BigInt(accountInfo.value.amount)
  }

  /**
   * Fetches token metadata from Metaplex.
   * @param mintPublicKey - Token mint public key.
   * @returns Token name and symbol, or null if not found.
   */
  async _fetchTokenMetadata(
    mintPublicKey: PublicKey,
  ): Promise<{ name: string; symbol: string } | null> {
    try {
      // Token Metadata Program ID
      const TOKEN_METADATA_PROGRAM_ID = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s')

      // Derive metadata account address
      const [metadataPDA] = PublicKey.findProgramAddressSync(
        [Buffer.from('metadata'), TOKEN_METADATA_PROGRAM_ID.toBuffer(), mintPublicKey.toBuffer()],
        TOKEN_METADATA_PROGRAM_ID,
      )

      // Fetch metadata account
      const metadataAccount = await this.connection.getAccountInfo(metadataPDA)
      if (!metadataAccount) {
        return null
      }

      // Parse Metaplex Token Metadata according to the actual format
      // Reference: https://docs.metaplex.com/programs/token-metadata/accounts#metadata
      const data = metadataAccount.data
      if (data.length < 100) {
        return null
      }

      let offset = 0

      // Skip key (1 byte) - discriminator for account type
      offset += 1

      // Skip update_authority (32 bytes)
      offset += 32

      // Skip mint (32 bytes)
      offset += 32

      // Parse name (variable length string)
      if (offset + 4 > data.length) return null
      const nameLength = data.readUInt32LE(offset)
      offset += 4
      if (nameLength > 200 || offset + nameLength > data.length) return null
      const nameBytes = data.subarray(offset, offset + nameLength)
      const name = nameBytes.toString('utf8').replace(/\0/g, '').trim()
      offset += nameLength

      // Parse symbol (variable length string)
      if (offset + 4 > data.length) return null
      const symbolLength = data.readUInt32LE(offset)
      offset += 4
      if (symbolLength > 50 || offset + symbolLength > data.length) return null

      const symbolBytes = data.subarray(offset, offset + symbolLength)
      const symbol = symbolBytes.toString('utf8').replace(/\0/g, '').trim()

      return name || symbol ? { name, symbol } : null
    } catch (error) {
      this.logger.debug('Error fetching token metadata:', error)
      return null
    }
  }

  /**
   * Decodes a CCIP message from a Solana log event.
   * @param log - Log with data field.
   * @returns Decoded CCIPMessage or undefined if not valid.
   * @throws {@link CCIPExtraArgsInvalidError} if extra args cannot be decoded
   */
  static decodeMessage({ data }: { data: unknown }): CCIPMessage | undefined {
    if (!data || typeof data !== 'string') return undefined

    // Verify the discriminant matches CCIPMessageSent
    try {
      if (
        !['CCIPMessageSent', 'CCIPMessageSentV2']
          .map(hexDiscriminator)
          .includes(dataSlice(getDataBytes(data), 0, 8))
      )
        return
    } catch (_) {
      return
    }
    let decoded
    if (dataSlice(getDataBytes(data), 0, 8) === hexDiscriminator('CCIPMessageSent'))
      decoded = routerCoder.events.decode<
        (typeof CCIP_ROUTER_IDL)['events'][number] & { name: 'CCIPMessageSent' },
        IdlTypes<typeof CCIP_ROUTER_IDL>
      >(data)
    else if (dataSlice(getDataBytes(data), 0, 8) === hexDiscriminator('CCIPMessageSentV2'))
      decoded = routerV2Coder.events.decode<
        (typeof CCIP_ROUTER_V2_IDL)['events'][number] & { name: 'CCIPMessageSentV2' },
        IdlTypes<typeof CCIP_ROUTER_V2_IDL>
      >(data)

    if (decoded?.name === 'CCIPMessageSentV2') {
      const message = decodeMessageV1(decoded.data.encodedMessage)
      return decodeMessage({ ...decoded.data, ...message })
    }
    if (decoded?.name !== 'CCIPMessageSent') return
    const message = decoded.data.message

    // Convert BN/number types to bigints
    const messageId = hexlify(new Uint8Array(message.header.messageId))
    const sourceChainSelector = BigInt(message.header.sourceChainSelector.toString())
    const destChainSelector = BigInt(message.header.destChainSelector.toString())
    const sequenceNumber = BigInt(message.header.sequenceNumber.toString())
    const nonce = BigInt(message.header.nonce.toString())
    const destNetwork = networkInfo(destChainSelector)

    const sender = message.sender.toString()
    const data_ = getDataBytes(message.data)
    // TODO: extract this into a proper normalize/decode/reencode data utility
    const msgData = destNetwork.family === ChainFamily.Solana ? encodeBase64(data_) : hexlify(data_)
    const receiver = decodeAddress(message.receiver, destNetwork.family)
    const feeToken = message.feeToken.toString()

    // Process token amounts
    const tokenAmounts = message.tokenAmounts.map((ta) => ({
      sourcePoolAddress: ta.sourcePoolAddress.toBase58(),
      destTokenAddress: decodeAddress(ta.destTokenAddress, destNetwork.family),
      extraData: hexlify(ta.extraData),
      amount: leToBigInt(ta.amount.leBytes),
      destExecData: hexlify(ta.destExecData),
      // destGasAmount is encoded as BE uint32;
      destGasAmount: toBigInt(ta.destExecData),
    }))

    // Convert fee amounts from CrossChainAmount format
    const feeTokenAmount = leToBigInt(message.feeTokenAmount.leBytes)
    const feeValueJuels = leToBigInt(message.feeValueJuels.leBytes)

    // Parse gas limit from extraArgs
    const extraArgs = hexlify(message.extraArgs)
    const parsed = this.decodeExtraArgs(extraArgs)
    if (!parsed) throw new CCIPExtraArgsInvalidError('SVM', extraArgs)
    const { _tag, ...rest } = parsed as Record<string, unknown>

    return {
      // merge header fields to message
      messageId,
      sourceChainSelector,
      destChainSelector: destChainSelector,
      sequenceNumber: sequenceNumber,
      nonce,
      sender,
      receiver,
      data: msgData,
      tokenAmounts,
      feeToken,
      feeTokenAmount,
      feeValueJuels,
      extraArgs,
      ...rest,
    } as unknown as CCIPMessage
  }

  /**
   * Decodes extra arguments from Solana CCIP messages (Borsh-encoded, produced
   * BY Solana targeting remote chain families).
   *
   * Handles:
   * - `GenericExtraArgsV2` (EVMExtraArgsV2 tag) — Solana → EVM 1.6
   * - `GenericExtraArgsV3` — Solana → EVM 2.0
   * - `SuiExtraArgsV1` — Solana → Sui
   *
   * @param extraArgs - Encoded extra arguments bytes.
   * @returns Decoded extra arguments or undefined if unknown format.
   * @throws {@link CCIPExtraArgsLengthInvalidError} if extra args length is invalid
   */
  static decodeExtraArgs(
    extraArgs: BytesLike,
  ):
    | (EVMExtraArgsV2 & { _tag: 'EVMExtraArgsV2' })
    | (GenericExtraArgsV3 & { _tag: 'GenericExtraArgsV3' })
    | (SuiExtraArgsV1 & { _tag: 'SuiExtraArgsV1' })
    | undefined {
    const data = getDataBytes(extraArgs),
      tag = dataSlice(data, 0, 4)
    switch (tag) {
      case EVMExtraArgsV2Tag: {
        if (dataLength(data) === 4 + 16 + 1) {
          // Solana-generated EVMExtraArgsV2 (Borsh: 21 bytes total, u128 LE gasLimit)
          return {
            _tag: 'EVMExtraArgsV2',
            gasLimit: leToBigInt(dataSlice(data, 4, 4 + 16)), // from Uint128LE
            allowOutOfOrderExecution: data[4 + 16] == 1,
          }
        }
        throw new CCIPExtraArgsLengthInvalidError(dataLength(data))
      }
      case GenericExtraArgsV3Tag: {
        return decodeSolanaGenericExtraArgsV3(data)
      }
      case SuiExtraArgsV1Tag: {
        return decodeSolanaSuiExtraArgsV1(data)
      }
      default:
        return
    }
  }

  /**
   * Encodes extra arguments for Solana CCIP messages in Borsh format.
   *
   * Handles messages FROM Solana TO remote chain families:
   * - `EVMExtraArgsV2` / `GenericExtraArgsV2` (EVM dest): Borsh `{gasLimit: u128, ...}`
   * - `GenericExtraArgsV3` (EVM v2 dest): Borsh `{gas_limit: u32, finality, ccvs, ...}`
   * - `SuiExtraArgsV1` (Sui dest): Borsh `{gasLimit: u64, ...}`
   *
   * @param args - Extra arguments to encode.
   * @returns Encoded extra arguments as hex string.
   */
  static encodeExtraArgs(args: ExtraArgs): string {
    return encodeSolanaExtraArgs(args)
  }

  /**
   * Decodes commit reports from a Solana log event.
   * @param log - Log with data field.
   * @param lane - Lane info for filtering.
   * @returns Array of CommitReport or undefined if not valid.
   * @throws {@link CCIPLogDataMissingError} if log data is missing
   */
  static decodeCommits(
    log: Pick<ChainLog, 'data'>,
    lane?: Omit<Lane, 'destChainSelector'>,
  ): CommitReport[] | undefined {
    // Check if this is a CommitReportAccepted event by looking at the discriminant
    if (!log.data || typeof log.data !== 'string') {
      throw new CCIPLogDataMissingError()
    }

    try {
      // Verify the discriminant matches CommitReportAccepted
      if (dataSlice(getDataBytes(log.data), 0, 8) !== hexDiscriminator('CommitReportAccepted'))
        return
    } catch (_) {
      return
    }

    const decoded = offrampCoder.events.decode<
      (typeof CCIP_OFFRAMP_IDL)['events'][number] & { name: 'CommitReportAccepted' },
      IdlTypes<typeof CCIP_OFFRAMP_IDL>
    >(log.data)
    if (decoded?.name !== 'CommitReportAccepted' || !decoded.data.merkleRoot) return
    const merkleRoot = decoded.data.merkleRoot

    // Verify the source chain selector matches our lane
    const sourceChainSelector = BigInt(merkleRoot.sourceChainSelector.toString())

    // Convert the onRampAddress from bytes to the proper format
    const onRampAddress = decodeOnRampAddress(
      merkleRoot.onRampAddress,
      networkInfo(sourceChainSelector).family,
    )
    if (lane) {
      if (sourceChainSelector !== lane.sourceChainSelector) return
      // Verify the onRampAddress matches our lane
      if (onRampAddress !== lane.onRamp) return
    }

    return [
      {
        sourceChainSelector,
        onRampAddress,
        minSeqNr: BigInt(merkleRoot.minSeqNr.toString()),
        maxSeqNr: BigInt(merkleRoot.maxSeqNr.toString()),
        merkleRoot: hexlify(getDataBytes(merkleRoot.merkleRoot)),
      },
    ]
  }

  /**
   * Decodes an execution receipt from a Solana log event.
   * @param log - Log with data, tx, and index fields.
   * @returns ExecutionReceipt or undefined if not valid.
   * @throws {@link CCIPLogDataMissingError} if log data is missing
   * @throws {@link CCIPExecutionStateInvalidError} if execution state is invalid
   */
  static decodeReceipt(log: Pick<ChainLog, 'data' | 'tx' | 'index'>): ExecutionReceipt | undefined {
    // Check if this is a ExecutionStateChanged event by looking at the discriminant
    if (!log.data || typeof log.data !== 'string') {
      throw new CCIPLogDataMissingError()
    }

    let discriminator
    try {
      discriminator = dataSlice(getDataBytes(log.data), 0, 8)
      if (
        discriminator !== hexDiscriminator('ExecutionStateChanged') &&
        discriminator !== hexDiscriminator('ExecutionStateChangedV2')
      )
        return
    } catch (_) {
      return
    }

    const decoded =
      discriminator === hexDiscriminator('ExecutionStateChangedV2')
        ? offrampV2Coder.events.decode<
            (typeof CCIP_OFFRAMP_V2_IDL)['events'][number] & { name: 'ExecutionStateChangedV2' },
            IdlTypes<typeof CCIP_OFFRAMP_V2_IDL>
          >(log.data)
        : offrampCoder.events.decode<
            (typeof CCIP_OFFRAMP_IDL)['events'][number] & { name: 'ExecutionStateChanged' },
            IdlTypes<typeof CCIP_OFFRAMP_IDL>
          >(log.data)
    if (decoded?.name !== 'ExecutionStateChanged' && decoded?.name !== 'ExecutionStateChangedV2')
      return
    const messageId = hexlify(getDataBytes(decoded.data.messageId))

    // Decode state enum (MessageExecutionState)
    // Enum discriminant is a single byte: Untouched=0, InProgress=1, Success=2, Failure=3
    let state: ExecutionState
    if (decoded.data.state.inProgress) {
      state = ExecutionState.InProgress
    } else if (decoded.data.state.success) {
      state = ExecutionState.Success
    } else if (decoded.data.state.failure) {
      state = ExecutionState.Failed
    } else throw new CCIPExecutionStateInvalidError(util.inspect(decoded.data.state))

    const eventReturnData =
      'returnData' in decoded.data && dataLength(decoded.data.returnData) > 0
        ? hexlify(decoded.data.returnData)
        : undefined
    let returnData
    if (log.tx?.logs) {
      // use only last receipt per tx+message (i.e. skip intermediary InProgress=1 states for Solana)
      const laterReceiptLog = log.tx.logs
        .filter((l) => l.index > log.index)
        .findLast((l) => {
          const lastReceipt = this.decodeReceipt(l)
          return lastReceipt && lastReceipt.messageId === messageId
        })
      if (laterReceiptLog) {
        return // ignore intermediary state (InProgress=1) if we can find a later receipt
      } else if (state !== ExecutionState.Success) {
        returnData = eventReturnData ?? getErrorFromLogs(log.tx.logs as SolanaLog[])
      } else if (log.tx.error) {
        returnData = util.inspect(log.tx.error)
        state = ExecutionState.Failed
      }
    }

    return {
      sourceChainSelector: BigInt(decoded.data.sourceChainSelector.toString()),
      sequenceNumber:
        decoded.name === 'ExecutionStateChangedV2'
          ? BigInt(decoded.data.messageNumber.toString())
          : BigInt(decoded.data.sequenceNumber.toString()),
      messageId,
      ...(decoded.name === 'ExecutionStateChanged' && {
        messageHash: hexlify(getDataBytes(decoded.data.messageHash)),
      }),
      state,
      returnData: returnData ?? eventReturnData,
    }
  }

  /**
   * Converts bytes to a Solana address (Base58).
   * @param bytes - Bytes to convert.
   * @returns Base58-encoded Solana address.
   */
  static getAddress(bytes: BytesLike | PublicKey): string {
    if (bytes instanceof PublicKey) return bytes.toBase58()
    try {
      if (typeof bytes === 'string' && bs58.decode(bytes).length === 32) return bytes
    } catch (_) {
      // pass
    }
    try {
      const decoded = getDataBytes(bytes)
      if (decoded.length === 32) return encodeBase58(decoded)
    } catch {
      // pass
    }
    throw new CCIPAddressInvalidError(bytes, this.family)
  }

  /**
   * Validates a transaction hash format for Solana
   */
  static isTxHash(v: unknown): v is string {
    if (typeof v !== 'string') return false
    try {
      return bs58.decode(v).length === 64
    } catch (_) {
      // pass
    }
    return false
  }

  /**
   * Gets the leaf hasher for Solana destination chains.
   * @param lane - Lane configuration.
   * @returns Leaf hasher function.
   */
  static getDestLeafHasher(lane: Lane, ctx?: WithLogger): LeafHasher<typeof CCIPVersion.V1_6> {
    return getV16SolanaLeafHasher(lane, ctx)
  }

  /**
   * {@inheritDoc Chain.getTokenAdminRegistryFor}
   * @throws {@link CCIPContractNotRouterError} if address is not a Router
   */
  async getTokenAdminRegistryFor(address: string): Promise<string> {
    const [type] = await this.typeAndVersion(address)
    if (type.includes('OffRamp'))
      return this.getTokenAdminRegistryFor(
        (await this._getOffRampReferenceAddresses(address)).router.toBase58(),
      )
    if (!type.includes('Router')) throw new CCIPContractNotRouterError(address, type)
    // Solana implements TokenAdminRegistry in the Router/OnRamp program
    return address
  }

  /**
   * {@inheritDoc Chain.getFee}
   *
   * Solana routers expose separate CCIP 1.6 and 2.0 entrypoints, chosen per message: 2.0 whenever
   * the lane supports it (without its sender allowlist enabled, unless the router has no 1.6 lane
   * to fall back to) and the extraArgs are (or convert to) GenericExtraArgsV3, 1.6 otherwise. The quote follows the same choice as
   * {@link SolanaChain.sendMessage}, given the same {@link SolanaSendMessageOpts}: an instance
   * reuses each lane's observation for 10min, so both see the lane alike.
   * @throws {@link CCIPSolanaV2LaneUnavailableError} if the extraArgs are GenericExtraArgsV3 and
   *   the lane doesn't support CCIP 2.0, or has its sender allowlist enabled
   */
  async getFee(opts: Parameters<Chain['getFee']>[0] & SolanaSendMessageOpts): Promise<bigint> {
    await this.checkSendMessage(opts)
    const { router, destChainSelector, message } = opts
    const populatedMessage = buildMessageForDest(message, networkInfo(destChainSelector).family)
    const lane = await selectSendLane(this, {
      router: new PublicKey(router),
      destChainSelector,
      message: populatedMessage,
      sendV2OnAllowlistedLanes: opts.sendV2OnAllowlistedLanes,
      observe: () => this._observeDestChainV2(router, destChainSelector),
    })
    return this.quoteSendLane(router, destChainSelector, lane)
  }

  // Quotes a message on the entrypoint `selectSendLane` chose for it
  private quoteSendLane(
    router: string,
    destChainSelector: bigint,
    lane: SolanaSendLane,
  ): Promise<bigint> {
    if (lane.version === CCIPVersion.V2_0) {
      return getFeeV2(this, {
        router: new PublicKey(router),
        destChainSelector,
        message: lane.message,
      })
    }
    return getFee(this, router, destChainSelector, lane.message)
  }

  /**
   * {@inheritDoc Chain.getTotalFeesEstimate}
   */
  override async getTotalFeesEstimate(
    opts: Parameters<Chain['getTotalFeesEstimate']>[0] & SolanaSendMessageOpts,
  ): Promise<TotalFeesEstimate> {
    const ccipFee = await this.getFee(opts)
    const tokenAmounts = opts.message.tokenAmounts
    if (!tokenAmounts?.length) return { ccipFee }
    const { token, amount } = tokenAmounts[0]!

    const { router, destChainSelector } = opts
    // the lane `getFee` quoted: the observation it read is reused, so both see the lane alike
    const lane = await selectSendLane(this, {
      router: new PublicKey(router),
      destChainSelector,
      message: buildMessageForDest(opts.message, networkInfo(destChainSelector).family),
      sendV2OnAllowlistedLanes: opts.sendV2OnAllowlistedLanes,
      observe: () => this._observeDestChainV2(router, destChainSelector),
    })
    if (lane.version !== CCIPVersion.V2_0) return { ccipFee }

    const { tokenPool, interfaceVersion } = await this.getRegistryTokenConfig(router, token)
    if (!tokenPool || interfaceVersion < 2) return { ccipFee }

    const { finality, tokenArgs } = lane.message.extraArgs
    const { tokenPoolProgram, typeAndVersion, tokenTransferFeeConfig } =
      await this.getTokenPoolConfig(tokenPool, {
        token,
        destChainSelector,
        finality,
        tokenArgs: hexlify(tokenArgs),
      })
    // 'finalized' encodes to 0 like a 0 depth: only a depth or 'safe' takes the fast-finality fee
    const fast = encodeFinality(finality) !== 0

    let bps
    if (typeAndVersion && /cctp/i.test(typeAndVersion)) {
      // Solana's CCTP pool and verifier only allow full finality, since Solana finalizes fast
      // already, so `getFee` rejects a fast request before we get here. The branch below only
      // keeps the quote right if a deployment ever enables it: it reads the verifier's onchain
      // cap rather than Circle's live rate, and, like EVM when it can't find a CCTP verifier,
      // falls back to no token fee if the verifier config is missing or unreadable.
      if (!fast) return { ccipFee }
      const config = await this.connection.getAccountInfo(
        deriveCctpVerifierConfigPda(new PublicKey(tokenPoolProgram)),
      )
      bps = config && decodeCctpVerifierFastFinalityBps(config.data)
      if (!bps) return { ccipFee }
    } else {
      if (!tokenTransferFeeConfig?.isEnabled) return { ccipFee }
      bps = fast
        ? tokenTransferFeeConfig.fastFinalityTransferFeeBps
        : tokenTransferFeeConfig.finalityTransferFeeBps
    }

    return {
      ccipFee,
      tokenTransferFee: { feeDeducted: (BigInt(amount) * BigInt(bps)) / 10_000n, bps },
    }
  }

  /**
   * {@inheritDoc Chain.generateUnsignedSendMessage}
   *
   * Sends through the router's CCIP 2.0 entrypoint (`ccip_send_v2`) when possible, and its 1.6 one
   * (`ccip_send`) otherwise; see {@link SolanaChain.getFee}. A 2.0 lane with its sender allowlist
   * enabled counts as unsupported, whether or not it includes the sender, when the router has a 1.6
   * lane to fall back to.
   * @returns instructions - array of instructions; the send instruction is last, after any
   *   approval (and, for 2.0, a heap frame request, which must share its transaction)
   *   lookupTables - array of lookup tables for the send instruction
   *   mainIndex - instructions.length - 1
   * @throws {@link CCIPSolanaV2LaneUnavailableError} if the extraArgs are GenericExtraArgsV3 and
   *   the lane doesn't support CCIP 2.0, or has its sender allowlist enabled
   */
  async generateUnsignedSendMessage(
    opts: Parameters<Chain['generateUnsignedSendMessage']>[0] & SolanaSendMessageOpts,
  ): Promise<UnsignedSolanaTx> {
    const { router, destChainSelector } = opts
    const sender = new PublicKey(opts.sender)
    const populatedMessage = buildMessageForDest(
      opts.message,
      networkInfo(destChainSelector).family,
    )
    const lane = await selectSendLane(this, {
      router: new PublicKey(router),
      destChainSelector,
      message: populatedMessage,
      sendV2OnAllowlistedLanes: opts.sendV2OnAllowlistedLanes,
      observe: () => this._observeDestChainV2(router, destChainSelector),
    })
    let fee = opts.message.fee
    if (fee == null) {
      await this.checkSendMessage({ ...opts, message: populatedMessage })
      fee = await this.quoteSendLane(router, destChainSelector, lane)
    }
    const message = { ...lane.message, fee }
    const generate =
      lane.version === CCIPVersion.V2_0 ? generateUnsignedCcipSendV2 : generateUnsignedCcipSend
    return generate(this, sender, new PublicKey(router), destChainSelector, message, opts)
  }

  /**
   * {@inheritDoc Chain.sendMessage}
   *
   * Token approvals and `ccipSend` go in a single transaction when they fit, and are split only
   * on transaction-size or compute-budget failures: a program error (e.g. insufficient fee) is
   * thrown before the approvals are sent, unless they had to be split off first.
   * @throws {@link CCIPWalletInvalidError} if wallet is not a valid Solana wallet
   * @throws {@link CCIPPartialTransactionSubmissionError} if `ccipSend` fails after the approvals
   *   were split into (and confirmed in) an earlier transaction
   */
  async sendMessage(
    opts: Parameters<Chain['sendMessage']>[0] & SolanaSendMessageOpts,
  ): Promise<CCIPRequest> {
    if (!isWallet(opts.wallet)) throw new CCIPWalletInvalidError(util.inspect(opts.wallet))
    const unsigned = await this.generateUnsignedSendMessage({
      ...opts,
      sender: opts.wallet.publicKey.toBase58(),
    })

    const { hash } = await simulateAndSendTxs(this, opts.wallet, unsigned, {
      computeUnits: opts.txGasLimit,
      split: 'resource',
    })
    return (await this.getMessagesInTx(await this.getTransaction(hash)))[0]!
  }

  /**
   * {@inheritDoc Chain.generateUnsignedExecute}
   *
   * CCIP 2.0 messages are executed through `execute_v2`, which reads its execution inputs from the
   * payer's execution inputs buffer for the message when that buffer is complete, and takes them
   * inline otherwise. `execute_v2`'s accounts are resolved on-chain from the buffer, so a buffered
   * execution can't be generated in one go. Instead, first sign and send the instructions from
   * {@link SolanaChain.generateUnsignedExecuteBuffer}, then generate the execution (with
   * `forceBuffer`, to require the buffer). {@link SolanaChain.execute} does both.
   * @returns instructions - array of instructions to execute the report
   *   lookupTables - array of lookup tables for `manuallyExecute` (or `execute_v2`) call
   *   mainIndex - index of the `manuallyExecute` (or `execute_v2`) instruction in the array; last
   *   unless forceLookupTable is set, in which case last is ALT deactivation tx, and
   *   manuallyExecute is second to last
   * @throws {@link CCIPExecutionReportChainMismatchError} if message is not a Solana message
   * @throws {@link CCIPSolanaExecutionBufferIncompleteError} if `forceBuffer` is set for a CCIP 2.0
   *   message whose execution inputs buffer isn't complete yet
   * @throws {@link CCIPTransactionTooLargeError} if a CCIP 2.0 message's execution inputs are too
   *   large to resolve `execute_v2` with them inline, and aren't buffered
   *
   * @example Execute a CCIP 2.0 message too large to go inline, with an external signer
   * ```typescript
   * const buffering = await solana.generateUnsignedExecuteBuffer({ messageId, payer })
   * // sign and send each of buffering.instructions in its own transaction, then:
   * const unsigned = await solana.generateUnsignedExecute({ messageId, payer, forceBuffer: true })
   * ```
   */
  async generateUnsignedExecute({
    payer,
    ...opts
  }: Parameters<Chain['generateUnsignedExecute']>[0]): Promise<UnsignedSolanaTx> {
    const { offRamp, input } = await this.resolveExecuteOpts(opts)
    return this.generateUnsignedExecuteResolved(new PublicKey(payer), { ...opts, offRamp, input })
  }

  // generateUnsignedExecute for resolved inputs, which `execute` retries with other options
  private generateUnsignedExecuteResolved(
    payer: PublicKey,
    {
      offRamp,
      input,
      ...opts
    }: {
      offRamp: string
      input: ExecutionInput
      forceBuffer?: boolean
      forceLookupTable?: boolean
      clearLeftoverAccounts?: boolean
    },
  ): Promise<UnsignedSolanaTx> {
    if ('verifications' in input)
      return generateUnsignedExecuteV2(this, payer, new PublicKey(offRamp), input, opts)
    if (!('computeUnits' in input.message))
      throw new CCIPExecutionReportChainMismatchError('Solana')
    return generateUnsignedExecuteReport(
      this,
      payer,
      new PublicKey(offRamp),
      input as ExecutionInput<CCIPMessage_V1_6_Solana>,
      opts,
    )
  }

  /**
   * Generates the unsigned instructions writing a CCIP 2.0 message's execution inputs to `payer`'s
   * execution inputs buffer for it. Once they land, {@link SolanaChain.generateUnsignedExecute}
   * executes the message from the buffer, whose accounts can't be resolved before it's complete.
   * This splits a buffered execution across external signers that can't sign transactions large
   * enough for the inputs inline (e.g. hardware wallets without v1 transaction support).
   *
   * Picks up where an earlier attempt left the buffer: chunks it already holds are skipped, and a
   * buffer holding other inputs is closed first. Each instruction carries a chunk of up to 800
   * bytes, so needs its own v0 transaction; they may land in any order.
   * @param opts - {@link ExecuteOpts} with the payer address, which will sign the buffering and
   *   the execution
   * @returns instructions - the buffering instructions; none if the buffer already holds the inputs
   * @throws {@link CCIPArgumentInvalidError} if the message isn't a CCIP 2.0 one; 1.6 executions
   *   include their buffering, with `forceBuffer`
   * @throws {@link CCIPTransactionTooLargeError} if the inputs exceed the buffer's capacity
   *
   * @example
   * ```typescript
   * const buffering = await solana.generateUnsignedExecuteBuffer({ messageId, payer })
   * // sign and send each of buffering.instructions in its own transaction, then:
   * const unsigned = await solana.generateUnsignedExecute({ messageId, payer, forceBuffer: true })
   * ```
   */
  async generateUnsignedExecuteBuffer({
    payer,
    ...opts
  }: Parameters<Chain['generateUnsignedExecute']>[0]): Promise<UnsignedSolanaTx> {
    // the gas limit only matters to the execution: skip its estimation
    const { offRamp, input } = await this.resolveExecuteOpts({
      ...opts,
      gasLimit: opts.gasLimit ?? 0,
    })
    if (!('verifications' in input)) {
      throw new CCIPArgumentInvalidError(
        'input',
        'only CCIP 2.0 execution inputs are buffered ahead of execution; generateUnsignedExecute with forceBuffer includes the buffering of 1.6 reports',
      )
    }
    return generateUnsignedExecuteBufferV2(
      this,
      new PublicKey(payer),
      new PublicKey(offRamp),
      input,
    )
  }

  /**
   * {@inheritDoc Chain.execute}
   *
   * Not atomic: buffering and lookup-table instructions are split across as many transactions as
   * needed, on any simulation failure, each confirmed before the next one is simulated; a failure
   * in a later transaction leaves the earlier ones (e.g. buffered report chunks) committed.
   *
   * CCIP 2.0 messages are executed through `execute_v2`, which is permissionless: the wallet only
   * signs and pays for it. Execution inputs too large for a transaction are written to an
   * execution inputs buffer first, which a retry picks up from if the execution fails.
   *
   * A successful execution closes its buffer. It doesn't look for leftovers of earlier attempts,
   * nor close a lookup table it created: see {@link SolanaChain.cleanUpBuffers}.
   * @throws {@link CCIPWalletInvalidError} if wallet is not a valid Solana wallet
   * @throws {@link CCIPPartialTransactionSubmissionError} if a transaction fails after earlier
   *   ones (e.g. buffering) confirmed, and no retry strategy is left
   */
  async execute(
    opts: Parameters<Chain['execute']>[0] & {
      /**
       * @deprecated No effect: `execute` no longer cleans up lookup tables. Pass it to
       * {@link SolanaChain.cleanUpBuffers} instead.
       */
      waitDeactivation?: boolean
      clearLeftoverAccounts?: boolean
    },
  ): Promise<CCIPExecution> {
    const wallet = opts.wallet
    if (!isWallet(wallet)) throw new CCIPWalletInvalidError(util.inspect(wallet))

    const { offRamp, input } = await this.resolveExecuteOpts(opts)
    let hash
    if ('verifications' in input) {
      hash = await executeV2(this, wallet, {
        offramp: new PublicKey(offRamp),
        input,
        forceBuffer: opts.forceBuffer,
        forceLookupTable: opts.forceLookupTable,
        // only the transaction's limit: `gasLimit` is the receiver callback's budget, which a
        // signed 2.0 message fixes, and is far below what the whole `execute_v2` consumes
        computeUnits: opts.txGasLimit,
      })
    }
    while (!hash) {
      try {
        const unsigned = await this.generateUnsignedExecuteResolved(wallet.publicKey, {
          ...opts,
          offRamp,
          input,
        })
        ;({ hash } = await simulateAndSendTxs(this, wallet, unsigned, {
          computeUnits: opts.txGasLimit ?? opts.gasLimit,
        }))
      } catch (err) {
        if (!(err instanceof Error)) throw err
        // a partial submission wraps the failure which picks the retry strategy
        const cause =
          err instanceof CCIPPartialTransactionSubmissionError && err.cause instanceof Error
            ? err.cause
            : err
        if (cause.message.includes('AlreadyContainsChunk')) {
          // stale buffer from a previous failed attempt; close it and retry
          if (!opts.clearLeftoverAccounts) {
            opts = { ...opts, clearLeftoverAccounts: true }
          } else throw err
        } else if (isTransactionTooLargeError(cause)) {
          // in case of failure to serialize a report, first try buffering (because it gets
          // auto-closed upon successful execution), then ALTs (need a grace period ~3min after
          // deactivation before they can be closed/recycled)
          if (!opts.forceBuffer) opts = { ...opts, forceBuffer: true }
          else if (!opts.forceLookupTable) opts = { ...opts, forceLookupTable: true }
          else throw err
        } else throw err
      }
    }

    const tx = await this.getTransaction(hash)
    return this.getExecutionReceiptInTx(tx)
  }

  /**
   * {@inheritDoc Chain.simulateLockOrBurn}
   *
   * Simulates the pool instruction the router would call: `lock_or_burn_tokens_v2` for a 2.0 pool
   * on a lane that takes CCIP 2.0 messages (see {@link SolanaChain.getFee}), `lock_or_burn_tokens`
   * otherwise. See {@link simulateLockOrBurnSolana} for how the router's signer and transfer are
   * stood in for. Without `originalSender`, a pool revert isn't a verdict and is thrown raw.
   * @throws {@link CCIPSourcePoolRevertError} if the pool itself rejects the transfer
   */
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
    const { onRamp, destChainSelector } = opts
    const [, version] = await this.typeAndVersion(onRamp)
    const laneV2 =
      version >= CCIPVersion.V2_0 &&
      !v2LaneUnavailableReason(await this._observeDestChainV2(onRamp, destChainSelector))
    const tokenReceiver = opts.tokenReceiver?.match(/^(0x)?0*$/) ? undefined : opts.tokenReceiver
    const receiverBytes = getAddressBytes(tokenReceiver ?? opts.receiver ?? new Uint8Array(32))
    const receiver = new Uint8Array(Math.max(32, receiverBytes.length))
    receiver.set(receiverBytes, receiver.length - receiverBytes.length)
    const result = await simulateLockOrBurnSolana(this, {
      router: new PublicKey(onRamp),
      laneV2,
      rmnRemote: (await this._getRouterConfig(onRamp)).rmnRemote,
      destChainSelector,
      mint: new PublicKey(opts.token),
      amount: opts.amount,
      ...(opts.originalSender && { originalSender: new PublicKey(opts.originalSender) }),
      receiver,
      finality: opts.finality,
      tokenArgs: getDataBytes(opts.tokenArgs ?? '0x'),
    })
    return {
      sourcePoolAddress: result.sourcePoolAddress.toBase58(),
      destTokenAddress: decodeAddress(
        result.destTokenAddress,
        networkInfo(destChainSelector).family,
      ),
      destPoolData: hexlify(result.destPoolData),
      destTokenAmount: result.destTokenAmount,
    }
  }

  /**
   * Resolve the CCVs the destination OffRamp will require for a candidate message, and whether its
   * finality is accepted, by simulating the OffRamp's `get_ccvs_for_msg` view. A rejected finality
   * throws {@link CCIPFinalityNotAllowedError}. CCIP v2.0 lanes only.
   */
  override async getRequiredCCVs({
    offRamp,
    message,
  }: {
    offRamp: string
    message: GetRequiredCCVsMessage
  }): Promise<GetRequiredCCVsResult> {
    const firstToken = message.destTokenAmounts?.[0]
    const destTokenAddress = firstToken && (firstToken.token ?? firstToken.destTokenAddress)
    const senderBytes = getAddressBytes(message.sender ?? ZeroHash)
    const encodedMessage = encodeMessageV1({
      sourceChainSelector: message.sourceChainSelector,
      destChainSelector: this.network.chainSelector,
      ccipReceiveGasLimit: Number(message.ccipReceiveGasLimit ?? message.gasLimit ?? 0),
      finality: toBeHex(encodeFinality(message.finality ?? 'finalized'), 4),
      // the source OnRamp left-pads a shorter address to 32 bytes (`abi.encode(address)` from EVM)
      sender: senderBytes.length < 32 ? zeroPadValue(senderBytes, 32) : hexlify(senderBytes),
      receiver: hexlify(new PublicKey(message.receiver).toBytes()),
      data: message.data != null ? hexlify(message.data) : '0x',
      tokenTransfer: destTokenAddress
        ? {
            amount: firstToken.amount,
            destTokenAddress: hexlify(new PublicKey(destTokenAddress).toBytes()),
            extraData: firstToken.extraData,
          }
        : undefined,
    })
    try {
      return await getVerificationPolicyV2(this, new PublicKey(offRamp), encodedMessage)
    } catch (err) {
      const logs = (err as { logs?: string[] }).logs ?? []
      if (logs.some((log) => log.includes('Error Code: RequestedFinalityNotAllowed.')))
        // the OffRamp error doesn't carry the receiver's config; an undeclared one allows only finalized
        throw new CCIPFinalityNotAllowedError(
          message.finality ?? 'finalized',
          { finalityDepth: 0 },
          {
            cause: err instanceof Error ? err : undefined,
            context: {
              source: networkInfo(message.sourceChainSelector).name,
              sender: message.sender,
              dest: this.network.name,
              receiver: message.receiver,
            },
          },
        )
      throw err
    }
  }

  /** {@inheritDoc Chain.estimateReceiveExecution} */
  override async estimateReceiveExecution(
    opts: Parameters<NonNullable<Chain['estimateReceiveExecution']>>[0],
  ): Promise<number> {
    let opts_
    if (!('offRamp' in opts)) {
      const { lane, message, metadata } = await this.getMessageById(opts.messageId)
      const offRamp =
        ('offRampAddress' in message && message.offRampAddress) ||
        metadata?.offRamp ||
        (await this.apiClient!.getExecutionInput(opts.messageId)).offRamp

      opts_ = {
        offRamp,
        message: {
          sourceChainSelector: lane.sourceChainSelector,
          messageId: message.messageId,
          receiver: message.receiver,
          sender: message.sender,
          data: message.data,
          destTokenAmounts: await Promise.all(
            message.tokenAmounts.map((tokenAmount) =>
              getDestTokenAmount({ dest: this, tokenAmount }),
            ),
          ),
          // a 2.0 message signs its token receiver in its token transfer
          tokenReceiver:
            'tokenReceiver' in message
              ? message.tokenReceiver
              : message.tokenAmounts.find((ta) => 'tokenReceiver' in ta)?.tokenReceiver,
          accounts: 'accounts' in message ? message.accounts : undefined,
          accountIsWritableBitmap:
            'accountIsWritableBitmap' in message ? message.accountIsWritableBitmap : undefined,
          destBlob: 'destBlob' in message ? message.destBlob : undefined,
          ccipReceiveGasLimit:
            'ccipReceiveGasLimit' in message ? message.ccipReceiveGasLimit : undefined,
        },
      }
    } else {
      opts_ = {
        ...opts,
        message: {
          messageId: hexlify(randomBytes(32)),
          ...opts.message,
          destTokenAmounts: await Promise.all(
            (opts.message.tokenAmounts ?? []).map((tokenAmount) =>
              getDestTokenAmount({ dest: this, tokenAmount }),
            ),
          ),
        },
      }
    }

    const router = await this.getRouterForOffRamp(opts_.offRamp, opts_.message.sourceChainSelector)
    // a 2.0 OffRamp calls `ccip_receive_v2` on receivers registered as v2 with the router; a 1.6
    // OffRamp always calls `ccip_receive`
    let receiverVersion: SolanaReceiverVersion = 1
    let tokenReceiverUsage: SVMTokenReceiverUsage | undefined
    let message = opts_.message
    if (!new PublicKey(message.receiver).equals(PublicKey.default)) {
      const [, offRampVersion] = await this.typeAndVersion(opts_.offRamp)
      if (offRampVersion >= CCIPVersion.V2_0) {
        // a 2.0 OffRamp delivers a message with neither data nor a receiver budget as a token-only
        // transfer, and calls no receiver (`is_offramp_token_only_transfer`); e.g. tokens to a
        // wallet. The budget is the signed `ccipReceiveGasLimit` once sent, else the one requested
        const receiveGasLimit = (['ccipReceiveGasLimit', 'computeUnits', 'gasLimit'] as const)
          .map((k) => (message as Partial<Record<typeof k, bigint | number>>)[k])
          .find((v) => v != null)
        if (!getDataBytes(message.data ?? '0x').length && !receiveGasLimit) return 0
        // finality gate, as on EVM: a rejection blocks the send; any other failure is inconclusive
        if ('finality' in message && message.finality && message.finality !== 'finalized') {
          try {
            await this.getRequiredCCVs({ offRamp: opts_.offRamp, message })
          } catch (err) {
            if (err instanceof CCIPFinalityNotAllowedError) throw err
            this.logger.debug('CCV/finality preflight unavailable; continuing. Error:', err)
          }
        }
        receiverVersion = await getReceiverVersion(this.connection, router, message.receiver)
        // a 2.0 message carries the sender as the source OnRamp encoded it, which the OffRamp
        // hands to the receiver: 32 bytes for a shorter address (`abi.encode(address)` from EVM)
        const senderBytes = getAddressBytes(message.sender ?? '0x')
        if (senderBytes.length > 0 && senderBytes.length < 32)
          message = { ...message, sender: zeroPadValue(senderBytes, 32) }
        // the OffRamp takes the receiver's accounts and the token delivery mode from the signed
        // `destBlob`, which is the message's `executorArgs` before it's sent
        const destBlob =
          message.destBlob || ('executorArgs' in message ? message.executorArgs : undefined)
        if (destBlob && getDataBytes(destBlob).length) {
          const { useAta, accounts, accountIsWritableBitmap } = decodeSVMExecutorArgsV1(destBlob)
          message = { ...message, accounts, accountIsWritableBitmap }
          tokenReceiverUsage = useAta
        }
        // and the token receiver from its token transfer, once sent
        const signedTokenReceiver =
          'tokenAmounts' in message
            ? message.tokenAmounts?.find((ta) => 'tokenReceiver' in ta && ta.tokenReceiver)
            : undefined
        if (signedTokenReceiver && 'tokenReceiver' in signedTokenReceiver)
          message = { ...message, tokenReceiver: signedTokenReceiver.tokenReceiver }
      }
    }
    return estimateExecComputeUnits({
      connection: this.connection,
      router,
      ...opts_,
      message,
      receiverVersion,
      tokenReceiverUsage,
      logger: this.logger,
    })
  }

  /**
   * Clean up and recycle buffers and address lookup tables owned by wallet, e.g. left by aborted
   * or failed executions. Scans the wallet's recent history (its last up to 1000 transactions,
   * fetched one by one), so it can take long on a rate-limited RPC; `execute` doesn't call it.
   * Buffer cleanup is restricted to `allowedOffRamps`. An empty list permits lookup-table cleanup
   * only, but active tables are not deactivated without a trusted OffRamp. Historical transactions
   * must be successful and signed by the wallet. Buffer accounts must
   * also have the expected program owner and layout before a close instruction is signed.
   * @param opts - cleanUp options
   *   - wallet - wallet instance to sign txs
   *   - allowedOffRamps - trusted OffRamp program addresses whose buffers may be closed
   *   - waitDeactivation - Whether to wait for lookup table deactivation cool down period
   *       (513 slots) to pass before closing; by default, we deactivate (if needed) and move on, to
   *       close other ready ALTs
   * @throws {@link CCIPWalletInvalidError} if wallet is not a valid Solana wallet
   * @throws {@link CCIPArgumentInvalidError} if `allowedOffRamps` is missing
   */
  async cleanUpBuffers(opts: {
    wallet: unknown
    allowedOffRamps: readonly string[]
    waitDeactivation?: boolean
  }): Promise<void> {
    const wallet = opts.wallet
    if (!isWallet(wallet)) throw new CCIPWalletInvalidError(util.inspect(wallet))
    await cleanUpBuffers(this, wallet, opts)
  }

  /**
   * Parses raw Solana data into typed structures.
   * @param data - Raw data to parse.
   * @returns Parsed data or undefined.
   */
  static parse(data: unknown) {
    if (!data) return
    try {
      if (Array.isArray(data)) {
        if (data.every((e) => typeof e === 'string')) return getErrorFromLogs(data)
        else if (data.every((e) => typeof e === 'object' && 'data' in e && 'address' in e))
          return getErrorFromLogs(data as SolanaLog[])
      } else if (typeof data === 'object') {
        if ('transactionLogs' in data && 'transactionMessage' in data) {
          const parsed = getErrorFromLogs(data.transactionLogs as SolanaLog[] | string[])
          if (parsed) return { message: data.transactionMessage, ...parsed }
        }
        if ('program' in data || 'error' in data) return data
        if ('logs' in data) return getErrorFromLogs(data.logs as SolanaLog[] | string[])
      } else if (typeof data === 'string') {
        const parsedExtraArgs = this.decodeExtraArgs(getDataBytes(data))
        if (parsedExtraArgs) return parsedExtraArgs
        const parsedMessage = this.decodeMessage({ data })
        if (parsedMessage) return parsedMessage
      }
    } catch (_) {
      // Ignore errors during parsing
    }
  }

  /**
   * Solana specialization: for v2 lanes, read the verification policy from the offRamp's
   * `get_ccvs_for_msg` view, and fetch the CCV results covering it (no onchain commit exists);
   * for v1.x, use getProgramAccounts to fetch commit reports from PDAs
   */
  override async getVerifications(
    opts: Parameters<Chain['getVerifications']>[0],
  ): Promise<CCIPVerifications> {
    const { offRamp, request } = opts
    if (request.lane.version >= CCIPVersion.V2_0) {
      // the policy is computed from the message exactly as emitted (receiver, token transfer,
      // finality), the way `execute_v2` computes the one it enforces
      const encodedMessage = await this.resolveEncodedMessage(request)
      const verificationPolicy = await getVerificationPolicyV2(
        this,
        new PublicKey(offRamp),
        encodedMessage,
      )
      const verifications = await this.fetchCCVResults(
        request.message.messageId,
        verificationPolicy,
        opts,
      )
      return { verificationPolicy, verifications }
    }
    const coveringPdas = await this._getCommitReportPdaAccounts(
      offRamp,
      request.lane.sourceChainSelector,
      BigInt(request.message.sequenceNumber),
    )
    let coveringPdaPruned = false
    for (const acc of coveringPdas) {
      // The PDA's creating tx is the commit itself, i.e. its oldest signature; an existing
      // account with no retained signatures means this endpoint pruned that tx. The generic
      // fallback below walks the offRamp's whole retained signature history fetching each tx
      // individually, which can never surface a pruned commit — it would just crawl for minutes
      // under public-endpoint rate limits. Fail fast instead; a longer-retention endpoint can
      // still resolve the same PDA.
      const sigs = await this.connection.getSignaturesForAddress(acc.pubkey, { limit: 1000 })
      if (sigs.length === 0) {
        coveringPdaPruned = true
        continue
      }
      // we have all the commit report info, but we also need log details (txHash, etc)
      for await (const log of this.getLogs({
        startTime: 1, // just to force getting the oldest log first
        programs: [offRamp],
        address: acc.pubkey.toBase58(),
        topics: ['CommitReportAccepted'],
      })) {
        // first yielded log should be commit (which created this PDA)
        const report = (this.constructor as typeof SolanaChain).decodeCommits(
          log,
          request.lane,
        )?.[0]
        if (report) return { report, log }
      }
    }
    if (coveringPdaPruned)
      throw new CCIPCommitHistoryPrunedError(BigInt(request.message.sequenceNumber), {
        context: { offRamp, endpoint: this.connection.rpcEndpoint },
      })
    // in case we can't find it, fallback to generic iterating txs
    return super.getVerifications(opts)
  }

  /**
   * Locates open `commit_report` PDAs on a v1.x offRamp covering `sequenceNumber`, via a
   * single `getProgramAccounts` probe filtered by account discriminator, source chain
   * selector and a ~around-seqNum memcmp. Returns the covering accounts (usually zero or
   * one); empty when the message is not committed yet or the PDA was closed by cleanup —
   * commit report PDAs are only retained while unexecuted/retryable.
   */
  private async _getCommitReportPdaAccounts(
    offRamp: string,
    sourceChainSelector: bigint,
    sequenceNumber: bigint,
  ): Promise<{ pubkey: PublicKey; account: { data: Uint8Array } }[]> {
    const accounts = await this.connection.getProgramAccounts(new PublicKey(offRamp), {
      filters: [
        {
          // commit report account discriminator filter
          memcmp: {
            offset: 0,
            bytes: encodeBase58(BorshAccountsCoder.accountDiscriminator('CommitReport')),
          },
        },
        {
          // sourceChainSelector filter
          memcmp: {
            offset: 8 + 1,
            bytes: encodeBase58(toLeArray(sourceChainSelector, 8)),
          },
        },
        // memcmp report.min with msg.sequenceNumber's without least-significant byte;
        // this should be ~256 around seqNum, i.e. big chance of a match; requires PDAs not to have been closed
        {
          memcmp: {
            offset: 8 + 1 + 8 + 32 + 8 + /*skip byte*/ 1,
            bytes: encodeBase58(toLeArray(sequenceNumber, 8).slice(1)),
          },
        },
      ],
    })
    const covering: { pubkey: PublicKey; account: { data: Uint8Array } }[] = []
    for (const acc of accounts) {
      // const merkleRoot = acc.account.data.subarray(8 + 1 + 8, 8 + 1 + 8 + 32)
      const minSeqNr = acc.account.data.readBigUInt64LE(8 + 1 + 8 + 32 + 8)
      const maxSeqNr = acc.account.data.readBigUInt64LE(8 + 1 + 8 + 32 + 8 + 8)
      if (sequenceNumber < minSeqNr || maxSeqNr < sequenceNumber) continue
      covering.push(acc)
    }
    return covering
  }

  /** {@inheritDoc Chain.getExecutionReceipts} */
  override async *getExecutionReceipts(
    opts: Parameters<Chain['getExecutionReceipts']>[0],
  ): AsyncIterableIterator<CCIPExecution> {
    const { offRamp, sourceChainSelector, sequenceNumber, verifications, messageId } = opts
    const [, version] = await this.typeAndVersion(offRamp)
    const topics = [
      version >= CCIPVersion.V2_0 ? 'ExecutionStateChangedV2' : 'ExecutionStateChanged',
    ]
    let opts_: Parameters<Chain['getExecutionReceipts']>[0] &
      Parameters<SolanaChain['getLogs']>[0] = { ...opts, topics }
    if (version >= CCIPVersion.V2_0 && messageId) {
      // Every v2 execution attempt (executor or manual, including retries) touches
      // the per-message `message_exec_state` PDA (seeded with the message id) on the
      // offRamp, so the message's execution txs are exactly the signatures of that
      // PDA. Narrowing the scan to it replaces a full offRamp-address sweep (one
      // getTransaction per tx in the start window — the dominant cost under load)
      // with the handful of txs of this message's own attempts.
      const [messageExecStatePda] = PublicKey.findProgramAddressSync(
        [Buffer.from('message_exec_state'), bytesToBuffer(messageId)],
        new PublicKey(offRamp),
      )
      opts_ = {
        ...opts,
        topics,
        programs: [offRamp],
        address: messageExecStatePda.toBase58(),
      }
    } else if (sourceChainSelector && verifications && 'report' in verifications) {
      // if we know of commit, use `commit_report` PDA as more specialized address
      const [commitReportPda] = PublicKey.findProgramAddressSync(
        [
          Buffer.from('commit_report'),
          toLeArray(sourceChainSelector, 8),
          bytesToBuffer(verifications.report.merkleRoot),
        ],
        new PublicKey(offRamp),
      )
      opts_ = {
        ...opts,
        topics,
        programs: [offRamp],
        address: commitReportPda.toBase58(),
      }
    } else if (sourceChainSelector && sequenceNumber) {
      // Without verifications (e.g. the commit scan failed or was skipped), the covering
      // `commit_report` PDA can still be located by probing accounts around the sequence
      // number. Narrowing to it bounds the scan to this report's own txs (commit +
      // executions) instead of a full offRamp-address sweep — one getTransaction per tx in
      // the start window, which is unbounded under public-endpoint rate limits. When the
      // probe finds nothing (not committed yet, or PDA closed by cleanup) or itself fails
      // (e.g. rate-limited), fall through to the generic sweep as before. A pruned PDA
      // simply yields no logs and ends the scan.
      let covering:
        | Awaited<ReturnType<SolanaChain['_getCommitReportPdaAccounts']>>[number]
        | undefined
      try {
        ;[covering] = await this._getCommitReportPdaAccounts(
          offRamp,
          sourceChainSelector,
          sequenceNumber,
        )
      } catch (_err) {
        // probing is best-effort; never let it fail the receipts scan itself
      }
      if (covering) {
        opts_ = {
          ...opts,
          topics,
          programs: [offRamp],
          address: covering.pubkey.toBase58(),
        }
      }
    }
    yield* super.getExecutionReceipts(opts_)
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
    /** Pool interface the Router uses for the token: 1 (CCIP 1.6-compatible, legacy) or 2 (CCIP 2.0). */
    interfaceVersion: number
    /** How the Router resolves the pool's accounts. */
    accountResolution: TokenAccountResolution
  }> {
    const router = new PublicKey(registry)
    const config = await getTokenAdminRegistryConfig(this.connection, router, new PublicKey(token))
    return {
      administrator: config.administrator.toBase58(),
      ...(config.pendingAdministrator && {
        pendingAdministrator: config.pendingAdministrator.toBase58(),
      }),
      ...(config.tokenPool && { tokenPool: config.tokenPool.toBase58() }),
      interfaceVersion: config.interfaceVersion,
      accountResolution: config.accountResolution,
    }
  }

  /**
   * {@inheritDoc Chain.getTokenPoolConfig}
   * @throws {@link CCIPTokenPoolStateNotFoundError} if token pool state not found
   *
   * @remarks
   * 2.0 pools configure their allowed finality per remote chain (EVM pools, pool-wide), so
   * `finalityDepth`/`finalitySafe` are only returned with `opts.destChainSelector`, for that lane,
   * along with `tokenTransferFeeConfig`. A lane without a 2.0 config allows only finalized
   * transfers, without fees (`finalityDepth: 0`, `tokenTransferFeeConfig.isEnabled: false`).
   */
  async getTokenPoolConfig(
    tokenPool: string,
    opts?: TokenPoolConfigOpts,
  ): Promise<TokenPoolConfig & { tokenPoolProgram: string }> {
    const { tokenPoolProgram, config } = await this._getTokenPoolState(tokenPool)

    let version, typeAndVersion
    try {
      ;[, version, typeAndVersion] = await this.typeAndVersion(tokenPoolProgram.toBase58())
    } catch (_) {
      // TokenPool may not have a typeAndVersion
    }

    const poolConfig = {
      token: config.mint.toBase58(),
      router: config.router.toBase58(),
      tokenPoolProgram: tokenPoolProgram.toBase58(),
      typeAndVersion,
    }
    // 2.0 configs only exist on 2.0 pools; probe them on pools of unknown version too
    if (opts?.destChainSelector == null || (version != null && version < CCIPVersion.V2_0))
      return poolConfig

    const chainConfigV2 = await this.connection.getAccountInfo(
      deriveTokenPoolChainConfigV2Pda(tokenPoolProgram, opts.destChainSelector, config.mint),
    )
    // a pool of unknown version without a 2.0 config may not be a 2.0 pool
    if (!chainConfigV2 && version == null) return poolConfig
    let allowedFinalityConfig = { flags: 0, blockDepth: 0 }
    let tokenTransferFeeConfig = {
      destGasOverhead: 0,
      destBytesOverhead: 0,
      finalityFee: 0,
      fastFinalityFee: 0,
      finalityBpsFee: 0,
      fastFinalityBpsFee: 0,
      isEnabled: false,
    }
    if (chainConfigV2) {
      try {
        ;({ allowedFinalityConfig, tokenTransferFeeConfig } = decodeTokenPoolChainConfigV2(
          chainConfigV2.data,
        ))
      } catch (err) {
        this.logger.warn('Failed to decode ChainConfigV2 account:', err)
        return poolConfig
      }
    }
    return {
      ...poolConfig,
      ...decodeTokenPoolFinality(allowedFinalityConfig),
      tokenTransferFeeConfig: {
        destGasOverhead: tokenTransferFeeConfig.destGasOverhead,
        destBytesOverhead: tokenTransferFeeConfig.destBytesOverhead,
        finalityFeeUSDCents: tokenTransferFeeConfig.finalityFee,
        fastFinalityFeeUSDCents: tokenTransferFeeConfig.fastFinalityFee,
        finalityTransferFeeBps: tokenTransferFeeConfig.finalityBpsFee,
        fastFinalityTransferFeeBps: tokenTransferFeeConfig.fastFinalityBpsFee,
        isEnabled: tokenTransferFeeConfig.isEnabled,
      },
    }
  }

  /**
   * A 2.0 Solana router keeps serving 1.6 lanes, so a lane only carries fast finality if messages go
   * over its 2.0 path, which a 2.0 lane with its sender allowlist enabled (in testing) doesn't,
   * unless the router has no 1.6 lane to fall back to.
   */
  protected override async laneSupportsFastFinality(
    router: string,
    destChainSelector: bigint,
  ): Promise<boolean> {
    if (!(await super.laneSupportsFastFinality(router, destChainSelector))) return false
    return !v2LaneUnavailableReason(await this._observeDestChainV2(router, destChainSelector))
  }

  /** Solana token pools configure their allowed finality per remote chain. */
  protected override async getTokenPoolFinality(
    tokenPool: string,
    destChainSelector: bigint,
    token?: string,
  ): Promise<Partial<FinalityAllowed>> {
    const { finalityDepth, finalitySafe } = await this.getTokenPoolConfig(tokenPool, {
      token,
      destChainSelector,
    })
    return { finalityDepth, finalitySafe }
  }

  /**
   * {@inheritDoc Chain.getTokenPoolRemotes}
   * @throws {@link CCIPTokenPoolStateNotFoundError} if token pool state not found
   * @throws {@link CCIPTokenPoolChainConfigNotFoundError} if chain config not found for specified selector
   *
   * @remarks
   * 2.0 pools also return their faster-than-finality rate limits
   * (`fastOutboundRateLimiterState` / `fastInboundRateLimiterState`), from their per-chain FTF
   * override; `null` when it's unset or disabled, as FTF transfers then use the standard limits.
   * They also return each remote's allowed `finalityDepth`/`finalitySafe`, as
   * {@link SolanaChain.getTokenPoolConfig} does for one lane.
   */
  async getTokenPoolRemotes(
    tokenPool: string,
    remoteChainSelector?: bigint,
    _opts?: TokenPoolRemotesOpts,
  ): Promise<Record<string, TokenPoolRemote>> {
    const { tokenPoolProgram, config } = await this._getTokenPoolState(tokenPool)

    let poolType: string | undefined, poolVersion: string | undefined
    try {
      ;[poolType, poolVersion] = await this.typeAndVersion(tokenPoolProgram.toBase58())
    } catch (_) {
      // Custom pool programs may not implement `typeVersion`
    }

    const remotes: Record<string, TokenPoolRemote> = {}

    // The pool's ChainConfig PDA for each candidate remote: the one asked for, else every selector
    // the SDK knows of this network type (lanes never cross mainnet and testnet). A ChainConfig of
    // a selector the SDK doesn't know can't be named, so it is skipped either way. Reading the
    // derived PDAs takes a few light `getMultipleAccountsInfo` pages, where a `getProgramAccounts`
    // scan returns the ChainConfigs of every token of a shared pool program (hundreds on devnet),
    // is throttled or refused by public RPCs, and left each account to be matched against every
    // selector.
    const selectors = remoteChainSelector
      ? [remoteChainSelector]
      : Object.values(SELECTORS).flatMap(({ selector, network_type }) =>
          network_type === this.network.networkType ? [selector] : [],
        )
    const chainConfigAddrs = selectors.map(
      (selector) =>
        PublicKey.findProgramAddressSync(
          [
            Buffer.from('ccip_tokenpool_chainconfig'),
            toLeArray(selector, 8),
            config.mint.toBuffer(),
          ],
          tokenPoolProgram,
        )[0],
    )
    let accounts
    if (remoteChainSelector) {
      const chainConfigAcc = await this.connection.getAccountInfo(chainConfigAddrs[0]!)
      if (!chainConfigAcc)
        throw new CCIPTokenPoolChainConfigNotFoundError(
          chainConfigAddrs[0]!.toBase58(),
          tokenPool,
          networkInfo(remoteChainSelector).name,
        )
      accounts = [chainConfigAcc]
    } else accounts = await this._getMultipleAccountsInfo(chainConfigAddrs)

    for (const [i, account] of accounts.entries()) {
      if (!account) continue
      try {
        const base = decodeTokenPoolChainConfig(account.data, poolType)
        const remoteNetwork = networkInfo(selectors[i]!)

        const remoteToken = decodeAddress(base.remote.tokenAddress.address, remoteNetwork.family)

        const remotePools = base.remote.poolAddresses.map((pool) =>
          decodeAddress(pool.address, remoteNetwork.family),
        )

        const inboundRateLimiterState = convertRateLimiter(base.inboundRateLimit)
        const outboundRateLimiterState = convertRateLimiter(base.outboundRateLimit)

        remotes[remoteNetwork.name] = {
          remoteToken,
          remotePools,
          inboundRateLimiterState,
          outboundRateLimiterState,
        }
      } catch (err) {
        this.logger.warn('Failed to decode ChainConfig account:', err)
      }
    }

    // FTF overrides and ChainConfigV2s only exist on 2.0 pools; probe pools of unknown version too
    if (poolVersion != null && poolVersion < CCIPVersion.V2_0) return remotes
    const names = Object.keys(remotes)
    const pdas = names.flatMap((name) => {
      const { chainSelector } = networkInfo(name)
      return [
        deriveTokenPoolChainConfigOverridePda(tokenPoolProgram, chainSelector, config.mint),
        deriveTokenPoolChainConfigV2Pda(tokenPoolProgram, chainSelector, config.mint),
      ]
    })
    const pdaAccounts = await this._getMultipleAccountsInfo(pdas)
    for (const [i, name] of names.entries()) {
      const [override, chainConfigV2] = pdaAccounts.slice(2 * i, 2 * i + 2)
      // a pool of unknown version without 2.0 accounts may not be a 2.0 pool
      if (!override && !chainConfigV2 && poolVersion == null) continue
      let fast, finality
      try {
        fast = override && decodeTokenPoolChainConfigOverride(override.data)
        // a lane without a ChainConfigV2 allows only finalized transfers
        finality = chainConfigV2
          ? decodeTokenPoolChainConfigV2(chainConfigV2.data).allowedFinalityConfig
          : { flags: 0, blockDepth: 0 }
      } catch (err) {
        this.logger.warn('Failed to decode 2.0 token pool config accounts:', err)
        continue
      }
      remotes[name] = {
        ...remotes[name]!,
        fastOutboundRateLimiterState: fast ? convertRateLimiter(fast.outboundRateLimit) : null,
        fastInboundRateLimiterState: fast ? convertRateLimiter(fast.inboundRateLimit) : null,
        ...decodeTokenPoolFinality(finality),
      }
    }

    return remotes
  }

  /**
   * `getMultipleAccountsInfo` over any number of keys, one page of 100 (the RPC limit) at a time.
   * @param keys - Accounts to read.
   * @returns Each account, or null where it doesn't exist, in the order of `keys`.
   */
  private async _getMultipleAccountsInfo(keys: PublicKey[]) {
    const accounts = []
    for (let i = 0; i < keys.length; i += 100)
      accounts.push(...(await this.connection.getMultipleAccountsInfo(keys.slice(i, i + 100))))
    return accounts
  }

  /**
   * Fetches and decodes a token pool's State account.
   * @param tokenPool - Token pool State PDA.
   * @returns The program owning the pool, and its config.
   * @throws {@link CCIPTokenPoolStateNotFoundError} if `tokenPool` isn't a token pool State account
   */
  private async _getTokenPoolState(tokenPool: string) {
    // `tokenPool` is actually a State PDA in the tokenPoolProgram
    const tokenPoolState = await this.connection.getAccountInfo(new PublicKey(tokenPool))
    if (!tokenPoolState) throw new CCIPTokenPoolStateNotFoundError(tokenPool)
    let config
    try {
      config = decodeTokenPoolStateConfig(tokenPoolState.data)
    } catch (err) {
      throw new CCIPTokenPoolStateNotFoundError(tokenPool, {
        ...(err instanceof Error && { cause: err }),
      })
    }
    return { tokenPoolProgram: tokenPoolState.owner, config }
  }

  /** {@inheritDoc Chain.getSupportedTokens} */
  async getSupportedTokens(router: string): Promise<string[]> {
    const router_ = new PublicKey(router)
    const res = []
    for (const acc of await this.connection.getProgramAccounts(router_, {
      filters: [
        {
          memcmp: {
            offset: 0,
            bytes: encodeBase58(BorshAccountsCoder.accountDiscriminator('TokenAdminRegistry')),
          },
        },
      ],
    })) {
      try {
        const { mint } = decodeTokenAdminRegistryConfig(acc.account.data)
        const [derivedPda] = PublicKey.findProgramAddressSync(
          [Buffer.from('token_admin_registry'), mint.toBuffer()],
          router_,
        )
        if (acc.pubkey.equals(derivedPda)) res.push(mint.toBase58())
      } catch {
        // Skip malformed TokenAdminRegistry accounts.
      }
    }
    return res
  }

  /** {@inheritDoc Chain.getFeeTokens} */
  async getFeeTokens(router: string): Promise<Record<string, TokenInfo>> {
    const { feeQuoter } = await this._getRouterConfig(router)
    const tokenConfigs = await this.connection.getProgramAccounts(feeQuoter, {
      filters: [
        {
          memcmp: {
            offset: 0,
            bytes: encodeBase58(
              BorshAccountsCoder.accountDiscriminator('BillingTokenConfigWrapper'),
            ),
          },
        },
      ],
    })
    return Object.fromEntries(
      await Promise.all(
        tokenConfigs.map(async (acc) => {
          const token = new PublicKey(acc.account.data.subarray(10, 10 + 32)).toBase58()
          return [token, await this.getTokenInfo(token)] as const
        }),
      ),
    )
  }

  /** {@inheritDoc Chain.getTokenPrice} */
  override async getTokenPrice(opts: {
    router: string
    token: string
    timestamp?: number
  }): Promise<TokenPrice> {
    if (opts.timestamp != null) {
      this.logger.warn(
        'getTokenPrice: timestamp parameter not yet supported on Solana, returning latest price',
      )
    }
    const { feeQuoter } = await this._getRouterConfig(opts.router)

    // Resolve native SOL to wrapped SOL (NATIVE_MINT)
    const tokenMint =
      !opts.token || opts.token === PublicKey.default.toBase58()
        ? NATIVE_MINT
        : new PublicKey(opts.token)

    const feeQuoterProgram = newProgram(FEE_QUOTER_IDL, feeQuoter, {
      connection: this.connection,
    })

    const [billingTokenConfigPda] = PublicKey.findProgramAddressSync(
      [Buffer.from('fee_billing_token_config'), tokenMint.toBuffer()],
      feeQuoter,
    )

    const [billingTokenConfigWrapper, { decimals }] = await Promise.all([
      feeQuoterProgram.account.billingTokenConfigWrapper.fetch(billingTokenConfigPda),
      this.getTokenInfo(tokenMint.toBase58()),
    ])

    const usdPerToken = billingTokenConfigWrapper.config.usdPerToken
    return { price: Number(toBigInt(Buffer.from(usdPerToken.value))) * 10 ** (decimals - 36) }
  }

  /**
   * {@link observeDestChainV2}, memoized for 10min.
   * @param router - Router program address.
   * @param destChainSelector - Destination chain selector.
   * @returns The lane's observation, or why the router has no 2.0 lane to it.
   */
  async _observeDestChainV2(router: string, destChainSelector: bigint) {
    return observeDestChainV2(this, { router: new PublicKey(router), destChainSelector })
  }

  /**
   * Gets the router configuration from the Config PDA.
   * @param router - Router program address.
   * @returns Router configuration including feeQuoter.
   */
  async _getRouterConfig(router: string) {
    const program = newProgram(CCIP_ROUTER_IDL, new PublicKey(router), {
      connection: this.connection,
    })

    const [configPda] = PublicKey.findProgramAddressSync([Buffer.from('config')], program.programId)

    // feeQuoter is present in router's config, and has a DestChainState account which is updated by
    // the offramps, so we can use it to narrow the search for the offramp
    return program.account.config.fetch(configPda)
  }

  /**
   * Returns a copy of a message, populating missing fields like `extraArgs` with defaults.
   * It's expected to return a message suitable at least for basic token transfers.
   *
   * @remarks
   * Solana-specific receiver/tokenReceiver handling:
   * - Explicit `tokenReceiver` in extraArgs: both `receiver` and `tokenReceiver` are kept as provided.
   * - Tokens but no explicit `tokenReceiver`: `receiver` is set to `PublicKey.default` and
   *   `tokenReceiver` is set to `message.receiver`.
   * - No tokens: `tokenReceiver` is set to `PublicKey.default` and `receiver` is `message.receiver`.
   *
   * Accepts `gasLimit` as an alias for `computeUnits` in extraArgs.
   *
   * GenericExtraArgsV3 (for CCIP 2.0 lanes) is built instead when any of its fields SVMExtraArgsV1
   * lacks is present (`finality`, `ccvs`, `ccvArgs`, `executor`, `executorArgs`, `tokenArgs`), with
   * the same receiver/tokenReceiver handling. Its `executorArgs` default to an `SVMExecutorArgsV1`
   * with the receiver's `accounts`, delivering tokens to the token receiver's associated token
   * account, created if missing.
   *
   * @param message - AnyMessage (from source), containing at least `receiver`
   * @returns A message suitable for `sendMessage` to this destination chain family
   * @throws {@link CCIPArgumentInvalidError} if tokenReceiver missing when sending tokens with data
   * @throws {@link CCIPArgumentInvalidError} if extraArgs contains unknown fields for SVMExtraArgsV1,
   *   or GenericExtraArgsV3
   */
  static override buildMessageForDest(
    message: Parameters<ChainStatic['buildMessageForDest']>[0],
  ): AnyMessage & { extraArgs: SVMExtraArgsV1 | GenericExtraArgsV3 } {
    /** Valid field names for SVMExtraArgsV1, including recognised aliases. */
    const SVM_EXTRA_ARGS_FIELDS = new Set([
      'computeUnits',
      'gasLimit', // alias for computeUnits
      'allowOutOfOrderExecution',
      'tokenReceiver',
      'accounts',
      'accountIsWritableBitmap',
    ])
    /** GenericExtraArgsV3 fields SVMExtraArgsV1 lacks, which make extraArgs GenericExtraArgsV3. */
    const V3_ONLY_FIELDS = new Set([
      'finality',
      'ccvs',
      'ccvArgs',
      'executor',
      'executorArgs',
      'tokenArgs',
    ])
    const isV3 =
      !!message.extraArgs && Object.keys(message.extraArgs).some((k) => V3_ONLY_FIELDS.has(k))
    if (message.extraArgs) {
      const unknown = Object.keys(message.extraArgs).filter(
        (k) =>
          k !== '_tag' &&
          !(isV3
            ? V3_ONLY_FIELDS.has(k) ||
              (SVM_EXTRA_ARGS_FIELDS.has(k) && k !== 'allowOutOfOrderExecution')
            : SVM_EXTRA_ARGS_FIELDS.has(k)),
      )
      if (unknown.length)
        throw new CCIPArgumentInvalidError(
          'extraArgs',
          `unknown field(s) for ${isV3 ? 'GenericExtraArgsV3' : 'SVMExtraArgsV1'}: ${unknown.map((k) => JSON.stringify(k)).join(', ')}`,
        )
    }
    if (
      !(
        message.extraArgs &&
        'tokenReceiver' in message.extraArgs &&
        message.extraArgs.tokenReceiver
      ) &&
      message.data &&
      getDataBytes(message.data).length &&
      message.tokenAmounts?.length
    )
      throw new CCIPArgumentInvalidError(
        'tokenReceiver',
        'required when sending tokens with data to Solana',
      )

    const computeUnits =
      message.extraArgs &&
      'computeUnits' in message.extraArgs &&
      message.extraArgs.computeUnits != null
        ? message.extraArgs.computeUnits
        : message.extraArgs && 'gasLimit' in message.extraArgs && message.extraArgs.gasLimit != null
          ? message.extraArgs.gasLimit // populates computeUnits from gasLimit
          : message.data && getDataBytes(message.data).length
            ? DEFAULT_GAS_LIMIT
            : 0n
    const allowOutOfOrderExecution =
      message.extraArgs &&
      'allowOutOfOrderExecution' in message.extraArgs &&
      message.extraArgs.allowOutOfOrderExecution != null
        ? message.extraArgs.allowOutOfOrderExecution
        : true
    const [tokenReceiver, receiver] =
      message.extraArgs && 'tokenReceiver' in message.extraArgs && !!message.extraArgs.tokenReceiver
        ? [this.getAddress(message.extraArgs.tokenReceiver), this.getAddress(message.receiver)] // explicit tokenReceiver, keep both
        : message.tokenAmounts?.length
          ? [this.getAddress(message.receiver), PublicKey.default.toBase58()] // if sending tokens without tokenReceiver, set receiver to default and tokenReceiver to message.receiver
          : [PublicKey.default.toBase58(), this.getAddress(message.receiver)] // otherwise, tokenReceiver is default and receiver is message.receiver
    const accounts =
      message.extraArgs && 'accounts' in message.extraArgs && message.extraArgs.accounts != null
        ? message.extraArgs.accounts.map(this.getAddress.bind(this))
        : []
    const accountIsWritableBitmap =
      message.extraArgs &&
      'accountIsWritableBitmap' in message.extraArgs &&
      message.extraArgs.accountIsWritableBitmap != null
        ? message.extraArgs.accountIsWritableBitmap
        : 0n

    if (isV3) {
      const v3Args = Object.fromEntries(
        Object.entries(message.extraArgs!).filter(([k, v]) => V3_ONLY_FIELDS.has(k) && v != null),
      ) as Partial<GenericExtraArgsV3>
      // the base class fills in and validates the fields common to every family
      return super.buildMessageForDest({
        ...message,
        receiver,
        extraArgs: {
          ...v3Args,
          gasLimit: computeUnits,
          tokenReceiver: tokenReceiver === PublicKey.default.toBase58() ? '' : tokenReceiver,
          executorArgs:
            v3Args.executorArgs ?? encodeSVMExecutorArgsV1({ accounts, accountIsWritableBitmap }),
        },
      }) as AnyMessage & { extraArgs: GenericExtraArgsV3 }
    }

    const extraArgs: SVMExtraArgsV1 = {
      computeUnits,
      allowOutOfOrderExecution,
      tokenReceiver,
      accounts,
      accountIsWritableBitmap,
    }

    return {
      ...message,
      receiver,
      extraArgs,
    }
  }
}
