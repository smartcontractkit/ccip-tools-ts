import { type BytesLike, formatUnits, hexlify, randomBytes } from 'ethers'
import type { Simplify } from 'type-fest'

import type { Chain } from './chain.ts'
import {
  CCIPContractTypeInvalidError,
  CCIPMethodUnsupportedError,
  CCIPOnRampRequiredError,
  CCIPSourcePoolRevertError,
  CCIPTokenDecimalsInsufficientError,
  CCIPTokenNotInRegistryError,
} from './errors/index.ts'
import type { CCIPMessage_V2_0 } from './evm/messages.ts'
import { discoverOffRamp } from './execution.ts'
import type { FinalityRequested } from './extra-args.ts'
import { ChainFamily, networkInfo } from './networks.ts'
import { buildMessageForDest } from './requests.ts'
import type { CCIPMessage_V1_6_Solana } from './solana/types.ts'
import {
  type CCIPMessage,
  type MessageInput,
  type OffchainTokenData,
  CCIPVersion,
} from './types.ts'
import {
  getAddressBytes,
  getDataBytes,
  getSourceDecimalsFromExtraData,
  resolveTokenDecimals,
  scaleDecimals,
} from './utils.ts'

/**
 * A subset of {@link MessageInput} for estimating receive execution gas.
 */
export type EstimateMessageInput = Simplify<
  Pick<CCIPMessage, 'receiver' | 'sourceChainSelector'> &
    Partial<Pick<MessageInput, 'data'>> &
    Partial<
      Pick<
        CCIPMessage_V2_0,
        | 'messageId'
        | 'sender'
        | 'onRampAddress'
        | 'offRampAddress'
        | 'finality'
        | 'destBlob'
        | 'ccipReceiveGasLimit'
      >
    > &
    Partial<
      Pick<CCIPMessage_V1_6_Solana, 'tokenReceiver' | 'accounts' | 'accountIsWritableBitmap'>
    > & {
      /** Legacy V2 receiver gas limit of a pre-send message (decoded messages carry it top-level). */
      gasLimit?: number | bigint
      /** Solana receiver compute units of a pre-send message. */
      computeUnits?: number | bigint
      /** Legacy V2 out-of-order execution flag of a pre-send message. */
      allowOutOfOrderExecution?: boolean
      /**
       * optional tokenAmounts; `amount` with either source `token` (as in MessageInput) or
       * `{ sourceTokenAddress?, sourcePoolAddress, destTokenAddress }` (as in v1.5..v2.0 tokenAmounts)
       * can be provided
       */
      tokenAmounts?: readonly ({
        amount: bigint
        extraData?: string
      } & (
        | { token: string }
        | {
            sourceTokenAddress?: string
            sourcePoolAddress: string
            destTokenAddress: string
            /** per-token receiver (v2.0 `TokenTransferV1.tokenReceiver`), when known */
            tokenReceiver?: string
          }
      ))[]
      /**
       * Message-level `GenericExtraArgsV3.tokenArgs` — the OnRamp passes it through to
       * `IPoolV2.lockOrBurn`, so pools/hooks branching on it must see the same value here.
       * Empty for legacy V1/V2 extraArgs.
       */
      tokenArgs?: string
      /**
       * Message-level `GenericExtraArgsV3.executorArgs` of a message not sent yet: its
       * destination-specific args, which the OnRamp signs as the message's `destBlob` (to Solana,
       * an `SVMExecutorArgsV1` with the receiver's accounts and how to deliver its tokens).
       */
      executorArgs?: string
      /**
       * Offchain token data (CCTP attestations, bridge proofs), index-aligned with
       * `tokenAmounts`. Only exists post-send — fetch with `source.getOffchainTokenData(request)`
       * when estimating for an already-sent message (e.g. manual execution); enables the
       * destination preflight for pools whose `releaseOrMint` consumes it.
       */
      offchainTokenData?: readonly OffchainTokenData[]
    }
