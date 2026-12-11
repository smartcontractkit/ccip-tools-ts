import { Buffer } from 'buffer'

import {
  type BigNumberish,
  type BytesLike,
  type Numeric,
  AbiCoder,
  decodeBase64,
  getBytes,
  hexlify,
  isBytesLike,
  toBeArray,
  toBigInt,
} from 'ethers'
import { type Cache, memoize } from 'micro-memoize'
import yaml from 'yaml'

// Re-export the codec helpers moved to ./shared/codec.ts (kept here for back-compat;
// they are pure leaf utilities used by the errors/ tree without creating a cycle).
export {
  encodeAddressToAny,
  getAddressBytes,
  hashedUtf8Hex,
  isCantonPartyId,
  jsonStringify,
  normalizeHex,
  util,
} from './shared/codec.ts'
import type { Chain } from './chain.ts'
import {
  CCIPDataFormatUnsupportedError,
  CCIPError,
  CCIPTokenDecimalsUnavailableError,
  CCIPTypeVersionInvalidError,
} from './errors/index.ts'
import { getRetryDelay, shouldRetry } from './errors/utils.ts'
import { ChainFamily } from './networks.ts'
import { util } from './shared/codec.ts'
import { getChainStatic, getChainStatics, supportedChains } from './supported-chains.ts'
import type { CCIPVersion, Logger, WithLogger } from './types.ts'

/** How far back the bracketing walk reaches on its first probe. Only a starting
 * guess: the walk then interpolates with the observed block time, so this just
 * avoids an extra round-trip on the common "a few thousand blocks back" case. */
const BRACKET_SEED_BLOCKS = 10_000

/**
 * Returns the EXACT first block whose timestamp is `>= timestamp` — the lower
 * bound, not an approximation.
 *
 * Callers use this to turn a start *time* into a start *block*, so returning the
 * boundary block exactly means a scan from it covers everything at or after
 * `timestamp` and nothing before it. (It replaces an earlier version that stopped
 * within a `precision` window and returned some block *before* the target, which
 * made every caller silently over-scan by up to that many blocks.)
 *
 * Where several consecutive blocks share a timestamp, the LOWEST is returned, so
 * nothing at the boundary is skipped.
 *
 * Search is interpolating rather than plain binary: block times are near-constant
 * on most chains, so guessing proportionally converges in a handful of probes even
 * over millions of blocks. The pivot is clamped strictly inside the bracket, so a
 * bad interpolation (irregular block times) degrades to a linear scan of that
 * bracket rather than stalling.
 *
 * @param getBlockTimestamp - resolves a block number to its unix timestamp (seconds)
 * @param recentBlockNumber - a block known to be at/after `timestamp` (e.g. latest)
 * @param timestamp - target unix timestamp, in seconds
 * @returns the lowest block number whose timestamp is `>= timestamp`
 */
export async function getBlockNumberAtOrAfter(
  getBlockTimestamp: (blockNumber: number) => Promise<number>,
  recentBlockNumber: number,
  timestamp: number,
  { logger = console }: WithLogger = {},
): Promise<number> {
  timestamp = Number(timestamp)
  const recentTimestamp = await getBlockTimestamp(recentBlockNumber)
  // Nothing at/after the target has been mined yet: the tip is the closest a
  // caller can start from, and a watching scan picks up the rest as it grows.
  if (recentTimestamp <= timestamp) return recentBlockNumber

  let before = Math.max(1, recentBlockNumber - BRACKET_SEED_BLOCKS)
  let beforeTs = await getBlockTimestamp(before)
  let after = recentBlockNumber
  let afterTs = recentTimestamp
  let estimatedBlockTime = (recentTimestamp - beforeTs) / (recentBlockNumber - before)

  // Walk back until the target is bracketed, over-shooting by a growing margin so
  // a chain whose older blocks were slower than recent ones still terminates fast.
  for (let iter = 0; before > 1 && beforeTs >= timestamp; iter++) {
    after = before
    afterTs = beforeTs
    before = Math.max(
      1,
      Math.trunc(before - (beforeTs - timestamp) / estimatedBlockTime) - 10 ** iter,
    )
    beforeTs = await getBlockTimestamp(before)
    estimatedBlockTime = (recentTimestamp - beforeTs) / (recentBlockNumber - before)
  }

  // Even the first block is at/after the target, so it IS the answer. (The old
  // "no block before this timestamp" error belonged to the previous contract:
  // asking for a block *before* a pre-genesis timestamp is unanswerable, asking
  // for the first one at/after it is not.)
  if (beforeTs >= timestamp) return before

  // Invariant from here: ts(before) < timestamp <= ts(after). Narrow until they
  // are adjacent, at which point `after` is the exact lower bound.
  while (after - before > 1) {
    const span = after - before
    const prop = (timestamp - beforeTs) / (afterTs - beforeTs)
    // Clamp strictly inside (before, after) so every probe shrinks the bracket.
    const pivot = before + Math.min(span - 1, Math.max(1, Math.round(prop * span)))
    const pivotTs = await getBlockTimestamp(pivot)
    if (pivotTs >= timestamp) {
      after = pivot
      afterTs = pivotTs
    } else {
      before = pivot
      beforeTs = pivotTs
    }
    logger.debug('getBlockNumberAtOrAfter: searching', {
      before,
      beforeTs,
      pivot,
      pivotTs,
      after,
      afterTs,
      estimatedBlockTime,
      timestamp,
      diffNumber: after - before,
    })
  }
  return after
}

