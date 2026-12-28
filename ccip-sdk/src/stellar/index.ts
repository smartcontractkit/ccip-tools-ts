import type { BytesLike } from 'ethers'
import { memoize } from 'micro-memoize'

import {
  type BlockInfo,
  type ChainContext,
  type ExecuteOpts,
  type GetBalanceOpts,
  type LogFilter,
  type RegistryTokenConfig,
  type SendMessageOpts,
  type TokenInfo,
  type TokenPoolConfig,
  type TokenPoolConfigOpts,
  type TokenPoolRemote,
  type TokenPoolRemotesOpts,
  Chain,
} from '../chain.ts'
import {
  CCIPDataFormatUnsupportedError,
  CCIPNotImplementedError,
  CCIPVersionUnsupportedError,
} from '../errors/index.ts'
import type { ExtraArgs } from '../extra-args.ts'
import type { LeafHasher } from '../hasher/common.ts'
import { type NetworkInfo, ChainFamily, networkInfo } from '../networks.ts'
import { getAddressBytes } from '../shared/codec.ts'
import { supportedChains } from '../supported-chains.ts'
import {
  type CCIPExecution,
  type CCIPMessage,
  type CCIPRequest,
  type ChainLog,
  type ChainTransaction,
  type CommitReport,
  type ExecutionReceipt,
  type Lane,
  type LeanNumbers,
  type WithLogger,
  CCIPVersion,
} from '../types.ts'
import { decodeAddress, parseTypeAndVersion } from '../utils.ts'
import { SorobanClient } from './client.ts'
import {
  addressFromScVal,
  boolFromScVal,
  bytesFromScVal,
  i128FromScVal,
  mapToObject,
  stringFromScVal,
  u32FromScVal,
  u64FromScVal,
  u64ToScVal,
  vecFromScVal,
} from './scval.ts'
import { isStrkey, renderStellarAddress } from './strkey.ts'
import type { StellarOffRampConfig, StellarOnRampConfig, UnsignedStellarTx } from './types.ts'

/**
 * Stellar chain family (CCIP 2.0 only). Scaffold: methods throw until the codec and client
 * phases land (docs/adding-stellar-chain.md); registration works without @stellar/stellar-sdk.
 */
export class StellarChain extends Chain<typeof ChainFamily.Stellar> {
  // Auto-register when the module is evaluated; `??=` keeps a class registered before
  static {
    supportedChains[ChainFamily.Stellar] ??= StellarChain
  }

  static readonly family = ChainFamily.Stellar
  static readonly decimals = 7

  protected readonly client: SorobanClient

  constructor(
    client: SorobanClient,
    network: NetworkInfo<typeof ChainFamily.Stellar>,
    ctx?: ChainContext,
  ) {
    super(network, ctx)
    this.client = client
    this.typeAndVersion = memoize(this.typeAndVersion.bind(this))
    this.getOnRampForRouter = memoize(this.getOnRampForRouter.bind(this))
    this.getOffRampsForRouter = memoize(this.getOffRampsForRouter.bind(this))
    this.getOnRampConfig = memoize(this.getOnRampConfig.bind(this))
    this.getOffRampConfig = memoize(this.getOffRampConfig.bind(this))
  }

  // D2: the RPC's passphrase pins the chain id; it must resolve to a registered network
  static async fromUrl(url: string, ctx?: ChainContext): Promise<StellarChain> {
    const client = await SorobanClient.fromUrl(url)
    const network = networkInfo(client.chainId) as NetworkInfo<typeof ChainFamily.Stellar>
    return new this(client, network, ctx)
  }

  static decodeMessage(_log: Pick<ChainLog, 'data'>): CCIPMessage | undefined {
    return undefined
  }

  static decodeExtraArgs(_extraArgs: BytesLike): undefined {
    return undefined
  }

  static encodeExtraArgs(_extraArgs: ExtraArgs): string {
    throw new CCIPNotImplementedError('StellarChain.encodeExtraArgs')
  }

  static decodeCommits(_log: Pick<ChainLog, 'data'>, _lane?: Lane): CommitReport[] | undefined {
    return undefined
  }

  static decodeReceipt(_log: Pick<ChainLog, 'data'>): ExecutionReceipt | undefined {
    return undefined
  }

  static getAddress(bytes: BytesLike): string {
    if (typeof bytes === 'string' && isStrkey(bytes)) return bytes
    const rendered = renderStellarAddress(getAddressBytes(bytes))
    if (rendered == null) throw new CCIPDataFormatUnsupportedError(bytes)
    return rendered
  }

  static isTxHash(v: unknown): v is string {
    return typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
  }

  static getDestLeafHasher(_lane: Lane, _ctx?: WithLogger): LeafHasher {
    throw new CCIPNotImplementedError('StellarChain.getDestLeafHasher')
  }