>

/** An address-ish value is set when it's non-empty and not all zeros (the OnRamp's rule). */
function isNonZeroAddress(value: string | undefined): value is string {
  if (!value) return false
  try {
    return getAddressBytes(value).some((b) => b !== 0)
  } catch {
    return true // not an encoding we can decode: let the dest family validate it
  }
}

/**
 * OffRamp of the OnRamp's default lane, for a message not sent yet (no message shape to give the
 * lane version): the lane messages are sent over. That is the OnRamp's own version, e.g. 2.0 for a
 * Solana 2.0 Router that also serves 1.6 lanes, unless its default lane config reports another
 * `laneVersion` (a Solana 2.0 lane in testing, with its sender allowlist enabled, is sent as 1.6).
 */
async function discoverDefaultOffRamp(source: Chain, dest: Chain, onRamp: string) {
  let version = (await source.typeAndVersion(onRamp))[1] as CCIPVersion
  if (version >= CCIPVersion.V2_0) {
    const config = await source.getOnRampConfig(onRamp, dest.network.chainSelector)
    version = (config as { laneVersion?: CCIPVersion }).laneVersion ?? version
  }
  return discoverOffRamp(source, dest, { onRamp, version }, source)
}

/**
 * Options for {@link estimateReceiveExecution} function.
 */
export type EstimateReceiveExecutionOpts = {
  /** Source chain instance (for token data retrieval) */
  source: Chain
  /** Dest chain instance (for token and execution simulation) */
  dest: Chain
  /** source router or onRamp, or dest offRamp contract address */
  routerOrRamp: string
  /** message to be simulated */
  message: Omit<EstimateMessageInput, 'sourceChainSelector'>
}

/**
 * Candidate message for {@link Chain.getRequiredCCVs} — the fields the destination OffRamp
 * `getCCVsForMessage` resolver reads. `destTokenAmounts` are the already-resolved destination token
 * amounts (as produced by {@link getDestTokenAmount}).
 */
export type GetRequiredCCVsMessage = {
  sourceChainSelector: bigint
  receiver: string
  finality?: FinalityRequested
  sender?: string
  data?: BytesLike
  ccipReceiveGasLimit?: number | bigint
  gasLimit?: number | bigint
  destTokenAmounts?: readonly {
    token?: string
    destTokenAddress?: string
    amount: bigint
    extraData?: string
  }[]
}

/** Resolved CCV requirements returned by {@link Chain.getRequiredCCVs}. */
export type GetRequiredCCVsResult = {
  requiredCCVs: readonly string[]
  optionalCCVs: readonly string[]
  optionalThreshold: number
}

/**
 * Map source token to its pool address and destination token address.
 *
 * Resolves token routing by querying the TokenAdminRegistry and TokenPool
 * to find the corresponding destination chain token.
 *
 * @param opts - options to convert source to dest token addresses
 * @returns Extended token amount with `sourcePoolAddress`, `sourceTokenAddress`, and `destTokenAddress`
 *
 * @throws {@link CCIPTokenNotInRegistryError} if token is not registered in TokenAdminRegistry
 *
 * @example
 * ```typescript
 * import { sourceToDestTokenAddresses, EVMChain } from '@chainlink/ccip-sdk'
 *
 * const source = await EVMChain.fromUrl('https://rpc.sepolia.org')
 * const tokenAmount = await sourceToDestTokenAddresses({
 *   source,
 *   onRamp: '0xOnRamp...',
 *   destChainSelector: 14767482510784806043n,
 *   sourceTokenAmount: { token: '0xLINK...', amount: 1000000000000000000n },
 * })
 * console.log(`Pool: ${tokenAmount.sourcePoolAddress}`)
 * console.log(`Dest token: ${tokenAmount.destTokenAddress}`)
 * ```
 */