const BLOCK_RANGE = 10_000
/**
 * Generates block ranges for paginated log queries.
 *
 * @param params - Range parameters:
 *   - `singleBlock` - yields a single `{ fromBlock, toBlock }` for that block.
 *   - `startBlock` + `endBlock` - moves forward from `startBlock` up to `endBlock`.
 *   - `page` - step size per range (default 10 000).
 * @returns Generator of `{ fromBlock, toBlock }` pairs, optionally with a `progress` percentage
 *   string when iterating forward.
 */
export function* blockRangeGenerator(
  params: { page?: number } & ({ endBlock: number; startBlock: number } | { singleBlock: number }),
) {
  const stepSize = params.page ?? BLOCK_RANGE
  if ('singleBlock' in params) {
    yield { fromBlock: params.singleBlock, toBlock: params.singleBlock }
  } else {
    for (let fromBlock = params.startBlock; fromBlock <= params.endBlock; fromBlock += stepSize) {
      yield {
        fromBlock,
        toBlock: Math.min(params.endBlock, fromBlock + stepSize - 1),
        progress: `${Math.trunc(((fromBlock - params.startBlock) / Math.max(params.endBlock - params.startBlock, 1)) * 10000) / 100}%`,
      }
    }
  }
}

/**
 * Parses JSON text with BigInt support for large integers.
 * Uses yaml parser which handles integers as BigInt when they exceed safe integer range.
 * @param text - JSON string to parse
 * @returns Parsed object with large integers as BigInt
 */
export function jsonParse<T = unknown>(text: string): T {
  // `.0`-suffixed integers are parsed as numbers; bare integers are parsed as bigints.
  return yaml.parse(text, { intAsBigInt: true }) as T
}

/**
 * Decode address from a 32-byte hex string.
 *
 * @param address - Address bytes to decode (hex string or Uint8Array)
 * @param family - Chain family for address format (defaults to EVM)
 * @returns Decoded address string
 * @throws {@link CCIPChainFamilyUnsupportedError} if chain family is not supported
 *
 * @example
 * ```typescript
 * import { decodeAddress, ChainFamily } from '@chainlink/ccip-sdk'
 *
 * // Decode EVM address from 32-byte hex
 * const evmAddr = decodeAddress('0x000000000000000000000000abc123...', ChainFamily.EVM)
 * console.log(evmAddr) // '0xABC123...'
 *
 * // Decode Solana address
 * const solAddr = decodeAddress(bytes, ChainFamily.Solana)
 * console.log(solAddr) // Base58 encoded address
 * ```
 */
export function decodeAddress(address: BytesLike, family: ChainFamily = ChainFamily.EVM): string {
  return getChainStatic(family).getAddress(address)
}

/**
 * Validate a value is a txHash string in some supported chain family
 * @param txHash - Value to check
 * @param family - Optional chain family to validate against
 * @returns true if value is a valid transaction hash
 * @throws {@link CCIPChainFamilyUnsupportedError} if specified chain family is not registered (or,
 *   without `family`, if no family is registered)
 */
export function isSupportedTxHash(txHash: unknown, family?: ChainFamily): txHash is string {
  for (const C of getChainStatics(family)) {
    try {
      if (C.isTxHash(txHash)) return true
    } catch (_) {
      // continue
    }
  }
  return false
}

