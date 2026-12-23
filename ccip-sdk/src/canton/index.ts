import './quiet-template-registration.ts'
import type { AccountsChangedEvent } from '@canton-network/core-wallet-dapp-rpc-client'
import type * as damlTypes from '@daml/types'
import { type BytesLike, dataLength, hexlify, keccak256 } from 'ethers'

import {
  type BlockInfo,
  type ChainContext,
  type ChainStatic,
  type GetBalanceOpts,
  type LogFilter,
  type RegistryTokenConfig,
  type TokenInfo,
  type TokenPoolConfig,
  type TokenPoolRemote,
  Chain,
} from '../chain.ts'
import {
  CCIPArgumentInvalidError,
  CCIPChainNotFoundError,
  CCIPError,
  CCIPErrorCode,
  CCIPNotImplementedError,
  CCIPTxOutcomeUnavailableError,
} from '../errors/index.ts'
import {
  type ExtraArgs,
  type FinalityRequested,
  decodeFinalityRequested,
  encodeFinality,
} from '../extra-args.ts'
import type { LeafHasher } from '../hasher/common.ts'
import { decodeMessageV1 } from '../messages.ts'
import { type NetworkInfo, ChainFamily, networkInfo } from '../networks.ts'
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
  type Lane,
  type LeanNumbers,
  type OffchainTokenData,
  type VerifierResult,
  type WithLogger,
  CCIPVersion,
  ExecutionState,
} from '../types.ts'
import { getDataBytes, normalizeHex } from '../utils.ts'
import {
  decodeContract,
  listActiveContractsByInterfaceId,
  listActiveContractsByTemplateId,
} from './acs.ts'
import {
  type CantonAddress,
  type PartyId,
  CantonInstrumentId,
  RawInstanceAddress,
  addressesMatch,
  addressesMissing,
  parseInstanceAddress,
  parsePartyId,
} from './addressCodec.ts'
import {
  CANTON_DECIMALS,
  formatCantonDecimalAmountUnits,
  parseCantonDecimalAmountUnits,
} from './amount.ts'
import { hashedRawInstanceAddress } from './ccv-addresses.ts'
import { type Message, EdsClientProvider } from './clients/eds/client.ts'
import {
  type CreatedEvent,
  type DisclosedContract,
  type JsCommands,
  type JsSubmitAndWaitForTransactionResponse,
  type JsTransaction,
  type LedgerApiClient,
  type Update,
  type UpdateFormat,
  createLedgerApiClientFromProvider,
} from './clients/ledger-api/client.ts'
import { findExerciseResult } from './clients/ledger-api/prepared-transaction.ts'
import { TokenStandardClientProvider } from './clients/tokenStandard/client.ts'
import { decodeDamlRecord, extractFieldValue } from './daml-parse.ts'
import {
  CANTON_FEE_TOKEN_CLI_SYMBOLS,
  formatCantonLinkFeeToken,
  resolveCantonSendGasLimit,
} from './defaults.ts'
import { isEncodedMessagePureTokenTransfer } from './encoded-message.ts'
import {
  getCreatedEventFromTransaction,
  getInterfaceCreatedEventFromTransaction,
} from './events.ts'
import { receiverFinalityMatches } from './receiver-finality.ts'
import {
  type CantonActiveContract,
  type CantonContractSelector,
  type CantonCreatedContract,
  type CantonExtraArgsV1,
  type CantonRpcProvider,
  type CantonTokenInfo,
  type UnsignedCantonTx,
  CantonIdentifier,
  parseContractSelector,
} from './types.ts'
import { isCantonUpdateId } from './update-id.ts'

export type {
  // HashingSchemeVersion,
  // PartySignatures,
  // Signature,
  SinglePartySignatures,
} from './clients/ledger-api/client.ts'
export type {
  CantonActiveContract,
  CantonContractSelector,
  CantonCreatedContract,
  CantonExtraArgsV1,
  UnsignedCantonTx,
} from './types.ts'
export { parseContractSelector } from './types.ts'
export { decodeDamlRecord, extractFieldValue, extractRecordField } from './daml-parse.ts'
export {
  INSTANCE_ADDRESS_LENGTH,
  InstanceAddress,
  RawInstanceAddress,
  addressesContains,
  addressesMatch,
  addressesMissing,
  parseInstanceAddress,
  parsePartyId,
} from './addressCodec.ts'
export { type CantonChainDefaults, CAIP2_TO_CHAIN_DEFAULTS } from './chain-defaults.ts'
import { CAIP2_TO_CHAIN_DEFAULTS } from './chain-defaults.ts'
export type { PartyId } from './addressCodec.ts'
export {
  type CantonReceiverCheckPackage,
  type CantonReceiverCheckResult,
  checkCantonReceiver,
} from './receiver-check.ts'
export {
  CANTON_DECIMALS,
  formatCantonDecimalAmountUnits,
  parseCantonDecimalAmountUnits,
} from './amount.ts'
export {
  CANTON_FEE_TOKEN_CLI_SYMBOLS,
  DEFAULT_CANTON_FEE_TRANSFER_FACTORY_AMOUNT,
  DEFAULT_CANTON_LINK_INSTRUMENT_ID,
  DEFAULT_CANTON_SEND_GAS_LIMIT,
  formatCantonLinkFeeToken,
} from './defaults.ts'

import type { ITokenConfig } from '@chainlink/canton-contracts/ccip-api-v2-2.0.0/CCIP/APIV2/TokenAdminRegistry'
import {
  type ExecutorExtraArg,
  type GenericExtraArgsV3,
  PerPartyRouter,
} from '@chainlink/canton-contracts/ccip-client-api-v2-2.0.0/CCIP/ClientV2'
import type { FinalityConfig } from '@chainlink/canton-contracts/ccip-codec-v2-2.0.0/CCIP/CodecV2/FinalityConfig'
import {
  CCIPMessageSent,
  ExecutionStateChanged,
} from '@chainlink/canton-contracts/ccip-events-v2-2.0.0/CCIP/EventsV2/Events'
import type { ICrossChainVerifier } from '@chainlink/canton-contracts/ccip-extension-api-v2-2.0.0/CCIP/InterfacesV2/CrossChainVerifier'
import type { IExecutor } from '@chainlink/canton-contracts/ccip-extension-api-v2-2.0.0/CCIP/InterfacesV2/Executor'
import type { ITokenPool } from '@chainlink/canton-contracts/ccip-extension-api-v2-2.0.0/CCIP/InterfacesV2/TokenPool'
import { CCIPReceiver } from '@chainlink/canton-contracts/ccip-receiver-v2-2.1.0/CCIP/CCIPReceiver'
import {
  type CreateRouter,
  PerPartyRouterFactory,
} from '@chainlink/canton-contracts/ccip-runtime-v2-2.1.1/CCIP/RuntimeV2/PerPartyRouter'
import { CCIPSender } from '@chainlink/canton-contracts/ccip-sender-v2-2.1.0/CCIP/CCIPSender'
import {
  Holding,
  HoldingView,
} from '@chainlink/canton-contracts/splice-api-token-holding-v1-1.0.0/Splice/Api/Token/HoldingV1'
import type { ChoiceContext } from '@chainlink/canton-contracts/splice-api-token-metadata-v1-1.0.0/Splice/Api/Token/MetadataV1'
import type { TransferFactory } from '@chainlink/canton-contracts/splice-api-token-transfer-instruction-v1-1.0.0/Splice/Api/Token/TransferInstructionV1'

// Vendored bindings for the ccip-user-v1 package (ICCIPSender/ICCIPReceiver
// interfaces). All sender/receiver choice executions go through these
// interfaces — no direct template exercises.
import {
  type ICCIPReceiver_Execute,
  ICCIPReceiver,
  ICCIPReceiverView,
} from './bindings/ccip-user-v1-1.0.0/CCIP/UserV1/Receiver/index.js'
import {
  type ICCIPSender_Send,
  ICCIPSender,
  ICCIPSenderView,
} from './bindings/ccip-user-v1-1.0.0/CCIP/UserV1/Sender/index.js'
import { packageId as ccipUserV1PackageId } from './bindings/ccip-user-v1-1.0.0/index.js'

// Authentication providers (OAuth 2.0: static, clientCredentials, authorizationCode protocol helpers)
export {
  type AccessToken,
  type AnyAuthProvider,
  type AuthConfig,
  type AuthProvider,
  type AuthProviderOptions,
  type AuthorizationCodeAuthConfig,
  type AuthorizationCodeProtocolOptions,
  type AuthorizationRequest,
  type AuthorizationServerMetadata,
  type ClientCredentialsAuthConfig,
  type StaticAuthConfig,
  type ValidatedCallback,
  AuthType as CantonAuthType,
  AuthorizationCodeProvider,
  ClientCredentialsProvider,
  StaticProvider,
  buildAuthorizationRequest,
  codeChallengeFromVerifier,
  createAuthProvider,
  createAuthorizationCodeProvider,
  createClientCredentialsProvider,
  createMemoizedTokenFetcher,
  createStaticProvider,
  exchangeAuthorizationCode,
  generateCodeVerifier,
  generateState,
  getAuthorizationServerMetadata,
  isAccessToken,
  isTokenExpired,
  refreshAuthorizationCodeToken,
  resolveAuthorizationCodeConfig,
  validateAuthorizationCallback,
} from './authentication/index.ts'

// Node-side Canton Ledger API provider (dApp-RPC `Provider` implementation)
export { type TransactionSigner, CantonJsonRpcProvider } from './provider.ts'

const PerPartyRouterIdentifier_PkgId = CantonIdentifier.fromString(
  'b8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984:CCIP.ClientV2:PerPartyRouter',
) // Used for getting InterfaceViews, they don't contain the packageName only the packageId
const PerPartyRouterIdentifier = CantonIdentifier.fromString(PerPartyRouter.templateId)
const PerPartyRouterFactoryIdentifier = CantonIdentifier.fromString(
  PerPartyRouterFactory.templateId,
)
const CCIPSenderIdentifier = CantonIdentifier.fromString(CCIPSender.templateId)
const CCIPReceiverIdentifier = CantonIdentifier.fromString(CCIPReceiver.templateId)
const CCIPMessageSentIdentifier = CantonIdentifier.fromString(CCIPMessageSent.templateId)

// ICCIPSender/ICCIPReceiver interface IDs in package-name form — used when
// submitting to the ledger (InterfaceFilters and interface choice exercises),
// which expect `#package-name` syntax.
const ICCIPSenderIdentifier = CantonIdentifier.fromString(ICCIPSender.templateId)
const ICCIPReceiverIdentifier = CantonIdentifier.fromString(ICCIPReceiver.templateId)
// The same interface IDs in package-id form — only for matching against
// interface views (CreatedEvent.interfaceViews[].interfaceId), which carry the
// packageId, not the package name.
const ICCIPSenderIdentifier_PkgId = CantonIdentifier.fromString(
  `${ccipUserV1PackageId}:CCIP.UserV1.Sender:ICCIPSender`,
)
const ICCIPReceiverIdentifier_PkgId = CantonIdentifier.fromString(
  `${ccipUserV1PackageId}:CCIP.UserV1.Receiver:ICCIPReceiver`,
)

const HoldingIdentifier_PkgId = CantonIdentifier.fromString(
  '718a0f77e505a8de22f188bd4c87fe74101274e9d4cb1bfac7d09aec7158d35b:Splice.Api.Token.HoldingV1:Holding',
) // Used for getting InterfaceViews, they don't contain the packageName only the packageId

/** The token standard doesn't allow for more than this number of input holdings per transfer. */
const MAX_TOKEN_INPUT_CIDS = 100

/**
 * Canton chain implementation supporting Canton Ledger networks.
 *
 */
export class CantonChain extends Chain<typeof ChainFamily.Canton> {
  static {
    supportedChains[ChainFamily.Canton] ??= CantonChain
  }
  static readonly family = ChainFamily.Canton
  /** Canton uses 10 decimals (lf-coin micro-units) */
  static readonly decimals = CANTON_DECIMALS

  override readonly network: NetworkInfo<typeof ChainFamily.Canton>

  // The Canton provider instance to use.
  // Used for all connectivity to the Canton validator.
  readonly provider: CantonRpcProvider
  readonly ledgerApiClient: LedgerApiClient
  activeParty: PartyId

  // EDS client provider, used to create clients for all EDS APIs
  readonly edsClientProvider: EdsClientProvider
  // Token standard client provider
  readonly tokenStandardClientProvider: TokenStandardClientProvider

  // flag to disable automatic contract creation
  // if true, will cause the CantonChain to throw an error if a contract is not found
  // this applies to PerPartyRouter, CCIPSender, and CCIPReceiver
  readonly disableAutomaticContractCreation: boolean
  readonly indexerUrl: string
  readonly ccipParty: PartyId
  readonly nativeToken: CantonTokenInfo
  /** Custom fetch function supplied via ctx, used for indexer requests. Falls back to globalThis.fetch. */
  private readonly fetchFn: typeof fetch

  /** When set, used as a fallback for sender-required CCVs. Can be overwritten using {@link CantonExtraArgsV1} ccvRawAddresses */
  private readonly ccvs: readonly RawInstanceAddress[]

  /** Default gas limit for Canton → destination sends (`canton-config.defaultSendGasLimit`). */
  private readonly defaultSendGasLimit?: number | bigint

  /**
   * Creates a new CantonChain instance. Internal — use
   * {@link CantonChain.fromProvider}, which resolves these arguments from the
   * provider and `ctx.cantonConfig`.
   *
   * @param provider - Canton provider instance, supplying connectivity and
   *   JWT-authenticated requests.
   * @param ledgerApiClient - Ledger API client built from the provider.
   * @param partyId - Primary ledger party from the provider, used for actAs,
   *   ACS queries, and transaction visibility (parsed into {@link activeParty}).
   * @param disableAutomaticContractCreation - Whether to throw instead of
   *   automatically creating missing contracts.
   * @param edsClientProvider - EDS client provider for disclosure lookups.
   * @param tokenStandardClientProvider - Token Standard API client provider.
   * @param ccipParty - Resolved CCIP operator party ID.
   * @param nativeToken - The chain's native token.
   * @param indexerUrl - Base URL of the CCV indexer service.
   * @param network - Network information for this chain.
   * @param ctx - Optional context: `logger`, `fetch` override, and the
   *   `cantonConfig.ccvs` / `cantonConfig.defaultSendGasLimit` send defaults.
   */
  private constructor(
    provider: CantonRpcProvider,
    ledgerApiClient: LedgerApiClient,
    partyId: string,
    disableAutomaticContractCreation: boolean,
    edsClientProvider: EdsClientProvider,
    tokenStandardClientProvider: TokenStandardClientProvider,
    ccipParty: string,
    nativeToken: CantonTokenInfo,
    indexerUrl: string,
    network: NetworkInfo<typeof ChainFamily.Canton>,
    ctx?: ChainContext,
  ) {
    super(network, ctx)
    this.provider = provider
    this.ledgerApiClient = ledgerApiClient
    this.activeParty = parsePartyId(partyId)
    this.edsClientProvider = edsClientProvider
    this.tokenStandardClientProvider = tokenStandardClientProvider
    this.network = network
    this.disableAutomaticContractCreation = disableAutomaticContractCreation
    this.nativeToken = nativeToken
    this.ccipParty = parsePartyId(ccipParty)
    this.indexerUrl = indexerUrl
    this.fetchFn = ctx?.fetch ?? globalThis.fetch.bind(globalThis)
    this.ccvs = ctx?.cantonConfig?.ccvs?.map((ccv) => RawInstanceAddress.fromString(ccv)) ?? []
    this.defaultSendGasLimit = ctx?.cantonConfig?.defaultSendGasLimit
  }