export async function sourceToDestTokenAddresses<S extends { token: string }>({
  source,
  onRamp,
  destChainSelector,
  sourceTokenAmount,
}: {
  /** Source chain instance */
  source: Chain
  /** OnRamp contract address */
  onRamp: string
  /** Destination chain selector */
  destChainSelector: bigint
  /** Token amount object containing `token` and `amount` */
  sourceTokenAmount: S
}): Promise<
  S & {
    sourcePoolAddress: string
    sourceTokenAddress: string
    destTokenAddress: string
  }
> {
  const tokenAdminRegistry = await source.getTokenAdminRegistryFor(onRamp, destChainSelector)
  const sourceTokenAddress = sourceTokenAmount.token
  const { tokenPool: sourcePoolAddress } = await source.getRegistryTokenConfig(
    tokenAdminRegistry,
    sourceTokenAddress,
  )
  if (!sourcePoolAddress)
    throw new CCIPTokenNotInRegistryError(sourceTokenAddress, tokenAdminRegistry)
  const remotes = await source.getTokenPoolRemotes(sourcePoolAddress, destChainSelector, {
    token: sourceTokenAddress,
  })
  return {
    ...sourceTokenAmount,
    sourcePoolAddress,
    sourceTokenAddress,
    destTokenAddress: remotes[networkInfo(destChainSelector).name]!.remoteToken,
  }
}

/**
 * If given a `{token, amount}` and no `source` (e.g. when called from Chain.estimateReceiveExecution),
 * assume it's already a dest tokenAmount and return as-is.
 * Otherwise, if given a source tokenAmount, resolve the corresponding destTokenAddress and adjust
 * the amount for decimals difference.
 * @param opts - options to get destination token amount
 * @returns dest `token` and adjusted `amount` for the given source token amount
 */
export async function getDestTokenAmount({
  source,
  onRamp,
  dest,
  offRamp,
  tokenAmount,
}: {
  source?: Chain
  onRamp?: string
  dest: Chain
  /** dest OffRamp — resolves the dest pool from the dest registry when the source can't */
  offRamp?: string
  tokenAmount: NonNullable<EstimateMessageInput['tokenAmounts']>[number]
}): Promise<{ token: string; amount: bigint }> {
  let sourceTokenAddress, sourcePoolAddress, destTokenAddress
  if ('destTokenAddress' in tokenAmount) {
    ;({ destTokenAddress, sourcePoolAddress, sourceTokenAddress } = tokenAmount)
  } else if (!source) return tokenAmount // if we don't have a source, assume we were already given a dest `{token, amount}`
  else {
    ;({ destTokenAddress, sourceTokenAddress, sourcePoolAddress } =
      await sourceToDestTokenAddresses({
        source,
        onRamp: onRamp!,
        destChainSelector: dest.network.chainSelector,
        sourceTokenAmount: tokenAmount,
      }))
  }

  // dest decimals: the token's own (optional) view, else the dest pool's declared decimals
  // (the pool resolved from the destination TokenAdminRegistry via the offRamp, exactly as
  // checkExecute resolves it — the registered pool is the one that will actually convert),
  // else the family default — see resolveTokenDecimals
  const destDecimals = await resolveTokenDecimals(dest, destTokenAddress, async () => {
    if (!offRamp) return undefined
    const registry = await dest.getTokenAdminRegistryFor(offRamp)
    return (await dest.getRegistryTokenConfig(registry, destTokenAddress)).tokenPool
  })
  // source decimals: the extraData declaration (the source pool's destPoolData) first; else
  // the same internal chain as the dest side — the source token's own (optional) view, else
  // its pool's declared decimals, else the family default — see resolveTokenDecimals
  const sourceDecimals =
    getSourceDecimalsFromExtraData(tokenAmount.extraData) ??
    (source
      ? await resolveTokenDecimals(
          source,
          sourceTokenAddress ?? (await source.getTokenForTokenPool(sourcePoolAddress)),
          sourcePoolAddress,
        )
      : destDecimals)

  const destAmount = scaleDecimals(tokenAmount.amount, sourceDecimals, destDecimals)
  if (destAmount === 0n)
    throw new CCIPTokenDecimalsInsufficientError(
      destTokenAddress,
      destDecimals,
      dest.network.name,
      formatUnits(tokenAmount.amount, sourceDecimals),
    )

  return { token: destTokenAddress, amount: destAmount }
}

