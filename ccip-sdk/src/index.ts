/**
 * \@chainlink/ccip-sdk - SDK for interacting with Chainlink CCIP (Cross-Chain Interoperability Protocol).
 *
 * This package provides tools for sending cross-chain messages, tracking message status,
 * and executing manual message delivery across supported blockchain networks.
 *
 * @packageDocumentation
 */

export type {
  APICCIPRequestMetadata,
  APIErrorResponse,
  CCIPAPIClientContext,
  LaneLatencyResponse,
  MessageSearchFilters,
  MessageSearchPage,
  MessageSearchResult,
} from './api/index.ts'
export {
  CCIPAPIClient,
  DEFAULT_API_BASE_URL,
  SDK_VERSION,
  SDK_VERSION_HEADER,
} from './api/index.ts'

export type {
  ApiRetryConfig,
  CantonConfig,
  Chain,
  ChainContext,
  ChainGetter,
  ChainStatic,
  GetBalanceOpts,
  LaneFeatures,
  LaneRecordType,
  LaneStatus,
  LogFilter,
  RateLimiterState,
  RegistryTokenConfig,
  TokenInfo,
  TokenPoolConfig,
  TokenPoolConfigOpts,
  TokenPoolRemote,
  TokenPoolRemotesOpts,
  TokenPrice,
  TokenTransferFee,
  TokenTransferFeeConfig,
  TokenTransferFeeOpts,
  TokenUIMultiplier,
  TotalFeesEstimate,
  VerificationSourcesOpts,
} from './chain.ts'
export { DEFAULT_API_RETRY_CONFIG, LaneFeature } from './chain.ts'
export { calculateManualExecProof, discoverOffRamp } from './execution.ts'
export { type FetchVerificationsOpts, fetchVerifications } from './commits.ts'
export {
  type EVMExtraArgsV1,
  type EVMExtraArgsV2,
  type ExtraArgs,
  type FinalityAllowed,
  type FinalityRequested,
  type GenericExtraArgsV3,
  type SVMExtraArgsV1,
  type SuiExtraArgsV1,
  NO_EXECUTION_ADDRESS,
  NO_EXECUTION_TAG,
  decodeExtraArgs,
  decodeFinalityAllowed,
  decodeFinalityRequested,
  encodeExtraArgs,
  encodeFinality,
} from './extra-args.ts'
export { estimateReceiveExecution, getRequiredCCVs, sourceToDestTokenAddresses } from './gas.ts'
export type { GetRequiredCCVsMessage, GetRequiredCCVsResult } from './gas.ts'
export {
  type LockOrBurnSimInput,
  type PoolInterfaceVersion,
  type ReleaseOrMintSimInput,
  type SimulateLockOrBurnOpts,
  type SimulateReleaseOrMintOpts,
  CCIP_POOL_V1_INTERFACE_ID,
  IPOOL_V2_INTERFACE_ID,
  classifyPoolRevert,
  isTransientReleaseOrMintRevert,
  simulateLockOrBurn,
  simulateReleaseOrMint,
} from './evm/simulate.ts'
export { CCTP_FINALITY_FAST, CCTP_FINALITY_STANDARD, getOffchainTokenData } from './offchain.ts'
export { decodeMessage, getMessageVersion, getMessagesInRange } from './requests.ts'
export {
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
  type Logger,
  type MessageInput,
  type OffchainTokenData,
  type VerificationPolicy,
  type VerifierResult,
  type WithLogger,
  CCIPVersion,
  ExecutionState,
  IntentStatus,
  MessageStatus,
} from './types.ts'
export type { WithRetryConfig } from './utils.ts'
export {
  type VerifierCall,
  type VerifierTransport,
  VERIFIER_METHOD,
  grpcWebTransport,
  readVerifier,
} from './verifiers/index.ts'
export {
  MAX_UI_MULTIPLIER,
  UI_MULTIPLIER_ONE,
  bytesToBuffer,
  decodeAddress,
  encodeAddressToAny,
  fromUIAmount,
  getDataBytes,
  getSourceTokenFromExtraData,
  isCantonPartyId,
  isPrintableAscii,
  isSupportedTxHash,
  jsonParse,
  jsonStringify,
  linkAbortSignals,
  resolveTokenDecimals,
  signalToPromise,
  toUIAmount,
  withRetry,
} from './utils.ts'
export {
  type CCIPExplorerLinks,
  type ExplorerLinkType,
  CCIP_EXPLORER_BASE_URL,
  getCCIPExplorerLinks,
  getCCIPExplorerUrl,
} from './explorer.ts'

