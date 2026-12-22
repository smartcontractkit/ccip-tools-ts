/**
 * CCIP CLI Manual Execution Command
 *
 * Manually executes pending or failed CCIP messages on the destination chain.
 * Use this when automatic execution fails or is delayed.
 *
 * @example
 * ```bash
 * # Execute by transaction hash
 * ccip-cli manual-exec 0xSourceTxHash... --wallet $PRIVATE_KEY
 *
 * # Execute by message ID (only needs dest chain RPC)
 * ccip-cli manual-exec 0xMessageId... --wallet $PRIVATE_KEY
 *
 * # Execute with custom gas limit
 * ccip-cli manual-exec 0xSourceTxHash... --gas-limit 500000
 * ```
 *
 * @packageDocumentation
 */

import {
  type CCIPRequest,
  type Chain,
  type SolanaChain,
  CCIPAPIClient,
  CCIPDestSimulationUnavailableError,
  CCIPInteractiveRequiredError,
  CCIPMessageIdNotFoundError,
  CCIPTransactionNotFoundError,
  ChainFamily,
  discoverOffRamp,
  estimateReceiveExecution,
  isSupportedTxHash,
  jsonStringify,
  parseContractSelector,
} from '@chainlink/ccip-sdk/src/index.ts'
import { isHexString } from 'ethers'
import type { Argv } from 'yargs'

import type { GlobalOpts } from '../index.ts'
import { fetchChainsFromRpcs, loadChainWallet, resolveIndexer } from '../providers/index.ts'
import { ccvDataOption, verifiersOption } from '../verifiers/options.ts'
import { type Ctx, Format } from './types.ts'
import {
  getCtx,
  logParsedError,
  prettyReceipt,
  prettyRequest,
  selectRequest,
  withDateTimestamp,
} from './utils.ts'

// const MAX_QUEUE = 1000
// const MAX_EXECS_IN_BATCH = 1
// const MAX_PENDING_TXS = 25

export const command = ['manualExec <tx-hash-or-id>', 'manual-exec <tx-hash-or-id>']
export const describe = 'Execute manually pending or failed messages'

/**
 * Yargs builder for the manual-exec command.
 * @param yargs - Yargs instance.
 * @returns Configured yargs instance with command options.
 */
export const builder = (yargs: Argv) =>
  yargs
    .positional('tx-hash-or-id', {
      type: 'string',
      demandOption: true,
      describe: 'transaction hash, CCIP message ID (32-byte hex), or Canton update ID',
    })
    .check((argv) => isSupportedTxHash(argv.txHashOrId ?? argv['tx-hash-or-id']))
    .options({
      ...verifiersOption,
      ...ccvDataOption,
      'log-index': {
        type: 'number',
        describe: 'Log index of message to execute (if more than one in request tx)',
      },
      'gas-limit': {
        alias: ['L', 'compute-units'],
        type: 'number',
        describe: 'Override gas limit or compute units for receivers callback (0 keeps original)',
      },
      'tokens-gas-limit': {
        type: 'number',
        describe:
          'Override gas limit for tokens releaseOrMint calls (0 keeps original, v1.5..v1.6 only)',
      },
      'tx-gas-limit': {
        alias: 'G',
        type: 'number',
        describe: 'Force execute transaction gasLimit/computeUnits (instead of estimating)',
      },
      'estimate-gas-limit': {
        type: 'number',
        describe:
          'Estimate gas limit for receivers callback; argument is a % margin to add to the estimate',
        example: '10',
        conflicts: 'gas-limit',
      },
      'only-estimate': {
        type: 'boolean',
        describe: 'Print gas estimate and exit',
        implies: 'estimate-gas-limit',
      },
      wallet: {
        alias: 'w',
        type: 'string',
        describe:
          'Wallet to send transactions with; pass `ledger[:index_or_derivation]` for Ledger, `foundry:<name>` or `hardhat:<name>` for named keystores, or private key in `USER_KEY` environment variable',
      },
      'force-buffer': {
        type: 'boolean',
        describe: 'Forces the usage of buffering for Solana execution.',
      },
      'force-lookup-table': {
        type: 'boolean',
        describe: 'Forces the creation & usage of an ad-hoc lookup table for Solana execution.',
      },
      'clear-leftover-accounts': {
        type: 'boolean',
        describe:
          "Solana: resets a buffer left by an aborted attempt, and after a successful execution scans the wallet's recent transactions (can be slow) to close leftover buffers for the execution-bound OffRamp and lookup tables.",
      },
      'receiver-object-ids': {
        type: 'array',
        describe: 'Receiver object IDs for Sui execution (if executing on Sui destination)',
        string: true,
        example: '--receiver-object-ids 0xabc... 0xdef...',
      },
      'receiver-contract': {
        type: 'string',
        describe:
          'Canton destination: select the receiver contract that executes the message — a contract ID (#…), an instance address (instanceId@party or hashed hex), or "global" for the Chainlink-operated GlobalTokenSenderReceiver (pure token transfers only). When omitted, the receiver is resolved automatically from the message finality and required CCVs.',
      },
    })