/**
 * Version of decodeAddress which is aware of custom cross-chain OnRamp formats: a 1.6 Aptos or Sui
 * OnRamp is a package, and gets its module appended. A 2.0 OnRamp (`version`) stays as remote
 * chains and messages reference it, e.g. by its state address on Aptos, which has no modules.
 **/
export function decodeOnRampAddress(
  address: BytesLike,
  family: ChainFamily = ChainFamily.EVM,
  version?: CCIPVersion,
): string {
  let decoded = decodeAddress(address, family)
  if (
    (family === ChainFamily.Aptos || family === ChainFamily.Sui) &&
    !decoded.includes('::') &&
    !(version && version >= '2.0.0')
  )
    decoded += '::onramp'
  return decoded
}

/**
 * Converts little-endian bytes to BigInt.
 * @param data - Little-endian byte data.
 * @returns BigInt value.
 */
export function leToBigInt(data: BytesLike | readonly number[]): bigint {
  if (Array.isArray(data)) data = new Uint8Array(data)
  return toBigInt(getBytes(data as BytesLike).reverse())
}

/**
 * Converts a BigNumber to little-endian byte array.
 * @param value - Numeric value to convert.
 * @param width - Optional byte width for padding.
 * @returns Little-endian Uint8Array.
 */
export function toLeArray(value: BigNumberish, width?: Numeric): Uint8Array {
  return toBeArray(value, width).reverse()
}

/**
 * Checks whether every byte is printable ASCII, from space through tilde.
 * @param bytes - Bytes to check.
 * @returns True if every byte is printable ASCII.
 */
export function isPrintableAscii(bytes: Uint8Array): boolean {
  return bytes.every((byte) => 32 <= byte && byte <= 126)
}

/**
 * Checks if the given data is a valid Base64 encoded string.
 * @param data - Data to check.
 * @returns True if valid Base64 string.
 */
export function isBase64(data: unknown): data is string {
  return (
    typeof data === 'string' &&
    /^([0-9a-zA-Z+/]{4})*(([0-9a-zA-Z+/]{2}==)|([0-9a-zA-Z+/]{3}=))?$/.test(data)
  )
}

/**
 * Converts various data formats to Uint8Array.
 * @param data - Bytes, number array, or Base64 string.
 * @returns Uint8Array representation.
 * @throws {@link CCIPDataFormatUnsupportedError} if data format is not recognized
 *
 * @example
 * ```typescript
 * import { getDataBytes } from '@chainlink/ccip-sdk'
 *
 * // From hex string
 * const bytes1 = getDataBytes('0x1234abcd')
 *
 * // From number array
 * const bytes2 = getDataBytes([0x12, 0x34, 0xab, 0xcd])
 *
 * // From Base64
 * const bytes3 = getDataBytes('EjSrzQ==')
 * ```
 */
export function getDataBytes(data: BytesLike | readonly number[]): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(data)
  if (data === '') return new Uint8Array(0)
  if (typeof data === 'string' && data.match(/^[0-9a-f]+[a-f][0-9a-f]+$/i)) data = '0x' + data
  else if (typeof data === 'string' && data.match(/^0X[0-9a-fA-F]+$/)) data = data.toLowerCase()
  if (typeof data === 'string' && data.startsWith('0x') && data.length % 2)
    data = '0x0' + data.slice(2)
  if (isBytesLike(data)) {
    return getBytes(data)
  } else if (isBase64(data)) {
    return decodeBase64(data)
  } else {
    throw new CCIPDataFormatUnsupportedError(util.inspect(data))
  }
}

/** The long pool data of multi-token pools: source decimals, source token and additional data. */
const LONG_POOL_DATA_TYPES = ['uint256', 'bytes', 'bytes'] as const
/** Smallest long pool data: 3 head words, then the 2 length words and the 1-word EVM token. */
const LONG_POOL_DATA_MIN_LENGTH = 6 * 32

/**
 * Decodes the long pool data of multi-token pools, only when it re-encodes to the exact same bytes.
 * @returns The source decimals and the encoded source token, or `undefined` for any other payload.
 */
function decodeLongPoolData(
  bytes: Uint8Array,
): { decimals: bigint; sourceToken: string } | undefined {
  if (bytes.length < LONG_POOL_DATA_MIN_LENGTH || bytes.length % 32 !== 0) return undefined
  const coder = AbiCoder.defaultAbiCoder()
  const decoded = coder.decode(LONG_POOL_DATA_TYPES, bytes)
  if (coder.encode(LONG_POOL_DATA_TYPES, decoded) !== hexlify(bytes)) return undefined
  return { decimals: decoded[0] as bigint, sourceToken: decoded[1] as string }
}