  // 2.0-only family: the OffRamp validates the delivery on-chain; no local preflight yet
  override async checkExecute(
    _opts: Parameters<Chain<typeof ChainFamily.Stellar>['checkExecute']>[0],
  ): Promise<true> {
    return true
  }

  async getBlockInfo(_block: number | bigint | 'finalized' | 'latest'): Promise<BlockInfo> {
    throw new CCIPNotImplementedError('StellarChain.getBlockInfo')
  }

  async getTransaction(_hash: string): Promise<ChainTransaction> {
    throw new CCIPNotImplementedError('StellarChain.getTransaction')
  }

  getLogs(_opts: LeanNumbers<LogFilter>): AsyncIterableIterator<ChainLog> {
    throw new CCIPNotImplementedError('StellarChain.getLogs')
  }

  async typeAndVersion(
    address: string,
  ): Promise<[type: string, version: string, typeAndVersion: string, suffix?: string]> {
    // lenient parse: current contracts report e.g. "Router-dev 2.0.0" (suffix being removed)
    return parseTypeAndVersion(stringFromScVal(await this.client.view(address, 'type_and_version')))
  }

  async getOnRampConfig(
    onRamp: string,
    destChainSelector: bigint,
    opts?: { version?: CCIPVersion },
  ): Promise<StellarOnRampConfig> {
    // 2.0-only family: --lane-version must ask for 2.0 or nothing
    if (opts?.version && opts.version !== CCIPVersion.V2_0)
      throw new CCIPVersionUnsupportedError(opts.version)
    const [dynamic, dest, [, , typeAndVersion]] = await Promise.all([
      this.client.view(onRamp, 'get_dynamic_config').then(mapToObject),
      this.client
        .view(onRamp, 'get_dest_chain_config', u64ToScVal(destChainSelector))
        .then(mapToObject),
      this.typeAndVersion(onRamp),
    ])
    const feeQuoter = addressFromScVal(dynamic.fee_quoter!)
    const [fqStatic, fqDest, [, , fqTypeAndVersion]] = await Promise.all([
      this.client.view(feeQuoter, 'get_static_config').then(mapToObject),
      this.client
        .view(feeQuoter, 'get_dest_chain_config', u64ToScVal(destChainSelector))
        .then(mapToObject),
      this.typeAndVersion(feeQuoter),
    ])
    const destFamily = networkInfo(destChainSelector).family
    return {
      typeAndVersion,
      destChainSelector,
      router: addressFromScVal(dest.router!),
      feeQuoter,
      feeAggregator: addressFromScVal(dynamic.fee_aggregator!),
      addressBytesLength: u32FromScVal(dest.address_bytes_length!),
      tokenReceiverAllowed: boolFromScVal(dest.token_receiver_allowed!),
      messageNetworkFeeUsdCents: u32FromScVal(dest.message_network_fee_usd_cents!),
      tokenNetworkFeeUsdCents: u32FromScVal(dest.token_network_fee_usd_cents!),
      baseExecutionGasCost: u32FromScVal(dest.base_execution_gas_cost!),
      executionFeeUsdCents: u32FromScVal(dest.execution_fee_usd_cents!),
      defaultExecutor: addressFromScVal(dest.default_executor!),
      laneMandatedCCVs: vecFromScVal(dest.lane_mandated_ccvs!).map(addressFromScVal),
      defaultCCVs: vecFromScVal(dest.default_ccvs!).map(addressFromScVal),
      offRamp: decodeAddress(bytesFromScVal(dest.off_ramp!), destFamily),
      feeQuoterConfig: {
        maxFeeJuelsPerMsg: i128FromScVal(fqStatic.max_fee_juels_per_msg!),
        linkToken: addressFromScVal(fqStatic.link_token!),
        isEnabled: boolFromScVal(fqDest.is_enabled!),
        maxDataBytes: u32FromScVal(fqDest.max_data_bytes!),
        maxPerMsgGasLimit: u32FromScVal(fqDest.max_per_msg_gas_limit!),
        destGasOverhead: u32FromScVal(fqDest.dest_gas_overhead!),
        destGasPerPayloadByte: u32FromScVal(fqDest.dest_gas_per_payload_byte!),
        defaultTokenFeeUsd: u32FromScVal(fqDest.default_token_fee_usd!),
        defaultTokenDestGas: u32FromScVal(fqDest.default_token_dest_gas!),
        defaultTxGasLimit: u32FromScVal(fqDest.default_tx_gas_limit!),
        networkFeeUsdCents: u32FromScVal(fqDest.network_fee_usd_cents!),
        linkPremiumPercent: u32FromScVal(fqDest.link_premium_percent!),
        typeAndVersion: fqTypeAndVersion,
      },
    }
  }