/**
 * Estimate CCIP gasLimit needed to execute a request on a contract receiver.
 *
 * @param opts - {@link EstimateReceiveExecutionOpts} for estimation
 * @returns Estimated execution gas (base transaction cost subtracted)
 *
 * @throws {@link CCIPMethodUnsupportedError} if dest chain doesn't support estimation
 * @throws {@link CCIPContractTypeInvalidError} if routerOrRamp is not a valid contract type
 * @throws {@link CCIPTokenDecimalsInsufficientError} if dest token has insufficient decimals
 * @throws {@link CCIPOnRampRequiredError} if no OnRamp found for the given OffRamp and source chain
 *
 * @example
 * ```typescript
 * import { estimateReceiveExecution, EVMChain } from '@chainlink/ccip-sdk'
 *
 * const source = await EVMChain.fromUrl('https://rpc.sepolia.org')
 * const dest = await EVMChain.fromUrl('https://rpc.fuji.avax.network')
 *
 * const gasLimit = await estimateReceiveExecution({
 *   source,
 *   dest,
 *   routerOrRamp: '0xRouter...',
 *   message: {
 *     sender: '0x...',
 *     receiver: '0x...',
 *     data: '0x...',
 *     tokenAmounts: [],
 *   },
 * })
 * console.log('Estimated gas:', gasLimit)
 * ```
 */
