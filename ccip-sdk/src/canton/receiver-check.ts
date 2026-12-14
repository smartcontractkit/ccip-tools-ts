import { CCIPError, CCIPErrorCode } from '../errors/index.ts'
import { ChainFamily, networkInfo } from '../networks.ts'
import { type PartyId, parsePartyId } from './addressCodec.ts'
import { CAIP2_TO_CHAIN_DEFAULTS } from './chain-defaults.ts'
import { EdsClientProvider } from './clients/eds/client.ts'

/** Default deadline for the best-effort receiver check EDS request. */
const DEFAULT_TIMEOUT_MS = 10_000

/** A resolved package reference (name + version) as returned by the receiver check. */
export type CantonReceiverCheckPackage = {
  name: string
  version: string
}

/**
 * Result of a best-effort receiver vetting check against the destination chain's
 * global CCIP EDS (`POST /ccip/v1/global/message/receiverCheck`).
 *
 * Only `valid` and `invalid` are actual check verdicts. `not-implemented` (the EDS
 * is too old / has not configured the check) and `unknown` (transient error, network
 * failure) are non-blocking outcomes: the send should proceed as if no check existed.
 */
export type CantonReceiverCheckResult =
  | { status: 'valid'; packages: CantonReceiverCheckPackage[] }
  | {
      status: 'invalid'
      /** Required package names the receiver's hosting participants have not vetted. */
      missingPackages: string[]
      /** Resolved packages for the names that did resolve; partial when invalid. */
      packages?: CantonReceiverCheckPackage[]
      /** Human-readable explanation of the failure. */
      reason: string
    }
  | { status: 'not-implemented' }
  | { status: 'unknown'; reason?: string }

/**
 * Checks whether a Canton message receiver's hosting participants have vetted the
 * packages required to interact with CCIP, so the user can be warned before sending
 * a message/token transfer that the receiver would be unable to execute (potentially
 * sticking funds).
 *
 * This is a standalone, off-chain check: unlike the rest of the Canton SDK, it does
 * not need a {@link CantonRpcProvider} or a connected wallet — the EDS URL is resolved
 * from the built-in chain defaults for the destination chain.
 *
 * The check is best-effort: only `valid`/`invalid` results are verdicts; treat
 * `not-implemented` and `unknown` as "no information" and proceed with the send.
 *
 * @param destChainSelectorOrId - Canton destination chain: its selector, CAIP-2 chain
 *   id (e.g. `'canton:MainNet'`), or chain name.
 * @param receiver - Receiver's Canton party ID (`hint::1220…`).
 * @param opts - Optional overrides: `edsUrl` (explicit EDS base URL, bypassing the
 *   chain defaults — required for chains without built-in defaults such as localnet);
 *   `timeoutMs` (deadline for the EDS request, default 10s — a stalled request
 *   resolves as `unknown` rather than blocking the send).
 * @returns The check result; see {@link CantonReceiverCheckResult}.
 * @throws {CCIPError} (ADDRESS_INVALID) if `receiver` is not a valid Canton party ID
 * @throws {CCIPError} (CHAIN_NOT_FOUND) if the chain is not in the selector table
 * @throws {CCIPError} (API_CLIENT_NOT_AVAILABLE) if no EDS URL can be resolved for the
 *   chain and none was provided
 */
export async function checkCantonReceiver(
  destChainSelectorOrId: bigint | string,
  receiver: string,
  opts?: { edsUrl?: string; timeoutMs?: number },
): Promise<CantonReceiverCheckResult> {
  const partyId = parsePartyId(receiver)

  const network = networkInfo(destChainSelectorOrId)
  if (network.family !== ChainFamily.Canton) {
    throw new CCIPError(
      CCIPErrorCode.CHAIN_FAMILY_UNSUPPORTED,
      `checkCantonReceiver: ${network.family} is not a Canton chain`,
      { context: { chainSelector: network.chainSelector } },
    )
  }
  const networkId = network.chainId.toLowerCase()
  const chainDefaults = CAIP2_TO_CHAIN_DEFAULTS.get(networkId)

  let edsUrl = opts?.edsUrl
  if (!edsUrl) {
    if (!chainDefaults) {
      throw new CCIPError(
        CCIPErrorCode.API_CLIENT_NOT_AVAILABLE,
        `checkCantonReceiver: no chain defaults for ${networkId} — pass opts.edsUrl`,
        { context: { networkId } },
      )
    }
    edsUrl = new EdsClientProvider({
      edsUrlsByOwner: Object.fromEntries(chainDefaults.edsUrls),
    }).urlFor(
      // chain defaults are compile-time-known values; ccipPartyId is '' for chains
      // without a built-in CCIP owner (localnet/devnet), resolving via wildcard
      chainDefaults.ccipPartyId as PartyId,
    )
  }

  const edsClient = new EdsClientProvider({ edsUrlsByOwner: { '*': edsUrl } }).ccipClientFor(
    partyId,
  )

  // Best-effort: any unexpected status or transport failure is reported as
  // `unknown` rather than thrown, so a broken EDS never blocks a send.
  let result: CantonReceiverCheckResult
  try {
    const { data, response } = await edsClient.POST('/ccip/v1/global/message/receiverCheck', {
      body: { receiver: partyId },
      // Deadline so a stalled EDS request rejects into the catch below instead
      // of blocking the (best-effort) check — and the send — indefinitely.
      signal: AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    })

    if (response.status === 404) {
      result = { status: 'not-implemented' }
    } else if (response.status === 200 && typeof data?.valid === 'boolean') {
      result = data.valid
        ? { status: 'valid', packages: data.packages ?? [] }
        : {
            status: 'invalid',
            missingPackages: data.missingPackages ?? [],
            packages: data.packages,
            reason: data.reason ?? '',
          }
    } else if (response.status === 200) {
      // The response body is not runtime-validated: only a boolean `valid` is
      // trusted as a verdict, so a malformed body stays non-blocking.
      result = {
        status: 'unknown',
        reason: 'unexpected EDS response: 200 without a boolean `valid` field',
      }
    } else {
      result = { status: 'unknown', reason: `unexpected EDS response: HTTP ${response.status}` }
    }
  } catch (error) {
    result = { status: 'unknown', reason: `receiver check request failed: ${String(error)}` }
  }

  return result
}