/**
 * Reads the source token a multi-token pool sends in its `destPoolData`/`extraData`
 * (`abi.encode(uint256 decimals, bytes sourceToken, bytes additionalPoolData)`). Single-token pools
 * send no source token: their 0- or 32-byte payloads give `undefined`, as do other pools' payloads.
 * @param extraData - The transfer's `extraData`/`destPoolData`.
 * @param family - The source chain's family, to decode the source token address.
 * @returns The source token address, or `undefined` when the pool data does not carry one.
 */
export function getSourceTokenFromExtraData(
  extraData: string | undefined,
  family: ChainFamily,
): string | undefined {
  if (!extraData) return undefined
  try {
    const sourceToken = decodeLongPoolData(getDataBytes(extraData))?.sourceToken
    return sourceToken ? decodeAddress(sourceToken, family) : undefined
  } catch {
    return undefined
  }
}

/**
 * Reads the source decimals a source pool declares in its `destPoolData`/`extraData`.
 * Deliberately narrower than `TokenPool._parseRemoteDecimals`, which reverts on a non-empty
 * non-32-byte payload and accepts any `uint8`: pools that override it (USDC/CCTP, Lombard) put
 * their own payloads here, so only a 32-byte word in the plausible `0..36` range is read as a
 * declaration. Multi-token pools send a longer
 * `abi.encode(uint256 decimals, bytes sourceToken, bytes additionalPoolData)`; it is read only
 * when it decodes and re-encodes to the exact same bytes.
 * @param extraData - The transfer's `extraData`/`destPoolData`.
 * @returns Declared source decimals, or `undefined` when the amount is already in local decimals.
 */