/**
 * Handler for the manual-exec command.
 * @param argv - Command line arguments.
 */
export async function handler(argv: Awaited<ReturnType<typeof builder>['argv']> & GlobalOpts) {
  const [ctx, destroy] = getCtx(argv)
  // argv.senderQueue
  //   ? manualExecSenderQueue(providers, argv.tx_hash, argv)
  //   : manualExec(argv, destroy$)
  return manualExec(ctx, argv)
    .catch((err) => {
      process.exitCode = 1
      if (!logParsedError.call(ctx, err)) ctx.logger.error(err)
    })
    .finally(destroy)
}

async function manualExec(
  ctx: Ctx,
  argv: Awaited<ReturnType<typeof builder>['argv']> & GlobalOpts,
) {
  const { output, logger } = ctx
  const [getChain, tx$] = fetchChainsFromRpcs(ctx, argv, argv.txHashOrId)

  let source: Chain | undefined, offRamp
  let request$: Promise<CCIPRequest> | ReturnType<CCIPAPIClient['getMessageById']> = (async () => {
    const [source_, tx] = await tx$
    source = source_
    const messages = await source_.getMessagesInTx(tx)
    if (argv.interactive === false && argv.logIndex == null && messages.length > 1) {
      throw new CCIPInteractiveRequiredError(
        `Multiple messages found (${messages.length}). Use --log-index to select which message to execute`,
        {
          context: {
            count: messages.length,
            logIndices: messages.map((m) => m.log.index),
            messageIds: messages.map((m) => m.message.messageId),
          },
        },
      )
    }
    return selectRequest(messages, 'to know more', argv)
  })()

  let apiClient
  if (argv.api !== false && isHexString(argv.txHashOrId, 32)) {
    apiClient = CCIPAPIClient.fromUrl(typeof argv.api === 'string' ? argv.api : undefined, ctx)
    request$ = Promise.any([request$, apiClient.getMessageById(argv.txHashOrId)])
  }

  let request
  try {
    request = await request$
    if (
      'offRampAddress' in request.message &&
      typeof request.message.offRampAddress === 'string' &&
      request.message.offRampAddress
    ) {
      offRamp = request.message.offRampAddress
    }
  } catch (err) {
    if (err instanceof AggregateError && err.errors.length === 2) {
      if (!(err.errors[0] instanceof CCIPTransactionNotFoundError)) throw err.errors[0] as Error
      else if (!(err.errors[1] instanceof CCIPMessageIdNotFoundError)) throw err.errors[1] as Error
    }
    throw err
  }

  switch (argv.format) {
    case Format.log: {
      const logPrefix = 'log' in request ? `message ${request.log.index} = ` : 'message = '
      output.write(logPrefix, withDateTimestamp(request))
      break
    }
    case Format.pretty:
      await prettyRequest.call(ctx, request, source)
      break
    case Format.json:
      break // deferred to combined envelope with receipt
  }

  const dest = await getChain(request.lane.destChainSelector)
  // `--no-estimate-gas-limit` is preprocessed to `-100`: skip estimation, like `send`
  if (!argv.onlyEstimate && argv.estimateGasLimit != null && argv.estimateGasLimit <= -100)
    argv.estimateGasLimit = undefined
  // `--estimate-gas-limit` requires source
  if (argv.estimateGasLimit != null && !source)
    source = await getChain(request.lane.sourceChainSelector)

  let inputs
  if (source) {
    offRamp ??= await discoverOffRamp(source, dest, request.lane, source)
    const indexer = resolveIndexer(argv, dest, logger, source)
    const verifications = await dest.getVerifications({
      ...argv,
      indexer,
      offRamp,
      request,
    })

    let estimated: number | undefined
    if (argv.estimateGasLimit != null) {
      // post-send the real attestations/proofs exist — fetch them so the destination preflight
      // can simulate attestation-consuming pools (USDC/CCTP, Lombard) with the actual data
      const offchainTokenData = await source.getOffchainTokenData(request).catch((err: unknown) => {
        logger.debug('could not fetch offchainTokenData for estimation:', err)
        return undefined
      })
      try {
        estimated = await estimateReceiveExecution({
          source,
          dest,
          routerOrRamp: offRamp,
          message: { ...request.message, offchainTokenData },
        })
      } catch (err) {
        // inconclusive (dest RPC unreachable, or attestation not yet available): the estimate is
        // a sub-step of manual execution — warn and proceed with the original gasLimit, unless
        // the estimate itself is the deliverable (--only-estimate)
        if (!argv.onlyEstimate && err instanceof CCIPDestSimulationUnavailableError) {
          logger.warn(
            'Destination preflight could not be performed — proceeding with original gasLimit:',
            err.message,
          )
        } else throw err
      }
    }
    if (estimated != null && argv.estimateGasLimit != null) {
      const withBuffer = estimated + Math.ceil((estimated * argv.estimateGasLimit) / 100)
      const origLimit = Number(
        'ccipReceiveGasLimit' in request.message
          ? request.message.ccipReceiveGasLimit
          : 'gasLimit' in request.message
            ? request.message.gasLimit
            : request.message.computeUnits,
      )
      if (origLimit >= withBuffer) {
        logger.warn(
          'Estimated =',
          estimated,
          ...(argv.estimateGasLimit ? ['+', argv.estimateGasLimit, '% =', withBuffer] : []),
          '< original gasLimit =',
          origLimit,
          '. Leaving unchanged.',
        )
      } else if (
        dest.network.family === ChainFamily.Solana &&
        'ccipReceiveGasLimit' in request.message
      ) {
        // a 2.0 message to Solana signs its receiver budget, and the OffRamp has no override for it
        logger.warn(
          'Estimated receiver computeUnits =',
          estimated,
          ...(argv.estimateGasLimit ? ['+', argv.estimateGasLimit, '% =', withBuffer] : []),
          '> signed ccipReceiveGasLimit =',
          origLimit,
          ". Advisory only: a CCIP 2.0 message to Solana can't override its signed receiver budget; --tx-gas-limit sets the execute transaction's compute budget, not the receiver's.",
        )
      } else {
        if (argv.format !== Format.json)
          output.write(
            'Estimated gasLimit override:',
            estimated,
            ...(argv.estimateGasLimit ? ['+', argv.estimateGasLimit, '% =', withBuffer] : []),
          )
        argv.gasLimit = withBuffer
        argv.tokensGasLimit ??= 0
      }

      if (argv.onlyEstimate) {
        if (argv.format === Format.json) {
          output.write(
            jsonStringify(
              {
                estimated,
                bufferPercent: argv.estimateGasLimit,
                withBuffer,
              },
              2,
            ),
          )
        }
        return
      }
    }

    const input = await source.getExecutionInput({ ...argv, request, verifications })
    inputs = { input, offRamp }
  }

  const [walletAddr, wallet] = await loadChainWallet(dest, argv, logger)
  logger.debug(
    'Loaded wallet:',
    walletAddr,
    'for',
    dest.constructor.name,
    'on network',
    dest.network.name,
  )
  const receipt = await dest.execute({
    ...argv,
    wallet,
    ...(inputs ?? { messageId: request.message.messageId }),
    receiverContract:
      dest.network.family === ChainFamily.Canton && argv.receiverContract != null
        ? parseContractSelector(argv.receiverContract)
        : undefined,
  })

  switch (argv.format) {
    case Format.log:
      output.write('receipt =', withDateTimestamp(receipt))
      break
    case Format.pretty:
      output.write('Receipt (dest):')
      prettyReceipt.call(
        ctx,
        receipt,
        request,
        receipt.log.tx?.from ??
          (await dest.getTransaction(receipt.log.transactionHash).catch(() => null))?.from,
      )
      break
    case Format.json:
      output.write(jsonStringify({ request, receipt }, 2))
      break
  }

  if (argv.clearLeftoverAccounts) {
    if (dest.network.family === ChainFamily.Solana) {
      // after a success only: a failed execution's buffer is picked up by a retry
      logger.info('Scanning recent transactions for leftover buffers and lookup tables…')
      // Only an explicitly supplied execution input binds cleanup to the executed OffRamp.
      // Message-ID execution can resolve a different API response inside dest.execute.
      const cleanupOffRamp = inputs?.offRamp
      if (!cleanupOffRamp) {
        logger.warn(
          'Skipping buffer cleanup because the execution OffRamp is not bound; lookup tables may still be closed',
        )
      }
      await (dest as SolanaChain)
        .cleanUpBuffers({ wallet, allowedOffRamps: cleanupOffRamp ? [cleanupOffRamp] : [] })
        .catch((err: unknown) => logger.warn('Error while cleaning up leftover accounts:', err))
    } else {
      logger.warn('--clear-leftover-accounts only applies to Solana destinations; ignored')
    }
  }
}

// TODO: re-implement executing `sender` queue