// errors
export * from './errors/index.ts'
export * from './cct/errors.ts'

// chains
import { AptosChain } from './aptos/index.ts'
export type { UnsignedAptosTx } from './aptos/index.ts'
import { CantonChain } from './canton/index.ts'
import { EVMChain } from './evm/index.ts'
export { type NetworkInfo, ChainFamily, NetworkType, networkInfo } from './networks.ts'
import SELECTORS from './selectors.ts'
export { SELECTORS }
export type { UnsignedEVMTx } from './evm/index.ts'
export {
  type MessageV1,
  type MessageV1TokenTransfer,
  encodeMessageV1,
  encodeTokenTransferV1,
} from './evm/messageCodec.ts'
import { SolanaChain } from './solana/index.ts'
export type { SolanaSentSlice, SolanaSplitMode, UnsignedSolanaTx } from './solana/index.ts'
import { StellarChain } from './stellar/index.ts'
export type { UnsignedStellarTx } from './stellar/index.ts'
import { SuiChain } from './sui/index.ts'
export type { UnsignedSuiTx } from './sui/index.ts'
export type { SuiClientLike } from './sui/client.ts'
export { type SuiGrpcChainClientOptions, SuiGrpcChainClient } from './sui/grpc.ts'
import { TONChain } from './ton/index.ts'
export type { UnsignedTONTx } from './ton/index.ts'
export type {
  CantonCreatedContract,
  PartyId,
  SinglePartySignatures,
  TransactionSigner,
  UnsignedCantonTx,
} from './canton/index.ts'
export type { CantonRpcProvider } from './canton/types.ts'
export { CantonJsonRpcProvider, parsePartyId } from './canton/index.ts'
export {
  type CantonReceiverCheckPackage,
  type CantonReceiverCheckResult,
  checkCantonReceiver,
} from './canton/index.ts'
export {
  type CantonOperationalDefaults,
  CANTON_FEE_TOKEN_CLI_SYMBOLS,
  DEFAULT_CANTON_FEE_TRANSFER_FACTORY_AMOUNT,
  DEFAULT_CANTON_LINK_INSTRUMENT_ID,
  DEFAULT_CANTON_SEND_GAS_LIMIT,
  formatCantonLinkFeeToken,
  resolveCantonSendGasLimit,
} from './canton/defaults.ts'
// Canton authentication (OAuth 2.0: static, clientCredentials, authorizationCode protocol helpers)
export {
  type AccessToken,
  type AnyAuthProvider,
  type AuthConfig as CantonAuthConfig,
  type AuthProvider as CantonAuthProvider,
  type AuthProviderOptions as CantonAuthProviderOptions,
  type AuthorizationCodeAuthConfig,
  type AuthorizationCodeProtocolOptions,
  type AuthorizationRequest,
  type AuthorizationServerMetadata,
  type ClientCredentialsAuthConfig,
  type StaticAuthConfig,
  type ValidatedCallback,
  AuthorizationCodeProvider as CantonAuthorizationCodeProvider,
  CantonAuthType,
  ClientCredentialsProvider as CantonClientCredentialsProvider,
  StaticProvider as CantonStaticProvider,
  buildAuthorizationRequest as buildCantonAuthorizationRequest,
  codeChallengeFromVerifier as cantonCodeChallengeFromVerifier,
  createAuthProvider as createCantonAuthProvider,
  createAuthorizationCodeProvider as createCantonAuthorizationCodeProvider,
  createClientCredentialsProvider as createCantonClientCredentialsProvider,
  createMemoizedTokenFetcher as createCantonMemoizedTokenFetcher,
  createStaticProvider as createCantonStaticProvider,
  exchangeAuthorizationCode as exchangeCantonAuthorizationCode,
  generateCodeVerifier as generateCantonCodeVerifier,
  generateState as generateCantonState,
  getAuthorizationServerMetadata as getCantonAuthorizationServerMetadata,
  isAccessToken as isCantonAccessToken,
  isTokenExpired as isCantonTokenExpired,
  refreshAuthorizationCodeToken as refreshCantonAuthorizationCodeToken,
  resolveAuthorizationCodeConfig as resolveCantonAuthorizationCodeConfig,
  validateAuthorizationCallback as validateCantonAuthorizationCallback,
} from './canton/index.ts'
export { AptosChain, CantonChain, EVMChain, SolanaChain, StellarChain, SuiChain, TONChain }
// use `supportedChains` to override/register derived classes, if needed
export { supportedChains } from './supported-chains.ts'