export function getSourceDecimalsFromExtraData(extraData?: string): number | undefined {
  if (!extraData) return undefined
  try {
    const bytes = getDataBytes(extraData)
    const decimals = bytes.length === 32 ? toBigInt(bytes) : decodeLongPoolData(bytes)?.decimals
    if (decimals == null) return undefined
    // 0 is a legal declaration — 0-decimal tokens exist
    return 0n <= decimals && decimals <= 36n ? Number(decimals) : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve a token's decimals with the standard fallback chain every preflight uses when it
 * must convert or compare amounts: the token's own (optional) ERC-20 `decimals()` view first;
 * when the token doesn't implement it, the decimals its pool declares
 * (`TokenPoolConfig.decimals`, pool v1.5.1+) — the authoritative fallback, since the pool uses
 * exactly these decimals for its own conversion; else the chain family's static default
 * (`ChainStatic.decimals`, e.g. 18 on EVM) — its native token's, which the vast majority of
 * the family's tokens share.
 *
 * The pool is resolved lazily — only when the token view is missing. A resolver returning
 * `undefined` (no pool to resolve, e.g. no router/offRamp to resolve it from) falls through
 * to the family default; a resolver that throws propagates, so transport failures (e.g. a
 * registry TIMEOUT) surface instead of silently triggering the fallback.
 * @param chain - Chain to resolve the decimals on.
 * @param token - Token address.
 * @param tokenPool - The token's pool address, or a lazy resolver for it (called only when the
 *   token view is missing).
 * @param opts.familyDefault - Whether the chain family's static default may serve as the
 *   final fallback (default `true`; preflights only).
 * @returns The resolved decimals.
 * @throws The token view's {@link CCIPTokenDecimalsUnavailableError} when neither the pool nor
 *   the family default can declare them (e.g. an unregistered family).
 */
export async function resolveTokenDecimals(
  chain: Chain,
  token: string,
  tokenPool?: string | (() => Promise<string | undefined>),
  { familyDefault = true }: { familyDefault?: boolean } = {},
): Promise<number> {
  try {
    return (await chain.getTokenInfo(token)).decimals
  } catch (err) {
    if (!(err instanceof CCIPTokenDecimalsUnavailableError)) throw err
    // the pool's declared decimals — the authoritative fallback: the pool converts with
    // exactly these
    const pool = typeof tokenPool === 'function' ? await tokenPool() : tokenPool
    if (pool) {
      const { decimals } = await chain.getTokenPoolConfig(pool, { token })
      if (decimals != null) return decimals
    }
    // the family's static default (e.g. 18 on EVM) — its native token's, which most tokens
    // share; preflight conversions only, never the actual transfer amount
    if (familyDefault) {
      const familyDecimals = supportedChains[chain.network.family]?.decimals
      if (familyDecimals != null) return familyDecimals
    }
    throw err
  }
}

/**
 * Rescales `amount` from one token's decimals to another's, truncating like the pools do.
 * @param amount - Amount in `fromDecimals` units.
 * @param fromDecimals - Decimals `amount` is denominated in.
 * @param toDecimals - Decimals to convert to.
 * @returns `amount` in `toDecimals` units.
 */
export function scaleDecimals(amount: bigint, fromDecimals: number, toDecimals: number): bigint {
  if (fromDecimals === toDecimals) return amount
  return (amount * BigInt(10) ** BigInt(toDecimals)) / BigInt(10) ** BigInt(fromDecimals)
}

/** An ERC-8056 UI multiplier of 1x: multipliers have 18 decimals. */
export const UI_MULTIPLIER_ONE = BigInt(10) ** BigInt(18)
/** The largest ERC-8056 UI multiplier the SDK accepts: 1e24 (1,000,000x). */
export const MAX_UI_MULTIPLIER = BigInt(10) ** BigInt(24)

/**
 * Converts a raw token amount to its ERC-8056 UI amount (e.g. shares), rounding down.
 * Both amounts are in the token's base units.
 * @param amount - Raw amount, as the token transfers it.
 * @param uiMultiplier - The token's UI multiplier ({@link TokenUIMultiplier.uiMultiplier}).
 * @returns The UI amount: `amount * uiMultiplier / 1e18`.
 */
export function toUIAmount(amount: bigint, uiMultiplier: bigint): bigint {
  return (amount * uiMultiplier) / UI_MULTIPLIER_ONE
}

/**
 * Converts an ERC-8056 UI amount (e.g. shares) to the raw amount to transfer, rounding down, so
 * the result never exceeds a raw balance that shows this UI amount. Both amounts are in the
 * token's base units.
 * @param uiAmount - UI amount.
 * @param uiMultiplier - The token's UI multiplier ({@link TokenUIMultiplier.uiMultiplier}).
 * @returns The raw amount: `uiAmount * 1e18 / uiMultiplier`.
 */
export function fromUIAmount(uiAmount: bigint, uiMultiplier: bigint): bigint {
  return (uiAmount * UI_MULTIPLIER_ONE) / uiMultiplier
}

/**
 * Converts bytes to a Node.js Buffer.
 * @param bytes - Bytes to convert (hex string, Uint8Array, Base64, etc).
 * @returns Node.js Buffer.
 */
export function bytesToBuffer(bytes: BytesLike | readonly number[]): Buffer {
  return Buffer.from(getDataBytes(bytes))
}

/**
 * Converts snake_case strings to camelCase.
 * A name that starts with `__` (a meta key such as the Move enum tag `__variant__`) is returned
 * unchanged.
 */
export function snakeToCamel(str: string): string {
  if (str.startsWith('__')) return str
  return str.replace(/_([a-zA-Z])/g, (_, letter: string) => letter.toUpperCase())
}

/**
 * Recursively converts all snake_case keys in an object to camelCase
 * Only converts keys that actually have snake_case format
 */
export function convertKeysToCamelCase(
  obj: unknown,
  mapValues?: (value: unknown, key?: string) => unknown,
  key?: string,
): unknown {
  if (Array.isArray(obj) && obj.length && obj.every((v) => typeof v === 'number')) {
    return mapValues ? mapValues(obj, key) : obj
  } else if (Array.isArray(obj)) {
    return obj.map((v) => convertKeysToCamelCase(v, mapValues, key))
  }

  if (obj == null) return obj
  if (mapValues) {
    const res = mapValues(obj, key)
    if (res !== obj) return res
  }
  if (
    typeof obj !== 'object' ||
    !(Object.getPrototypeOf(obj) == null || Object.getPrototypeOf(obj) === Object.prototype)
  )
    return mapValues ? mapValues(obj, key) : obj

  const record = obj as Record<string, unknown>
  const converted: Record<string, unknown> = {}

  for (const [name, value] of Object.entries(record)) {
    const camelKey = snakeToCamel(name)
    converted[camelKey] = convertKeysToCamelCase(value, mapValues, camelKey)
  }
  return converted
}

/**
 * Memoizes a chain's `getBlockInfo`: a positive block number is cached (10 min,
 * 100 entries); a tag (`latest`, `finalized`, …) or a depth (`<= 0`) always calls `fn`.
 *
 * It does not use micro-memoize's `forceUpdate` for the uncached calls: a forced call
 * caches a wrapper of the new promise that nothing reads (forced keys are never read
 * from the cache) and returns the unwrapped promise. The wrapper rethrows a rejection,
 * so every failed `getBlockInfo('latest')` was also an unhandled rejection.
 *
 * @param fn - The chain's own (unmemoized, bound) `getBlockInfo`.
 * @returns `fn` with the cache in front of the positive block numbers; `.cache` is the
 *   cache of those, so a caller can seed it.
 */
export function memoizeBlockInfo<B extends number | bigint | string, R>(
  fn: (block: B) => Promise<R>,
): ((block: B) => Promise<R>) & { cache: Cache<(block: B) => Promise<R>> } {
  const cached = memoize(fn, { async: true, maxArgs: 1, maxSize: 100, expires: 600e3 })
  const memoized = (block: B): Promise<R> =>
    (typeof block === 'number' || typeof block === 'bigint') && block > 0
      ? cached(block)
      : fn(block)
  return Object.assign(memoized, { cache: cached.cache })
}

/**
 * Promise-based sleep utility.
 * Plain timer + explicit listener detach: allocates no AbortSignal.timeout/any
 * composites at all, so nothing can pin in Node's gcPersistentSignals, and the
 * abort listener is removed on both wake paths — no reliance on Node's lazy
 * composite following, on any runtime. The timer is unref'd on purpose (as
 * AbortSignal.timeout was); a script using it should hold another handle
 * (e.g. a setTimeout) to avoid the process exiting mid-sleep.
 * @param ms - Duration in milliseconds.
 * @returns Promise that resolves after the specified duration.
 */
export const sleep = (ms: number, abort?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (abort?.aborted || !ms) return resolve()
    const onAbort = () => {
      clearTimeout(timeout)
      resolve()
    }
    const timeout = setTimeout(() => {
      // Happy path: detach so a long-lived `abort` retains nothing per sleep.
      abort?.removeEventListener('abort', onAbort)
      resolve()
    }, Math.ceil(ms))
    timeout.unref()
    abort?.addEventListener('abort', onAbort, { once: true })
  })