  /**
   * Creates a CantonChain instance from the given {@link CantonRpcProvider}.
   *
   * Verifies the connection, detects the active network from the provider, and
   * applies the chain's built-in defaults, overridable via
   * `ctx.cantonConfig` (`ccipParty`, `externalEdsUrlsByOwner`,
   * `externalTokenStandardUrlsByOwner`, `indexerUrl`,
   * `disableAutomaticContractCreation`, `ccvs`, `defaultSendGasLimit` — all
   * optional).
   *
   * @param provider - Canton provider instance, supplying connectivity and
   *   JWT-authenticated requests. Built by the embedder — the CLI builds one
   *   from its own `CantonCliConfig`.
   * @param ctx - Optional context. `logger` defaults to `console`; all
   *   `cantonConfig` fields are optional overrides over the chain defaults.
   * @returns A new CantonChain instance.
   * @throws {@link CCIPChainNotFoundError} if the provider reports a network with no chain defaults
   * @throws {@link CCIPError} (ADDRESS_INVALID) if no `ccipParty` is configured and the chain has no default
   * @throws {@link CCIPError} (METHOD_UNSUPPORTED) if no indexer URL can be resolved
   */
  static async fromProvider(provider: CantonRpcProvider, ctx?: ChainContext): Promise<CantonChain> {
    const { logger = console, cantonConfig } = ctx ?? {}

    // Detect active network using provider
    const activeNetwork = await provider.request({ method: 'getActiveNetwork' })

    // Resolve chain defaults using the CAIP-2 network ID
    const chainDefaults = CAIP2_TO_CHAIN_DEFAULTS.get(activeNetwork.networkId.toLowerCase())
    if (!chainDefaults?.chainId) {
      throw new CCIPChainNotFoundError(activeNetwork.networkId)
    }

    // Determine Party ID and set up listener to update if provider changes primary party
    const primaryAccount = await provider.request({
      method: 'getPrimaryAccount',
    })
    const partyId = primaryAccount.partyId
    logger.info(`Using primary party ${partyId} from provider`)
    // Listen for account changes and update activeParty if required
    provider.on<AccountsChangedEvent>('accountsChanged', (wallets) => {
      const primaryParty = wallets.find((w) => w.primary)
      logger.info(`Primary party changed to ${primaryParty?.partyId}`)
    })

    // Resolve the CCIP owner party: config override → chain default
    const ccipPartyId = cantonConfig?.ccipParty ?? chainDefaults.ccipPartyId
    if (!ccipPartyId) {
      throw new CCIPError(
        CCIPErrorCode.ADDRESS_INVALID,
        `CantonChain.fromProvider: no ccipParty configured and no chain default for ${activeNetwork.networkId}`,
        { context: { networkId: activeNetwork.networkId } },
      )
    }
    logger.debug(`Using CCIP owner party ${ccipPartyId} for network ${activeNetwork.networkId}`)

    // Create EDS provider, using defaults + optional config overrides
    const edsClientProvider = new EdsClientProvider({
      edsUrlsByOwner: {
        ...Object.fromEntries(chainDefaults.edsUrls),
        ...cantonConfig?.externalEdsUrlsByOwner,
      },
      logger,
    })

    // Create Token Standard API provider, using defaults + optional config overrides
    const tokenStandardClientProvider = new TokenStandardClientProvider({
      urlsByAdmin: {
        ...Object.fromEntries(chainDefaults.tokenStandardUrls),
        ...cantonConfig?.externalTokenStandardUrlsByOwner,
      },
    })

    // Create Ledger API client from provider
    const ledgerApiClient = createLedgerApiClientFromProvider(provider)

    // Resolve indexer URL
    // TODO: can we just reuse the existing fetch logic here?
    const indexerUrl = cantonConfig?.indexerUrl ?? chainDefaults.indexerUrls[0]
    if (!indexerUrl) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        'CantonChain.fromProvider: Unable to resolve indexer URL',
      )
    }
    logger.debug(`Using indexer URL ${indexerUrl} for network ${activeNetwork.networkId}`)

    return new this(
      provider,
      ledgerApiClient,
      partyId,
      cantonConfig?.disableAutomaticContractCreation ?? false,
      edsClientProvider,
      tokenStandardClientProvider,
      ccipPartyId,
      chainDefaults.nativeToken,
      indexerUrl,
      networkInfo(chainDefaults.chainId) as NetworkInfo<typeof ChainFamily.Canton>,
      ctx,
    )
  }

  /**
   * Creates a CantonChain instance from a Canton Ledger JSON API URL.
   * Verifies the connection and detects the network.
   *
   * The URL itself is never dialed: `ctx.cantonConfig.provider` is **required** —
   * a `CantonRpcProvider` supplying connectivity and JWT-authenticated requests
   * must be constructed by the embedder and passed in (this method exists to
   * satisfy the {@link ChainStatic} interface; prefer {@link CantonChain.fromProvider}
   * directly when you already hold a provider, as the CLI does).
   *
   * @param url - ignored.
   * @param ctx - Context containing the required `cantonConfig.provider`.
   * @returns A new CantonChain instance.
   * @throws {@link CCIPError} (METHOD_UNSUPPORTED) when `ctx.cantonConfig.provider` is missing
   */
  static async fromUrl(url: string, ctx?: ChainContext): Promise<CantonChain> {
    // Check that ctx has the necessary cantonConfig
    if (!ctx?.cantonConfig?.provider) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        'CantonChain.fromUrl: ctx.cantonConfig.provider is required',
      )
    }

    return this.fromProvider(ctx.cantonConfig.provider, ctx)
  }

  /**
   * {@inheritDoc Chain.getBlockInfo}
   * @throws {@link CCIPNotImplementedError} Canton ledger uses offsets, not block numbers
   */
  getBlockInfo(block: number | 'finalized' | 'latest'): Promise<BlockInfo> {
    throw new CCIPNotImplementedError(
      `CantonChain.getBlockInfo: block ${block} — Canton uses ledger offsets, not block numbers`,
    )
  }

  /**
   * UpdateFormat for `/v2/updates/update-by-id` that returns the full
   * transaction (all events visible to the party, with create arguments but
   * without raw created-event blobs).
   */
  private transactionUpdateFormat(): UpdateFormat {
    return {
      includeTransactions: {
        eventFormat: {
          filtersByParty: {
            [this.activeParty]: {
              cumulative: [
                {
                  identifierFilter: {
                    WildcardFilter: {
                      value: {
                        includeCreatedEventBlob: false,
                      },
                    },
                  },
                },
              ],
            },
          },
          verbose: true,
        },
        transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
      },
    } as UpdateFormat
  }

  /**
   * Fetches a Canton transaction (update) by its update ID.
   *
   * The ledger is queried via `/v2/updates/transaction-by-id` scoped to
   * the provider's party so restricted participant nodes allow the lookup.
   *
   * Canton concepts are mapped to {@link ChainTransaction} fields as follows:
   * - `hash`        — the Canton `updateId`
   * - `blockNumber` — the ledger `offset`
   * - `timestamp`   — `effectiveAt` parsed to Unix seconds
   * - `from`        — first `actingParties` entry of the first exercised event
   * - `logs`        — one {@link ChainLog} per transaction event
   *
   * @param hash - The Canton update ID (transaction hash) to look up.
   * @returns A {@link ChainTransaction} with events mapped to logs.
   */
  async getTransaction(hash: string): Promise<ChainTransaction> {
    this.logger.debug(`CantonChain.getTransaction: fetching update by ID ${hash}`)
    const response = await this.ledgerApiClient.getUpdateById(hash, this.transactionUpdateFormat())
    if (!response.update) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `Canton update response did not include an update for hash ${hash}`,
      )
    }
    const update: Update = response.update
    if (!('Transaction' in update)) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `Canton update for hash ${hash} is not a Transaction update`,
      )
    }
    const tx: JsTransaction = update.Transaction.value

    const timestamp = tx.effectiveAt
      ? Math.floor(new Date(tx.effectiveAt).getTime() / 1000)
      : Math.floor(Date.now() / 1000)

    // Extract the submitter from the first exercised event's actingParties.
    let from = ''
    for (const event of tx.events) {
      const ev = event as Record<string, unknown>
      const exercised = ev['ExercisedEvent'] as Record<string, unknown> | undefined
      if (
        exercised?.actingParties &&
        Array.isArray(exercised.actingParties) &&
        exercised.actingParties.length > 0
      ) {
        from = String(exercised.actingParties[0])
        break
      }
    }

    // Build one ChainLog per event.  Events can be
    // { CreatedEvent: ... }, { ExercisedEvent: ... }, or { ArchivedEvent: ... }.
    const logs: ChainLog[] = tx.events.map((event, index) => {
      const ev = event as Record<string, unknown>
      const inner = (ev['CreatedEvent'] ??
        ev['ExercisedEvent'] ??
        ev['ArchivedEvent'] ??
        ev) as Record<string, unknown>
      const templateId = typeof inner['templateId'] === 'string' ? inner['templateId'] : ''
      return {
        address: templateId,
        transactionHash: hash,
        index,
        blockNumber: tx.offset,
        blockTimestamp: timestamp,
        topics: templateId ? [templateId] : [],
        data: inner,
      }
    })

    return {
      hash,
      blockNumber: tx.offset,
      timestamp,
      from,
      logs,
    }
  }

  /**
   * {@inheritDoc Chain.getLogs}
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  getLogs(_opts: LeanNumbers<LogFilter>): AsyncIterableIterator<ChainLog> {
    throw new CCIPNotImplementedError('CantonChain.getLogs')
  }

  /**
   * {@inheritDoc Chain.typeAndVersion}
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  typeAndVersion(
    _address: string,
  ): Promise<[type: string, version: string, typeAndVersion: string, suffix?: string]> {
    throw new CCIPNotImplementedError('CantonChain.typeAndVersion')
  }

  /** {@inheritDoc Chain.getOnRampConfig} */
  async getOnRampConfig(
    _onRamp: string,
    _destChainSelector: bigint,
  ): ReturnType<Chain['getOnRampConfig']> {
    throw new CCIPNotImplementedError('CantonChain.getOnRampConfig')
  }

  /** {@inheritDoc Chain.getOffRampConfig} */
  async getOffRampConfig(
    _offRamp: string,
    _sourceChainSelector: bigint,
  ): ReturnType<Chain['getOffRampConfig']> {
    throw new CCIPNotImplementedError('CantonChain.getOffRampConfig')
  }

  /**
   * Returns Canton's default fee token.
   *
   * Canton's default fee token is registry-level (not router-level): the
   * Amulet instrument exposed by the token-metadata registry.
   */
  async getNativeTokenForRouter(_router: string): Promise<string> {
    return this.getDefaultFeeToken()
  }

  /**
   * {@inheritDoc Chain.getOffRampsForRouter}
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  getOffRampsForRouter(_router: string, _sourceChainSelector: bigint): Promise<string[]> {
    throw new CCIPNotImplementedError('CantonChain.getOffRampsForRouter')
  }

  /**
   * {@inheritDoc Chain.getOnRampForRouter}
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  getOnRampForRouter(_router: string, _destChainSelector: bigint): Promise<string> {
    throw new CCIPNotImplementedError('CantonChain.getOnRampForRouter')
  }

  /**
   * Returns token symbol and decimals for the given Canton fee token.
   *
   * Looks up the instrument in the Canton token-metadata registry. `token` is
   * the full Canton fee-token string (`"id@admin"`); the registry is keyed by
   * the local `id` portion.
   */
  async getTokenInfo(token: string): Promise<{ symbol: string; decimals: number }> {
    // Special case: for native we can't fetch from scan proxy, we therefore have the native token info hardcoded
    if (token === this.nativeToken.instrumentId) {
      return {
        symbol: this.nativeToken.symbol,
        decimals: this.nativeToken.decimals,
      }
    }

    const instrumentId = CantonInstrumentId.fromString(token)
    const registryInfoResult = await this.tokenStandardClientProvider
      .tokenMetadataV1ClientFor(instrumentId)
      .GET('/registry/metadata/v1/instruments/{instrumentId}', {
        params: {
          path: {
            instrumentId: instrumentId.id,
          },
        },
      })
    if (registryInfoResult.error) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `Failed to get token info for instrumentId ${instrumentId.id}: ${registryInfoResult.error.error}`,
      )
    }

    return {
      symbol: registryInfoResult.data.symbol,
      decimals: registryInfoResult.data.decimals,
    }
  }

  /**
   * {@inheritDoc Chain.getBalance}
   */
  async getBalance(opts: GetBalanceOpts): Promise<bigint> {
    let token: CantonInstrumentId
    if (opts.token) {
      token = CantonInstrumentId.fromString(opts.token)
    } else {
      token = CantonInstrumentId.fromString(this.nativeToken.instrumentId)
    }

    return (
      (await this.listTokenHoldings(token))
        // Filter by holder if specified (empty string = all holders)
        .filter((holding) => opts.holder === '' || holding.view.owner === opts.holder)
        // Filter out locked holdings
        .filter((holding) => holding.view.lock === null)
        .map((holding) => parseCantonDecimalAmountUnits(holding.view.amount))
        .reduce((acc, holdingAmount) => acc + holdingAmount, 0n)
    )
  }

  /**
   * {@inheritDoc Chain.getTokenAdminRegistryFor}
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  getTokenAdminRegistryFor(_address: string): Promise<string> {
    throw new CCIPNotImplementedError('CantonChain.getTokenAdminRegistryFor')
  }

  /**
   * Enumerate active contracts of one or more templates matching a predicate, in
   * one ACS query. Deduplicates by contract ID; each result carries
   * `createdEventBlob`/`synchronizerId` for disclosure.
   *
   * @param templateId - Full template ID (`#<pkg>:<Module>:<Entity>`), or several.
   * @param parties - Parties whose ACS visibility to query.
   * @param match - Predicate over the decoded `createArgument`.
   * @returns All matching active contracts (may be empty).
   */
  async findActiveContractsByTemplate(
    templateId: string | readonly string[],
    parties: string[],
    match: (createArgument: unknown) => boolean = () => true,
  ): Promise<CantonActiveContract[]> {
    const queryParties = parties.filter((p) => typeof p === 'string' && p.length > 0)
    if (queryParties.length === 0) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        'CantonChain.findActiveContractsByTemplate: at least one query party is required',
      )
    }
    const templateIds = typeof templateId === 'string' ? [templateId] : templateId
    if (templateIds.length === 0) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        'CantonChain.findActiveContractsByTemplate: at least one template ID is required',
      )
    }
    // Contracts are read from the ACS under the chain's active party (the
    // provider's visibility), matching findActiveContractByInstanceAddress.
    const contracts = await listActiveContractsByTemplateId(
      this.logger,
      this.ledgerApiClient,
      this.activeParty,
      templateIds.map((id) => CantonIdentifier.fromString(id)),
    )
    const seen = new Set<string>()
    const out: CantonActiveContract[] = []
    for (const contract of contracts) {
      const created = contract.createdEvent
      if (seen.has(created.contractId)) continue
      seen.add(created.contractId)
      const active: CantonActiveContract = {
        contractId: created.contractId,
        templateId: typeof created.templateId === 'string' ? created.templateId : templateIds[0]!,
        createdEventBlob: created.createdEventBlob ?? '',
        synchronizerId: contract.synchronizerId,
        signatories: created.signatories,
        createArgument: created.createArgument,
        createdAtOffset: created.offset,
      }
      if (match(active.createArgument)) {
        out.push(active)
      }
    }
    return out
  }

  /**
   * Returns the CCIP fee for sending a message, in the fee token's smallest
   * units (10 decimals).
   *
   * Exercises the `CCIPSender.GetFee` choice — which aggregates the CCV,
   * token-pool, network and executor fee quotes for `message` — through a
   * **prepare-only** interactive submission: the participant interprets the
   * command and returns the computed choice result without anything being
   * signed, sequenced or committed (no wallet signature prompt, no traffic
   * cost, no ledger effect).
   */
  async getFee(opts: Parameters<Chain['getFee']>[0]): Promise<bigint> {
    const sender = this.activeParty
    const { sendArgs, disclosedContracts, senderContractId } = await this.buildSendChoiceArgs({
      ...opts,
      sender,
    })

    // GetFee takes the same arguments as Send minus feeTokenInput
    const { feeTokenInput: _feeTokenInput, ...getFeeArgs } = sendArgs

    const exerciseCommand = {
      ExerciseCommand: {
        templateId: ICCIPSenderIdentifier.toString(),
        contractId: senderContractId,
        choice: 'ICCIPSender_GetFee',
        choiceArgument: getFeeArgs,
      },
    }

    this.logger.debug('GetFeeArgs:', getFeeArgs)
    this.logger.debug('DisclosedContracts:', disclosedContracts)

    const prepareResponse = await this.ledgerApiClient.prepareSubmission({
      commandId: `ccip-getfee-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      commands: [exerciseCommand],
      actAs: [sender],
      readAs: [],
      disclosedContracts,
      // must be provided, even if empty
      synchronizerId: '',
      hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V3',
      // must be provided, even if empty
      packageIdSelectionPreference: [],
    })

    const result = findExerciseResult(
      prepareResponse.preparedTransaction,
      'ICCIPSender_GetFee',
      senderContractId,
    )
    if (result == undefined) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        'CantonChain.getFee: prepared transaction did not include a GetFee exercise result',
      )
    }
    this.logger.debug('CantonChain.getFee: exercise result:', result)

    // SenderGetFeeResult: { feeResult: { feeTokenAmount }, poolQuote?, context }.
    // Record labels are optional in the prepared-transaction wire format; when
    // omitted, fields are positional — feeResult first, and within it
    // feeTokenAmount first, context second (same as the chainlink-canton bindings).
    const resultFields = (result as { fields?: Array<{ label?: string; value: unknown }> }).fields
    const quote = decodeDamlRecord(result)
    const feeResultRaw = quote.feeResult ?? resultFields?.[0]?.value
    const feeResult = decodeDamlRecord(feeResultRaw)
    const firstFeeResultField = (
      feeResultRaw as { fields?: Array<{ label?: string; value: unknown }> } | undefined
    )?.fields?.[0]?.value
    const rawFee =
      typeof feeResult.feeTokenAmount === 'string'
        ? feeResult.feeTokenAmount
        : typeof firstFeeResultField === 'string'
          ? firstFeeResultField
          : undefined
    const normalizedFee = rawFee?.replace(/\.$/, '')
    if (rawFee === undefined || !/^\d+(\.\d+)?$/.test(normalizedFee!)) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.getFee: unexpected GetFee exercise result: ${JSON.stringify(result)}`,
      )
    }
    // The fee returned by the interface is Numeric 0, i.e. without any decimals.
    // Convert to Decimal (10 decimals), i.e. divide by 10^10, for consistency with other Canton APIs and the Chain interface.
    const fee = parseCantonDecimalAmountUnits(normalizedFee!) / 10n ** BigInt(CantonChain.decimals)
    this.logger.debug(`CantonChain.getFee: feeTokenAmount=${rawFee} (${fee} smallest units)`)
    return fee
  }

  /**
   * Build the `ICCIPSender.Send` choice arguments plus the EDS-disclosed
   * contracts needed to authorize them — everything both a real `Send`
   * submission and a `GetFee` quote require.
   *
   * The choice is exercised through the `ICCIPSender` interface, so any
   * conforming sender contract works — including the Chainlink-operated
   * GlobalTokenSenderReceiver (selected via `cantonArgs.senderContract`).
   *
   * @param opts - Send options; `sender` must match the chain's active party.
   * @returns The choice arguments, the disclosed contracts backing them, and
   *   the resolved sender contract ID.
   */
  private async buildSendChoiceArgs(
    opts: Parameters<Chain['generateUnsignedSendMessage']>[0],
  ): Promise<{
    sendArgs: ICCIPSender_Send
    disclosedContracts: DisclosedContract[]
    senderContractId: string
  }> {
    const { sender, destChainSelector, message } = opts

    // --- validate inputs ---
    if (!sender) {
      throw new CCIPError(
        CCIPErrorCode.WALLET_INVALID,
        'CantonChain.buildSendChoiceArgs: sender (party ID) is required',
      )
    }
    const senderPartyId = parsePartyId(sender)
    if (senderPartyId !== this.activeParty) {
      throw new CCIPError(
        CCIPErrorCode.WALLET_INVALID,
        `CantonChain.buildSendChoiceArgs: sender (${senderPartyId}) cannot differ from active party (${this.activeParty})`,
      )
    }

    const cantonArgs = message.extraArgs as CantonExtraArgsV1 | undefined

    // --- parse fields ---
    const feeTokenInstrumentId = message.feeToken
      ? CantonInstrumentId.fromString(message.feeToken)
      : CantonInstrumentId.fromString(this.getDefaultFeeToken())
    const receiverHex = stripHexPrefix(
      typeof message.receiver === 'string' ? message.receiver : hexlify(message.receiver),
    )
    const payloadHex = message.data
      ? stripHexPrefix(typeof message.data === 'string' ? message.data : hexlify(message.data))
      : ''
    const hasPayload = Boolean(message.data && dataLength(message.data))
    const tokenAmounts = message.tokenAmounts ?? []
    if (tokenAmounts.length > 1) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        `CantonChain.buildSendChoiceArgs: only one token transfer is supported, got ${tokenAmounts.length}`,
      )
    }
    const tokenOnly = tokenAmounts.length === 1 && !hasPayload
    const gasLimit = resolveCantonSendGasLimit(cantonArgs?.gasLimit, tokenOnly, {
      defaultSendGasLimit: this.defaultSendGasLimit,
    })
    const executorType = (() => {
      switch (
        cantonArgs?.executorMode // TODO: Add 'withAddress' support
      ) {
        case 'none':
          return 'noExecutor'
        case 'default':
        default:
          return ''
      }
    })()
    const senderRequiredCCVs = cantonArgs?.ccvRawAddresses
      ? cantonArgs.ccvRawAddresses.map((ccv) => RawInstanceAddress.fromString(ccv))
      : this.ccvs
    if (cantonArgs?.ccvRawAddresses === undefined && this.ccvs.length) {
      this.logger.debug(
        'CantonChain.buildSendChoiceArgs: using ccvs from canton config for senderRequiredCCVs',
        this.ccvs,
      )
    }

    // Assemble token inputs (see getTokenInputCids for the selection strategy)
    const tokenTransfer =
      tokenAmounts.length === 1
        ? {
            instrumentId: CantonInstrumentId.fromString(tokenAmounts[0]!.token),
            amount: tokenAmounts[0]!.amount,
          }
        : undefined
    const { feeTokenHoldingCids, tokenTransferHoldingCids } = await this.getTokenInputCids({
      feeTokenInstrumentId,
      tokenTransfer,
      explicitFeeTokenHoldingCids: cantonArgs?.feeTokenHoldingCids,
      explicitTokenTransferHoldingCids: cantonArgs?.tokenTransferHoldingCids,
    })

    // Resolve PerPartyRouter and the sender contract (an ICCIPSender
    // implementation) - use Cids/selectors from extraArgs if specified
    const perPartyRouterCid =
      cantonArgs?.perPartyRouterCid ?? (await this.getOrCreatePerPartyRouter())
    const senderContract = await this.resolveSenderContract(
      cantonArgs?.senderContract
        ? parseContractSelector(cantonArgs.senderContract)
        : cantonArgs?.ccipSenderCid
          ? { type: 'contractId', value: cantonArgs.ccipSenderCid }
          : undefined,
      { pureTokenTransfer: tokenOnly, gasLimit },
    )

    // Build the OApi message for EDS lookups
    let oapiMessage: Message = {
      destinationChainSelector: destChainSelector.toString(),
      sender: senderPartyId,
      receiver: receiverHex,
      payload: payloadHex,
      tokenTransfer: undefined,
      feeToken: feeTokenInstrumentId,
      executor: {
        type: executorType,
      },
      gasLimit: Number(gasLimit),
    }

    // Build choice arguments for ICCIPSender.Send (via the ICCIPSender interface)
    const sendArgs: ICCIPSender_Send = {
      caller: senderPartyId,
      destinationChainSelector: destChainSelector.toString(),
      message: {
        receiver: receiverHex,
        payload: payloadHex,
        tokenTransfer: null,
        feeToken: {
          admin: feeTokenInstrumentId.admin,
          id: feeTokenInstrumentId.id,
        },
        extraArgs: {
          tag: 'V3',
          value: {
            gasLimit: encodeDamlInt64(gasLimit),
            ccvs: [],
            executor:
              executorType === 'noExecutor'
                ? {
                    tag: 'Executor_NoExecutor',
                    value: {},
                  }
                : {
                    tag: 'Executor_UseDefault',
                    value: { executorArgs: '' } as ExecutorExtraArg.Executor_UseDefault,
                  },
            tokenArgs: '',
            tokenReceiver: '',
          } as GenericExtraArgsV3,
        },
      },
      routerCid: perPartyRouterCid as damlTypes.ContractId<PerPartyRouter>,
      feeTokenInput: {
        senderInputCids: feeTokenHoldingCids.map((cid) => cid as damlTypes.ContractId<Holding>),
        feeTokenConfigCid: '' as damlTypes.ContractId<ITokenConfig>,
        feeTokenTransferFactory: '' as damlTypes.ContractId<TransferFactory>,
        feeTokenExtraArgs: {
          context: {
            values: {},
          },
          meta: {
            values: {},
          },
        },
      },
      ccvSendInputs: [],
      tokenTransferInput: null,
      executorInput: null,
      context: {
        values: {},
      },
    }

    // Collect all disclosed contracts
    let disclosedContracts: DisclosedContract[] = []

    // The GlobalTokenSenderReceiver's static disclosure blob (fetched from the
    // EDS when resolved via the `global` selector) must be disclosed so the
    // command can exercise its interface choices.
    if (senderContract.disclosedContracts?.length) {
      disclosedContracts.push(...senderContract.disclosedContracts)
    }

    // If the message contains a token transfer, get the token transfer inputs
    let tokenPoolRequiredCCVs: RawInstanceAddress[] = []
    if (tokenAmounts.length === 1) {
      const tokenAmount = tokenAmounts[0]!
      if (tokenAmount.amount <= 0n) {
        throw new CCIPError(
          CCIPErrorCode.METHOD_UNSUPPORTED,
          'CantonChain.buildSendChoiceArgs: token transfer amount must be greater than zero',
        )
      }

      const tokenInstrument = CantonInstrumentId.fromString(tokenAmount.token)
      const tokenAmountDecimal = formatCantonDecimalAmountUnits(tokenAmount.amount)

      oapiMessage.tokenTransfer = {
        token: { admin: tokenInstrument.admin, id: tokenInstrument.id },
        amount: tokenAmountDecimal,
        holdingContractIds: tokenTransferHoldingCids,
      }

      // Query CCIP EDS to use the TAR to resolve instrumentId -> token pool address
      const tokenAdminRegistryGetTokenResponse = await this.edsClientProvider
        .ccipClientFor(this.ccipParty)
        .GET('/ccip/v1/global/TokenAdminRegistry/token/{instrumentId}', {
          params: {
            path: {
              instrumentId: tokenInstrument.toHash(),
            },
          },
        })
      if (tokenAdminRegistryGetTokenResponse.error) {
        throw new CCIPError(
          CCIPErrorCode.CANTON_API_ERROR,
          `CantonChain.buildSendChoiceArgs: failed to fetch token admin registry token for ${tokenInstrument.toString()}: ${tokenAdminRegistryGetTokenResponse.error.error}`,
        )
      }
      const tokenPoolAddress = RawInstanceAddress.fromString(
        tokenAdminRegistryGetTokenResponse.data.rawInstanceAddress,
      )
      if (cantonArgs?.tokenPoolAddress) {
        // TODO: is this needed?
        const parsedTokenPoolAddress = parseInstanceAddress(cantonArgs.tokenPoolAddress)
        if (!parsedTokenPoolAddress.instanceAddress().equals(tokenPoolAddress.instanceAddress())) {
          throw new CCIPError(
            CCIPErrorCode.METHOD_UNSUPPORTED,
            `CantonChain.buildSendChoiceArgs: tokenPoolAddress ${cantonArgs.tokenPoolAddress} does not match registry token pool ${tokenPoolAddress.toString()}`,
          )
        }
      }

      // Token pool disclosures
      this.logger.debug(
        `CantonChain.generateUnsignedSendMessage: token pool send request for ${tokenPoolAddress.toInstanceAddress().toString()}`,
        oapiMessage,
      )
      const tokenPoolSendDisclosuresResponse = await this.edsClientProvider
        .tokenPoolClientFor(tokenPoolAddress.owner)
        .POST('/ccip/v1/external/tokenPool/{address}/send', {
          params: {
            path: {
              address: tokenPoolAddress.toInstanceAddress().toString(),
            },
          },
          body: {
            message: oapiMessage,
          },
        })
      if (tokenPoolSendDisclosuresResponse.error) {
        throw new CCIPError(
          CCIPErrorCode.CANTON_API_ERROR,
          `CantonChain.buildSendChoiceArgs: failed to fetch token pool send disclosures for ${tokenPoolAddress.toString()}: ${tokenPoolSendDisclosuresResponse.error.error}`,
        )
      }

      // Add to output
      tokenPoolRequiredCCVs.push(
        ...tokenPoolSendDisclosuresResponse.data.requiredCCVs.map(
          (ccv: string): RawInstanceAddress => RawInstanceAddress.fromString(ccv),
        ),
      )
      disclosedContracts.push(...tokenPoolSendDisclosuresResponse.data.disclosedContracts)
      sendArgs.message.tokenTransfer = {
        token: { admin: tokenInstrument.admin, id: tokenInstrument.id },
        amount: tokenAmountDecimal,
      }
      sendArgs.tokenTransferInput = {
        tokenPoolCid: tokenPoolSendDisclosuresResponse.data
          .contractId as damlTypes.ContractId<ITokenPool>,
        senderInputCids: tokenTransferHoldingCids.map(
          (cid) => cid as damlTypes.ContractId<Holding>,
        ),
        context: tokenPoolSendDisclosuresResponse.data.contextData as ChoiceContext,
      }
    }

    // CCIP Disclosures
    const ccipSendDisclosuresResponse = await this.edsClientProvider
      .ccipClientFor(this.ccipParty)
      .POST('/ccip/v1/global/message/send', {
        params: {},
        body: {
          message: oapiMessage,
          senderRequiredCCVs: senderRequiredCCVs.map((ccv) => ccv.toString()),
          tokenPoolRequiredCCVs: tokenPoolRequiredCCVs.map((ccv) => ccv.toString()),
        },
      })
    if (ccipSendDisclosuresResponse.error) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.buildSendChoiceArgs: failed to fetch CCIP send disclosures: ${ccipSendDisclosuresResponse.error.error}`,
      )
    }

    // EDS v1.1.0 added support for returning a fee token's transfer factory + choice context.
    // We only have access to a Canton provider here, which when using CIP-103 doesn't allow for
    // fetching the Scan Proxy API. When using native/CC as a fee token, we'd have to use that API
    // to fetch the transfer factory.
    // To mitigate this, we're entirely relying on EDS to return these fields. EDS should be
    // configured to return both context + transfer factory CID for all allowed fee tokens.
    if (!ccipSendDisclosuresResponse.data.feeTokenTransferFactoryCid) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        'CantonChain.buildSendChoiceArgs: EDS did not return a feeTokenTransferFactoryCid; ' +
          'ensure you are using a valid and supported fee token',
      )
    }

    // Add to output
    disclosedContracts.push(...ccipSendDisclosuresResponse.data.disclosedContracts)
    sendArgs.context = ccipSendDisclosuresResponse.data.contextData as ChoiceContext
    sendArgs.feeTokenInput.feeTokenConfigCid = ccipSendDisclosuresResponse.data
      .feeTokenConfigCid as damlTypes.ContractId<ITokenConfig>
    sendArgs.feeTokenInput.feeTokenTransferFactory = ccipSendDisclosuresResponse.data
      .feeTokenTransferFactoryCid as damlTypes.ContractId<TransferFactory>
    sendArgs.feeTokenInput.feeTokenExtraArgs = {
      context: ccipSendDisclosuresResponse.data.feeTokenTransferFactoryContext as ChoiceContext,
      meta: { values: {} },
    }

    // CCV Disclosures
    const ccvSendResults = await Promise.all(
      ccipSendDisclosuresResponse.data.ccvs.map(async (ccvAddress) => {
        const ccvInstanceAddress = parseInstanceAddress(ccvAddress)
        const ccvSendDisclosuresResponse = await this.edsClientProvider
          .ccvClientFor(ccvInstanceAddress)
          .POST('/ccip/v1/external/ccv/{address}/send', {
            params: {
              path: {
                address: ccvInstanceAddress.toString(),
              },
            },
            body: {
              message: oapiMessage,
            },
          })
        if (ccvSendDisclosuresResponse.error) {
          throw new CCIPError(
            CCIPErrorCode.CANTON_API_ERROR,
            `CantonChain.buildSendChoiceArgs: failed to fetch CCV disclosure for ${ccvInstanceAddress.toString()}: ${ccvSendDisclosuresResponse.error.error}`,
          )
        }
        return ccvSendDisclosuresResponse
      }),
    )
    ccvSendResults.forEach((result) => {
      const ccvAddress = RawInstanceAddress.fromString(result.data.rawInstanceAddress)
      disclosedContracts.push(...result.data.disclosedContracts)
      sendArgs.ccvSendInputs.push({
        ccvAddress: ccvAddress.binding(),
        ccvCid: result.data.contractId as damlTypes.ContractId<ICrossChainVerifier>,
        context: result.data.contextData as ChoiceContext,
      })
    })

    // Executor Disclosures
    if (ccipSendDisclosuresResponse.data.executor) {
      const executorAddress = RawInstanceAddress.fromString(
        ccipSendDisclosuresResponse.data.executor,
      )
      const executorDisclosuresResponse = await this.edsClientProvider
        .executorClientFor(executorAddress.owner)
        .POST('/ccip/v1/external/executor/{address}/send', {
          params: {
            path: {
              address: executorAddress.toString(),
            },
          },
          body: {
            message: oapiMessage,
            ccvs: ccipSendDisclosuresResponse.data.ccvs,
          },
        })
      if (executorDisclosuresResponse.error) {
        throw new CCIPError(
          CCIPErrorCode.CANTON_API_ERROR,
          `CantonChain.buildSendChoiceArgs: failed to fetch executor disclosure for ${executorAddress.toString()}: ${executorDisclosuresResponse.error.error}`,
        )
      }
      disclosedContracts.push(...executorDisclosuresResponse.data.disclosedContracts)
      sendArgs.executorInput = {
        executorCid: executorDisclosuresResponse.data.contractId as damlTypes.ContractId<IExecutor>,
        context: executorDisclosuresResponse.data.contextData as ChoiceContext,
      }
    }

    this.logger.debug('SendArgs:', sendArgs)
    this.logger.debug('DisclosedContracts:', disclosedContracts)

    return { sendArgs, disclosedContracts, senderContractId: senderContract.contractId }
  }

  /** {@inheritDoc Chain.generateUnsignedSendMessage} */
  override async generateUnsignedSendMessage(
    opts: Parameters<Chain['generateUnsignedSendMessage']>[0],
  ): Promise<UnsignedCantonTx> {
    const { sender, message } = opts
    const { sendArgs, disclosedContracts, senderContractId } = await this.buildSendChoiceArgs(opts)

    const cantonArgs = message.extraArgs as CantonExtraArgsV1 | undefined

    // Exercise the ICCIPSender interface choice on the resolved sender contract
    // (CCIPSender, GlobalTokenSenderReceiver, or any other ICCIPSender implementation)
    const exerciseCommand = {
      ExerciseCommand: {
        templateId: ICCIPSenderIdentifier.toString(),
        contractId: senderContractId,
        choice: 'ICCIPSender_Send',
        choiceArgument: sendArgs,
      },
    }

    const jsCommands: JsCommands = {
      commands: [exerciseCommand],
      commandId:
        cantonArgs?.commandId ??
        `ccip-send-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      actAs: [sender],
      disclosedContracts: disclosedContracts,
    }

    this.logger.debug(
      `CantonChain.generateUnsignedSendMessage: built command with ${disclosedContracts.length} disclosed contracts`,
    )

    return {
      family: ChainFamily.Canton,
      commands: jsCommands,
    }
  }

  /**
   * {@inheritDoc Chain.sendMessage}
   */
  async sendMessage(opts: Parameters<Chain['sendMessage']>[0]): Promise<CCIPRequest> {
    // The provider takes care of signing/submission — the wallet opt is unused
    // on Canton; the acting party is the chain's active party.
    const senderPartyId = this.activeParty

    this.logger.debug(`CantonChain.sendMessage: generating send message...`)
    const unsigned = await this.generateUnsignedSendMessage({
      ...opts,
      sender: senderPartyId,
    })

    this.logger.debug(`CantonChain.sendMessage: submitting command`)

    // Submit and wait for the full transaction (so we get events back)
    const response = await this.submitCommands(unsigned.commands, 'Send Message', {
      commandIdSupplied: !!(opts.message.extraArgs as CantonExtraArgsV1 | undefined)?.commandId,
    })
    const updateId = response.transaction.updateId
    const timestamp = Math.floor(new Date(response.transaction.recordTime).getTime() / 1000)
    this.logger.debug(`CantonChain.sendMessage: submitted, updateId=${updateId}`)

    // Locate the CCIPMessageSent created event and decode it — the same
    // decoding used by CantonChain.decodeMessage
    const messageSentCreatedEvent = getCreatedEventFromTransaction(
      response.transaction,
      CCIPMessageSentIdentifier,
    )
    if (!messageSentCreatedEvent) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.sendMessage: transaction ${updateId} did not include a CCIPMessageSent created event`,
      )
    }
    const messageV1 = CantonChain.decodeMessage({
      transactionHash: updateId,
      data: messageSentCreatedEvent,
    })
    if (!messageV1) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.sendMessage: failed to decode the CCIPMessageSent created event of transaction ${updateId}`,
      )
    }

    // Build the Lane
    const lane: Lane = {
      sourceChainSelector: this.network.chainSelector,
      destChainSelector: opts.destChainSelector,
      onRamp: '',
      version: CCIPVersion.V2_0,
    }

    const log: ChainLog = {
      topics: [],
      index: 0,
      address: '',
      blockNumber: response.transaction.offset,
      blockTimestamp: timestamp,
      transactionHash: updateId,
      data: messageSentCreatedEvent,
    }

    const tx: Omit<ChainTransaction, 'logs'> = {
      hash: updateId,
      blockNumber: response.transaction.offset,
      timestamp: timestamp,
      from: senderPartyId,
    }

    return {
      lane,
      log,
      message: {
        ...messageV1,
        /**
         * Special case: populate tokenAmount.sourceTokenAddress directly from input
         * The emitted event only contains the hashed address, which will fail when calling {@link getTokenInfo} with it.
         */
        tokenAmounts: messageV1.tokenAmounts.map((tokenAmount) => {
          return {
            ...tokenAmount,
            sourceTokenAddress: opts.message.tokenAmounts![0]!.token, // If the emitted message contains a token amount, so must the message input.
          }
        }),
      } as CCIPMessage,
      tx,
    }
  }

  /**
   * {@inheritDoc Chain.getOffchainTokenData}
   */
  override getOffchainTokenData(request: CCIPRequest): Promise<OffchainTokenData[]> {
    return Promise.resolve(request.message.tokenAmounts.map(() => undefined))
  }

  /**
   * Builds a Canton `JsCommands` payload that exercises the `Execute` choice on
   * the caller's `CCIPReceiver` contract.  The command includes:
   *
   * 1. **ACS disclosures** – same-party contracts (`PerPartyRouter`,
   *    `CCIPReceiver`) fetched via {@link AcsDisclosureProvider}.
   * 2. **EDS disclosures** – cross-party contracts (OffRamp, GlobalConfig,
   *    TokenAdminRegistry, RMNRemote, CCVs) fetched via
   *    {@link EdsDisclosureProvider}.
   * 3. **Choice argument** – assembled from the encoded CCIP message,
   *    verification data, and the opaque `contextData` returned by the EDS.
   *
   * @param opts - {@link ExecuteOpts} with `offRamp` + `input`, or `{ messageId }` when
   *   `apiClient` is configured (fetches execution inputs from the CCIP API).
   *   `input` must contain `encodedMessage` and `verifications` (CCIP v2.0).
   *   `payer` is the Daml party ID used for `actAs`.
   * @returns An {@link UnsignedCantonTx} wrapping the ready-to-submit
   *   `JsCommands`.
   */
  override async generateUnsignedExecute(
    opts: Parameters<Chain['generateUnsignedExecute']>[0],
  ): Promise<UnsignedCantonTx> {
    const { payer, ...executeOpts } = opts
    const cantonOpts = opts as typeof opts & {
      _cantonReceiver?: { contractId: string; disclosedContracts?: DisclosedContract[] }
    }
    const resolved = await this.resolveExecuteOpts(executeOpts)

    if (!payer) {
      throw new CCIPError(
        CCIPErrorCode.WALLET_INVALID,
        'CantonChain.generateUnsignedExecute: payer (party ID) is required',
      )
    }
    const receiverPartyId = parsePartyId(payer)

    const { input } = resolved

    // v2.0 input shape: { encodedMessage, verifications }
    if (!('encodedMessage' in input) || !('verifications' in input)) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        'CantonChain.generateUnsignedExecute: only CCIP v2.0 ExecutionInput ' +
          '(encodedMessage + verifications) is supported',
      )
    }

    const { encodedMessage, verifications } = input
    const verifierAddresses = verifications.map((v) => parseInstanceAddress(v.destAddress))

    const encodedMessageHex = stripHexPrefix(String(encodedMessage))

    // Resolve the receiver contract (an ICCIPReceiver implementation): the
    // caller-provided resolution via `_cantonReceiver` wins; otherwise resolve
    // from the `receiverContract` selector (or the finality/CCV fallback) here.
    const receiver =
      cantonOpts._cantonReceiver ??
      (await this.resolveReceiverContract(
        opts.receiverContract ? parseContractSelector(opts.receiverContract) : undefined,
        decodeFinalityFromEncodedMessage(encodedMessageHex),
        verifierAddresses,
        { pureTokenTransfer: isEncodedMessagePureTokenTransfer(encodedMessageHex) },
      ))

    this.logger.debug(
      'CantonChain.generateUnsignedExecute: fetching ACS disclosures for the receiver contract and PerPartyRouter...',
    )
    const perPartyRouterCid = await this.getOrCreatePerPartyRouter()

    // Build choice arguments for ICCIPReceiver.Execute (via the ICCIPReceiver interface)
    const executeArgs: ICCIPReceiver_Execute = {
      caller: receiverPartyId,
      routerCid: perPartyRouterCid as damlTypes.ContractId<PerPartyRouter>,
      encodedMessage: encodedMessageHex,
      context: {} as ChoiceContext,
      ccvInputs: [],
      tokenTransfer: null,
    }

    // Fetch CCIP disclosures
    this.logger.debug('CantonChain.generateUnsignedExecute: fetching global EDS execute data...')
    const ccipExecuteDisclosuresResult = await this.edsClientProvider
      .ccipClientFor(this.ccipParty)
      .POST('/ccip/v1/global/message/execute', {
        body: {
          encodedMessage: encodedMessageHex,
          receiver: receiverPartyId.toString(),
        },
      })
    if (ccipExecuteDisclosuresResult.error) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.generateUnsignedExecute: failed to fetch global EDS execute disclosures: ${ccipExecuteDisclosuresResult.error.error}`,
      )
    }

    // Collect all disclosed contracts
    let disclosedContracts: DisclosedContract[] = []

    // The GlobalTokenSenderReceiver's static disclosure blob (fetched from the
    // EDS when resolved via the `global` selector) must be disclosed so the
    // command can exercise its interface choices.
    if (receiver.disclosedContracts?.length) {
      disclosedContracts.push(...receiver.disclosedContracts)
    }

    disclosedContracts.push(...ccipExecuteDisclosuresResult.data.disclosedContracts)
    executeArgs.context = ccipExecuteDisclosuresResult.data.contextData as ChoiceContext

    // Fetch CCV Disclosures
    const ccvExecuteResults = await Promise.all(
      verifierAddresses.map(async (verifierAddress) => {
        this.logger.debug('CantonChain.generateUnsignedExecute: CCV execute EDS address', {
          verifierAddress,
        })
        const ccvDisclosureResult = await this.edsClientProvider
          .ccvClientFor(verifierAddress)
          .POST('/ccip/v1/external/ccv/{address}/execute', {
            params: {
              path: {
                address: verifierAddress.toString(),
              },
            },
            body: {
              encodedMessage: encodedMessageHex,
              receiver: receiverPartyId.toString(),
            },
          })
        if (ccvDisclosureResult.error) {
          throw new CCIPError(
            CCIPErrorCode.CANTON_API_ERROR,
            `CantonChain.generateUnsignedExecute: failed to fetch CCV execute disclosures for verifier ${verifierAddress.toString()}: ${ccvDisclosureResult.error.error}`,
          )
        }
        return ccvDisclosureResult
      }),
    )
    ccvExecuteResults.forEach((result, index) => {
      const verification = verifications[index]!
      disclosedContracts.push(...result.data.disclosedContracts)
      executeArgs.ccvInputs.push({
        ccvCid: result.data.contractId as damlTypes.ContractId<ICrossChainVerifier>,
        verifierResults: stripHexPrefix(String(verification.ccvData)),
        context: result.data.contextData as ChoiceContext,
      })
    })

    // Fetch Token Transfer Disclosures (if token transfer)
    if (ccipExecuteDisclosuresResult.data.tokenPool) {
      const tokenPoolAddress = RawInstanceAddress.fromString(
        ccipExecuteDisclosuresResult.data.tokenPool,
      )
      this.logger.debug(
        `CantonChain.generateUnsignedExecute: token pool present; fetching token pool disclosures for ${tokenPoolAddress.toString()}...`,
      )
      const tokenPoolExecuteDisclosureResult = await this.edsClientProvider
        .tokenPoolClientFor(tokenPoolAddress)
        .POST('/ccip/v1/external/tokenPool/{address}/execute', {
          params: {
            path: {
              address: tokenPoolAddress.toString(),
            },
          },
          body: {
            encodedMessage: encodedMessageHex,
            receiver: receiverPartyId.toString(),
          },
        })
      if (tokenPoolExecuteDisclosureResult.error) {
        throw new CCIPError(
          CCIPErrorCode.CANTON_API_ERROR,
          `CantonChain.generateUnsignedExecute: failed to fetch token pool execute disclosures for ${tokenPoolAddress.toString()}: ${tokenPoolExecuteDisclosureResult.error.error}`,
        )
      }
      assertRequiredCcvsCovered(
        tokenPoolExecuteDisclosureResult.data.requiredCCVs.map((ccvAddress) =>
          parseInstanceAddress(ccvAddress),
        ),
        verifierAddresses,
      ) // TODO is this needed?
      disclosedContracts.push(...tokenPoolExecuteDisclosureResult.data.disclosedContracts)
      executeArgs.tokenTransfer = {
        tokenPoolCid: tokenPoolExecuteDisclosureResult.data
          .contractId as damlTypes.ContractId<ITokenPool>,
        tokenReceiverParty: receiverPartyId.toString(),
        context: tokenPoolExecuteDisclosureResult.data.contextData as ChoiceContext,
      }
    }

    // Step 7 — Build the ExerciseCommand (via the ICCIPReceiver interface, so any
    // conforming receiver contract works — including the GlobalTokenSenderReceiver)
    const exerciseCommand = {
      ExerciseCommand: {
        templateId: ICCIPReceiverIdentifier.toString(),
        contractId: receiver.contractId,
        choice: 'ICCIPReceiver_Execute',
        choiceArgument: executeArgs,
      },
    }

    // Step 8 — Assemble JsCommands
    const jsCommands: JsCommands = {
      commands: [exerciseCommand],
      commandId: `ccip-execute-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      actAs: [receiverPartyId],
      disclosedContracts: dedupeDisclosedContracts(disclosedContracts),
    }

    return {
      family: ChainFamily.Canton,
      commands: jsCommands,
    }
  }

  /**
   * Helper method to get the CCVs for a given message.
   * Returns the Canton RawInstanceAddresses for all verifiers that have verified this message.
   * The message must be verified already and available on the indexer.
   * */
  async getCCVsForMessage(messageId: string): Promise<RawInstanceAddress[]> {
    // Repeats the same logic we've used in execute() to fetch the verifications from the indexer
    const collected = await this.getVerifications({
      offRamp: '',
      request: {
        lane: { version: CCIPVersion.V2_0 },
        message: { messageId },
      } as Parameters<Chain['getVerifications']>[0]['request'],
    })
    if (!('verifications' in collected) || collected.verifications.length === 0) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        'CantonChain.execute: no verifications found on the indexer; at least one verification is required',
      )
    }

    return collected.verifications.map((v) => {
      const destAddress = String(v.destAddress).trim()
      try {
        return destAddress.includes('@')
          ? RawInstanceAddress.fromString(destAddress)
          : RawInstanceAddress.fromHex(destAddress)
      } catch (error) {
        throw new CCIPError(
          CCIPErrorCode.ADDRESS_INVALID,
          `CantonChain.execute: CCV destination address ${v.destAddress} is not a raw instance address`,
          {
            cause: error instanceof Error ? error : undefined,
            context: { address: v.destAddress },
          },
        )
      }
    })
  }

  /**
   * Executes a CCIP message on Canton by:
   * 1. Building the unsigned command via {@link generateUnsignedExecute}.
   * 2. Submitting the command to the Canton Ledger API.
   * 3. Parsing the resulting transaction into a {@link CCIPExecution}.
   *
   * The wallet opt is unused on Canton (the provider takes care of
   * signing/submission); @throws {@link CCIPError} if the Ledger API
   * submission or result parsing fails.
   */
  async execute(opts: Parameters<Chain['execute']>[0]): Promise<CCIPExecution> {
    this.logger.debug(`CantonChain.execute: executing message with opts=${JSON.stringify(opts)}`)
    const { wallet: _wallet, ...executeOpts } = opts
    void _wallet
    const partyId = this.activeParty

    const resolved = await this.resolveExecuteOpts(executeOpts)
    if (!('encodedMessage' in resolved.input) || !('verifications' in resolved.input)) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        'CantonChain.execute: only CCIP v2.0 ExecutionInput ' +
          '(encodedMessage + verifications) is supported',
      )
    }

    const { encodedMessage } = resolved.input
    const encodedMessageHex = stripHexPrefix(String(encodedMessage))

    // The verifications resolved from the CCIP API carry the CCV destination address in its
    // keccak256-hashed form (as set on the source chain's onchain config), which can't be used
    // for `requiredCCVs` or CCV disclosure fetches. Fetch the verifications from the indexer(s)
    // instead: they return the raw (unhashed) Canton address as `destAddress`.
    const messageId = keccak256(getDataBytes(String(encodedMessage)))
    const collected = await this.getVerifications({
      offRamp: resolved.offRamp,
      request: {
        lane: { version: CCIPVersion.V2_0 },
        message: { messageId },
      } as Parameters<Chain['getVerifications']>[0]['request'],
    })
    if (!('verifications' in collected) || collected.verifications.length === 0) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        'CantonChain.execute: no verifications found on the indexer; at least one verification is required',
      )
    }
    const { verifications } = collected
    this.logger.debug(
      `CantonChain.execute: executing message with ${verifications.length} verifications...`,
    )
    // The Daml CCIPReceiver.requiredCCVs field expects the raw RawInstanceAddress.unpack string
    // (e.g. "committeeverifier-…@ccvOwner::1220…"). The indexer returns each CCV's destination
    // address as a hex-encoded raw address, so decode it and fail if it isn't one.
    const verifierAddresses: RawInstanceAddress[] = verifications.map((v) => {
      const destAddress = String(v.destAddress).trim()
      try {
        return destAddress.includes('@')
          ? RawInstanceAddress.fromString(destAddress)
          : RawInstanceAddress.fromHex(destAddress)
      } catch (error) {
        throw new CCIPError(
          CCIPErrorCode.ADDRESS_INVALID,
          `CantonChain.execute: CCV destination address ${v.destAddress} is not a raw instance address`,
          {
            cause: error instanceof Error ? error : undefined,
            context: { address: v.destAddress },
          },
        )
      }
    })
    const finality = decodeFinalityFromEncodedMessage(encodedMessageHex)

    // Validate the message shape up front: the GlobalTokenSenderReceiver only
    // accepts pure token transfers (token transfer present, no payload, no
    // receiver gas limit) — mirroring the contract's own assertions.
    const pureTokenTransfer = isEncodedMessagePureTokenTransfer(encodedMessageHex)

    this.logger.debug(
      `CantonChain.execute: message finality=${finality}, resolving receiver contract` +
        (verifierAddresses.length > 0
          ? ` (attestation CCVs=${verifierAddresses.map((v) => v.toString()).join(',')})`
          : '') +
        '...',
    )

    const receiver = await this.resolveReceiverContract(
      opts.receiverContract ? parseContractSelector(opts.receiverContract) : undefined,
      finality,
      verifierAddresses,
      {
        pureTokenTransfer,
      },
    )

    this.logger.debug(
      `CantonChain.execute: using receiver contractId=${receiver.contractId}` +
        (receiver.disclosedContracts?.length
          ? ` with ${receiver.disclosedContracts.length} contract disclosure(s)`
          : ''),
    )

    // Build the unsigned command, passing the resolved receiver via Canton-specific opts.
    // Use the indexer-sourced verifications (raw CCV addresses + ccvData) rather than the
    // API-provided ones.
    const unsigned = await this.generateUnsignedExecute({
      offRamp: resolved.offRamp,
      input: { ...resolved.input, verifications },
      payer: partyId,
      _cantonReceiver: {
        contractId: receiver.contractId,
        disclosedContracts: receiver.disclosedContracts,
      },
    } as unknown as Parameters<Chain['generateUnsignedExecute']>[0])

    // Submit and wait for the full transaction (so we get events back)
    const response = await this.submitCommands(unsigned.commands, 'Execute Message')
    const updateId = response.transaction.updateId
    const timestamp = Math.floor(new Date(response.transaction.recordTime).getTime() / 1000)
    this.logger.debug(`CantonChain.execute: submitted, updateId=${updateId}`)

    // Locate the ExecutionStateChanged created event and decode it
    const executionStateChangedCreatedEvent = getCreatedEventFromTransaction(
      response.transaction,
      CantonIdentifier.fromString(ExecutionStateChanged.templateId),
    )
    if (!executionStateChangedCreatedEvent) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.execute: transaction ${updateId} did not include an ExecutionStateChanged created event`,
      )
    }
    const decodeResult = ExecutionStateChanged.decoder.run(
      executionStateChangedCreatedEvent.createArgument,
    )
    if (!decodeResult.ok) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.execute: failed to decode ExecutionStateChanged event for transaction ${updateId}: ${decodeResult.error.message}`,
      )
    }
    const executionStateChanged = decodeResult.result

    // Build a synthetic ChainLog — Canton doesn't have EVM-style logs, but the
    // SDK contract expects a ChainLog in the CCIPExecution.
    const log: ChainLog = {
      topics: [],
      index: 0,
      address: '',
      blockNumber: response.transaction.offset,
      blockTimestamp: timestamp,
      transactionHash: updateId,
      data: executionStateChangedCreatedEvent,
    }

    const receipt: ExecutionReceipt = {
      messageId: addHexPrefix(executionStateChanged.event.messageId),
      sequenceNumber: decimalToBigInt(executionStateChanged.event.sequenceNumber),
      state:
        executionStateChanged.event.state === 'FAILURE'
          ? ExecutionState.Failed
          : executionStateChanged.event.state === 'SUCCESS'
            ? ExecutionState.Success
            : ExecutionState.InProgress,
      sourceChainSelector: decimalToBigInt(executionStateChanged.event.sourceChainSelector),
      returnData: addHexPrefix(executionStateChanged.event.returnData),
    }

    return { receipt, log }
  }

  /**
   * Submit a command to the ledger via the provider.
   *
   * The provider takes care of signing and submitting: the browser dApp
   * wallet signs with the user's key, while the CLI provider submits
   * JWT-authenticated via the participant. Public so CCT operations can
   * submit their own commands through the same path.
   */
  async submitCommands(
    commands: JsCommands,
    reason: string = 'submit command',
    opts?: { commandIdSupplied?: boolean },
  ): Promise<JsSubmitAndWaitForTransactionResponse> {
    const tx = await this.provider
      .request({
        method: 'prepareExecuteAndWait',
        params: {
          commandId: commands.commandId,
          commands: commands.commands,
          actAs: commands.actAs,
          readAs: commands.readAs,
          disclosedContracts: commands.disclosedContracts,
          synchronizerId: commands.synchronizerId,
        },
      })
      .then((r) => r.tx)
      .catch((error: unknown) => {
        // Callers that pass `commandIdSupplied: false` generated their own ID, so a rebuilt retry
        // gets a new ID and could run twice: an unknown outcome is retryable only with a supplied ID.
        if (
          opts?.commandIdSupplied === false &&
          CCIPError.isCCIPError(error) &&
          error.isTransient
        ) {
          throw new CCIPError(error.code, error.message, {
            cause: error,
            context: { ...error.context, commandId: commands.commandId },
            isTransient: false,
            recovery: 'Outcome unknown. Check the ledger, or retry with an explicit commandId.',
          })
        }
        throw error
      })
    this.logger.debug(`Canton: submitted command (${reason}), update ${tx.payload.updateId}`)

    // The executed event only reports the update ID — fetch the full
    // committed transaction so callers can parse receipts and events.
    // This fetch runs after the commit: a 429/5xx or network error here is not a failed submit,
    // so it must not be reported as retryable.
    const { update } = await this.ledgerApiClient
      .getUpdateById(tx.payload.updateId, this.transactionUpdateFormat())
      .catch((error: unknown) => {
        throw new CCIPTxOutcomeUnavailableError(
          'CantonChain.submitCommands',
          tx.payload.updateId,
          'the committed Transaction update',
          { cause: error instanceof Error ? error : undefined },
        )
      })
    if (!update || !('Transaction' in update)) {
      // Committed on-ledger; the response just lacks the expected result
      // events. Non-transient: the command already committed, so retrying
      // would resubmit it — inspect the ledger by updateId instead.
      throw new CCIPTxOutcomeUnavailableError(
        'CantonChain.submitCommands',
        tx.payload.updateId,
        'the committed Transaction update',
      )
    }
    return { transaction: update.Transaction.value }
  }

  /**
   * Find the single active ACS contract whose derived RawInstanceAddress
   * matches `instanceAddress`.
   *
   * Accepts either the `0x`-hex keccak InstanceAddress (`0x` optional) or the
   * raw `instanceId@party` form; contracts are read from the ACS under the
   * chain's active party (the provider's visibility), so only contracts the
   * configured party can see are matched.
   *
   * @param templateId - Template ID(s) to scan (any match qualifies).
   * @param instanceAddress - `0x`-hex hash or raw `instanceId@party` form.
   * @returns The matching contract, or `null` when none is active.
   * @throws {@link CCIPError} (CANTON_API_ERROR) when several contracts match.
   */
  async findActiveContractByInstanceAddress(
    templateId: string | readonly string[],
    instanceAddress: string,
  ): Promise<CantonActiveContract | null> {
    const target = instanceAddress.includes('@')
      ? hashedRawInstanceAddress(instanceAddress)
      : normalizeHex(instanceAddress)

    const ids = Array.isArray(templateId) ? templateId : [templateId]
    const contracts = await listActiveContractsByTemplateId(
      this.logger,
      this.ledgerApiClient,
      this.activeParty,
      ids.map((id) => CantonIdentifier.fromString(id)),
    )
    let match: CantonActiveContract | null = null
    for (const contract of contracts) {
      const created = contract.createdEvent
      const fields = decodeDamlRecord(created.createArgument)
      const instanceId = extractFieldValue(fields['instanceId'])
      if (typeof instanceId !== 'string' || !instanceId) continue
      // Go requires exactly one signatory; the instance address is derived from it.
      const signatories = created.signatories
      if (signatories.length !== 1) continue
      const got = hashedRawInstanceAddress(`${instanceId}@${signatories[0]}`)
      if (got !== target) continue
      // Re-registrations/redeploys can leave several live contracts at one
      // instance address — take the latest-created; refuse when order is
      // indeterminate.
      if (match) {
        const prev = match.createdAtOffset
        const next = created.offset
        if (prev === undefined || prev === next) {
          throw new CCIPError(
            CCIPErrorCode.CANTON_API_ERROR,
            `findActiveContractByInstanceAddress: multiple active contracts match ${instanceAddress} and creation order is indeterminate`,
          )
        }
        if (next > prev) match = toActiveContract(created, contract.synchronizerId, ids[0]!)
        continue
      }
      match = toActiveContract(created, contract.synchronizerId, ids[0]!)
    }
    return match
  }

  /**
   * List all active contracts implementing the given interface that are visible
   * to the active party, with their decoded interface views. The ACS query
   * filters by the interface ID in package-name form; the returned interface
   * views are matched by the package-id form. Contracts whose interface view
   * is missing or fails to decode are skipped (with a warning).
   */
  private async listInterfaceImplementations<View>(
    interfaceId: CantonIdentifier,
    interfaceIdPkgId: CantonIdentifier,
    viewDecoder: damlTypes.Serializable<View>,
  ): Promise<{ contractId: string; view: View; createdAtOffset?: number }[]> {
    const contracts = await listActiveContractsByInterfaceId(
      this.logger,
      this.ledgerApiClient,
      this.activeParty,
      interfaceId,
    )
    const out: { contractId: string; view: View; createdAtOffset?: number }[] = []
    for (const contract of contracts) {
      const created = contract.createdEvent
      const viewRaw = created.interfaceViews?.find((interfaceView) => {
        try {
          return CantonIdentifier.fromString(interfaceView.interfaceId).equal(interfaceIdPkgId)
        } catch {
          return false
        }
      })?.viewValue
      if (viewRaw == undefined) continue
      const view = await viewDecoder.decoder
        .runPromise(viewRaw)
        .then((decoded) => {
          if (decoded == undefined) {
            throw new CCIPError(CCIPErrorCode.CANTON_API_ERROR, 'empty interface view')
          }
          return decoded
        })
        .catch((error: unknown) => {
          this.logger.warn(
            `CantonChain.listInterfaceImplementations: skipping ${interfaceId.entityName} ` +
              `contract ${created.contractId} with undecodable interface view: ` +
              (error instanceof Error ? error.message : String(error)),
          )
          return undefined
        })
      if (view === undefined) continue
      out.push({ contractId: created.contractId, view, createdAtOffset: created.offset })
    }
    return out
  }

  /**
   * Resolve an interface implementation by its instance address: lists the
   * active contracts implementing the interface and matches the interface
   * view's `owner`/`instanceId` against the given address — raw
   * (`instanceId@party`) inputs compare directly, hashed inputs compare the
   * reconstructed hash.
   *
   * @returns The matching contract ID.
   * @throws {@link CCIPError} when no implementation matches, several match,
   *   or the creation order is indeterminate.
   */
  private async findInterfaceContractByInstanceAddress<
    View extends { owner: string; instanceId: string },
  >(
    interfaceId: CantonIdentifier,
    interfaceIdPkgId: CantonIdentifier,
    viewDecoder: damlTypes.Serializable<View>,
    instanceAddress: string,
  ): Promise<string> {
    const target = instanceAddress.includes('@')
      ? hashedRawInstanceAddress(instanceAddress)
      : normalizeHex(instanceAddress)
    const impls = await this.listInterfaceImplementations(
      interfaceId,
      interfaceIdPkgId,
      viewDecoder,
    )
    let match: { contractId: string; createdAtOffset?: number } | null = null
    for (const impl of impls) {
      const got = hashedRawInstanceAddress(`${impl.view.instanceId}@${impl.view.owner}`)
      if (got !== target) continue
      // Re-registrations/redeploys can leave several live contracts at one
      // instance address — take the latest-created; refuse when order is
      // indeterminate (same policy as findActiveContractByInstanceAddress).
      if (match) {
        const prev = match.createdAtOffset
        const next = impl.createdAtOffset
        if (prev === undefined || prev === next) {
          throw new CCIPError(
            CCIPErrorCode.CANTON_API_ERROR,
            `findInterfaceContractByInstanceAddress: multiple active ${interfaceId.entityName} ` +
              `implementations match ${instanceAddress} and creation order is indeterminate`,
          )
        }
        if (next !== undefined && next > prev) match = impl
        continue
      }
      match = impl
    }
    if (!match) {
      throw new CCIPError(
        CCIPErrorCode.ADDRESS_INVALID,
        `findInterfaceContractByInstanceAddress: no active ${interfaceId.entityName} implementation matches instance address ${instanceAddress}`,
      )
    }
    return match.contractId
  }

  /**
   * Fetch the Chainlink-operated `GlobalTokenSenderReceiver` (GTSR) contract
   * and its disclosures from the EDS
   * (`GET /ccip/v1/global/tokenSenderReceiver`). The disclosure is static — the
   * contract is created once and never consumed — so the result can be reused
   * across sends/executes.
   *
   * @returns The GTSR contract ID and its disclosed contracts.
   */
  private async getGlobalTokenSenderReceiver(): Promise<{
    contractId: string
    disclosedContracts: DisclosedContract[]
  }> {
    const response = await this.edsClientProvider
      .ccipClientFor(this.ccipParty)
      .GET('/ccip/v1/global/tokenSenderReceiver')
    if (response.error) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.getGlobalTokenSenderReceiver: failed to fetch GlobalTokenSenderReceiver disclosures: ${response.error.error}`,
      )
    }
    return {
      contractId: response.data.contractId,
      disclosedContracts: response.data.disclosedContracts,
    }
  }

  // Contract Helpers

  /*
   *   PerPartyRouter
   * */

  private async getOrCreatePerPartyRouter(): Promise<string> {
    const router = await this.getPerPartyRouter()
    if (router) {
      this.logger.info(
        `CantonChain.getOrCreateRouter: using existing PerPartyRouter, contractId=${router}`,
      )
      return router
    }

    if (this.disableAutomaticContractCreation) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        `automatic contract creation disabled and no active PerPartyRouter found for ${this.activeParty}`,
      )
    }

    return (await this.createPerPartyRouter()).contractId
  }

  async getPerPartyRouter(): Promise<string | undefined> {
    const [active] = await listActiveContractsByInterfaceId(
      this.logger,
      this.ledgerApiClient,
      this.activeParty,
      PerPartyRouterIdentifier,
    )

    return active?.createdEvent.contractId
  }

  async createPerPartyRouter(): Promise<CantonCreatedContract> {
    const router = await this.getPerPartyRouter()
    if (router) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.createPerPartyRouter: PerPartyRouter already exists for party ${this.activeParty}: ${router}`,
      )
    }

    const perPartyRouterFactoryDisclosuresResponse = await this.edsClientProvider
      .ccipClientFor(this.ccipParty)
      .POST('/ccip/v1/global/PerPartyRouter/factory', {
        body: {
          partyID: this.activeParty,
        },
      })
    if (perPartyRouterFactoryDisclosuresResponse.error) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.createPerPartyRouter: failed to fetch PerPartyRouterFactory disclosures for party ${this.activeParty}: ${perPartyRouterFactoryDisclosuresResponse.error.error}`,
      )
    }

    const createCmd: JsCommands = {
      commands: [
        {
          ExerciseCommand: {
            templateId: PerPartyRouterFactoryIdentifier.toString(),
            contractId: perPartyRouterFactoryDisclosuresResponse.data.contractId,
            choice: 'CreateRouter',
            choiceArgument: {
              partyOwner: this.activeParty,
              instanceId: `router-${this.activeParty}`,
              feeTransferLifetime: null,
            } as CreateRouter,
          },
        },
      ],
      commandId: `ccip-create-router-${Date.now()}`,
      actAs: [this.activeParty],
      disclosedContracts: perPartyRouterFactoryDisclosuresResponse.data.disclosedContracts,
    }
    const { transaction } = await this.submitCommands(createCmd, 'Create PerPartyRouter')

    // Interface views aren't in submitCommands' update format, so re-fetch with them.
    const { update } = await this.ledgerApiClient.getUpdateById(transaction.updateId, {
      includeTransactions: {
        eventFormat: {
          filtersByParty: {
            [this.activeParty]: {
              cumulative: [
                {
                  identifierFilter: {
                    InterfaceFilter: {
                      value: {
                        interfaceId: PerPartyRouterIdentifier.toString(),
                        includeInterfaceView: true,
                        includeCreatedEventBlob: false,
                      },
                    },
                  },
                },
              ],
            },
          },
          verbose: true,
        },
        transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
      },
    })
    if (!update || !('Transaction' in update)) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.createPerPartyRouter: Canton update ${transaction.updateId} is not a Transaction update`,
      )
    }
    const createdEvent = getInterfaceCreatedEventFromTransaction(
      update.Transaction.value,
      PerPartyRouterIdentifier_PkgId,
    )
    if (!createdEvent) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.createPerPartyRouter: no CreatedEvent found in tx ${transaction.updateId}`,
      )
    }

    return { contractId: createdEvent.contractId, updateId: transaction.updateId }
  }

  /*
   *  CCIPSender
   * */

  /**
   * Resolve the sender contract to drive for a send or fee quote (an
   * `ICCIPSender` implementation), from the explicit
   * {@link CantonContractSelector}:
   *
   * - `contractId` — used as-is, no additional checks.
   * - `instanceAddress` — the active `ICCIPSender` implementation whose
   *   interface view matches (raw or hashed form).
   * - `global` — the Chainlink-operated GlobalTokenSenderReceiver, fetched from
   *   the EDS; only valid for pure token transfers.
   *
   * When no selector is given (backward-compatible), the first active
   * `ICCIPSender` implementation is used, falling back to the historical
   * CCIPSender lookup/auto-creation.
   *
   * @returns The sender's contract ID plus any EDS disclosures required to
   *   exercise it (only for `global`).
   */
  private async resolveSenderContract(
    selector: CantonContractSelector | undefined,
    opts: { pureTokenTransfer: boolean; gasLimit?: bigint },
  ): Promise<{ contractId: string; disclosedContracts?: DisclosedContract[] }> {
    if (!selector) {
      const impls = await this.listInterfaceImplementations(
        ICCIPSenderIdentifier,
        ICCIPSenderIdentifier_PkgId,
        ICCIPSenderView,
      )
      if (impls.length > 0) {
        const first = impls[0]!
        this.logger.info(
          `CantonChain.resolveSenderContract: using first ICCIPSender implementation, contractId=${first.contractId}`,
        )
        return { contractId: first.contractId }
      }
      return { contractId: await this.getOrCreateCCIPSender() }
    }
    switch (selector.type) {
      case 'contractId':
        return { contractId: selector.value }
      case 'instanceAddress':
        return {
          contractId: await this.findInterfaceContractByInstanceAddress(
            ICCIPSenderIdentifier,
            ICCIPSenderIdentifier_PkgId,
            ICCIPSenderView,
            selector.value,
          ),
        }
      case 'global':
        // The GTSR only drives pure token transfers, and requires the message's
        // gas limit to be zero (gas is covered by the pool/orchestration).
        if (!opts.pureTokenTransfer) {
          throw new CCIPError(
            CCIPErrorCode.METHOD_UNSUPPORTED,
            'CantonChain.resolveSenderContract: the GlobalTokenSenderReceiver only supports ' +
              'pure token transfers (exactly one token amount, no message payload)',
          )
        }
        if (opts.gasLimit !== undefined && opts.gasLimit !== 0n) {
          throw new CCIPError(
            CCIPErrorCode.METHOD_UNSUPPORTED,
            `CantonChain.resolveSenderContract: the GlobalTokenSenderReceiver requires a zero gas limit, got ${opts.gasLimit}`,
          )
        }
        return this.getGlobalTokenSenderReceiver()
      default:
        throw new CCIPArgumentInvalidError(
          'senderContract',
          `invalid sender contract selector: ${JSON.stringify(selector)}`,
        )
    }
  }

  private async getOrCreateCCIPSender(): Promise<string> {
    const sender = await this.getCCIPSender()
    if (sender) {
      this.logger.info(
        `CantonChain.getOrCreateCCIPSender: using existing CCIPSender, contractId=${sender}`,
      )
      return sender
    }

    if (this.disableAutomaticContractCreation) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        `automatic contract creation disabled and no active CCIPSender found for ${this.activeParty}`,
      )
    }

    return (await this.createCCIPSender()).contractId
  }

  async getCCIPSender(): Promise<string | undefined> {
    const [active] = await listActiveContractsByTemplateId(
      this.logger,
      this.ledgerApiClient,
      this.activeParty,
      CCIPSenderIdentifier,
    )

    return active?.createdEvent.contractId
  }

  /**
   * Create a CCIPSender. Pass the same `commandId` when retrying a call whose outcome is
   * unknown, so the ledger rejects a repeat as DUPLICATE_COMMAND instead of creating a second one.
   */
  async createCCIPSender(opts?: { commandId?: string }): Promise<CantonCreatedContract> {
    const createCmd: JsCommands = {
      commandId: opts?.commandId ?? `ccip-create-sender-${Date.now()}`,
      commands: [
        {
          CreateCommand: {
            templateId: CCIPSenderIdentifier.toString(),
            createArguments: {
              instanceId: `ccip-sender-${Math.random().toString(36).slice(2, 6)}`,
              owner: this.activeParty,
            } as CCIPSender,
          },
        },
      ],
      actAs: [this.activeParty],
    }
    const { transaction } = await this.submitCommands(createCmd, 'Create CCIPSender', {
      commandIdSupplied: !!opts?.commandId,
    })
    const createdEvent = getCreatedEventFromTransaction(transaction, CCIPSenderIdentifier)
    if (!createdEvent) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.createCCIPSender: no CreatedEvent found in tx ${transaction.updateId}`,
      )
    }

    return { contractId: createdEvent.contractId, updateId: transaction.updateId }
  }

  /*
   *   CCIPReceiver
   * */

  /**
   * Resolve the receiver contract to drive for an execute (an `ICCIPReceiver`
   * implementation), from the explicit {@link CantonContractSelector}:
   *
   * - `contractId` — used as-is, no additional checks.
   * - `instanceAddress` — the active `ICCIPReceiver` implementation whose
   *   interface view matches (raw or hashed form).
   * - `global` — the Chainlink-operated GlobalTokenSenderReceiver, fetched from
   *   the EDS; only valid for pure token transfers.
   *
   * When no selector is given (backward-compatible), an active `ICCIPReceiver`
   * implementation matching `finality`/`ccvs` is selected, falling back to the
   * historical CCIPReceiver lookup/auto-creation.
   *
   * @returns The receiver's contract ID plus any EDS disclosures required to
   *   exercise it (only for `global`).
   */
  private async resolveReceiverContract(
    selector: CantonContractSelector | undefined,
    finality: FinalityRequested,
    ccvs: readonly CantonAddress[],
    opts: { pureTokenTransfer: boolean },
  ): Promise<{ contractId: string; disclosedContracts?: DisclosedContract[] }> {
    if (!selector) {
      const matched = await this.getCCIPReceiver(finality, ccvs)
      if (matched) {
        this.logger.info(
          `CantonChain.resolveReceiverContract: using existing ICCIPReceiver implementation, contractId=${matched}`,
        )
        return { contractId: matched }
      }
      return { contractId: await this.getOrCreateCCIPReceiver(finality, ccvs) }
    }
    switch (selector.type) {
      case 'contractId':
        return { contractId: selector.value }
      case 'instanceAddress':
        return {
          contractId: await this.findInterfaceContractByInstanceAddress(
            ICCIPReceiverIdentifier,
            ICCIPReceiverIdentifier_PkgId,
            ICCIPReceiverView,
            selector.value,
          ),
        }
      case 'global':
        if (!opts.pureTokenTransfer) {
          throw new CCIPError(
            CCIPErrorCode.METHOD_UNSUPPORTED,
            'CantonChain.resolveReceiverContract: the GlobalTokenSenderReceiver only supports ' +
              'pure token transfers (exactly one token transfer, no message payload)',
          )
        }
        return this.getGlobalTokenSenderReceiver()
      default:
        throw new CCIPArgumentInvalidError(
          'receiverContract',
          `invalid receiver contract selector: ${JSON.stringify(selector)}`,
        )
    }
  }

  private async getOrCreateCCIPReceiver(
    finality: FinalityRequested,
    ccvs: readonly CantonAddress[],
  ): Promise<string> {
    const existingReceiver = await this.getCCIPReceiver(finality, ccvs)
    if (existingReceiver) {
      this.logger.info(
        `CantonChain.getOrCreateCCIPReceiver: using existing CCIPReceiver, contractId=${existingReceiver}`,
      )
      return existingReceiver
    }

    if (this.disableAutomaticContractCreation) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        `automatic contract creation disabled and no active CCIPReceiver found for finality=${finality} and requiredCCVs=${ccvs.map((addr) => addr.instanceAddress().hex()).join(',')}`,
      )
    }

    // Creating a receiver configures its requiredCCVs — raw addresses required.
    const rawCcvs = ccvs.map((address) =>
      address instanceof RawInstanceAddress
        ? address
        : RawInstanceAddress.fromHex(address.instanceAddress().hex()),
    )
    return (await this.createCCIPReceiver(finality, rawCcvs)).contractId
  }

  /**
   * Find an active `ICCIPReceiver` implementation (interface view) matching the
   * message's `finality` and required CCVs.
   *
   * @returns The matching contract ID, or `undefined` when none matches.
   */
  async getCCIPReceiver(
    finality: FinalityRequested,
    ccvs: readonly CantonAddress[],
  ): Promise<string | undefined> {
    const impls = await this.listInterfaceImplementations(
      ICCIPReceiverIdentifier,
      ICCIPReceiverIdentifier_PkgId,
      ICCIPReceiverView,
    )

    for (const impl of impls) {
      const decoded = impl.view
      this.logger.debug(
        `CantonChain.getCCIPReceiver: checking ICCIPReceiver implementation contractId=${impl.contractId} for finality=${finality} and requiredCCVs=${ccvs.map((addr) => addr.instanceAddress().hex()).join(',')}`,
      )
      this.logger.debug(
        `CantonChain.getCCIPReceiver: decoded receiverFinalityConfig=${JSON.stringify(decoded.receiverFinalityConfig)}, requiredCCVs=${decoded.requiredCCVs.map((ccv) => ccv.unpack).join(',')}`,
      )
      if (!receiverFinalityMatches(decoded.receiverFinalityConfig, finality)) {
        continue
      }
      this.logger.debug(
        `CantonChain.getCCIPReceiver: found ICCIPReceiver implementation with contractId=${impl.contractId} matching finality=${finality}`,
      )

      // Check if configured CCVs match
      const requiredCCVs = decoded.requiredCCVs.map((ccv) =>
        RawInstanceAddress.fromString(ccv.unpack),
      )
      if (!addressesMatch(requiredCCVs, ccvs)) {
        continue
      }

      return impl.contractId
    }

    return undefined
  }

  /**
   * Create a CCIPReceiver. Pass the same `commandId` when retrying a call whose outcome is
   * unknown, so the ledger rejects a repeat as DUPLICATE_COMMAND instead of creating a second one.
   */
  async createCCIPReceiver(
    finality: FinalityRequested,
    ccvs: RawInstanceAddress[],
    opts?: { commandId?: string },
  ): Promise<CantonCreatedContract> {
    this.logger.debug(
      `CantonChain.createCCIPReceiver: creating CCIPReceiver for finality=${finality} and requiredCCVs=${ccvs.map((addr) => addr.toString()).join(',')}`,
    )
    const createCmd: JsCommands = {
      commandId: opts?.commandId ?? `ccip-create-receiver-${Date.now()}`,
      commands: [
        {
          CreateCommand: {
            templateId: CCIPReceiverIdentifier.toString(),
            createArguments: {
              instanceId: `ccip-sender-${Math.random().toString(36).slice(2, 6)}`,
              owner: this.activeParty,
              receiverFinalityConfig: encodeFinalityConfig(encodeFinality(finality)),
              requiredCCVs: ccvs.map((ccv) => ccv.binding()),
              optionalCCVs: [],
              optionalThreshold: encodeDamlInt64(0),
            } as CCIPReceiver,
          },
        },
      ],
      actAs: [this.activeParty],
    }
    const { transaction } = await this.submitCommands(createCmd, 'Create CCIPReceiver', {
      commandIdSupplied: !!opts?.commandId,
    })
    const createdEvent = getCreatedEventFromTransaction(transaction, CCIPReceiverIdentifier)
    if (!createdEvent) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.createCCIPReceiver: no CreatedEvent found in tx ${transaction.updateId}`,
      )
    }

    return { contractId: createdEvent.contractId, updateId: transaction.updateId }
  }

  /**
   * Fetches CCV verification results for a CCIP message from the Canton indexer.
   * @param opts - Options that should only include the CCIP request with the message ID to query.
   * @returns CCIPVerifications with verification policy and individual verifier results.
   */
  override async getVerifications(
    opts: Parameters<Chain['getVerifications']>[0],
  ): Promise<CCIPVerifications> {
    this.logger.debug('CantonChain.getVerifications...')
    const { request } = opts
    if (request.lane.version < CCIPVersion.V2_0) {
      throw new CCIPError(
        CCIPErrorCode.METHOD_UNSUPPORTED,
        `CantonChain.getVerifications: CCIP versions below v2.0 are not supported in Canton (request lane version: ${request.lane.version})`,
      )
    }

    const indexerMessageId = addHexPrefix(request.message.messageId)
    const cliIndexer = Array.isArray(opts.indexer) ? opts.indexer : undefined
    // TODO - configure multiple indexers and try to read from all of them
    const indexerBase = resolveIndexerBaseUrl(cliIndexer, this.indexerUrl)
    if (!indexerBase) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        'CantonChain.getVerifications: indexer URL is required; set canton-config indexerUrl or pass indexer option',
      )
    }
    const url = `${indexerBase.replace(/\/$/, '')}/v1/verifierresults/${indexerMessageId}`
    const res = await this.fetchFn(url)
    if (!res.ok) {
      const body = await res.text()
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `Canton indexer responded with ${res.status} for message ${indexerMessageId} (${url})${body ? `: ${body}` : ''}`,
      )
    }

    const json = (await res.json()) as {
      success: boolean
      results: Array<{
        verifierResult: {
          message_ccv_addresses: string[]
          ccv_data: string
          timestamp: string
          verifier_source_address: string
          verifier_dest_address: string
        }
      }>
      messageID: string
    }

    if (!json.success) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `Canton indexer returned success=false for message ${indexerMessageId}`,
      )
    }

    // message_ccv_addresses is a message-level property — identical across all results.
    // Use the first result's list as requiredCCVs; fall back to empty if no results yet.
    const requiredCCVs: string[] = json.results[0]?.verifierResult.message_ccv_addresses ?? []

    const verifications: VerifierResult[] = json.results.map(({ verifierResult: vr }) => ({
      ccvData: vr.ccv_data,
      sourceAddress: vr.verifier_source_address,
      destAddress: vr.verifier_dest_address,
      timestamp: vr.timestamp ? Math.floor(new Date(vr.timestamp).getTime() / 1000) : undefined,
    }))

    return {
      verificationPolicy: {
        requiredCCVs,
        optionalCCVs: [],
        optionalThreshold: 0,
      },
      verifications,
    }
  }

  /**
   * {@inheritDoc Chain.getSupportedTokens}
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  getSupportedTokens(_address: string, _opts?: { page?: number }): Promise<string[]> {
    throw new CCIPNotImplementedError('CantonChain.getSupportedTokens')
  }

  /**
   * {@inheritDoc Chain.getRegistryTokenConfig}
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  getRegistryTokenConfig(_registry: string, _token: string): Promise<RegistryTokenConfig> {
    throw new CCIPNotImplementedError('CantonChain.getRegistryTokenConfig')
  }

  /**
   * {@inheritDoc Chain.getTokenPoolConfig}
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  getTokenPoolConfig(_tokenPool: string): Promise<TokenPoolConfig> {
    throw new CCIPNotImplementedError('CantonChain.getTokenPoolConfig')
  }

  /**
   * {@inheritDoc Chain.getTokenPoolRemotes}
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  getTokenPoolRemotes(
    _tokenPool: string,
    _remoteChainSelector?: bigint,
  ): Promise<Record<string, TokenPoolRemote>> {
    throw new CCIPNotImplementedError('CantonChain.getTokenPoolRemotes')
  }

  /** {@inheritDoc Chain.getFeeTokens} */
  async getFeeTokens(_router: string): Promise<Record<string, TokenInfo>> {
    const amuletToken = this.getDefaultFeeToken()
    const linkToken = formatCantonLinkFeeToken(this.ccipParty)
    const [amuletInfo, linkInfo] = await Promise.all([
      this.getTokenInfo(amuletToken),
      this.getTokenInfo(linkToken),
    ])
    return {
      [amuletToken]: { ...amuletInfo, symbol: CANTON_FEE_TOKEN_CLI_SYMBOLS.native },
      [linkToken]: { ...linkInfo, symbol: CANTON_FEE_TOKEN_CLI_SYMBOLS.link },
    }
  }

  /**
   * Token Handling
   */

  private async listTokenHoldings(
    instrumentId?: CantonInstrumentId,
  ): Promise<{ contractId: string; view: HoldingView }[]> {
    const { offset } = await this.ledgerApiClient.getLedgerEnd()
    if (!offset) {
      throw new CCIPError(
        CCIPErrorCode.CANTON_API_ERROR,
        `CantonChain.listTokenHoldings: failed to get ledger end`,
      )
    }

    const holdings = await listActiveContractsByInterfaceId(
      this.logger,
      this.ledgerApiClient,
      this.activeParty,
      CantonIdentifier.fromString(Holding.templateId),
    )

    const holdingViews = await Promise.all(
      holdings.map(async (holding) => {
        for (const interfaceView of holding.createdEvent.interfaceViews ?? []) {
          const interfaceIdentifier = CantonIdentifier.fromString(interfaceView.interfaceId)
          if (interfaceIdentifier.equal(HoldingIdentifier_PkgId)) {
            return {
              contractId: holding.createdEvent.contractId,
              view: await decodeContract(HoldingView, interfaceView.viewValue),
            }
          }
        }
        throw new CCIPError(
          CCIPErrorCode.CANTON_API_ERROR,
          `CantonChain.listTokenHoldings: Holding contract ${holding.createdEvent.contractId} does not have a Holding interface view`,
        )
      }),
    )

    return holdingViews.filter((holding) => {
      if (instrumentId) {
        const holdingInstrumentId = CantonInstrumentId.fromBinding(holding.view.instrumentId)
        return holdingInstrumentId.equal(instrumentId)
      }
      return true
    })
  }

  /**
   * Assemble token input CIDs for a send:
   * - Token transfer: select holding CIDs for the transfer token from lowest-to-highest amount until
   *   the whole transfer amount is covered (minimizes dust). Throws if the holdings are insufficient
   *   or if more than {@link MAX_TOKEN_INPUT_CIDS} inputs would be required.
   * - Fee token: the fee amount isn't known yet, so pass all holdings sorted lowest-to-highest
   *   (minimizes dust), capped at {@link MAX_TOKEN_INPUT_CIDS} distinct inputs.
   * - If the fee token is the same instrument as the transfer token, holdings consumed by the
   *   transfer are excluded from the fee inputs to avoid double-counting.
   *
   * Throws if no holdings remain to pay the fee (e.g. the token transfer consumed all of them),
   * so callers fail early instead of at execution time.
   *
   * Explicit holding CIDs from `extraArgs` override auto-selection and are used as-is.
   */
  private async getTokenInputCids(opts: {
    feeTokenInstrumentId: CantonInstrumentId
    tokenTransfer?: { instrumentId: CantonInstrumentId; amount: bigint }
    explicitFeeTokenHoldingCids?: string[]
    explicitTokenTransferHoldingCids?: string[]
  }): Promise<{ feeTokenHoldingCids: string[]; tokenTransferHoldingCids: string[] }> {
    const {
      feeTokenInstrumentId,
      tokenTransfer,
      explicitFeeTokenHoldingCids,
      explicitTokenTransferHoldingCids,
    } = opts

    // --- token transfer inputs ---
    const tokenTransferHoldingCids: string[] = []
    if (tokenTransfer) {
      if (explicitTokenTransferHoldingCids?.length) {
        if (explicitTokenTransferHoldingCids.length > MAX_TOKEN_INPUT_CIDS) {
          throw new CCIPError(
            CCIPErrorCode.METHOD_UNSUPPORTED,
            `CantonChain.getTokenInputCids: too many explicit token transfer holdings, ` +
              `max ${MAX_TOKEN_INPUT_CIDS}, got ${explicitTokenTransferHoldingCids.length}`,
          )
        }
        tokenTransferHoldingCids.push(...explicitTokenTransferHoldingCids)
      } else {
        // Select holdings from lowest-to-highest amount in order to minimize dust
        // Only our own unlocked holdings can be spent as transfer inputs (the active party can
        // also see holdings it doesn't own, e.g. as the instrument admin)
        const holdings = (await this.listTokenHoldings(tokenTransfer.instrumentId))
          // filter out holdings not owned by the active party, listTokenHoldings returns all holdings visible to the active party
          .filter((holding) => holding.view.owner === this.activeParty)
          // filter out locked holdings
          .filter((holding) => holding.view.lock === null)
          .map((holding) => ({
            contractId: holding.contractId,
            units: parseCantonDecimalAmountUnits(holding.view.amount),
          }))
          .filter((holding) => holding.units > 0n)
          .sort((a, b) => (a.units === b.units ? 0 : a.units < b.units ? -1 : 1))
        const available = holdings.reduce((sum, holding) => sum + holding.units, 0n)
        if (available < tokenTransfer.amount) {
          throw new CCIPError(
            CCIPErrorCode.INSUFFICIENT_BALANCE,
            `CantonChain.getTokenInputCids: insufficient ${tokenTransfer.instrumentId.toString()} holdings ` +
              `for token transfer, need ${tokenTransfer.amount}, have ${available}`,
          )
        }
        let sum = 0n
        for (const holding of holdings) {
          tokenTransferHoldingCids.push(holding.contractId)
          sum += holding.units
          if (sum >= tokenTransfer.amount) break
        }
        if (tokenTransferHoldingCids.length > MAX_TOKEN_INPUT_CIDS) {
          throw new CCIPError(
            CCIPErrorCode.METHOD_UNSUPPORTED,
            `CantonChain.getTokenInputCids: covering the token transfer amount requires ` +
              `${tokenTransferHoldingCids.length} holdings, the token standard only allows ` +
              `${MAX_TOKEN_INPUT_CIDS} inputs`,
          )
        }
      }
    }

    // --- fee token inputs ---
    const sameAsTransferToken =
      tokenTransfer != null && tokenTransfer.instrumentId.equal(feeTokenInstrumentId)
    let feeTokenHoldingCids: string[]
    if (explicitFeeTokenHoldingCids?.length) {
      if (explicitFeeTokenHoldingCids.length > MAX_TOKEN_INPUT_CIDS) {
        throw new CCIPError(
          CCIPErrorCode.METHOD_UNSUPPORTED,
          `CantonChain.getTokenInputCids: too many explicit fee token holdings, ` +
            `max ${MAX_TOKEN_INPUT_CIDS}, got ${explicitFeeTokenHoldingCids.length}`,
        )
      }
      feeTokenHoldingCids = [...explicitFeeTokenHoldingCids]
    } else {
      // Pass all holdings, sorted from lowest-to-highest amount in order to minimize dust
      const transferCids = new Set(tokenTransferHoldingCids)
      feeTokenHoldingCids = (await this.listTokenHoldings(feeTokenInstrumentId))
        // filter out holdings not owned by the active party, listTokenHoldings returns all holdings visible to the active party
        .filter((holding) => holding.view.owner === this.activeParty)
        // filter out locked holdings
        .filter((holding) => holding.view.lock === null)
        .map((holding) => ({
          contractId: holding.contractId,
          units: parseCantonDecimalAmountUnits(holding.view.amount),
        }))
        .filter((holding) => holding.units > 0n)
        // Don't double-count holdings that are already consumed by the token transfer
        .filter((holding) => !sameAsTransferToken || !transferCids.has(holding.contractId))
        .sort((a, b) => (a.units === b.units ? 0 : a.units < b.units ? -1 : 1))
        .slice(0, MAX_TOKEN_INPUT_CIDS)
        .map((holding) => holding.contractId)
    }
    if (!feeTokenHoldingCids.length) {
      throw new CCIPError(
        CCIPErrorCode.INSUFFICIENT_BALANCE,
        `CantonChain.getTokenInputCids: no ${feeTokenInstrumentId.toString()} holdings left to pay the fee` +
          (sameAsTransferToken ? ' (all holdings are consumed by the token transfer)' : ''),
      )
    }

    return { feeTokenHoldingCids, tokenTransferHoldingCids }
  }

  // ─── Discovery helpers ──────────────────────────────────────────────────

  /**
   * Returns the registry-default fee token (Amulet) for this Canton chain.
   */
  private getDefaultFeeToken(): string {
    return this.nativeToken.instrumentId
  }

  // ─── Static methods ───────────────────────────────────────────────────────

  /**
   * Decode a CCIP message from a Canton `CCIPMessageSent` created event.
   *
   * `log.data` must be a single CreatedEvent, as returned per-log by
   * {@link CantonChain.getTransaction} (and by {@link CantonChain.sendMessage}).
   * The event's `createArgument` is decoded with the Daml bindings decoder.
   *
   * @returns The decoded {@link CCIPMessage}, or `undefined` if `log.data`
   *   isn't a decodable `CCIPMessageSent` created event.
   */
  static decodeMessage(log: Pick<ChainLog, 'data' | 'transactionHash'>): CCIPMessage | undefined {
    const { data } = log
    if (!data || typeof data !== 'object') return undefined
    const ev = data as Record<string, unknown>

    let sent: CCIPMessageSent
    try {
      sent = CCIPMessageSent.decoder.runWithException(ev.createArgument)
    } catch {
      return undefined
    }
    const event = sent.event
    const encodedMessage = addHexPrefix(event.encodedMessage)

    const messageV1 = decodeMessageV1(encodedMessage)

    return {
      messageId: addHexPrefix(event.messageId || log.transactionHash),
      encodedMessage,
      sourceChainSelector: messageV1.sourceChainSelector,
      destChainSelector: decimalToBigInt(event.destChainSelector),
      sequenceNumber: decimalToBigInt(event.sequenceNumber),
      sender: sent.sender,
      receiver: messageV1.receiver,
      onRampAddress: messageV1.onRampAddress,
      offRampAddress: messageV1.offRampAddress,
      data: encodedMessage,
      tokenAmounts: messageV1.tokenTransfer,
      feeToken: `${event.feeToken.id}@${event.feeToken.admin}`,
      feeTokenAmount: event.receipts.reduce(
        (acc, receipt) => acc + decimalToBigInt(receipt.feeTokenAmount),
        0n,
      ),
      receipts: event.receipts.map((receipt) => ({
        issuer: receipt.issuerAddress,
        destGasLimit: decimalToBigInt(receipt.destGasLimit),
        destBytesOverhead: decimalToBigInt(receipt.destBytesOverhead),
        feeTokenAmount: decimalToBigInt(receipt.feeTokenAmount),
        extraArgs: receipt.extraArgs,
      })),
      verifierBlobs: event.verifierBlobs,
    } as unknown as CCIPMessage
  }

  /**
   * Try to decode extra args serialized for Canton.
   * @returns undefined (Canton extra args format not yet supported)
   */
  static decodeExtraArgs(_extraArgs: BytesLike): undefined {
    // TODO: implement Canton extra args decoding
    return undefined
  }

  /**
   * Encode extraArgs for Canton.
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  static encodeExtraArgs(_extraArgs: ExtraArgs): string {
    throw new CCIPNotImplementedError('CantonChain.encodeExtraArgs')
  }

  /**
   * Try to decode a commit report from a Canton log.
   * @returns undefined (Canton commit format not yet supported)
   */
  static decodeCommits(_log: Pick<ChainLog, 'data'>, _lane?: Lane): CommitReport[] | undefined {
    // TODO: implement Canton commit report decoding
    return undefined
  }

  /**
   * Try to decode an execution receipt from a Canton log.
   * @returns undefined (Canton receipt format not yet supported)
   */
  static decodeReceipt(_log: Pick<ChainLog, 'data'>): ExecutionReceipt | undefined {
    // TODO: implement Canton execution receipt decoding
    return undefined
  }

  /**
   * Receive bytes and try to decode as a Canton address (Daml party ID or contract ID).
   *
   * @param bytes - Bytes or string to convert.
   * @returns Canton address string.
   * @throws {@link CCIPNotImplementedError} if bytes cannot be decoded as a Canton address
   */
  static getAddress(bytes: BytesLike): string {
    if (typeof bytes === 'string') return bytes
    // TODO: implement proper Canton address decoding from bytes
    throw new CCIPNotImplementedError('CantonChain.getAddress: bytes-to-address decoding')
  }

  /**
   * Validates that `v` is a Canton ledger update ID: `1220` multihash prefix +
   * 64 hex chars, optionally `0x`-prefixed (see `isCantonUpdateId`).
   * Anything else — including CCIP message IDs (`0x` + 64 hex without the
   * `1220` prefix) — is rejected outright.
   */
  static isTxHash(v: unknown): v is string {
    return typeof v === 'string' && isCantonUpdateId(v)
  }

  /**
   * Gets the leaf hasher for Canton destination chains.
   * @throws {@link CCIPNotImplementedError} always (not yet implemented for Canton)
   */
  static getDestLeafHasher(_lane: Lane, _ctx?: WithLogger): LeafHasher {
    throw new CCIPNotImplementedError('CantonChain.getDestLeafHasher')
  }

  /**
   * Build a message targeted at this Canton destination chain, populating missing fields.
   *
   * Canton lanes require GenericExtraArgsV3. Default `finality` to `finalized` when unset.
   * Empty `executor` is left for the source OnRamp lane `defaultExecutor` (no-execution on EVM → Canton).
   */
  static override buildMessageForDest(message: Parameters<ChainStatic['buildMessageForDest']>[0]) {
    const extraArgs = message.extraArgs
    const hasFinality = extraArgs != null && 'finality' in extraArgs && extraArgs.finality != null
    return super.buildMessageForDest(
      hasFinality
        ? message
        : {
            ...message,
            extraArgs: { ...extraArgs, finality: 'finalized' },
          },
    )
  }
}

// ---------------------------------------------------------------------------
// Module-private helpers
// ---------------------------------------------------------------------------

function dedupeDisclosedContracts(contracts: readonly DisclosedContract[]): DisclosedContract[] {
  const seen = new Set<string>()
  return contracts.filter((dc) => {
    if (!dc.contractId) {
      return false
    }
    if (seen.has(dc.contractId)) return false
    seen.add(dc.contractId)
    return true
  })
}

function assertRequiredCcvsCovered(
  required: readonly CantonAddress[],
  verificationDestAddresses: readonly CantonAddress[],
): void {
  const missing = addressesMissing(verificationDestAddresses, required)
  if (missing.length) {
    throw new CCIPError(
      CCIPErrorCode.CANTON_API_ERROR,
      `CantonChain.generateUnsignedExecute: token pool requires CCV result(s) not provided by verifications: ${missing.map((addr) => addr.instanceAddress().hex()).join(', ')}`,
    )
  }
}

function resolveIndexerBaseUrl(
  cliIndexer: readonly string[] | undefined,
  configuredIndexerUrl: string,
): string {
  for (const entry of cliIndexer ?? []) {
    if (typeof entry !== 'string') continue
    const trimmed = entry.trim()
    if (trimmed) return trimmed
  }
  return configuredIndexerUrl.trim()
}

/**
 * Strip the `0x` prefix from a hex string.
 * Canton / Daml expects hex values without the prefix.
 */
function stripHexPrefix(hex: string): string {
  return hex.startsWith('0x') ? hex.slice(2) : hex
}

/** Map an ACS `CreatedEvent` to a {@link CantonActiveContract}. */
function toActiveContract(
  created: CreatedEvent,
  synchronizerId: string,
  fallbackTemplateId: string,
): CantonActiveContract {
  return {
    contractId: created.contractId,
    templateId: typeof created.templateId === 'string' ? created.templateId : fallbackTemplateId,
    createdEventBlob: created.createdEventBlob ?? '',
    synchronizerId,
    signatories: created.signatories,
    createArgument: created.createArgument,
    createdAtOffset: created.offset,
  }
}

/**
 * Add the `0x` prefix to a hex string if it doesn't already have it.
 * Canton / Daml returns hex values without the prefix.
 */
function addHexPrefix(hex: string): string {
  return hex.startsWith('0x') ? hex : `0x${hex}`
}

/**
 * Decode the `finality` field from a Canton-encoded CCIP message.
 *
 * Wire format (big-endian, offsets in bytes):
 *   0      version          (1)
 *   1–8    source_chain     (8)
 *   9–16   dest_chain       (8)
 *   17–24  sequence_number  (8)
 *   25–28  execution_gas    (4)
 *   29–32  ccip_gas         (4)
 *   33–36  finality         (4)  ← uint32 big-endian
 */
function decodeFinalityFromEncodedMessage(encodedHex: string): FinalityRequested {
  const hex = encodedHex.startsWith('0x') ? encodedHex.slice(2) : encodedHex
  // finality starts at byte 33 → hex offset 66, length 8 chars
  if (hex.length < 74) return 0
  return decodeFinalityRequested(parseInt(hex.slice(66, 74), 16))
}

/**
 * Encode a numeric message finality as a Canton JSON Ledger API variant value for
 * the `receiverFinalityConfig : FinalityConfig` field of `CCIPReceiver`.
 *
 *   0         → WaitForFinality  (no block-depth threshold)
 *   0x00010000→ WaitForSafe      (wait for the safe/finalized block)
 *   N (other) → BlockDepth(N)    (wait for N block confirmations)
 */
function encodeFinalityConfig(finality: number): FinalityConfig {
  if (finality === 0) return { tag: 'WaitForFinality', value: {} }
  if (finality === 0x00010000) return { tag: 'WaitForSafe', value: {} }
  return { tag: 'BlockDepth', value: encodeDamlInt64(finality) }
}

/** Encode a Daml INT64 for the JSON Ledger API (string, not JSON number). */
function encodeDamlInt64(value: bigint | number): string {
  return value.toString()
}

function decimalToBigInt(v: string): bigint {
  try {
    // Strip trailing "." produced by Daml numeric encoding (e.g. "1." → "1")
    const s = v.endsWith('.') ? v.slice(0, -1) : v
    return BigInt(s)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    throw new CCIPError(
      CCIPErrorCode.CANTON_API_ERROR,
      `decimalToBigInt: failed to parse Daml numeric string "${v}" as bigint: ${message}`,
    )
  }
}