  async getOffRampConfig(
    offRamp: string,
    sourceChainSelector: bigint,
  ): Promise<StellarOffRampConfig> {
    const [staticCfg, source, [, , typeAndVersion]] = await Promise.all([
      this.client.view(offRamp, 'get_static_config').then(mapToObject),
      this.client
        .view(offRamp, 'get_source_chain_config', u64ToScVal(sourceChainSelector))
        .then(mapToObject),
      this.typeAndVersion(offRamp),
    ])
    const sourceFamily = networkInfo(sourceChainSelector).family
    const rmnProxy = addressFromScVal(staticCfg.rmn_proxy!)
    return {
      localChainSelector: u64FromScVal(staticCfg.chain_selector!),
      rmnProxy,
      rmn: addressFromScVal(await this.client.view(rmnProxy, 'get_rmn')),
      tokenAdminRegistry: addressFromScVal(staticCfg.token_admin_registry!),
      typeAndVersion,
      sourceChainSelector,
      router: addressFromScVal(source.router!),
      isEnabled: boolFromScVal(source.is_enabled!),
      onRamps: vecFromScVal(source.on_ramps!).map((b) =>
        decodeAddress(bytesFromScVal(b), sourceFamily),
      ),
      defaultCCVs: vecFromScVal(source.default_ccvs!).map(addressFromScVal),
      laneMandatedCCVs: vecFromScVal(source.lane_mandated_ccvs!).map(addressFromScVal),
    }
  }

  async getNativeTokenForRouter(_router: string): Promise<string> {
    throw new CCIPNotImplementedError('StellarChain.getNativeTokenForRouter')
  }

  async getOffRampsForRouter(router: string, sourceChainSelector: bigint): Promise<string[]> {
    const entries = vecFromScVal(await this.client.view(router, 'get_offramps'))
    return entries
      .map(mapToObject)
      .filter((e) => u64FromScVal(e.source_chain_selector!) === sourceChainSelector)
      .map((e) => addressFromScVal(e.offramp!))
  }

  async getOnRampForRouter(router: string, destChainSelector: bigint): Promise<string> {
    return addressFromScVal(
      await this.client.view(router, 'get_onramp', u64ToScVal(destChainSelector)),
    )
  }

  async getTokenInfo(_token: string): Promise<TokenInfo> {
    throw new CCIPNotImplementedError('StellarChain.getTokenInfo')
  }

  async getBalance(_opts: GetBalanceOpts): Promise<bigint> {
    throw new CCIPNotImplementedError('StellarChain.getBalance')
  }

  async getTokenAdminRegistryFor(_address: string, _destChainSelector?: bigint): Promise<string> {
    throw new CCIPNotImplementedError('StellarChain.getTokenAdminRegistryFor')
  }

  async getFee(_opts: Omit<SendMessageOpts, 'approveMax'>): Promise<bigint> {
    throw new CCIPNotImplementedError('StellarChain.getFee')
  }

  async generateUnsignedSendMessage(
    _opts: SendMessageOpts & { sender: string },
  ): Promise<UnsignedStellarTx> {
    throw new CCIPNotImplementedError('StellarChain.generateUnsignedSendMessage')
  }

  async sendMessage(
    _opts: SendMessageOpts & { wallet: unknown; txGasLimit?: number },
  ): Promise<CCIPRequest> {
    throw new CCIPNotImplementedError('StellarChain.sendMessage')
  }

  async generateUnsignedExecute(
    _opts: ExecuteOpts & { payer: string },
  ): Promise<UnsignedStellarTx> {
    throw new CCIPNotImplementedError('StellarChain.generateUnsignedExecute')
  }

  async execute(_opts: ExecuteOpts & { wallet: unknown }): Promise<CCIPExecution> {
    throw new CCIPNotImplementedError('StellarChain.execute')
  }

  async getSupportedTokens(_address: string, _opts?: { page?: number }): Promise<string[]> {
    throw new CCIPNotImplementedError('StellarChain.getSupportedTokens')
  }

  async getRegistryTokenConfig(_registry: string, _token: string): Promise<RegistryTokenConfig> {
    throw new CCIPNotImplementedError('StellarChain.getRegistryTokenConfig')
  }

  async getTokenPoolConfig(
    _tokenPool: string,
    _opts?: TokenPoolConfigOpts,
  ): Promise<TokenPoolConfig> {
    throw new CCIPNotImplementedError('StellarChain.getTokenPoolConfig')
  }

  async getTokenPoolRemotes(
    _tokenPool: string,
    _remoteChainSelector?: bigint,
    _opts?: TokenPoolRemotesOpts,
  ): Promise<Record<string, TokenPoolRemote>> {
    throw new CCIPNotImplementedError('StellarChain.getTokenPoolRemotes')
  }

  async getFeeTokens(_router: string): Promise<Record<string, TokenInfo>> {
    throw new CCIPNotImplementedError('StellarChain.getFeeTokens')
  }
}

export type { UnsignedStellarTx } from './types.ts'