/**
 * Configuration for the withRetry utility.
 */
export type WithRetryConfig = {
  /** Maximum number of retry attempts */
  maxAttempts?: number
  /** Initial delay in milliseconds before the first retry */
  initialDelayMs?: number
  /** Multiplier applied to delay after each retry */
  backoffMultiplier?: number
  /** Maximum delay in milliseconds between retries */
  maxDelayMs?: number
  /** Whether to respect the error's retryAfterMs hint */
  respectRetryAfterHint?: boolean
  /** Optional logger for retry attempts */
  logger?: { debug: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
}

/**
 * Executes an async operation with retry logic and exponential backoff.
 * Only retries on transient errors (as determined by shouldRetry from errors/utils).
 *
 * @param operation - Async function to execute
 * @param config - Retry configuration
 * @returns Promise resolving to the operation result
 * @throws The last error encountered after all retries are exhausted
 *
 * @example
 * ```typescript
 * const result = await withRetry(
 *   () => apiClient.getMessageById(id),
 *   {
 *     maxRetries: 3,
 *     initialDelayMs: 1000,
 *     backoffMultiplier: 2,
 *     maxDelayMs: 30000,
 *     respectRetryAfterHint: true,
 *   }
 * )
 * ```
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  config: WithRetryConfig,
): Promise<T> {
  const {
    maxAttempts = 5,
    initialDelayMs = 1e3,
    backoffMultiplier = 2,
    maxDelayMs = 30e3,
    respectRetryAfterHint = true,
    logger = console,
  } = config

  let lastError: CCIPError | undefined
  let delay = initialDelayMs

  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    try {
      return await operation()
    } catch (err) {
      lastError = CCIPError.isCCIPError(err) ? err : CCIPError.from(err, 'UNKNOWN')

      // Only retry on transient errors
      if (!shouldRetry(lastError)) {
        throw lastError
      }

      // Don't sleep after the last attempt
      if (attempt >= maxAttempts) {
        logger.warn(`All ${maxAttempts} retries exhausted:`, lastError.message)
        break
      }

      // Calculate delay for next retry
      let nextDelay = delay

      // Respect error's retryAfterMs hint if configured
      if (respectRetryAfterHint) {
        const hintDelay = getRetryDelay(lastError)
        if (hintDelay !== null) {
          nextDelay = Math.max(delay, hintDelay)
        }
      }

      // Cap at maxDelayMs
      nextDelay = Math.min(nextDelay, maxDelayMs)

      logger.debug(
        `Retry attempt ${attempt + 1}/${maxAttempts} after ${nextDelay}ms:`,
        lastError.message,
      )

      await sleep(nextDelay)

      // Apply exponential backoff for next iteration
      delay = Math.min(delay * backoffMultiplier, maxDelayMs)
    }
  }

  throw lastError!
}

/**
 * Parses a typeAndVersion string into its components.
 * @param typeAndVersion - String in format "TypeName vX.Y.Z".
 * @returns Tuple of `[normalizedType, normalizedVersion, original, suffix?]` where
 *   `normalizedType` has kebab-to-PascalCase, `CCIP` uppercasing, and ramp casing applied
 *   (e.g., `"ccip-offramp"` becomes `"CCIPOffRamp"`), and `normalizedVersion` has the patch
 *   component forced to `.0` for core contracts (OnRamp, OffRamp, Router).
 * @throws {@link CCIPTypeVersionInvalidError} if string format is invalid
 */
export function parseTypeAndVersion(
  typeAndVersion: string,
): Awaited<ReturnType<Chain['typeAndVersion']>> {
  const match = typeAndVersion.match(/^(\w.+\S)\s+v?(\d+\.\d+(?:\.[x\d]+)?)([^\d.].*)?$/)
  if (!match) throw new CCIPTypeVersionInvalidError(typeAndVersion)
  // some string normalization
  const type = match[1]!
    .replaceAll(/-(\w)/g, (_, w: string) => w.toUpperCase()) // kebabToPascal
    .replace(/ccip/gi, 'CCIP')
    .replace(
      /(o)(n|ff)(ramp)\b/gi,
      (_, o: string, n: string, ramp: string) =>
        `${o.toUpperCase()}${n.toLowerCase()}${ramp.charAt(0).toUpperCase()}${ramp.slice(1).toLowerCase()}`,
    ) // ccipOfframp -> CCIPOffRamp
    .replace('router', 'Router') // ccip-router -> CCIPRouter

  let version = match[2]!
  // for core contracts, always use patch `.0`, to match CCIPVersion
  if (type.match(/((o(n|ff)ramp)|router)\b/gi))
    version = version.replace(/^(\d+\.\d+)(?:\.\d+)?$/, '$1.0')

  if (!match[3]) return [type, version, typeAndVersion]
  else return [type, version, typeAndVersion, match[3]]
}

/**
 * Matches a parsed `typeAndVersion()` result against a set of patterns, per the rule
 * documented on {@link passesTypeAndVersion}.
 *
 * Candidates are the normalized `type`, the raw (unparsed) string, and `${type} ${version}`.
 * A plain string pattern must equal one of the three exactly; a RegExp pattern is tested
 * only against the raw string and `${type} ${version}` — deliberately never against the
 * bare `type` alone, since a short/generic type name (e.g. `Router`) would otherwise let a
 * loosely-written regex over-match.
 */
function matchesTypeAndVersion(
  [type, version, raw]: Awaited<ReturnType<Chain['typeAndVersion']>>,
  typeAndVersions: readonly (string | RegExp)[],
): boolean {
  const versioned = `${type} ${version}`
  const candidates = [type, raw, versioned]
  return typeAndVersions.some((pattern) =>
    typeof pattern === 'string'
      ? candidates.includes(pattern)
      : pattern.test(raw) || pattern.test(versioned),
  )
}

const failCountPerChainPerAddr = new WeakMap<Pick<Chain, 'typeAndVersion'>, Map<string, number>>()
const MAX_FAILS = 3

/**
 * Predicate backing {@link LogFilter.typeAndVersions}: does the contract at `address` match
 * any of the given type/version patterns?
 *
 * Resolves to `true` immediately — without calling `typeAndVersion` at all — when
 * `typeAndVersions` is `undefined` or empty, so the filter is zero-cost when unused.
 * Otherwise awaits `chain.typeAndVersion(address)` and matches the result via
 * {@link matchesTypeAndVersion}.
 *
 * @remarks
 * If `typeAndVersion` throws — no `typeAndVersion()` on the contract, a revert,
 * {@link CCIPTypeVersionInvalidError}, {@link CCIPNotImplementedError} (e.g. Canton), or a
 * transient RPC error — this resolves to `false` rather than propagating. This predicate is
 * a narrowing filter over an already topic-filtered set of logs: dropping one address's logs
 * on a lookup failure costs at most a missed event, whereas letting the error escape would
 * abort the whole `getLogs` iteration over a single bad/unsupported address.
 *
 * @param chain - Chain (or a subset exposing `typeAndVersion`) to query.
 * @param address - Contract address whose type/version to check.
 * @param typeAndVersions - Patterns to match against; `undefined`/empty matches everything.
 */
export async function passesTypeAndVersion(
  chain: Pick<Chain, 'typeAndVersion'> & { logger?: Pick<Logger, 'debug'> },
  address: string,
  typeAndVersions: readonly (string | RegExp)[] | undefined,
): Promise<boolean> {
  if (!typeAndVersions?.length) return true

  if (!failCountPerChainPerAddr.has(chain)) failCountPerChainPerAddr.set(chain, new Map())
  const count = failCountPerChainPerAddr.get(chain)!.get(address) ?? 0
  if (count >= MAX_FAILS) return false

  try {
    const parsed = await chain.typeAndVersion(address)
    failCountPerChainPerAddr.get(chain)!.set(address, 0)
    return matchesTypeAndVersion(parsed, typeAndVersions)
  } catch (err) {
    failCountPerChainPerAddr.get(chain)!.set(address, count + 1)
    // Narrowing filter over an already topic-filtered set of logs: a failed lookup should
    // drop this one address's logs, not abort the whole getLogs iteration.
    chain.logger?.debug('passesTypeAndVersion: typeAndVersion failed for', address, err)
    return false
  }
}

/**
 * Follows one or more caller-provided signals with a plain AbortController,
 * instead of composing them with `AbortSignal.any`. This is the DOWNSTREAM-side
 * pattern for functions that receive signals of unknown provenance.
 *
 * Why not `AbortSignal.any` downstream: a composite over a kTimeout source (an
 * `AbortSignal.timeout`, or another composite containing one) is pinned
 * STRONGLY in Node's `gcPersistentSignals` set, and — because composite
 * following is lazy and only activates when the composite itself gets a
 * listener — a composite nobody listens to never aborts and never leaves the
 * set, even after its sources abort or the operation completes (measured:
 * 500/500 retained on Node 22.23/24.19/26.7; see repro-nested.mjs). Linking
 * creates no composite at all, and the strong-listener attach + detach even
 * releases caller-created pinned composites (listener-count drop is an exit
 * condition of the set), so legacy caller shapes are cleaned up too.
 *
 * @param sources - Signals to follow; undefined entries are ignored.
 * @returns `signal` to hand to fetch & co, `abort` to fire it directly, and
 *   `unlink` to detach from the sources. Every link MUST be disposed when the
 *   operation settles: the Disposable contract supports `using` when the
 *   link's lifetime is lexical; the `unlink` member covers cases where cleanup
 *   is forwarded elsewhere (e.g. a response body's settle hook).
 */
export function linkAbortSignals(sources: readonly (AbortSignal | undefined)[]): {
  signal: AbortSignal
  abort: (reason?: unknown) => void
  unlink: () => void
} & Disposable {
  const controller = new AbortController()
  const linked: AbortSignal[] = []
  const unlink = (): void => {
    for (const source of linked) source.removeEventListener('abort', onAbort)
    linked.length = 0
  }
  // `function` so `this` is the firing source. Once the link fires it is
  // terminal, so detach from the other sources immediately.
  const onAbort = function (this: AbortSignal): void {
    unlink()
    controller.abort(this.reason)
  }
  for (const source of sources) {
    if (!source) continue
    if (source.aborted) {
      controller.abort(source.reason)
      break
    }
    source.addEventListener('abort', onAbort, { once: true })
    linked.push(source)
  }
  return {
    signal: controller.signal,
    abort: controller.abort.bind(controller),
    unlink,
    [Symbol.dispose]: unlink,
  }
}

/**
 * Converts an AbortSignal into a Promise that rejects when the signal is aborted.
 *
 * The listener closure captures `reject` strongly and is held alive by the
 * signal, so the promise cannot be GC'd while the signal is alive. The
 * `once` option ensures the listener (and its reference to `reject`) is
 * released as soon as the signal fires.
 *
 * @param signal - AbortSignal to convert
 * @returns Promise that rejects with the signal's reason when aborted
 */
export async function signalToPromise(signal: AbortSignal): Promise<never> {
  signal.throwIfAborted()
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
  })
}
