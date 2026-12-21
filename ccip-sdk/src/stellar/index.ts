import type { BytesLike } from 'ethers'

import {
  type BlockInfo,
  type ChainContext,
  type ExecuteOpts,
  type GetBalanceOpts,
  type LogFilter,
  type OffRampConfig,
  type OnRampConfig,
  type RegistryTokenConfig,
  type SendMessageOpts,
  type TokenInfo,
  type TokenPoolConfig,
  type TokenPoolConfigOpts,
  type TokenPoolRemote,
  type TokenPoolRemotesOpts,
  Chain,
} from '../chain.ts'
import { CCIPDataFormatUnsupportedError, CCIPNotImplementedError } from '../errors/index.ts'
import type { ExtraArgs } from '../extra-args.ts'
import type { LeafHasher } from '../hasher/common.ts'
import { type NetworkInfo, ChainFamily } from '../networks.ts'
import { getAddressBytes } from '../shared/codec.ts'
import { supportedChains } from '../supported-chains.ts'
import type {
  CCIPExecution,
  CCIPMessage,
  CCIPRequest,
  CCIPVersion,
  ChainLog,
  ChainTransaction,
  CommitReport,
  ExecutionReceipt,
  Lane,
  LeanNumbers,
  WithLogger,
} from '../types.ts'
import { isStrkey, renderStellarAddress } from './strkey.ts'
import type { UnsignedStellarTx } from './types.ts'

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

  constructor(network: NetworkInfo<typeof ChainFamily.Stellar>, ctx?: ChainContext) {
    super(network, ctx)
  }

  static async fromUrl(_url: string, _ctx?: ChainContext): Promise<StellarChain> {
    throw new CCIPNotImplementedError('StellarChain.fromUrl')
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
    _address: string,
  ): Promise<[type: string, version: string, typeAndVersion: string, suffix?: string]> {
    throw new CCIPNotImplementedError('StellarChain.typeAndVersion')
  }

  async getOnRampConfig(
    _onRamp: string,
    _destChainSelector: bigint,
    _opts?: { version?: CCIPVersion },
  ): Promise<OnRampConfig> {
    throw new CCIPNotImplementedError('StellarChain.getOnRampConfig')
  }

  async getOffRampConfig(_offRamp: string, _sourceChainSelector: bigint): Promise<OffRampConfig> {
    throw new CCIPNotImplementedError('StellarChain.getOffRampConfig')
  }

  async getNativeTokenForRouter(_router: string): Promise<string> {
    throw new CCIPNotImplementedError('StellarChain.getNativeTokenForRouter')
  }

  async getOffRampsForRouter(_router: string, _sourceChainSelector: bigint): Promise<string[]> {
    throw new CCIPNotImplementedError('StellarChain.getOffRampsForRouter')
  }

  async getOnRampForRouter(_router: string, _destChainSelector: bigint): Promise<string> {
    throw new CCIPNotImplementedError('StellarChain.getOnRampForRouter')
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