export async function estimateReceiveExecution({
  source,
  dest,
  routerOrRamp,
  message,
}: EstimateReceiveExecutionOpts) {
  let onRamp: string, offRamp: string
  if (message.onRampAddress) onRamp = message.onRampAddress
  if (message.offRampAddress) offRamp = message.offRampAddress
  if (!onRamp! || !offRamp!)
    try {
      const [type] = await source.typeAndVersion(routerOrRamp)
      if (!type.includes('OnRamp'))
        onRamp = await source.getOnRampForRouter(routerOrRamp, dest.network.chainSelector)
      else onRamp = routerOrRamp
      offRamp ||= await discoverDefaultOffRamp(source, dest, onRamp)
    } catch (sourceErr) {
      try {
        const [type, , tnv] = await dest.typeAndVersion(routerOrRamp)
        if (!type.includes('OffRamp'))
          throw new CCIPContractTypeInvalidError(routerOrRamp, tnv, ['OffRamp'])
        offRamp = routerOrRamp
        const onRamps = await dest.getOnRampsForOffRamp(offRamp, source.network.chainSelector)
        if (!onRamps.length) throw new CCIPOnRampRequiredError()
        onRamp = onRamps[onRamps.length - 1]!
      } catch {
        throw sourceErr // re-throw original error
      }
    }

  const resolvedTokenAmounts = await Promise.all(
    (message.tokenAmounts ?? []).map(async (tokenAmount) => {
      const destTokenAmount = await getDestTokenAmount({
        source,
        dest,
        onRamp,
        offRamp,
        tokenAmount,
      })
      let forCheck: NonNullable<EstimateMessageInput['tokenAmounts']>[number] = destTokenAmount
      let destForEstimate = destTokenAmount
      if ('sourcePoolAddress' in tokenAmount) {
        // post-send (an already-emitted message, e.g. manual-exec): the emitted fields are the
        // authoritative truth — pass them through verbatim; never re-derive the source pool from
        // current dest config (it may have migrated) nor re-simulate lockOrBurn
        forCheck = tokenAmount
      } else if (tokenAmount.extraData && getDataBytes(tokenAmount.extraData).length) {
        // caller-supplied source pool data: keep it for the check (it declares the source
        // decimals / pool payload the amount is denominated in)
        forCheck = {
          token: destTokenAmount.token,
          amount: tokenAmount.amount,
          extraData: tokenAmount.extraData,
        }
      } else if (source.simulateLockOrBurn) {
        // pre-send: obtain the pool-reported destPoolData and post-fee destTokenAmount from the
        // source pool's lockOrBurn, so the destination releaseOrMint simulation consumes the same
        // message the OnRamp would actually emit
        try {
          const {
            sourcePoolAddress,
            destPoolData,
            destTokenAmount: postFeeAmount,
          } = await source.simulateLockOrBurn({
            onRamp,
            destChainSelector: dest.network.chainSelector,
            token: tokenAmount.token,
            amount: tokenAmount.amount,
            originalSender: message.sender,
            receiver: message.receiver,
            tokenReceiver: message.tokenReceiver,
            tokenArgs: message.tokenArgs,
            finality: message.finality,
          })
          forCheck = {
            // the OnRamp writes the pool-returned post-fee amount into the emitted message
            amount: postFeeAmount,
            sourceTokenAddress: tokenAmount.token,
            sourcePoolAddress,
            destTokenAddress: destTokenAmount.token,
            extraData: destPoolData,
          }
          if (postFeeAmount !== tokenAmount.amount && tokenAmount.amount > 0n)
            // scale the dest-denominated estimate amount by the same fee ratio
            destForEstimate = {
              token: destTokenAmount.token,
              amount: (destTokenAmount.amount * postFeeAmount) / tokenAmount.amount,
            }
        } catch (err) {
          // a genuine source-side gate blocks the send (ccipSend would revert the same way);
          // anything else (transport, state-override artifacts) falls back to the decimals default
          if (err instanceof CCIPSourcePoolRevertError) throw err
          source.logger.debug(
            `lockOrBurn simulation unavailable for token=${tokenAmount.token}; using decimals default:`,
            err,
          )
        }
      }
      return { dest: destForEstimate, forCheck }
    }),
  )
  const destTokenAmounts = resolvedTokenAmounts.map(({ dest }) => dest)
  // the token receiver: the caller's (pre-send extraArgs, or a 1.6 message's), else the one a 2.0
  // message signs in its token transfers, which the dest-denominated tokenAmounts above drop.
  // `buildMessageForDest` reads it from `extraArgs` only; without it, a family with a separate
  // token receiver (Solana, Sui) rejects tokens + data, or moves `receiver` to `tokenReceiver`
  const tokenReceiver = [
    message.tokenReceiver,
    ...(message.tokenAmounts ?? []).map((ta) => ('tokenReceiver' in ta ? ta.tokenReceiver : '')),
  ].find(isNonZeroAddress)
  // Pre-send estimate inputs carry the extra args flat; buildMessageForDest needs them nested.
  const gasLimit = message.gasLimit ?? message.ccipReceiveGasLimit
  const estimateExtraArgs = {
    ...(gasLimit != null && { gasLimit: BigInt(gasLimit) }),
    ...(message.computeUnits != null &&
      dest.network.family === ChainFamily.Solana && {
        computeUnits: BigInt(message.computeUnits),
      }),
    ...(message.allowOutOfOrderExecution != null && {
      allowOutOfOrderExecution: message.allowOutOfOrderExecution,
    }),
    ...(tokenReceiver && { tokenReceiver }),
  }
  // one resolution pass, two payloads: the check consumes the source-pool-reported shape
  // (source-denominated post-fee amount + pool destPoolData, or the emitted fields verbatim),
  // while the gas estimate keeps the dest-denominated tokenAmounts `buildMessageForDest` shaped
  const baseMessage = {
    ...buildMessageForDest(
      {
        ...message,
        tokenAmounts: destTokenAmounts,
        ...(Object.keys(estimateExtraArgs).length && { extraArgs: estimateExtraArgs }),
      },
      dest.network.family,
    ),
    ...(tokenReceiver && { tokenReceiver }),
    messageId: message.messageId ?? hexlify(randomBytes(32)),
    sourceChainSelector: source.network.chainSelector,
  }
  await dest.checkExecute({
    offRamp,
    message: {
      ...baseMessage,
      tokenAmounts: resolvedTokenAmounts.map(({ forCheck }) => forCheck),
      // the resolved OnRamp lets the dest OffRamp's allowed-onRamps lane gate run pre-send too
      onRampAddress: onRamp,
      // post-send only (fetched from the source request); enables the destination preflight for
      // attestation-consuming pools
      offchainTokenData: message.offchainTokenData,
    },
  })

  if (!dest.estimateReceiveExecution)
    throw new CCIPMethodUnsupportedError(dest.constructor.name, 'estimateReceiveExecution')

  return dest.estimateReceiveExecution({ offRamp, message: baseMessage })
}

