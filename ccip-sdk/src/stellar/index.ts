import { type Address, scValToNative, xdr } from '@stellar/stellar-sdk'
import { type BytesLike, keccak256 } from 'ethers'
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
  CCIPLogsRequiresStartError,
  CCIPNotImplementedError,
  CCIPVersionUnsupportedError,
} from '../errors/index.ts'
import type { CCIPMessage_V2_0 } from '../evm/messages.ts'
import type { ExtraArgs } from '../extra-args.ts'
import type { LeafHasher } from '../hasher/common.ts'
import { decodeMessageV1 } from '../messages.ts'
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
  type ExecutionState,
  type Lane,
  type LeanNumbers,
  type WithLogger,
  CCIPVersion,
} from '../types.ts'
import { decodeAddress, parseTypeAndVersion, sleep } from '../utils.ts'
import { SorobanClient } from './client.ts'
import {
  OFFRAMP_EXEC_STATE_CHANGED_TOPIC,
  ONRAMP_CCIP_MESSAGE_SENT_TOPIC,
  parseCCIPMessageSentEvent,
  parseExecStateChangedEvent,
  renderContractId,
} from './events.ts'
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
import { encodeAccountStrkey, isStrkey, renderStellarAddress } from './strkey.ts'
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
    this.getTokenInfo = memoize(this.getTokenInfo.bind(this))
  }

  // D2: the RPC's passphrase pins the chain id; it must resolve to a registered network
  static async fromUrl(url: string, ctx?: ChainContext): Promise<StellarChain> {
    const client = await SorobanClient.fromUrl(url)
    const network = networkInfo(client.chainId) as NetworkInfo<typeof ChainFamily.Stellar>
    return new this(client, network, ctx)
  }

  static decodeMessage(log: Pick<ChainLog, 'data' | 'topics'>): CCIPMessage | undefined {
    if (log.topics[0] !== ONRAMP_CCIP_MESSAGE_SENT_TOPIC || typeof log.data !== 'string')
      return undefined
    try {
      const event = parseCCIPMessageSentEvent(xdr.ScVal.fromXDR(log.data, 'base64'))
      const encodedMessage = '0x' + event.encodedMessage
      // the shared MessageV1 codec renders the wire's XDR address fields via the width table;
      // V2_0 shape: messageNumber → sequenceNumber, tokenTransfer → tokenAmounts
      const { tokenTransfer, ...rest } = decodeMessageV1(encodedMessage)
      return {
        ...rest,
        messageId: keccak256(encodedMessage),
        sequenceNumber: rest.messageNumber,
        tokenAmounts: tokenTransfer,
        encodedMessage,
        feeToken: event.feeToken,
        // the total fee pulled by the Router is the sum of the per-verifier receipts
        feeTokenAmount: event.receipts.reduce((sum, r) => sum + r.feeTokenAmount, 0n),
        verifierBlobs: event.verifierBlobs,
        receipts: event.receipts,
      } as unknown as CCIPMessage_V2_0
    } catch {
      return undefined
    }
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

  static decodeReceipt(log: Pick<ChainLog, 'data' | 'topics'>): ExecutionReceipt | undefined {
    if (log.topics[0] !== OFFRAMP_EXEC_STATE_CHANGED_TOPIC || typeof log.data !== 'string')
      return undefined
    try {
      const event = parseExecStateChangedEvent(xdr.ScVal.fromXDR(log.data, 'base64'))
      return {
        messageId: '0x' + event.messageId,
        sequenceNumber: event.sequenceNumber,
        state: event.state as ExecutionState,
        sourceChainSelector: event.sourceChainSelector,
        messageHash: '0x' + event.messageId,
        ...(event.returnData && { returnData: '0x' + event.returnData }),
      }
    } catch {
      return undefined
    }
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

  async getBlockInfo(block: number | bigint | 'finalized' | 'latest'): Promise<BlockInfo> {
    // ledgers finalize on close: latest == finalized; no getLedger RPC for numeric blocks
    if (typeof block !== 'string')
      throw new CCIPNotImplementedError('StellarChain.getBlockInfo: numeric block')
    return this.client.getLatestLedger()
  }

  async getTransaction(hash: string): Promise<ChainTransaction> {
    const tx = await this.client.getTransaction(hash)
    const logs: ChainLog[] = []
    const meta = tx.resultMetaXdr as unknown as {
      v4?: { operations?: { events?: unknown[] }[] }
    }
    let index = 0
    for (const op of meta.v4?.operations ?? [])
      for (const ev of (op.events ?? []) as {
        contractId?: Parameters<typeof Address.fromScAddress>[0]
        body?: { v0?: { topics: xdr.ScVal[]; data: xdr.ScVal } }
      }[]) {
        if (!ev.body?.v0) continue
        logs.push({
          address: renderContractId(ev.contractId),
          topics: ev.body.v0.topics.map((t) => String(scValToNative(t))),
          data: ev.body.v0.data.toXDR('base64'),
          blockNumber: tx.ledger,
          blockTimestamp: tx.createdAt,
          transactionHash: tx.txHash,
          index: index++,
        })
      }
    // envelope source account → the sender's account strkey (MuxedAccountEd25519 arm)
    const sourceAccount = (
      tx.envelopeXdr as { v1?: { tx?: { sourceAccount?: { ed25519?: { value: Uint8Array } } } } }
    ).v1?.tx?.sourceAccount
    return {
      hash: tx.txHash,
      logs,
      blockNumber: tx.ledger,
      timestamp: tx.createdAt,
      from: sourceAccount?.ed25519?.value
        ? encodeAccountStrkey(sourceAccount.ed25519.value)
        : renderContractId(sourceAccount),
    }
  }

  async *getLogs(opts: LeanNumbers<LogFilter>): AsyncIterableIterator<ChainLog> {
    const { address, topics } = opts
    let startLedger = opts.startBlock != null ? Number(opts.startBlock) : undefined
    if (opts.since?.blockNumber != null)
      startLedger =
        startLedger == null
          ? Number(opts.since.blockNumber)
          : Math.max(startLedger, Number(opts.since.blockNumber))
    if (startLedger == null && opts.startTime != null) {
      // ledgers close every ~5s: estimate the start ledger back from the latest close time
      const latest = await this.client.getLatestLedger()
      startLedger = Math.max(
        1,
        latest.number - Math.ceil((latest.timestamp - Number(opts.startTime)) / 5),
      )
    }
    if (startLedger == null) throw new CCIPLogsRequiresStartError()
    let endLedger =
      opts.endBlock != null ? Number(opts.endBlock) : (await this.client.getLatestLedger()).number
    // the base and requests.ts pass generic topic names; map them to the family topics
    const mapTopic = (t: string): string[] =>
      t === 'ExecutionStateChanged'
        ? [OFFRAMP_EXEC_STATE_CHANGED_TOPIC]
        : t === 'CCIPMessageSent'
          ? [ONRAMP_CCIP_MESSAGE_SENT_TOPIC]
          : t === 'CCIPSendRequested'
            ? [] // 1.6 EVM-only
            : [t]
    const topicSymbols = (topics ?? []).flatMap((t) =>
      t == null ? [] : Array.isArray(t) ? t.flatMap(mapTopic) : mapTopic(t),
    )
    const cancel$ = opts.watch instanceof Promise ? opts.watch : undefined
    for (;;) {
      for await (const ev of this.client.getEventsInRange({
        startLedger,
        endLedger,
        contractIds: address ? [address] : undefined,
        topicSymbols: topicSymbols.length ? topicSymbols : undefined,
      })) {
        if (
          opts.since?.blockNumber != null &&
          ev.ledger === Number(opts.since.blockNumber) &&
          opts.since.index != null &&
          ev.index <= Number(opts.since.index)
        )
          continue
        yield {
          address: ev.contractId,
          topics: ev.topics,
          data: ev.valueXdr,
          blockNumber: ev.ledger,
          // ledgerCloseTime arrives as an ISO string on the RPC, seconds-since-epoch in fixtures
          blockTimestamp: ev.ledgerCloseTime
            ? Math.floor(
                (Number.isNaN(Number(ev.ledgerCloseTime))
                  ? Date.parse(ev.ledgerCloseTime)
                  : Number(ev.ledgerCloseTime) * 1000) / 1000,
              )
            : 0,
          transactionHash: ev.txHash,
          index: ev.index,
        }
      }
      if (!opts.watch || this.abort.aborted) return
      const wake = await Promise.race([
        sleep(5_000).then(() => 'tick' as const),
        ...(cancel$ ? [cancel$.then(() => 'cancel' as const)] : []),
      ])
      if (wake === 'cancel') return
      startLedger = endLedger + 1
      endLedger = (await this.client.getLatestLedger()).number
    }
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

  async getTokenInfo(token: string): Promise<TokenInfo> {
    // SEP-41 metadata views; name is best-effort (EVM parity for view-less tokens)
    const [symbol, decimals, name] = await Promise.all([
      this.client.view(token, 'symbol').then(stringFromScVal),
      this.client.view(token, 'decimals').then(u32FromScVal),
      this.client
        .view(token, 'name')
        .then(stringFromScVal)
        .catch(() => undefined),
    ])
    return { symbol, decimals, ...(name && { name }) }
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