/**
 * Resolve the CCVs the destination will require for a candidate message, and whether its finality is
 * accepted, via the OffRamp's `getCCVsForMessage` view (a read; no send). Resolves the onRamp/offRamp from
 * `routerOrRamp` like {@link estimateReceiveExecution}, maps token amounts to their destination
 * counterparts, then queries the resolver. A disallowed finality throws `CCIPFinalityNotAllowedError`.
 *
 * The set is sender-scoped: pass the real `sender`. It is informative only — comparing it against the
 * source-engaged set is left to the caller, since source and destination CCVs are distinct per-chain
 * contracts with no on-chain address link.
 *
 * @param opts - {@link EstimateReceiveExecutionOpts} (source, dest, routerOrRamp, message)
 * @returns `{ requiredCCVs, optionalCCVs, optionalThreshold }`.
 */
export async function getRequiredCCVs({
  source,
  dest,
  routerOrRamp,
  message,
}: EstimateReceiveExecutionOpts): Promise<GetRequiredCCVsResult> {
  // before any RPC work: a destination family without the view can never answer
  if (!dest.getRequiredCCVs)
    throw new CCIPMethodUnsupportedError(dest.constructor.name, 'getRequiredCCVs')
  let onRamp: string, offRamp: string
  if (message.onRampAddress) onRamp = message.onRampAddress
  if (message.offRampAddress) offRamp = message.offRampAddress
  if (!onRamp! || !offRamp!)
    try {
      const [type] = await source.typeAndVersion(routerOrRamp)
      if (!type.includes('OnRamp'))
        onRamp = await source.getOnRampForRouter(routerOrRamp, dest.network.chainSelector)
      else onRamp = routerOrRamp
      offRamp ||= await discoverDefaultOffRamp(source, dest, onRamp)
    } catch (sourceErr) {
      try {
        const [type, , tnv] = await dest.typeAndVersion(routerOrRamp)
        if (!type.includes('OffRamp'))
          throw new CCIPContractTypeInvalidError(routerOrRamp, tnv, ['OffRamp'])
        offRamp = routerOrRamp
        const onRamps = await dest.getOnRampsForOffRamp(offRamp, source.network.chainSelector)
        if (!onRamps.length) throw new CCIPOnRampRequiredError()
        onRamp = onRamps[onRamps.length - 1]!
      } catch {
        throw sourceErr // re-throw original error
      }
    }

  const destTokenAmounts = await Promise.all(
    (message.tokenAmounts ?? []).map(async (tokenAmount) =>
      getDestTokenAmount({ source, dest, onRamp, offRamp, tokenAmount }),
    ),
  )

  return dest.getRequiredCCVs({
    offRamp,
    message: {
      sourceChainSelector: source.network.chainSelector,
      receiver: message.receiver,
      finality: message.finality,
      sender: message.sender,
      data: message.data,
      destTokenAmounts,
    },
  })
}
