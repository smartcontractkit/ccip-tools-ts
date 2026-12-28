import type { BytesLike } from 'ethers'

import type { LaneRecordType, LaneStatus, RateLimiterState } from '../chain.ts'
import type { FinalityAllowed, FinalityRequested } from '../extra-args.ts'
import { isTransientHttpStatus } from '../http-status.ts'
import { type ChainFamily, networkInfo } from '../networks.ts'
import { getAddressBytes, jsonStringify, util } from '../shared/codec.ts'
import { type CCIPErrorOptions, CCIPError } from './CCIPError.ts'
import { CCIPErrorCode } from './codes.ts'

// Chain/Network

/**
 * Thrown when chain family is not supported, or (with `registered`) supported by the SDK but not
 * registered in `supportedChains`, e.g. because the bundler dropped its unused Chain class.
 *
 * @example
 * ```typescript
 * try {
 *   const chain = await createChain('unsupported-family')
 * } catch (error) {
 *   if (error instanceof CCIPChainFamilyUnsupportedError) {
 *     console.log(`Unsupported family: ${error.context.family}`)
 *   }
 * }
 * ```
 */
export class CCIPChainFamilyUnsupportedError extends CCIPError {
  override readonly name = 'CCIPChainFamilyUnsupportedError'
  /**
   * Creates a chain family unsupported error.
   * @param family - chain family, or undefined when no family is registered at all
   * @param options - error options; `registered` lists the registered families, for a family the
   *   SDK supports but the app didn't register
   */
  constructor(
    family: string | undefined,
    options?: CCIPErrorOptions & { registered?: readonly string[] },
  ) {
    const { registered, ...rest } = options ?? {}
    super(
      CCIPErrorCode.CHAIN_FAMILY_UNSUPPORTED,
      !registered
        ? `Unsupported chain family: ${family}`
        : family
          ? `Chain family ${family} is not registered (registered: ${registered.join(', ') || 'none'})`
          : 'No chain family is registered',
      {
        ...rest,
        isTransient: false,
        context: { ...rest.context, ...(family && { family }), ...(registered && { registered }) },
      },
    )
  }
}

/**
 * Thrown when a method or operation is not supported on a given implementation class.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.someUnsupportedMethod()
 * } catch (error) {
 *   if (error instanceof CCIPMethodUnsupportedError) {
 *     console.log(`Method not supported: ${error.context.class}.${error.context.method}`)
 *   }
 * }
 * ```
 */
export class CCIPMethodUnsupportedError extends CCIPError {
  override readonly name = 'CCIPMethodUnsupportedError'
  /** Creates a method unsupported error. */
  constructor(klass: string, method: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.METHOD_UNSUPPORTED, `Unsupported method in class: ${klass}.${method}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, class: klass, method },
    })
  }
}

// Block & Transaction

/**
 * Thrown when block not found. Transient: block may not be indexed yet.
 *
 * @example
 * ```typescript
 * try {
 *   const timestamp = await chain.getBlockTimestamp(999999999)
 * } catch (error) {
 *   if (error instanceof CCIPBlockNotFoundError) {
 *     if (error.isTransient) {
 *       console.log(`Block not indexed yet, retry in ${error.retryAfterMs}ms`)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPBlockNotFoundError extends CCIPError {
  override readonly name = 'CCIPBlockNotFoundError'
  /** Creates a block not found error. */
  constructor(block: number | bigint | string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.BLOCK_NOT_FOUND, `Block not found: ${block}`, {
      ...options,
      isTransient: true,
      retryAfterMs: 12000,
      context: { ...options?.context, block },
    })
  }
}

/**
 * Thrown when transaction not found. Transient: tx may be pending.
 *
 * @example
 * ```typescript
 * try {
 *   const tx = await chain.getTransaction('0x1234...')
 * } catch (error) {
 *   if (error instanceof CCIPTransactionNotFoundError) {
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 5000)
 *       // Retry the operation
 *     }
 *   }
 * }
 * ```
 */
export class CCIPTransactionNotFoundError extends CCIPError {
  override readonly name = 'CCIPTransactionNotFoundError'
  /** Creates a transaction not found error. */
  constructor(hash: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TRANSACTION_NOT_FOUND, `Transaction not found: ${hash}`, {
      ...options,
      isTransient: true,
      retryAfterMs: 5000,
      context: { ...options?.context, hash },
    })
  }
}

/**
 * Thrown when a transaction committed on-ledger but the submission response
 * lacked the events needed to extract result identifiers (e.g. an ACS-delta
 * response without the expected created/exercised event). This is NOT a
 * submission failure — the update ID is in `context.updateId`; inspect the
 * transaction instead of resubmitting. Permanent, non-retryable.
 */
export class CCIPTxOutcomeUnavailableError extends CCIPError {
  override readonly name = 'CCIPTxOutcomeUnavailableError'
  /** Creates a committed-but-unavailable outcome error. */
  constructor(operation: string, updateId: string, detail: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.TX_OUTCOME_UNAVAILABLE,
      `${operation} committed (updateId ${updateId}) but ${detail} was unavailable in the response; inspect the transaction instead of retrying`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, operation, updateId, detail },
      },
    )
  }
}

/**
 * Thrown when a transaction exceeds the wire size limits of its version
 * (1232 bytes for legacy/v0, 4096 bytes for v1) or the account/instruction
 * capacity of its message format.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.execute(input)
 * } catch (error) {
 *   if (error instanceof CCIPTransactionTooLargeError) {
 *     console.log(`Transaction needs ${error.context.wireBytes} bytes`)
 *   }
 * }
 * ```
 */
export class CCIPTransactionTooLargeError extends CCIPError {
  override readonly name = 'CCIPTransactionTooLargeError'
  /** Creates a transaction too large error. */
  constructor(message: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TRANSACTION_TOO_LARGE, message, {
      ...options,
      isTransient: false,
      context: { ...options?.context },
    })
  }
}

/**
 * Thrown when a multi-transaction submission fails after prior transactions confirmed.
 *
 * `context.committedSlices` lists each confirmed transaction with the `[start, end)` range of
 * instructions it carried; `context.pendingSignature` is set when the failing transaction was
 * sent but its confirmation failed, so it may still land.
 *
 * @example
 * ```typescript
 * try {
 *   await submitTransactions()
 * } catch (error) {
 *   if (error instanceof CCIPPartialTransactionSubmissionError) {
 *     console.log(error.context.committedSlices) // [{ signature, start, end }, ...]
 *     console.log(error.context.committedInstructionCount)
 *     // sent but unconfirmed: it may still land, so check it before resubmitting
 *     if (error.context.pendingSignature) console.log(error.context.pendingSignature)
 *   }
 * }
 * ```
 */
export class CCIPPartialTransactionSubmissionError extends CCIPError {
  override readonly name = 'CCIPPartialTransactionSubmissionError'
  /** Creates a partial transaction submission error. */
  constructor(
    committedSlices: readonly { signature: string; start: number; end: number }[],
    options?: CCIPErrorOptions & { pendingSignature?: string },
  ) {
    const { pendingSignature, ...rest } = options ?? {}
    super(
      CCIPErrorCode.PARTIAL_TRANSACTION_SUBMISSION,
      'Transaction submission partially completed',
      {
        ...rest,
        context: {
          ...rest.context,
          committedSlices,
          committedHashes: committedSlices.map(({ signature }) => signature),
          committedInstructionCount: committedSlices.at(-1)?.end ?? 0,
          ...(pendingSignature && { pendingSignature }),
        },
      },
    )
  }
}

// CCIP Message

/**
 * Thrown when message format is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   const message = EVMChain.decodeMessage(invalidLog)
 * } catch (error) {
 *   if (error instanceof CCIPMessageInvalidError) {
 *     console.log(`Invalid message format: ${error.message}`)
 *   }
 * }
 * ```
 */
export class CCIPMessageInvalidError extends CCIPError {
  override readonly name = 'CCIPMessageInvalidError'
  /** Creates a message invalid error. */
  constructor(data: unknown, options?: CCIPErrorOptions) {
    const dataStr = typeof data === 'object' && data !== null ? jsonStringify(data) : String(data)
    super(CCIPErrorCode.MESSAGE_INVALID, `Invalid CCIP message format: ${dataStr}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, data },
    })
  }
}

/**
 * Thrown when no CCIPSendRequested event in tx. Transient: tx may not be indexed.
 *
 * @example
 * ```typescript
 * try {
 *   const messages = await chain.getMessagesInTx('0x1234...')
 * } catch (error) {
 *   if (error instanceof CCIPMessageNotFoundInTxError) {
 *     if (error.isTransient) {
 *       console.log(`Message not indexed yet, retry in ${error.retryAfterMs}ms`)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPMessageNotFoundInTxError extends CCIPError {
  override readonly name = 'CCIPMessageNotFoundInTxError'
  /** Creates a message not found in transaction error. */
  constructor(txHash: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.MESSAGE_NOT_FOUND_IN_TX, `Could not find any CCIP request event in tx`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, txHash },
    })
  }
}

/**
 * Thrown when message with messageId not found. Transient: message may be in transit.
 *
 * @example
 * ```typescript
 * try {
 *   const request = await getMessageById(chain, messageId, onRamp)
 * } catch (error) {
 *   if (error instanceof CCIPMessageIdNotFoundError) {
 *     if (error.isTransient) {
 *       console.log(`Message in transit, retry in ${error.retryAfterMs}ms`)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPMessageIdNotFoundError extends CCIPError {
  override readonly name = 'CCIPMessageIdNotFoundError'
  /** Creates a message ID not found error. */
  constructor(messageId: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MESSAGE_ID_NOT_FOUND,
      `Could not find a CCIPSendRequested message with messageId: ${messageId}`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 30000,
        context: { ...options?.context, messageId },
      },
    )
  }
}

/**
 * Thrown when messageId format is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   const request = await chain.getMessageById('invalid-format')
 * } catch (error) {
 *   if (error instanceof CCIPMessageIdValidationError) {
 *     console.log(`Invalid messageId: ${error.message}`)
 *     // Not transient - fix the messageId format
 *   }
 * }
 * ```
 */
export class CCIPMessageIdValidationError extends CCIPError {
  override readonly name = 'CCIPMessageIdValidationError'
  /** Creates a message ID validation error. */
  constructor(message: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.MESSAGE_ID_INVALID, message, {
      ...options,
      isTransient: false,
    })
  }
}

/**
 * Thrown when not all messages in batch were found. Transient: may still be indexing.
 *
 * @example
 * ```typescript
 * try {
 *   const messages = await getMessagesInBatch(chain, request, commit)
 * } catch (error) {
 *   if (error instanceof CCIPMessageBatchIncompleteError) {
 *     console.log(`Found ${error.context.foundSeqNums.length} of expected range`)
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 30000)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPMessageBatchIncompleteError extends CCIPError {
  override readonly name = 'CCIPMessageBatchIncompleteError'
  /** Creates a message batch incomplete error. */
  constructor(
    seqNumRange: { min: bigint; max: bigint },
    foundSeqNums: bigint[],
    options?: CCIPErrorOptions,
  ) {
    super(
      CCIPErrorCode.MESSAGE_BATCH_INCOMPLETE,
      `Could not find all messages in batch [${seqNumRange.min}..${seqNumRange.max}], got=[${foundSeqNums.join(',')}]`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 30000,
        context: { ...options?.context, seqNumRange, foundSeqNums },
      },
    )
  }
}

/**
 * Thrown when message not in expected batch.
 *
 * @example
 * ```typescript
 * try {
 *   const proof = calculateManualExecProof(messages, lane, messageId)
 * } catch (error) {
 *   if (error instanceof CCIPMessageNotInBatchError) {
 *     console.log(`Message ${error.context.messageId} not in batch range`)
 *   }
 * }
 * ```
 */
export class CCIPMessageNotInBatchError extends CCIPError {
  override readonly name = 'CCIPMessageNotInBatchError'
  /** Creates a message not in batch error. */
  constructor(
    messageId: string,
    seqNumRange: { min: bigint; max: bigint },
    options?: CCIPErrorOptions,
  ) {
    super(
      CCIPErrorCode.MESSAGE_NOT_IN_BATCH,
      `Could not find ${messageId} in batch seqNums=[${seqNumRange.min}..${seqNumRange.max}]`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, messageId, seqNumRange },
      },
    )
  }
}

/**
 * Thrown when message retrieval fails via both API and RPC.
 *
 * @example
 * ```typescript
 * try {
 *   const request = await chain.getMessageById('0xabc123...')
 * } catch (error) {
 *   if (error instanceof CCIPMessageRetrievalError) {
 *     console.log(`Failed to retrieve message: ${error.message}`)
 *     console.log(`Recovery: ${error.recovery}`)
 *   }
 * }
 * ```
 */
export class CCIPMessageRetrievalError extends CCIPError {
  override readonly name = 'CCIPMessageRetrievalError'
  /** Creates a message retrieval error with both API and RPC failure context. */
  constructor(
    messageId: string,
    apiError: CCIPError | undefined,
    rpcError: CCIPError | undefined,
    options?: CCIPErrorOptions,
  ) {
    const apiMsg = apiError?.message ?? 'API disabled or not attempted'
    const rpcMsg = rpcError?.message ?? 'RPC not configured'
    super(
      CCIPErrorCode.MESSAGE_RETRIEVAL_FAILED,
      `Failed to retrieve message ${messageId} via API and RPC.\n  API: ${apiMsg}\n  RPC: ${rpcMsg}`,
      {
        ...options,
        isTransient: (apiError?.isTransient ?? false) || (rpcError?.isTransient ?? false),
        retryAfterMs: apiError?.retryAfterMs ?? rpcError?.retryAfterMs,
        recovery:
          'Verify the message ID is correct. If using --id-from-source, configure an RPC for on-chain lookup or wait for API indexing.',
        context: {
          ...options?.context,
          messageId,
          apiError: apiError?.message,
          rpcError: rpcError?.message,
        },
      },
    )
  }
}

/**
 * Thrown when a CCIP message has not been verified yet by the offchain system.
 * This is a transient error - the message needs time to be verified before execution input can be retrieved.
 *
 * @example
 * ```typescript
 * try {
 *   const execInput = await api.getExecutionInput(messageId)
 * } catch (error) {
 *   if (error instanceof CCIPMessageNotVerifiedYetError) {
 *     console.log(`Message not verified yet, retry after ${error.retryAfterMs}ms`)
 *     await sleep(error.retryAfterMs ?? 15000)
 *     // Retry the request
 *   }
 * }
 * ```
 */
export class CCIPMessageNotVerifiedYetError extends CCIPError {
  override readonly name = 'CCIPMessageNotVerifiedYetError'
  /** Creates a message not verified yet error. */
  constructor(messageId: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MESSAGE_NOT_VERIFIED_YET,
      `Message ${messageId} has not been verified yet. The offchain verification system needs time to process this message.`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 15000,
        recovery: 'Wait for the message to be verified by the offchain system, then retry.',
        context: { ...options?.context, messageId },
      },
    )
  }
}

// Lane & Routing

/**
 * Thrown when no offRamp found for lane.
 *
 * @example
 * ```typescript
 * try {
 *   const offRamp = await discoverOffRamp(source, dest, request.lane)
 * } catch (error) {
 *   if (error instanceof CCIPOffRampNotFoundError) {
 *     console.log(`No offRamp for ${error.context.onRamp} on ${error.context.destNetwork}`)
 *     console.log(`Recovery: ${error.recovery}`)
 *   }
 * }
 * ```
 */
export class CCIPOffRampNotFoundError extends CCIPError {
  override readonly name = 'CCIPOffRampNotFoundError'
  /** Creates an offRamp not found error. */
  constructor(onRamp: string, destNetwork: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.OFFRAMP_NOT_FOUND,
      `No matching offRamp found for "${onRamp}" on "${destNetwork}"`,
      {
        ...options,
        // transient only when a lookup on the way failed transiently (e.g. a rate-limited RPC)
        isTransient: options?.isTransient ?? false,
        context: { ...options?.context, onRamp, destNetwork },
      },
    )
  }
}

/**
 * Thrown when onRamp required but not provided.
 *
 * @example
 * ```typescript
 * try {
 *   const lane = await chain.getLaneForOnRamp(undefined)
 * } catch (error) {
 *   if (error instanceof CCIPOnRampRequiredError) {
 *     console.log('onRamp address is required for this operation')
 *   }
 * }
 * ```
 */
export class CCIPOnRampRequiredError extends CCIPError {
  override readonly name = 'CCIPOnRampRequiredError'
  /** Creates an onRamp required error. */
  constructor(options?: CCIPErrorOptions) {
    super(CCIPErrorCode.ONRAMP_REQUIRED, 'onRamp address is required for this operation', {
      ...options,
      isTransient: false,
    })
  }
}

/**
 * Thrown when lane not found between source and destination chains.
 *
 * @example
 * ```typescript
 * try {
 *   const lane = await discoverLane(sourceChainSelector, destChainSelector)
 * } catch (error) {
 *   if (error instanceof CCIPLaneNotFoundError) {
 *     console.log(`No lane: ${error.context.sourceChainSelector} → ${error.context.destChainSelector}`)
 *   }
 * }
 * ```
 */
export class CCIPLaneNotFoundError extends CCIPError {
  override readonly name = 'CCIPLaneNotFoundError'
  /** Creates a lane not found error. */
  constructor(sourceChainSelector: bigint, destChainSelector: bigint, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.LANE_NOT_FOUND,
      `Lane not found: ${sourceChainSelector} → ${destChainSelector}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, sourceChainSelector, destChainSelector },
      },
    )
  }
}

/**
 * Thrown when the API has too little history to estimate latency for the requested lane.
 *
 * The lane exists, unlike {@link CCIPLaneNotFoundError}: there is simply not enough history to
 * compute the estimate. Most lanes carry too little traffic for one. A `sourceTokenAddress`
 * narrows the sample further, so retrying without it may succeed where the token request did not.
 *
 * @example
 * ```typescript
 * try {
 *   latency = await api.getLaneLatency(src, dest, undefined, { sourceTokenAddress: token })
 * } catch (error) {
 *   if (!(error instanceof CCIPLaneLatencyInsufficientDataError)) throw error
 *   latency = await api.getLaneLatency(src, dest) // lane-wide
 * }
 * ```
 */
export class CCIPLaneLatencyInsufficientDataError extends CCIPError {
  override readonly name = 'CCIPLaneLatencyInsufficientDataError'
  /** Creates a lane latency insufficient data error. */
  constructor(
    sourceChainSelector: bigint,
    destChainSelector: bigint,
    sourceTokenAddress?: string,
    options?: CCIPErrorOptions,
  ) {
    super(
      CCIPErrorCode.LANE_LATENCY_INSUFFICIENT_DATA,
      `Not enough historical data to estimate latency for lane ${sourceChainSelector} → ${destChainSelector}` +
        (sourceTokenAddress ? ` with token ${sourceTokenAddress}` : ''),
      {
        ...options,
        isTransient: false,
        context: {
          ...options?.context,
          sourceChainSelector,
          destChainSelector,
          ...(sourceTokenAddress ? { sourceTokenAddress } : {}),
        },
      },
    )
  }
}

// Commit & Merkle

/**
 * Thrown when commit report not found. Transient: DON may not have committed yet.
 *
 * @example
 * ```typescript
 * try {
 *   const verifications = await chain.getVerifications({ offRamp, request })
 * } catch (error) {
 *   if (error instanceof CCIPCommitNotFoundError) {
 *     if (error.isTransient) {
 *       console.log(`Commit pending, retry in ${error.retryAfterMs}ms`)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPCommitNotFoundError extends CCIPError {
  override readonly name = 'CCIPCommitNotFoundError'
  /** Creates a commit not found error. */
  constructor(startBlock: number | string, sequenceNumber: bigint, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.COMMIT_NOT_FOUND,
      `Could not find commit after ${startBlock} for sequenceNumber=${sequenceNumber}`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 60000,
        context: { ...options?.context, startBlock, sequenceNumber },
      },
    )
  }
}

/**
 * Thrown when a commit report covering the message exists on-chain, but the transaction
 * that created it is outside the RPC endpoint's retained transaction history.
 *
 * Not transient on the endpoint that raised it — retrying there cannot recover a pruned
 * transaction; only an endpoint with longer retention (or the CCIP API) can resolve it.
 *
 * @example
 * ```typescript
 * try {
 *   const verifications = await chain.getVerifications({ offRamp, request })
 * } catch (error) {
 *   if (error instanceof CCIPCommitHistoryPrunedError) {
 *     console.log(error.context.endpoint, 'pruned the commit tx; use a longer-retention RPC')
 *   }
 * }
 * ```
 */
export class CCIPCommitHistoryPrunedError extends CCIPError {
  override readonly name = 'CCIPCommitHistoryPrunedError'
  /** Creates a commit history pruned error. */
  constructor(sequenceNumber: bigint, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.COMMIT_HISTORY_PRUNED,
      `Commit report covering sequenceNumber=${sequenceNumber} exists, but its creating transaction is outside this RPC endpoint's retained history; use an endpoint with longer transaction retention`,
      { ...options, isTransient: false, context: { ...options?.context, sequenceNumber } },
    )
  }
}

/**
 * Thrown when merkle root verification fails.
 *
 * @example
 * ```typescript
 * try {
 *   const proof = calculateManualExecProof(messages, lane, messageId, merkleRoot)
 * } catch (error) {
 *   if (error instanceof CCIPMerkleRootMismatchError) {
 *     console.log(`Root mismatch: expected=${error.context.expected}, got=${error.context.got}`)
 *   }
 * }
 * ```
 */
export class CCIPMerkleRootMismatchError extends CCIPError {
  override readonly name = 'CCIPMerkleRootMismatchError'
  /** Creates a merkle root mismatch error. */
  constructor(expected: string, got: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MERKLE_ROOT_MISMATCH,
      `Merkle root created from send events doesn't match ReportAccepted merkle root: expected=${expected}, got=${got}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, expected, got },
      },
    )
  }
}

/**
 * Thrown when attempting to create tree without leaves.
 *
 * @example
 * ```typescript
 * try {
 *   const root = createMerkleTree([])
 * } catch (error) {
 *   if (error instanceof CCIPMerkleTreeEmptyError) {
 *     console.log('Cannot create merkle tree without messages')
 *   }
 * }
 * ```
 */
export class CCIPMerkleTreeEmptyError extends CCIPError {
  override readonly name = 'CCIPMerkleTreeEmptyError'
  /** Creates a merkle tree empty error. */
  constructor(options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MERKLE_TREE_EMPTY,
      'Cannot construct merkle tree: no leaf hashes provided',
      {
        ...options,
        isTransient: false,
      },
    )
  }
}

// Version

/**
 * Thrown when CCIP version not supported.
 *
 * @example
 * ```typescript
 * try {
 *   const [type, version] = await chain.typeAndVersion(contractAddress)
 * } catch (error) {
 *   if (error instanceof CCIPVersionUnsupportedError) {
 *     console.log(`Version ${error.context.version} not supported`)
 *   }
 * }
 * ```
 */
export class CCIPVersionUnsupportedError extends CCIPError {
  override readonly name = 'CCIPVersionUnsupportedError'
  /** Creates a version unsupported error. */
  constructor(version: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.VERSION_UNSUPPORTED, `Unsupported version: ${version}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, version },
    })
  }
}

/**
 * Thrown when hasher version not supported for chain.
 *
 * @example
 * ```typescript
 * try {
 *   const hasher = getLeafHasher(lane)
 * } catch (error) {
 *   if (error instanceof CCIPHasherVersionUnsupportedError) {
 *     console.log(`Hasher not available for ${error.context.chain} v${error.context.version}`)
 *   }
 * }
 * ```
 */
export class CCIPHasherVersionUnsupportedError extends CCIPError {
  override readonly name = 'CCIPHasherVersionUnsupportedError'
  /** Creates a hasher version unsupported error. */
  constructor(chain: string, version: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.HASHER_VERSION_UNSUPPORTED,
      `Unsupported hasher version for ${chain}: ${version}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, chain, version },
      },
    )
  }
}

// ExtraArgs

/**
 * Thrown when extraArgs cannot be parsed.
 *
 * @example
 * ```typescript
 * try {
 *   const args = decodeExtraArgs(invalidData)
 * } catch (error) {
 *   if (error instanceof CCIPExtraArgsParseError) {
 *     console.log(`Cannot parse extraArgs: ${error.context.from}`)
 *   }
 * }
 * ```
 */
export class CCIPExtraArgsParseError extends CCIPError {
  override readonly name = 'CCIPExtraArgsParseError'
  /** Creates an extraArgs parse error. */
  constructor(from: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.EXTRA_ARGS_PARSE_FAILED, `Could not parse extraArgs from "${from}"`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, from },
    })
  }
}

/**
 * Thrown when extraArgs format invalid for chain family.
 *
 * @param chainFamily - Display name for the chain family (user-facing, differs from ChainFamily enum)
 * @param extraArgs - The actual invalid extraArgs value (for debugging)
 *
 * @example
 * ```typescript
 * try {
 *   const encoded = encodeExtraArgs({ gasLimit: -1n }, 'EVM')
 * } catch (error) {
 *   if (error instanceof CCIPExtraArgsInvalidError) {
 *     console.log(`Invalid extraArgs for ${error.context.chainFamily}`)
 *   }
 * }
 * ```
 */
export class CCIPExtraArgsInvalidError extends CCIPError {
  override readonly name = 'CCIPExtraArgsInvalidError'
  /** Creates an extraArgs invalid error. */
  constructor(
    chainFamily: 'EVM' | 'SVM' | 'Sui' | 'Aptos' | 'TON' | 'Stellar',
    extraArgs?: string,
    options?: CCIPErrorOptions,
  ) {
    const ERROR_CODE_MAP = {
      EVM: CCIPErrorCode.EXTRA_ARGS_INVALID_EVM,
      SVM: CCIPErrorCode.EXTRA_ARGS_INVALID_SVM,
      Sui: CCIPErrorCode.EXTRA_ARGS_INVALID_SUI,
      Aptos: CCIPErrorCode.EXTRA_ARGS_INVALID_APTOS,
      TON: CCIPErrorCode.EXTRA_ARGS_INVALID_TON,
      Stellar: CCIPErrorCode.EXTRA_ARGS_INVALID_STELLAR,
    } as const
    const code = ERROR_CODE_MAP[chainFamily]
    const message = extraArgs
      ? `Invalid extraArgs "${extraArgs}" for ${chainFamily}`
      : `Invalid extraArgs for ${chainFamily}`
    super(code, message, {
      ...options,
      isTransient: false,
      context: { ...options?.context, chainFamily, extraArgs },
    })
  }
}

// Token & Registry

/**
 * Thrown when token not found in registry.
 *
 * @example
 * ```typescript
 * try {
 *   const config = await chain.getRegistryTokenConfig(registry, tokenAddress)
 * } catch (error) {
 *   if (error instanceof CCIPTokenNotInRegistryError) {
 *     console.log(`Token ${error.context.token} not in ${error.context.registry}`)
 *   }
 * }
 * ```
 */
export class CCIPTokenNotInRegistryError extends CCIPError {
  override readonly name = 'CCIPTokenNotInRegistryError'
  /** Creates a token not in registry error. */
  constructor(token: string, registry: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TOKEN_NOT_IN_REGISTRY, `Token=${token} not found in registry=${registry}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, token, registry },
    })
  }
}

/**
 * Thrown when token not configured in registry.
 *
 * @example
 * ```typescript
 * try {
 *   const pool = await chain.getTokenPoolConfigs(tokenPool)
 * } catch (error) {
 *   if (error instanceof CCIPTokenNotConfiguredError) {
 *     console.log(`Token ${error.context.token} not configured`)
 *   }
 * }
 * ```
 */
export class CCIPTokenNotConfiguredError extends CCIPError {
  override readonly name = 'CCIPTokenNotConfiguredError'
  /** Creates a token not configured error. */
  constructor(token: string, registry: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.TOKEN_NOT_CONFIGURED,
      `Token ${token} is not configured in registry ${registry}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, token, registry },
      },
    )
  }
}

/**
 * Thrown when destination token decimals insufficient.
 *
 * @example
 * ```typescript
 * try {
 *   const amounts = await sourceToDestTokenAmounts(source, dest, tokenAmounts)
 * } catch (error) {
 *   if (error instanceof CCIPTokenDecimalsInsufficientError) {
 *     console.log(`Cannot express ${error.context.amount} with ${error.context.destDecimals} decimals`)
 *   }
 * }
 * ```
 */
export class CCIPTokenDecimalsInsufficientError extends CCIPError {
  override readonly name = 'CCIPTokenDecimalsInsufficientError'
  /** Creates a token decimals insufficient error. */
  constructor(
    token: string,
    destDecimals: number,
    destChain: string,
    amount: string,
    options?: CCIPErrorOptions,
  ) {
    super(
      CCIPErrorCode.TOKEN_DECIMALS_INSUFFICIENT,
      `not enough decimals=${destDecimals} for token=${token} on dest=${destChain} to express ${amount}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, token, destDecimals, destChain, amount },
      },
    )
  }
}

/**
 * Thrown when a token does not implement the optional ERC-20 `decimals()` view, so its decimals
 * cannot be read on-chain. Preflights resolve them from the token's pool or the chain family
 * default instead (see `resolveTokenDecimals`); this surfaces only when neither can declare
 * them, and there is no input override — the declaration must be fixed on-chain.
 *
 * @example
 * ```typescript
 * try {
 *   const { decimals } = await chain.getTokenInfo(token)
 * } catch (error) {
 *   if (error instanceof CCIPTokenDecimalsUnavailableError) {
 *     console.log(`Token ${error.context.token} has no decimals(); fix the declaration on-chain: a decimals() view, or a pool v1.5.1+ declaring them`)
 *   }
 * }
 * ```
 */
export class CCIPTokenDecimalsUnavailableError extends CCIPError {
  override readonly name = 'CCIPTokenDecimalsUnavailableError'
  /** Creates a token decimals unavailable error. */
  constructor(token: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.TOKEN_DECIMALS_UNAVAILABLE,
      `token=${token} does not implement the optional ERC-20 decimals() view; its decimals must be resolved from its pool or fixed on-chain`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, token },
      },
    )
  }
}

/**
 * Thrown when TokenPool's rate limit is not enough for the requested amount.
 * Transient: rate limit may refill after some time, or user can reduce amount and retry immediately.
 * Not transient: amount exceeds total capacity of the pool, so it will never be processable until pool configs change.
 *
 * @example
 * ```typescript
 * let fee
 * do {
 *   try {
 *     fee = await chain.getFee({
 *       router,
 *       destChainSelector,
 *       message: { receiver, tokenAmounts: [{ token, amount }] },
 *     })
 *   } catch (error) {
 *     if (!(error instanceof CCIPRateLimitExceededError) || !error.isTransient) {
 *       throw error
 *     }
 *     console.log(`Token ${error.context.token} exceeds rate limit, retrying after ${error.retryAfterMs}ms`)
 *     await sleep(error.retryAfterMs)
 *   }
 * } while (fee === undefined)
 * ```
 */
export class CCIPRateLimitExceededError extends CCIPError {
  override readonly name = 'CCIPRateLimitExceededError'
  /** Creates a rate limit exceeded error. */
  constructor(
    direction: 'OUTBOUND' | 'INBOUND',
    rateLimiterState: NonNullable<RateLimiterState>,
    tokenInfo: {
      token: string
      amount: bigint
      registry?: string
      tokenPool: string
      sourceChainSelector: bigint
      destChainSelector: bigint
    },
    options?: CCIPErrorOptions,
  ) {
    const isTransient = tokenInfo.amount <= rateLimiterState.capacity
    let retryAfterMs
    if (isTransient) {
      retryAfterMs = Number(
        ((tokenInfo.amount - rateLimiterState.tokens) * 1000n) / rateLimiterState.rate,
      )
    }
    const localNetwork =
      direction === 'INBOUND'
        ? networkInfo(tokenInfo.destChainSelector)
        : networkInfo(tokenInfo.sourceChainSelector)
    const remoteNetwork =
      direction === 'INBOUND'
        ? networkInfo(tokenInfo.sourceChainSelector)
        : networkInfo(tokenInfo.destChainSelector)
    super(
      CCIPErrorCode.RATE_LIMIT_EXCEEDED,
      `Requested token transfer amount=${tokenInfo.amount} on tokenPool=${tokenInfo.tokenPool} for token=${tokenInfo.token} at "${localNetwork.name}" ${direction === 'INBOUND' ? 'from' : 'to'} "${remoteNetwork.name}" exceeds rate limiter's ${isTransient ? 'available tokens' : 'capacity'}`,
      {
        ...options,
        isTransient,
        ...(isTransient && { retryAfterMs }),
        context: { ...options?.context, direction, ...tokenInfo, ...rateLimiterState },
      },
    )
  }
}

// Contract Type

/**
 * Thrown when contract type is not as expected.
 *
 * @example
 * ```typescript
 * try {
 *   const router = await chain.getRouterForOnRamp(address)
 * } catch (error) {
 *   if (error instanceof CCIPContractTypeInvalidError) {
 *     console.log(`${error.context.address} is "${error.context.actualType}", expected ${error.context.expectedTypes}`)
 *   }
 * }
 * ```
 */
export class CCIPContractTypeInvalidError extends CCIPError {
  override readonly name = 'CCIPContractTypeInvalidError'
  /** Creates a contract type invalid error. */
  constructor(
    address: string,
    actualType: string,
    expectedTypes: string[],
    options?: CCIPErrorOptions,
  ) {
    super(
      CCIPErrorCode.CONTRACT_TYPE_INVALID,
      `Not a ${expectedTypes.join(', ')}: ${address} is "${actualType}"`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, address, actualType, expectedTypes },
      },
    )
  }
}

// Wallet & Signer

/**
 * Thrown when wallet must be Signer but isn't.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.sendMessage({ ...opts, wallet: provider })
 * } catch (error) {
 *   if (error instanceof CCIPWalletNotSignerError) {
 *     console.log('Wallet must be a Signer to send transactions')
 *   }
 * }
 * ```
 */
export class CCIPWalletNotSignerError extends CCIPError {
  override readonly name = 'CCIPWalletNotSignerError'
  /** Creates a wallet not signer error. */
  constructor(wallet: unknown, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.WALLET_NOT_SIGNER, `Wallet must be a Signer, got=${typeof wallet}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, walletType: typeof wallet },
    })
  }
}

// Execution

/**
 * Thrown when exec tx not confirmed. Transient: may need more time.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.execute({ offRamp, input, wallet })
 * } catch (error) {
 *   if (error instanceof CCIPExecTxNotConfirmedError) {
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 5000)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPExecTxNotConfirmedError extends CCIPError {
  override readonly name = 'CCIPExecTxNotConfirmedError'
  /** Creates an exec transaction not confirmed error. */
  constructor(txHash: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.EXEC_TX_NOT_CONFIRMED, `Could not confirm exec tx: ${txHash}`, {
      ...options,
      isTransient: true,
      retryAfterMs: 5000,
      context: { ...options?.context, txHash },
    })
  }
}

/**
 * Thrown when exec tx reverted.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.execute({ offRamp, input, wallet })
 * } catch (error) {
 *   if (error instanceof CCIPExecTxRevertedError) {
 *     console.log(`Execution reverted: ${error.context.txHash}`)
 *   }
 * }
 * ```
 */
export class CCIPExecTxRevertedError extends CCIPError {
  override readonly name = 'CCIPExecTxRevertedError'
  /** Creates an exec transaction reverted error. */
  constructor(txHash: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.EXEC_TX_REVERTED, `Exec transaction reverted: ${txHash}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, txHash },
    })
  }
}

// Attestation (USDC/LBTC)

/**
 * Thrown when USDC attestation fetch fails. Transient: attestation may not be ready.
 *
 * @example
 * ```typescript
 * try {
 *   const offchainData = await chain.getOffchainTokenData(request)
 * } catch (error) {
 *   if (error instanceof CCIPUsdcAttestationError) {
 *     if (error.isTransient) {
 *       console.log(`USDC attestation pending, retry in ${error.retryAfterMs}ms`)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPUsdcAttestationError extends CCIPError {
  override readonly name = 'CCIPUsdcAttestationError'
  /** Creates a USDC attestation error. */
  constructor(messageHash: string, response: unknown, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.USDC_ATTESTATION_FAILED,
      `Could not fetch USDC attestation for hash: ${messageHash}`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 10000,
        context: { ...options?.context, messageHash, response },
      },
    )
  }
}

/**
 * Thrown when fetching USDC burn fees from Circle's CCTP API fails.
 */
export class CCIPUsdcBurnFeesError extends CCIPError {
  override readonly name = 'CCIPUsdcBurnFeesError'
  /**
   * Creates a USDC burn fees error.
   * @param sourceDomain - CCTP source domain identifier.
   * @param destDomain - CCTP destination domain identifier.
   * @param httpStatus - HTTP status code from the failed request.
   */
  constructor(sourceDomain: number, destDomain: number, httpStatus: number) {
    super(
      CCIPErrorCode.USDC_BURN_FEES_FAILED,
      `Failed to fetch USDC burn fees for domains ${sourceDomain} -> ${destDomain} (HTTP ${httpStatus})`,
      { context: { sourceDomain, destDomain, httpStatus } },
    )
  }
}

/**
 * Thrown when LBTC attestation fetch fails. Transient: attestation may not be ready.
 *
 * @example
 * ```typescript
 * try {
 *   const offchainData = await chain.getOffchainTokenData(request)
 * } catch (error) {
 *   if (error instanceof CCIPLbtcAttestationError) {
 *     if (error.isTransient) {
 *       console.log(`LBTC attestation pending, retry in ${error.retryAfterMs}ms`)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPLbtcAttestationError extends CCIPError {
  override readonly name = 'CCIPLbtcAttestationError'
  /** Creates an LBTC attestation error. */
  constructor(response: unknown, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.LBTC_ATTESTATION_ERROR,
      `Error while fetching LBTC attestation. Response: ${JSON.stringify(response)}`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 10000,
        context: { ...options?.context, response },
      },
    )
  }
}

/**
 * Thrown when LBTC attestation not found for payload hash. Transient: may not be processed yet.
 *
 * @example
 * ```typescript
 * try {
 *   const offchainData = await chain.getOffchainTokenData(request)
 * } catch (error) {
 *   if (error instanceof CCIPLbtcAttestationNotFoundError) {
 *     console.log(`Attestation not found for hash: ${error.context.payloadHash}`)
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 30000)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPLbtcAttestationNotFoundError extends CCIPError {
  override readonly name = 'CCIPLbtcAttestationNotFoundError'
  /** Creates an LBTC attestation not found error. */
  constructor(payloadHash: string, response: unknown, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.LBTC_ATTESTATION_NOT_FOUND,
      `Could not find LBTC attestation for hash: ${payloadHash}`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 30000,
        context: { ...options?.context, payloadHash, response },
      },
    )
  }
}

/**
 * Thrown when LBTC attestation is not yet approved. Transient: may be pending notarization.
 *
 * @example
 * ```typescript
 * try {
 *   const offchainData = await chain.getOffchainTokenData(request)
 * } catch (error) {
 *   if (error instanceof CCIPLbtcAttestationNotApprovedError) {
 *     console.log(`Attestation pending approval for: ${error.context.payloadHash}`)
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 30000)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPLbtcAttestationNotApprovedError extends CCIPError {
  override readonly name = 'CCIPLbtcAttestationNotApprovedError'
  /** Creates an LBTC attestation not approved error. */
  constructor(payloadHash: string, attestation: unknown, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.LBTC_ATTESTATION_NOT_APPROVED,
      `LBTC attestation not yet approved for hash: ${payloadHash}`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 30000,
        context: { ...options?.context, payloadHash, attestation },
      },
    )
  }
}

// Lane Version

/**
 * Thrown when lane version is not supported.
 *
 * @example
 * ```typescript
 * try {
 *   const lane = await chain.getLane(onRamp, offRamp)
 * } catch (error) {
 *   if (error instanceof CCIPLaneVersionUnsupportedError) {
 *     console.log(`Unsupported version: ${error.context.version}`)
 *   }
 * }
 * ```
 */
export class CCIPLaneVersionUnsupportedError extends CCIPError {
  override readonly name = 'CCIPLaneVersionUnsupportedError'
  /** Creates a lane version unsupported error. */
  constructor(version: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LANE_VERSION_UNSUPPORTED, `Unsupported lane version: ${version}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, version },
    })
  }
}

// Token Registration

/**
 * Thrown when token is not registered in a chain's token admin registry.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getRegistryTokenConfig(registry, token)
 * } catch (error) {
 *   if (error instanceof CCIPTokenNotRegisteredError) {
 *     console.log(`Token ${error.context.token} not in registry`)
 *   }
 * }
 * ```
 */
export class CCIPTokenNotRegisteredError extends CCIPError {
  override readonly name = 'CCIPTokenNotRegisteredError'
  /** Creates a token not registered error. */
  constructor(token: string, registry: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.TOKEN_NOT_REGISTERED,
      `Token=${token} not registered in registry=${registry}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, token, registry },
      },
    )
  }
}

// ExtraArgs Encoding

/**
 * Thrown when a chain family cannot encode the given extraArgs format.
 *
 * @example
 * ```typescript
 * try {
 *   chain.encodeExtraArgs(unsupportedArgs)
 * } catch (error) {
 *   if (error instanceof CCIPExtraArgsEncodingUnsupportedError) {
 *     console.log(`${error.context.chainFamily} only supports: ${error.context.supportedFormats}`)
 *   }
 * }
 * ```
 */
export class CCIPExtraArgsEncodingUnsupportedError extends CCIPError {
  override readonly name = 'CCIPExtraArgsEncodingUnsupportedError'
  /** Creates an extraArgs encoding unsupported error. */
  constructor(
    chainFamily: typeof ChainFamily.Solana | typeof ChainFamily.Aptos,
    supportedFormats: string,
    options?: CCIPErrorOptions,
  ) {
    const ERROR_CODE_MAP: Record<
      typeof ChainFamily.Solana | typeof ChainFamily.Aptos,
      CCIPErrorCode
    > = {
      SVM: CCIPErrorCode.EXTRA_ARGS_SOLANA_EVM_ONLY,
      APTOS: CCIPErrorCode.EXTRA_ARGS_APTOS_RESTRICTION,
    }
    super(
      ERROR_CODE_MAP[chainFamily],
      `${chainFamily} extraArgs encoding only supports ${supportedFormats}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, chainFamily, supportedFormats },
      },
    )
  }
}

// Solana

/**
 * Thrown when lookup table not found. Transient: may not be synced yet.
 *
 * @example
 * ```typescript
 * try {
 *   const lookupTable = await solanaChain.getLookupTable(address)
 * } catch (error) {
 *   if (error instanceof CCIPSolanaLookupTableNotFoundError) {
 *     if (error.isTransient) {
 *       console.log(`Lookup table not synced, retry in ${error.retryAfterMs}ms`)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPSolanaLookupTableNotFoundError extends CCIPError {
  override readonly name = 'CCIPSolanaLookupTableNotFoundError'
  /** Creates a Solana lookup table not found error. */
  constructor(address: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.SOLANA_LOOKUP_TABLE_NOT_FOUND,
      `Lookup table account not found: ${address}`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 5000,
        context: { ...options?.context, address },
      },
    )
  }
}

// Aptos

/**
 * Thrown for invalid Aptos transaction hash or version.
 *
 * @example
 * ```typescript
 * try {
 *   const tx = await aptosChain.getTransaction('invalid-hash')
 * } catch (error) {
 *   if (error instanceof CCIPAptosTransactionInvalidError) {
 *     console.log(`Invalid tx: ${error.context.hashOrVersion}`)
 *   }
 * }
 * ```
 */
export class CCIPAptosTransactionInvalidError extends CCIPError {
  override readonly name = 'CCIPAptosTransactionInvalidError'
  /** Creates an Aptos transaction invalid error. */
  constructor(hashOrVersion: string | number, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.APTOS_TX_INVALID, `Invalid transaction hash or version: ${hashOrVersion}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, hashOrVersion },
    })
  }
}

// Stellar

/**
 * Thrown when a submitted Stellar transaction fails on-chain.
 */
export class CCIPStellarTxFailedError extends CCIPError {
  override readonly name = 'CCIPStellarTxFailedError'
  /** Creates a Stellar transaction failed error. */
  constructor(txHash: string, diagnostic?: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.STELLAR_TX_FAILED,
      `Stellar transaction failed: ${txHash}${diagnostic ? ` — ${diagnostic}` : ''}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, txHash, diagnostic },
      },
    )
  }
}

/**
 * Thrown when a simulated (read-only) Soroban contract call is rejected.
 */
export class CCIPStellarViewFailedError extends CCIPError {
  override readonly name = 'CCIPStellarViewFailedError'
  /** Creates a Stellar view call failed error. */
  constructor(call: string, diagnostic?: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.STELLAR_VIEW_FAILED,
      `Stellar view call failed: ${call}${diagnostic ? ` — ${diagnostic}` : ''}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, call, diagnostic },
      },
    )
  }
}

// HTTP & Data

/**
 * Thrown for HTTP errors. Transient if 429 or 5xx.
 *
 * @example
 * ```typescript
 * try {
 *   const latency = await chain.getLaneLatency(destChainSelector)
 * } catch (error) {
 *   if (error instanceof CCIPHttpError) {
 *     console.log(`HTTP ${error.context.status}: ${error.context.statusText}`)
 *     if (error.isTransient) {
 *       // 429 or 5xx - safe to retry
 *     }
 *   }
 * }
 * ```
 */
export class CCIPHttpError extends CCIPError {
  override readonly name = 'CCIPHttpError'
  /** Creates an HTTP error. */
  constructor(status: number, statusText: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.HTTP_ERROR, `HTTP ${status}: ${statusText}`, {
      ...options,
      isTransient: isTransientHttpStatus(status),
      context: { ...options?.context, status, statusText },
    })
  }
}

/**
 * Thrown when a request times out. Transient: network may recover.
 *
 * @example
 * ```typescript
 * try {
 *   const tx = await chain.getTransaction('0x1234...')
 * } catch (error) {
 *   if (error instanceof CCIPTimeoutError) {
 *     console.log(`Operation timed out: ${error.context.operation}`)
 *     if (error.isTransient) {
 *       console.log(`Retry in ${error.retryAfterMs}ms`)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPTimeoutError extends CCIPError {
  override readonly name = 'CCIPTimeoutError'
  /** Creates a timeout error. */
  constructor(operation: string, timeoutMs: number, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TIMEOUT, `Request timed out after ${timeoutMs}ms: ${operation}`, {
      ...options,
      isTransient: true,
      retryAfterMs: 5000,
      context: { ...options?.context, operation, timeoutMs },
    })
  }
}

/**
 * Thrown when a request is aborted via an AbortSignal.
 *
 * @example
 * ```typescript
 * const controller = new AbortController()
 * setTimeout(() => controller.abort(), 1000)
 * try {
 *   await api.searchMessages({ sender: '0x...' }, { signal: controller.signal })
 * } catch (error) {
 *   if (error instanceof CCIPAbortError) {
 *     console.log(`Request was cancelled: ${error.context.operation}`)
 *   }
 * }
 * ```
 */
export class CCIPAbortError extends CCIPError {
  override readonly name = 'CCIPAbortError'
  /**
   * Creates an abort error.
   * @param operation - Name of the operation that was aborted.
   * @param options - Optional error options.
   */
  constructor(operation: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.ABORT, `Request aborted: ${operation}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, operation },
    })
  }
}

/**
 * Thrown for not implemented features.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.someUnimplementedMethod()
 * } catch (error) {
 *   if (error instanceof CCIPNotImplementedError) {
 *     console.log(`Feature not implemented: ${error.context.feature}`)
 *   }
 * }
 * ```
 */
export class CCIPNotImplementedError extends CCIPError {
  override readonly name = 'CCIPNotImplementedError'
  /** Creates a not implemented error. */
  constructor(feature?: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.NOT_IMPLEMENTED,
      feature ? `Not implemented: ${feature}` : 'Not implemented',
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, feature },
      },
    )
  }
}

// Data Format & Parsing

/**
 * Thrown when data format is not supported.
 *
 * @example
 * ```typescript
 * try {
 *   const parsed = parseData(unknownFormat)
 * } catch (error) {
 *   if (error instanceof CCIPDataFormatUnsupportedError) {
 *     console.log(`Unsupported format: ${error.context.data}`)
 *   }
 * }
 * ```
 */
export class CCIPDataFormatUnsupportedError extends CCIPError {
  override readonly name = 'CCIPDataFormatUnsupportedError'
  /** Creates a data format unsupported error. */
  constructor(data: unknown, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.DATA_FORMAT_UNSUPPORTED, `Unsupported data format: ${String(data)}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, data },
    })
  }
}

/**
 * Thrown when typeAndVersion string cannot be parsed.
 *
 * @example
 * ```typescript
 * try {
 *   const [type, version] = await chain.typeAndVersion(contractAddress)
 * } catch (error) {
 *   if (error instanceof CCIPTypeVersionInvalidError) {
 *     console.log(`Cannot parse: ${error.context.typeAndVersion}`)
 *   }
 * }
 * ```
 */
export class CCIPTypeVersionInvalidError extends CCIPError {
  override readonly name = 'CCIPTypeVersionInvalidError'
  /** Creates a type version invalid error. */
  constructor(typeAndVersion: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TYPE_VERSION_INVALID, `Invalid typeAndVersion: "${typeAndVersion}"`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, typeAndVersion },
    })
  }
}

/**
 * Thrown when no block found before timestamp.
 *
 * @example
 * ```typescript
 * try {
 *   const block = await chain.getBlockBeforeTimestamp(timestamp)
 * } catch (error) {
 *   if (error instanceof CCIPBlockBeforeTimestampNotFoundError) {
 *     console.log(`No block before timestamp: ${error.context.timestamp}`)
 *   }
 * }
 * ```
 */
export class CCIPBlockBeforeTimestampNotFoundError extends CCIPError {
  override readonly name = 'CCIPBlockBeforeTimestampNotFoundError'
  /** Creates a block before timestamp not found error. */
  constructor(timestamp: number, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.BLOCK_BEFORE_TIMESTAMP_NOT_FOUND,
      `Could not find a block prior to timestamp=${timestamp}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, timestamp },
      },
    )
  }
}

/**
 * Thrown when message decoding fails.
 *
 * @example
 * ```typescript
 * try {
 *   const message = EVMChain.decodeMessage(log)
 * } catch (error) {
 *   if (error instanceof CCIPMessageDecodeError) {
 *     console.log(`Decode failed: ${error.context.reason}`)
 *   }
 * }
 * ```
 */
export class CCIPMessageDecodeError extends CCIPError {
  override readonly name = 'CCIPMessageDecodeError'
  /** Creates a message decode error. */
  constructor(reason?: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MESSAGE_DECODE_FAILED,
      reason ? `Failed to decode message: ${reason}` : 'Failed to decode message',
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, reason },
      },
    )
  }
}

/**
 * Thrown when network family is not supported for an operation.
 *
 * @example
 * ```typescript
 * try {
 *   const chain = await Chain.fromUrl(rpcUrl)
 * } catch (error) {
 *   if (error instanceof CCIPNetworkFamilyUnsupportedError) {
 *     console.log(`Unsupported family: ${error.context.family}`)
 *   }
 * }
 * ```
 */
export class CCIPNetworkFamilyUnsupportedError extends CCIPError {
  override readonly name = 'CCIPNetworkFamilyUnsupportedError'
  /** Creates a network family unsupported error. */
  constructor(family: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.NETWORK_FAMILY_UNSUPPORTED, `Unsupported network family: ${family}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, family },
    })
  }
}

/**
 * Thrown when RPC endpoint not found.
 *
 * @example
 * ```typescript
 * try {
 *   const chain = await EVMChain.fromUrl(rpcUrl)
 * } catch (error) {
 *   if (error instanceof CCIPRpcNotFoundError) {
 *     console.log(`No RPC for chainId: ${error.context.chainId}`)
 *   }
 * }
 * ```
 */
export class CCIPRpcNotFoundError extends CCIPError {
  override readonly name = 'CCIPRpcNotFoundError'
  /** Creates an RPC not found error. */
  constructor(chain: string | number, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.RPC_NOT_FOUND, `No RPC found for chain=${chain}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, chain },
    })
  }
}

/**
 * Thrown when logs not found for filter criteria. Transient: logs may not be indexed yet.
 *
 * @example
 * ```typescript
 * try {
 *   const logs = await chain.getLogs(filter)
 * } catch (error) {
 *   if (error instanceof CCIPLogsNotFoundError) {
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 5000)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPLogsNotFoundError extends CCIPError {
  override readonly name = 'CCIPLogsNotFoundError'
  /** Creates a logs not found error. */
  constructor(filter?: unknown, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LOGS_NOT_FOUND, 'No logs found matching the filter criteria', {
      ...options,
      isTransient: true,
      retryAfterMs: 5000,
      context: { ...options?.context, filter },
    })
  }
}

/**
 * Thrown when log topics not found.
 *
 * @example
 * ```typescript
 * try {
 *   const logs = await chain.getLogs({ startBlock: 0, topics: ['0xunknown'] })
 * } catch (error) {
 *   if (error instanceof CCIPLogTopicsNotFoundError) {
 *     console.log(`Topics not matched: ${error.context.topics}`)
 *   }
 * }
 * ```
 */
export class CCIPLogTopicsNotFoundError extends CCIPError {
  override readonly name = 'CCIPLogTopicsNotFoundError'
  /** Creates a log topics not found error. */
  constructor(topics: unknown, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LOG_TOPICS_NOT_FOUND, `Could not find matching topics: ${String(topics)}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, topics },
    })
  }
}

/**
 * Thrown when trying to `watch` logs but giving a fixed `endBlock`.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.watchLogs({ startBlock: 0, endBlock: 1000 }) // Fixed endBlock not allowed
 * } catch (error) {
 *   if (error instanceof CCIPLogsWatchRequiresFinalityError) {
 *     console.log('Use "latest" or "finalized" for endBlock in watch mode')
 *   }
 * }
 * ```
 */
export class CCIPLogsWatchRequiresFinalityError extends CCIPError {
  override readonly name = 'CCIPLogsWatchRequiresFinalityError'
  /** Creates a logs watch requires finality error. */
  constructor(endBlock?: number | string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.LOGS_WATCH_REQUIRES_FINALITY,
      `Watch mode requires finality config for endBlock (latest, finalized or block depth=negative)`,
      { ...options, isTransient: false, context: { ...options?.context, endBlock } },
    )
  }
}

/**
 * Thrown when trying to `watch` logs but no start position provided.
 *
 * @deprecated Log queries now require a start position for all modes and throw
 * {@link CCIPLogsRequiresStartError}; this class remains exported for compatibility.
 */
export class CCIPLogsWatchRequiresStartError extends CCIPError {
  override readonly name = 'CCIPLogsWatchRequiresStartError'
  /** Creates a logs watch requires start error. */
  constructor(options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LOGS_WATCH_REQUIRES_START, `Watch mode requires startBlock or startTime`, {
      ...options,
      isTransient: false,
    })
  }
}

/**
 * Thrown when two data sources disagree mid-scan (e.g. the TON v3 index's transaction
 * list and the v2 RPC's transaction pages), or the on-chain transaction chain link
 * breaks — the block in progress may be incomplete. Transient by nature: callers
 * should drop the in-progress block and retry/resume from their last known cursor;
 * the sources converge on their own.
 */
export class CCIPLogsStreamInconsistentError extends CCIPError {
  override readonly name = 'CCIPLogsStreamInconsistentError'
  /** Creates a logs stream inconsistent error. */
  constructor(detail: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LOGS_STREAM_INCONSISTENT, `Logs stream inconsistent: ${detail}`, {
      ...options,
      isTransient: true,
    })
  }
}

/**
 * Thrown when querying logs without an explicit start position.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getLogs({ address: '0x...', topics: ['CCIPMessageSent'] })
 * } catch (error) {
 *   if (error instanceof CCIPLogsRequiresStartError) {
 *     console.log('Provide startBlock or startTime')
 *   }
 * }
 * ```
 */
export class CCIPLogsRequiresStartError extends CCIPError {
  override readonly name = 'CCIPLogsRequiresStartError'
  /** Creates a logs requires start error. */
  constructor(options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LOGS_REQUIRES_START, `Logs query requires startBlock, startTime or since`, {
      ...options,
      isTransient: false,
    })
  }
}

/**
 * Thrown when address is required for logs filtering, but not provided.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getLogs({ startBlock: 0, topics: [...] }) // Missing address
 * } catch (error) {
 *   if (error instanceof CCIPLogsAddressRequiredError) {
 *     console.log('Contract address is required for this chain')
 *   }
 * }
 * ```
 */
export class CCIPLogsAddressRequiredError extends CCIPError {
  override readonly name = 'CCIPLogsAddressRequiredError'
  /** Creates a Solana program address required error. */
  constructor(options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LOGS_ADDRESS_REQUIRED, 'Address is required for logs filtering', {
      ...options,
      isTransient: false,
    })
  }
}

/**
 * Thrown when a getLogs request is rejected because the requested block range is too large.
 * Transient: the caller should retry with a smaller range.
 *
 * @example
 * ```typescript
 * try {
 *   const logs = await chain.getLogs({ startBlock: 0, endBlock: 100000 })
 * } catch (error) {
 *   if (error instanceof CCIPLogRangeTooLargeError) {
 *     const { maxRange, suggestedRange } = error.context
 *     console.log(`Reduce range to ${maxRange} blocks`)
 *   }
 * }
 * ```
 */
export class CCIPLogRangeTooLargeError extends CCIPError {
  override readonly name = 'CCIPLogRangeTooLargeError'
  /** Creates a log range too large error. */
  constructor(
    info: { requestedRange?: number; maxRange?: number; suggestedRange?: [number, number] },
    options?: CCIPErrorOptions,
  ) {
    const maxRangeStr = info.maxRange !== undefined ? ` (max: ${info.maxRange})` : ''
    super(CCIPErrorCode.LOG_RANGE_TOO_LARGE, `getLogs block range is too large${maxRangeStr}`, {
      ...options,
      isTransient: true,
      context: { ...options?.context, ...info },
    })
  }
}

// Chain Family

/**
 * Thrown when network family does not match expected for a Chain constructor.
 *
 * @example
 * ```typescript
 * try {
 *   const chain = new EVMChain(provider, solanaNetworkInfo) // Wrong family
 * } catch (error) {
 *   if (error instanceof CCIPChainFamilyMismatchError) {
 *     console.log(`Expected ${error.context.expected}, got ${error.context.actual}`)
 *   }
 * }
 * ```
 */
export class CCIPChainFamilyMismatchError extends CCIPError {
  override readonly name = 'CCIPChainFamilyMismatchError'
  /** Creates a chain family mismatch error. */
  constructor(chainName: string, expected: string, actual: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.CHAIN_FAMILY_MISMATCH,
      `Invalid network family for ${chainName}: expected ${expected}, got ${actual}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, chainName, expected, actual },
      },
    )
  }
}

// Token Pool

/**
 * Thrown when legacy (pre-1.5) token pools are not supported.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getTokenPoolConfigs(legacyPool)
 * } catch (error) {
 *   if (error instanceof CCIPLegacyTokenPoolsUnsupportedError) {
 *     console.log('Upgrade to CCIP v1.5+ token pools')
 *   }
 * }
 * ```
 */
export class CCIPLegacyTokenPoolsUnsupportedError extends CCIPError {
  override readonly name = 'CCIPLegacyTokenPoolsUnsupportedError'
  /** Creates a legacy token pools unsupported error. */
  constructor(options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LEGACY_TOKEN_POOLS_UNSUPPORTED, 'Legacy <1.5 token pools not supported', {
      ...options,
      isTransient: false,
    })
  }
}

// Merkle Validation

/**
 * Thrown when merkle proof is empty.
 *
 * @example
 * ```typescript
 * try {
 *   verifyMerkleProof({ leaves: [], proofs: [] })
 * } catch (error) {
 *   if (error instanceof CCIPMerkleProofEmptyError) {
 *     console.log('Cannot verify empty merkle proof')
 *   }
 * }
 * ```
 */
export class CCIPMerkleProofEmptyError extends CCIPError {
  override readonly name = 'CCIPMerkleProofEmptyError'
  /** Creates a merkle proof empty error. */
  constructor(options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MERKLE_PROOF_EMPTY,
      'Cannot verify merkle proof: leaves and proofs are empty',
      {
        ...options,
        isTransient: false,
      },
    )
  }
}

/**
 * Thrown when merkle leaves or proofs exceed max limit.
 *
 * @example
 * ```typescript
 * try {
 *   verifyMerkleProof({ leaves: largeArray, proofs })
 * } catch (error) {
 *   if (error instanceof CCIPMerkleProofTooLargeError) {
 *     console.log(`Proof exceeds limit: ${error.context.limit}`)
 *   }
 * }
 * ```
 */
export class CCIPMerkleProofTooLargeError extends CCIPError {
  override readonly name = 'CCIPMerkleProofTooLargeError'
  /** Creates a merkle proof too large error. */
  constructor(limit: number, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.MERKLE_PROOF_TOO_LARGE, `Leaves or proofs exceed limit of ${limit}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, limit },
    })
  }
}

/**
 * Thrown when total hashes exceed max merkle tree size.
 *
 * @example
 * ```typescript
 * try {
 *   createMerkleTree(hashes)
 * } catch (error) {
 *   if (error instanceof CCIPMerkleHashesTooLargeError) {
 *     console.log(`${error.context.totalHashes} exceeds limit ${error.context.limit}`)
 *   }
 * }
 * ```
 */
export class CCIPMerkleHashesTooLargeError extends CCIPError {
  override readonly name = 'CCIPMerkleHashesTooLargeError'
  /** Creates a merkle hashes too large error. */
  constructor(totalHashes: number, limit: number, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MERKLE_HASHES_TOO_LARGE,
      `Total hashes ${totalHashes} exceeds limit ${limit}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, totalHashes, limit },
      },
    )
  }
}

/**
 * Thrown when source flags count does not match expected total.
 *
 * @example
 * ```typescript
 * try {
 *   verifyMerkleProof({ hashes, sourceFlags })
 * } catch (error) {
 *   if (error instanceof CCIPMerkleFlagsMismatchError) {
 *     console.log(`Hashes: ${error.context.totalHashes}, Flags: ${error.context.flagsLength}`)
 *   }
 * }
 * ```
 */
export class CCIPMerkleFlagsMismatchError extends CCIPError {
  override readonly name = 'CCIPMerkleFlagsMismatchError'
  /** Creates a merkle flags mismatch error. */
  constructor(totalHashes: number, flagsLength: number, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MERKLE_FLAGS_MISMATCH,
      `Hashes ${totalHashes} != sourceFlags ${flagsLength}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, totalHashes, flagsLength },
      },
    )
  }
}

/**
 * Thrown when proof source flags count does not match proof hashes.
 *
 * @example
 * ```typescript
 * try {
 *   verifyMerkleProof({ sourceFlags, proofs })
 * } catch (error) {
 *   if (error instanceof CCIPMerkleProofFlagsMismatchError) {
 *     console.log(`Flags: ${error.context.sourceProofCount}, Proofs: ${error.context.proofsLength}`)
 *   }
 * }
 * ```
 */
export class CCIPMerkleProofFlagsMismatchError extends CCIPError {
  override readonly name = 'CCIPMerkleProofFlagsMismatchError'
  /** Creates a merkle proof flags mismatch error. */
  constructor(sourceProofCount: number, proofsLength: number, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MERKLE_PROOF_FLAGS_MISMATCH,
      `Proof source flags ${sourceProofCount} != proof hashes ${proofsLength}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, sourceProofCount, proofsLength },
      },
    )
  }
}

/**
 * Thrown when not all proofs were consumed during verification.
 *
 * @example
 * ```typescript
 * try {
 *   verifyMerkleProof({ leaves, proofs, root })
 * } catch (error) {
 *   if (error instanceof CCIPMerkleProofIncompleteError) {
 *     console.log('Merkle proof verification incomplete')
 *   }
 * }
 * ```
 */
export class CCIPMerkleProofIncompleteError extends CCIPError {
  override readonly name = 'CCIPMerkleProofIncompleteError'
  /** Creates a merkle proof incomplete error. */
  constructor(options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MERKLE_PROOF_INCOMPLETE,
      'Merkle verification failed: not all proofs were consumed',
      {
        ...options,
        isTransient: false,
      },
    )
  }
}

/**
 * Thrown on internal merkle computation error.
 *
 * @example
 * ```typescript
 * try {
 *   computeMerkleRoot(hashes)
 * } catch (error) {
 *   if (error instanceof CCIPMerkleInternalError) {
 *     console.log(`Internal merkle error: ${error.message}`)
 *   }
 * }
 * ```
 */
export class CCIPMerkleInternalError extends CCIPError {
  override readonly name = 'CCIPMerkleInternalError'
  /** Creates a merkle internal error. */
  constructor(message: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.MERKLE_INTERNAL_ERROR, message, {
      ...options,
      isTransient: false,
    })
  }
}

// Address Validation

/**
 * Thrown when EVM address is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   EVMChain.getAddress('not-an-address')
 * } catch (error) {
 *   if (error instanceof CCIPAddressInvalidEvmError) {
 *     console.log(`Invalid address: ${error.context.address}`)
 *   }
 * }
 * ```
 */
export class CCIPAddressInvalidError extends CCIPError {
  override readonly name = 'CCIPAddressInvalidError'
  /** Creates an address invalid error for the given chain family. */
  constructor(address: BytesLike, family: ChainFamily, options?: CCIPErrorOptions) {
    const len = address.length
    const type = typeof address === 'object' ? address.constructor.name : typeof address
    let bytesLen
    try {
      bytesLen = getAddressBytes(address).length
    } catch (err) {
      bytesLen = (err as Error).message
    }
    super(CCIPErrorCode.ADDRESS_INVALID, `Invalid ${family} address: ${util.inspect(address)}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, address, family, len, type, bytesLen },
    })
  }
}

// Version Requirements

/**
 * Thrown when CCIP version requires lane info.
 *
 * @example
 * ```typescript
 * try {
 *   EVMChain.decodeCommits(log) // Missing lane for v1.6
 * } catch (error) {
 *   if (error instanceof CCIPVersionRequiresLaneError) {
 *     console.log(`Version ${error.context.version} requires lane parameter`)
 *   }
 * }
 * ```
 */
export class CCIPVersionRequiresLaneError extends CCIPError {
  override readonly name = 'CCIPVersionRequiresLaneError'
  /** Creates a version requires lane error. */
  constructor(version: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.VERSION_REQUIRES_LANE,
      `Decoding commits from CCIP ${version} requires lane`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, version },
      },
    )
  }
}

/**
 * Thrown when version feature is unavailable.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getFeature(oldVersion)
 * } catch (error) {
 *   if (error instanceof CCIPVersionFeatureUnavailableError) {
 *     console.log(`${error.context.feature} requires v${error.context.minVersion}+`)
 *   }
 * }
 * ```
 */
export class CCIPVersionFeatureUnavailableError extends CCIPError {
  override readonly name = 'CCIPVersionFeatureUnavailableError'
  /** Creates a version feature unavailable error. */
  constructor(feature: string, version: string, minVersion?: string, options?: CCIPErrorOptions) {
    const msg = minVersion
      ? `${feature} requires version >= ${minVersion}, got ${version}`
      : `${feature} not available in version ${version}`
    super(CCIPErrorCode.VERSION_FEATURE_UNAVAILABLE, msg, {
      ...options,
      isTransient: false,
      context: { ...options?.context, feature, version, minVersion },
    })
  }
}

// Contract Validation

/**
 * Thrown when contract is not a Router or expected CCIP contract.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getRouterForOnRamp(address)
 * } catch (error) {
 *   if (error instanceof CCIPContractNotRouterError) {
 *     console.log(`${error.context.address} is "${error.context.typeAndVersion}"`)
 *   }
 * }
 * ```
 */
export class CCIPContractNotRouterError extends CCIPError {
  override readonly name = 'CCIPContractNotRouterError'
  /** Creates a contract not router error. */
  constructor(address: string, typeAndVersion: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.CONTRACT_NOT_ROUTER,
      `Not a Router, Ramp or expected contract: ${address} is "${typeAndVersion}"`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, address, typeAndVersion },
      },
    )
  }
}

// Log Data

/**
 * Thrown when log data is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   const message = EVMChain.decodeMessage(log)
 * } catch (error) {
 *   if (error instanceof CCIPLogDataInvalidError) {
 *     console.log(`Invalid log data: ${error.context.data}`)
 *   }
 * }
 * ```
 */
export class CCIPLogDataInvalidError extends CCIPError {
  override readonly name = 'CCIPLogDataInvalidError'
  /** Creates a log data invalid error. */
  constructor(data: unknown, options?: CCIPErrorOptions & { chain?: ChainFamily }) {
    const chain = options?.chain
    super(
      CCIPErrorCode.LOG_DATA_INVALID,
      `Invalid ${chain ? chain + ' ' : ''}log data: ${String(data)}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, data, ...(chain && { chain }) },
      },
    )
  }
}

// Wallet

/**
 * Thrown when wallet is not a valid signer.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.sendMessage({ ...opts, wallet: invalidWallet })
 * } catch (error) {
 *   if (error instanceof CCIPWalletInvalidError) {
 *     console.log('Provide a valid signer wallet')
 *   }
 * }
 * ```
 */
export class CCIPWalletInvalidError extends CCIPError {
  override readonly name = 'CCIPWalletInvalidError'
  /** Creates a wallet invalid error. */
  constructor(wallet: unknown, options?: CCIPErrorOptions & { className?: string }) {
    const className = options?.className
    const msg = className
      ? `${className} requires a valid wallet, got ${String(wallet)}`
      : `Wallet must be a Signer, got ${String(wallet)}`
    super(CCIPErrorCode.WALLET_INVALID, msg, {
      ...options,
      isTransient: false,
      context: { ...options?.context, ...(className && { className }) },
    })
  }
}

/**
 * Thrown when the signing wallet is connected to a different chain than the calldata was built
 * for. Raised before anything is signed, broadcast or nonce-consumed.
 *
 * @example
 * ```typescript
 * try {
 *   await cct.deployToken({ ...opts, wallet }) // wallet connected to another network
 * } catch (error) {
 *   if (error instanceof CCIPWalletChainMismatchError) {
 *     console.log(`Expected chain ${error.context.expected}, wallet on ${error.context.actual}`)
 *   }
 * }
 * ```
 */
export class CCIPWalletChainMismatchError extends CCIPError {
  override readonly name = 'CCIPWalletChainMismatchError'
  /**
   * Creates a wallet chain mismatch error. The message names the wallet's chain when `actual` is
   * a known network; `context.actual` stays the raw id.
   */
  constructor(
    chainName: string,
    expected: number | string,
    actual: number | string,
    options?: CCIPErrorOptions,
  ) {
    let actualChain = String(actual)
    try {
      actualChain = `${networkInfo(actual).name} (${actual})`
    } catch {
      // unknown network: the bare id is all there is to show
    }
    super(
      CCIPErrorCode.WALLET_CHAIN_MISMATCH,
      `Wallet is connected to the wrong chain for ${chainName}: expected ${expected}, got ${actualChain}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, chainName, expected, actual },
      },
    )
  }
}

// Source Chain

/**
 * Thrown when source chain is unsupported for EVM hasher.
 *
 * @example
 * ```typescript
 * try {
 *   const hasher = chain.getDestLeafHasher(lane)
 * } catch (error) {
 *   if (error instanceof CCIPSourceChainUnsupportedError) {
 *     console.log(`Unsupported source: ${error.context.chainSelector}`)
 *   }
 * }
 * ```
 */
export class CCIPSourceChainUnsupportedError extends CCIPError {
  override readonly name = 'CCIPSourceChainUnsupportedError'
  /** Creates a source chain unsupported error. */
  constructor(chainSelector: bigint, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.SOLANA_SOURCE_CHAIN_UNSUPPORTED,
      `Unsupported source chain: ${chainSelector}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, chainSelector: String(chainSelector) },
      },
    )
  }
}

// Solana-specific errors

/**
 * Thrown when block time cannot be retrieved for a slot. Transient: slot may not be indexed.
 *
 * @example
 * ```typescript
 * try {
 *   const timestamp = await solanaChain.getBlockTimestamp(slot)
 * } catch (error) {
 *   if (error instanceof CCIPBlockTimeNotFoundError) {
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 5000)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPBlockTimeNotFoundError extends CCIPError {
  override readonly name = 'CCIPBlockTimeNotFoundError'
  /** Creates a block time not found error. */
  constructor(block: number | string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.BLOCK_TIME_NOT_FOUND, `Could not get block time for slot ${block}`, {
      ...options,
      isTransient: true,
      retryAfterMs: 5000,
      context: { ...options?.context, block },
    })
  }
}

/**
 * Thrown when topics are not valid strings.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getLogs({ startBlock: 0, topics: [123] }) // Invalid topic type
 * } catch (error) {
 *   if (error instanceof CCIPTopicsInvalidError) {
 *     console.log('Topics must be string values')
 *   }
 * }
 * ```
 */
export class CCIPTopicsInvalidError extends CCIPError {
  override readonly name = 'CCIPTopicsInvalidError'
  /** Creates a Solana topics invalid error. */
  constructor(topics: unknown[], options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TOPICS_INVALID, `event topics must be string values`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, topics },
    })
  }
}

/**
 * Thrown when reference addresses account not found for offRamp. Transient: may not be synced.
 *
 * @example
 * ```typescript
 * try {
 *   await solanaChain.getOffRampForRouter(router)
 * } catch (error) {
 *   if (error instanceof CCIPSolanaRefAddressesNotFoundError) {
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 5000)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPSolanaRefAddressesNotFoundError extends CCIPError {
  override readonly name = 'CCIPSolanaRefAddressesNotFoundError'
  /** Creates a reference addresses not found error. */
  constructor(offRamp: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.SOLANA_REF_ADDRESSES_NOT_FOUND,
      `referenceAddresses account not found for offRamp=${offRamp}`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 5000,
        context: { ...options?.context, offRamp },
      },
    )
  }
}

/**
 * Thrown when OffRamp events not found in feeQuoter transactions. Transient: events may not be indexed.
 *
 * @example
 * ```typescript
 * try {
 *   await solanaChain.getOffRampsForRouter(router)
 * } catch (error) {
 *   if (error instanceof CCIPSolanaOffRampEventsNotFoundError) {
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 10000)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPSolanaOffRampEventsNotFoundError extends CCIPError {
  override readonly name = 'CCIPSolanaOffRampEventsNotFoundError'
  /** Creates an offRamp events not found error. */
  constructor(feeQuoter: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.SOLANA_OFFRAMP_EVENTS_NOT_FOUND,
      `Could not find OffRamp events in feeQuoter=${feeQuoter} txs`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 10000,
        context: { ...options?.context, feeQuoter },
      },
    )
  }
}

/**
 * Thrown when token pool info not found.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getTokenPoolConfigs(tokenPool)
 * } catch (error) {
 *   if (error instanceof CCIPTokenPoolInfoNotFoundError) {
 *     console.log(`TokenPool not found: ${error.context.tokenPool}`)
 *   }
 * }
 * ```
 */
export class CCIPTokenPoolInfoNotFoundError extends CCIPError {
  override readonly name = 'CCIPTokenPoolInfoNotFoundError'
  /** Creates a token pool info not found error. */
  constructor(tokenPool: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TOKEN_POOL_INFO_NOT_FOUND, `TokenPool info not found: ${tokenPool}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, tokenPool },
    })
  }
}

/**
 * Thrown when a pool read needs the local token, but none is given: the pool serves multiple
 * tokens (a multi-token pool), so the pool address alone does not select one token's
 * configuration. Matches the pool's own `LocalTokenRequired()` revert.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getTokenPoolConfig(tokenPool)
 * } catch (error) {
 *   if (error instanceof CCIPLocalTokenRequiredError) {
 *     const config = await chain.getTokenPoolConfig(tokenPool, { token })
 *   }
 * }
 * ```
 */
export class CCIPLocalTokenRequiredError extends CCIPError {
  override readonly name = 'CCIPLocalTokenRequiredError'
  /** Creates a local token required error. */
  constructor(tokenPool: string, typeAndVersion: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.LOCAL_TOKEN_REQUIRED,
      `TokenPool ${tokenPool} (${typeAndVersion}) serves multiple tokens; pass the local token`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, tokenPool, typeAndVersion },
      },
    )
  }
}

/**
 * Thrown when an ERC-8056 token reports a current UI multiplier that is zero or
 * above {@link MAX_UI_MULTIPLIER} (1e24, 1,000,000x); converting amounts with it would be wrong.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getTokenInfo(token)
 * } catch (error) {
 *   if (error instanceof CCIPUIMultiplierInvalidError) {
 *     console.log(`Invalid multiplier ${error.context.value} on ${error.context.token}`)
 *   }
 * }
 * ```
 */
export class CCIPUIMultiplierInvalidError extends CCIPError {
  override readonly name = 'CCIPUIMultiplierInvalidError'
  /** Creates a UI multiplier invalid error. */
  constructor(token: string, value: bigint, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.UI_MULTIPLIER_INVALID,
      `Token ${token} reports an invalid ERC-8056 UI multiplier: ${value}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, token, value },
      },
    )
  }
}

/** The lane of a token transfer, in the context of the lane status errors. */
type TokenTransferLane = {
  /** The token on the chain that checks the lane: the source token outbound, the destination token inbound. */
  token: string
  /** The token pool on the chain that checks the lane. */
  tokenPool: string
  /** The source chain of the transfer. */
  sourceChainSelector: bigint
  /** The destination chain of the transfer. */
  destChainSelector: bigint
}

/**
 * Thrown when a pause stops a token transfer: a multi-token pool's global pause, or a pause of the
 * token or of the remote chain in the transfer's direction. `context.scope` gives the pause
 * (`'global'`, `'token'` or `'chain'`) and `context.direction` the direction (`'outbound'` on the
 * source, `'inbound'` on the destination). Not transient: only the pool's pause admins can lift it.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getFee({ router, destChainSelector, message })
 * } catch (error) {
 *   if (error instanceof CCIPTokenTransferPausedError) {
 *     console.log(`${error.context.token} is paused (${error.context.scope})`)
 *   }
 * }
 * ```
 */
export class CCIPTokenTransferPausedError extends CCIPError {
  override readonly name = 'CCIPTokenTransferPausedError'
  /** Creates a token transfer paused error. */
  constructor(
    status: Extract<LaneStatus, { status: 'paused' }>,
    lane: TokenTransferLane,
    options?: CCIPErrorOptions,
  ) {
    const source = networkInfo(lane.sourceChainSelector).name
    const dest = networkInfo(lane.destChainSelector).name
    super(
      CCIPErrorCode.TOKEN_TRANSFER_PAUSED,
      `Token ${lane.token} transfers from "${source}" to "${dest}" are paused: ${status.scope} ${status.direction} pause on tokenPool=${lane.tokenPool}`,
      {
        ...options,
        isTransient: false,
        context: {
          ...options?.context,
          ...lane,
          scope: status.scope,
          direction: status.direction,
        },
      },
    )
  }
}

/**
 * Thrown when a token's lane lacks a configuration record that a transfer in that direction
 * requires, so the transfer would revert (e.g. a multi-token pool's `LaneFeeNotFound` on send).
 * `context.missing` lists the record types: `'connection'`, `'remotePool'`, `'rateLimit'`, `'fee'`,
 * `'destOverhead'` or `'security'`. Decoded from a `LaneFeeNotFound` revert, it lists both
 * `'fee'` and `'destOverhead'`, because the revert does not say which one is missing. Not
 * transient: the pool's configuration must change.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getFee({ router, destChainSelector, message })
 * } catch (error) {
 *   if (error instanceof CCIPLaneConfigIncompleteError) {
 *     console.log(`Lane not ready, missing: ${error.context.missing.join(', ')}`)
 *   }
 * }
 * ```
 */
export class CCIPLaneConfigIncompleteError extends CCIPError {
  override readonly name = 'CCIPLaneConfigIncompleteError'
  /** Creates a lane config incomplete error. */
  constructor(
    missing: readonly LaneRecordType[],
    lane: Omit<TokenTransferLane, 'tokenPool'> & { tokenPool?: string },
    options?: CCIPErrorOptions,
  ) {
    const source = networkInfo(lane.sourceChainSelector).name
    const dest = networkInfo(lane.destChainSelector).name
    super(
      CCIPErrorCode.LANE_CONFIG_INCOMPLETE,
      `Token ${lane.token} lane from "${source}" to "${dest}" lacks required config record(s): ${missing.join(', ')}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, ...lane, missing: [...missing] },
      },
    )
  }
}

/**
 * Thrown when SPL token is invalid or not Token-2022.
 *
 * @example
 * ```typescript
 * try {
 *   await solanaChain.getTokenInfo(tokenAddress)
 * } catch (error) {
 *   if (error instanceof CCIPSplTokenInvalidError) {
 *     console.log(`Invalid SPL token: ${error.context.token}`)
 *   }
 * }
 * ```
 */
export class CCIPSplTokenInvalidError extends CCIPError {
  override readonly name = 'CCIPSplTokenInvalidError'
  /** Creates an SPL token invalid error. */
  constructor(token: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TOKEN_INVALID_SPL, `Invalid SPL token or Token-2022: ${token}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, token },
    })
  }
}

/**
 * Thrown when token data cannot be parsed.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getTokenInfo(tokenAddress)
 * } catch (error) {
 *   if (error instanceof CCIPTokenDataParseError) {
 *     console.log(`Cannot parse token: ${error.context.token}`)
 *   }
 * }
 * ```
 */
export class CCIPTokenDataParseError extends CCIPError {
  override readonly name = 'CCIPTokenDataParseError'
  /** Creates a token data parse error. */
  constructor(token: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TOKEN_DATA_PARSE_FAILED, `Unable to parse token data for ${token}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, token },
    })
  }
}

/**
 * Thrown when EVMExtraArgsV2 has unsupported length.
 *
 * @example
 * ```typescript
 * try {
 *   SolanaChain.decodeExtraArgs(data)
 * } catch (error) {
 *   if (error instanceof CCIPExtraArgsLengthInvalidError) {
 *     console.log(`Unsupported length: ${error.context.length}`)
 *   }
 * }
 * ```
 */
export class CCIPExtraArgsLengthInvalidError extends CCIPError {
  override readonly name = 'CCIPExtraArgsLengthInvalidError'
  /** Creates an extraArgs length invalid error. */
  constructor(length: number, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.EXTRA_ARGS_LENGTH_INVALID, `Unsupported EVMExtraArgsV2 length: ${length}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, length },
    })
  }
}

/**
 * @deprecated Deprecated in v1.7 (2026-05-25). Use {@link CCIPExtraArgsEncodingUnsupportedError} with chainFamily='SVM' instead.
 *
 * Thrown when Solana can only encode EVMExtraArgsV2 but got different args.
 *
 * @example
 * ```typescript
 * try {
 *   SolanaChain.encodeExtraArgs(unsupportedArgs)
 * } catch (error) {
 *   if (error instanceof CCIPSolanaExtraArgsEncodingError) {
 *     console.log('Use EVMExtraArgsV2 format for Solana')
 *   }
 * }
 * ```
 */
export class CCIPSolanaExtraArgsEncodingError extends CCIPError {
  override readonly name = 'CCIPSolanaExtraArgsEncodingError'
  /** Creates a Solana extraArgs encoding error. */
  constructor(options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.EXTRA_ARGS_SOLANA_EVM_ONLY,
      'Solana extraArgs encoding only supports EVMExtraArgsV2 format',
      {
        ...options,
        isTransient: false,
      },
    )
  }
}

/**
 * Thrown when log data is missing or not a string.
 *
 * @example
 * ```typescript
 * try {
 *   const message = Chain.decodeMessage(log)
 * } catch (error) {
 *   if (error instanceof CCIPLogDataMissingError) {
 *     console.log('Log data is missing or invalid')
 *   }
 * }
 * ```
 */
export class CCIPLogDataMissingError extends CCIPError {
  override readonly name = 'CCIPLogDataMissingError'
  /** Creates a log data missing error. */
  constructor(options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LOG_DATA_MISSING, 'Log data is missing or invalid: expected string value', {
      ...options,
      isTransient: false,
    })
  }
}

/**
 * Thrown when ExecutionState is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   const receipt = Chain.decodeReceipt(log)
 * } catch (error) {
 *   if (error instanceof CCIPExecutionStateInvalidError) {
 *     console.log(`Invalid state: ${error.context.state}`)
 *   }
 * }
 * ```
 */
export class CCIPExecutionStateInvalidError extends CCIPError {
  override readonly name = 'CCIPExecutionStateInvalidError'
  /** Creates an execution state invalid error. */
  constructor(state: unknown, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.EXECUTION_STATE_INVALID, `Invalid ExecutionState: ${String(state)}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, state },
    })
  }
}

/**
 * Thrown when execution report message is not for the expected chain.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.execute({ offRamp, input, wallet })
 * } catch (error) {
 *   if (error instanceof CCIPExecutionReportChainMismatchError) {
 *     console.log(`Message not for ${error.context.chain}`)
 *   }
 * }
 * ```
 */
export class CCIPExecutionReportChainMismatchError extends CCIPError {
  override readonly name = 'CCIPExecutionReportChainMismatchError'
  /** Creates an execution report chain mismatch error. */
  constructor(chain: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.MESSAGE_CHAIN_MISMATCH, `ExecutionReport's message not for ${chain}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, chain },
    })
  }
}

/**
 * Thrown when token pool state PDA not found.
 *
 * @example
 * ```typescript
 * try {
 *   await solanaChain.getTokenPoolConfigs(tokenPool)
 * } catch (error) {
 *   if (error instanceof CCIPTokenPoolStateNotFoundError) {
 *     console.log(`State not found at: ${error.context.tokenPool}`)
 *   }
 * }
 * ```
 */
export class CCIPTokenPoolStateNotFoundError extends CCIPError {
  override readonly name = 'CCIPTokenPoolStateNotFoundError'
  /** Creates a token pool state not found error. */
  constructor(tokenPool: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.TOKEN_POOL_STATE_NOT_FOUND,
      `TokenPool State PDA not found at ${tokenPool}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, tokenPool },
      },
    )
  }
}

/**
 * Thrown when ChainConfig not found for token pool and remote chain.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.getTokenPoolRemotes(tokenPool, destChainSelector)
 * } catch (error) {
 *   if (error instanceof CCIPTokenPoolChainConfigNotFoundError) {
 *     console.log(`No config for ${error.context.remoteNetwork}`)
 *   }
 * }
 * ```
 */
export class CCIPTokenPoolChainConfigNotFoundError extends CCIPError {
  override readonly name = 'CCIPTokenPoolChainConfigNotFoundError'
  /** Creates a token pool chain config not found error. */
  constructor(
    address: string,
    tokenPool: string,
    remoteNetwork: string,
    options?: CCIPErrorOptions,
  ) {
    super(
      CCIPErrorCode.TOKEN_REMOTE_NOT_CONFIGURED,
      `ChainConfig not found at ${address} for tokenPool=${tokenPool} and remoteNetwork=${remoteNetwork}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, address, tokenPool, remoteNetwork },
      },
    )
  }
}

// Aptos-specific errors

/**
 * Thrown when Aptos network is unknown.
 *
 * @example
 * ```typescript
 * try {
 *   const chain = await AptosChain.fromUrl('https://unknown-network')
 * } catch (error) {
 *   if (error instanceof CCIPAptosNetworkUnknownError) {
 *     console.log(`Unknown network: ${error.context.url}`)
 *   }
 * }
 * ```
 */
export class CCIPAptosNetworkUnknownError extends CCIPError {
  override readonly name = 'CCIPAptosNetworkUnknownError'
  /** Creates an Aptos network unknown error. */
  constructor(url: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.APTOS_NETWORK_UNKNOWN, `Unknown Aptos network: ${url}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, url },
    })
  }
}

/**
 * Thrown when Aptos transaction type is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   await aptosChain.getMessagesInTx(txHash)
 * } catch (error) {
 *   if (error instanceof CCIPAptosTransactionTypeInvalidError) {
 *     console.log('Expected user_transaction type')
 *   }
 * }
 * ```
 */
export class CCIPAptosTransactionTypeInvalidError extends CCIPError {
  override readonly name = 'CCIPAptosTransactionTypeInvalidError'
  /** Creates an Aptos transaction type invalid error. */
  constructor(options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.APTOS_TX_TYPE_INVALID,
      'Invalid Aptos transaction type: expected user_transaction',
      {
        ...options,
        isTransient: false,
      },
    )
  }
}

/**
 * Thrown when Aptos registry type is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   await aptosChain.getTokenAdminRegistryFor(registry)
 * } catch (error) {
 *   if (error instanceof CCIPAptosRegistryTypeInvalidError) {
 *     console.log(`Expected TokenAdminRegistry, got: ${error.context.actualType}`)
 *   }
 * }
 * ```
 */
export class CCIPAptosRegistryTypeInvalidError extends CCIPError {
  override readonly name = 'CCIPAptosRegistryTypeInvalidError'
  /** Creates an Aptos registry type invalid error. */
  constructor(registry: string, actualType: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.REGISTRY_TYPE_INVALID,
      `Expected ${registry} to have TokenAdminRegistry type, got=${actualType}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, registry, actualType },
      },
    )
  }
}

/**
 * @deprecated Deprecated in v1.7 (2026-05-25). Use {@link CCIPLogDataInvalidError} with chain='Aptos' instead.
 *
 * Thrown when Aptos log data is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   const message = AptosChain.decodeMessage(log)
 * } catch (error) {
 *   if (error instanceof CCIPAptosLogInvalidError) {
 *     console.log(`Invalid log: ${error.context.log}`)
 *   }
 * }
 * ```
 */
export class CCIPAptosLogInvalidError extends CCIPError {
  override readonly name = 'CCIPAptosLogInvalidError'
  /** Creates an Aptos log invalid error. */
  constructor(log: unknown, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LOG_APTOS_INVALID, `Invalid aptos log: ${String(log)}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, log },
    })
  }
}

/**
 * @deprecated Deprecated in v1.7 (2026-05-25). Use {@link CCIPExtraArgsEncodingUnsupportedError} with chainFamily='Aptos' instead.
 *
 * Thrown when Aptos can only encode specific extra args types.
 *
 * @example
 * ```typescript
 * try {
 *   AptosChain.encodeExtraArgs(unsupportedArgs)
 * } catch (error) {
 *   if (error instanceof CCIPAptosExtraArgsEncodingError) {
 *     console.log('Use EVMExtraArgsV2 or SVMExtraArgsV1 for Aptos')
 *   }
 * }
 * ```
 */
export class CCIPAptosExtraArgsEncodingError extends CCIPError {
  override readonly name = 'CCIPAptosExtraArgsEncodingError'
  /** Creates an Aptos extraArgs encoding error. */
  constructor(options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.EXTRA_ARGS_APTOS_RESTRICTION,
      'Aptos can only encode EVMExtraArgsV2 & SVMExtraArgsV1',
      {
        ...options,
        isTransient: false,
      },
    )
  }
}

/**
 * @deprecated Deprecated in v1.7 (2026-05-25). Use {@link CCIPWalletInvalidError} with className option instead.
 *
 * Thrown when Aptos wallet is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   await aptosChain.sendMessage({ ...opts, wallet: invalidWallet })
 * } catch (error) {
 *   if (error instanceof CCIPAptosWalletInvalidError) {
 *     console.log('Provide a valid Aptos account wallet')
 *   }
 * }
 * ```
 */
export class CCIPAptosWalletInvalidError extends CCIPError {
  override readonly name = 'CCIPAptosWalletInvalidError'
  /** Creates an Aptos wallet invalid error. */
  constructor(className: string, wallet: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.WALLET_INVALID,
      `${className}.sendMessage requires an Aptos account wallet, got=${wallet}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, className, wallet },
      },
    )
  }
}

/**
 * Thrown when Aptos expects EVMExtraArgsV2 reports.
 *
 * @example
 * ```typescript
 * try {
 *   await aptosChain.execute({ offRamp, input, wallet })
 * } catch (error) {
 *   if (error instanceof CCIPAptosExtraArgsV2RequiredError) {
 *     console.log('Aptos requires EVMExtraArgsV2 format')
 *   }
 * }
 * ```
 */
export class CCIPAptosExtraArgsV2RequiredError extends CCIPError {
  override readonly name = 'CCIPAptosExtraArgsV2RequiredError'
  /** Creates an Aptos EVMExtraArgsV2 required error. */
  constructor(options?: CCIPErrorOptions) {
    super(CCIPErrorCode.EXTRA_ARGS_APTOS_V2_REQUIRED, 'Aptos expects EVMExtraArgsV2 reports', {
      ...options,
      isTransient: false,
    })
  }
}

/**
 * @deprecated Deprecated in v1.7 (2026-05-25). Use {@link CCIPTokenNotRegisteredError} instead.
 *
 * Thrown when token is not registered in Aptos registry.
 *
 * @example
 * ```typescript
 * try {
 *   await aptosChain.getRegistryTokenConfig(registry, token)
 * } catch (error) {
 *   if (error instanceof CCIPAptosTokenNotRegisteredError) {
 *     console.log(`Token ${error.context.token} not in registry`)
 *   }
 * }
 * ```
 */
export class CCIPAptosTokenNotRegisteredError extends CCIPError {
  override readonly name = 'CCIPAptosTokenNotRegisteredError'
  /** Creates an Aptos token not registered error. */
  constructor(token: string, registry: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.TOKEN_NOT_REGISTERED,
      `Token=${token} not registered in registry=${registry}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, token, registry },
      },
    )
  }
}

/**
 * Thrown for unexpected Aptos transaction type.
 *
 * @example
 * ```typescript
 * try {
 *   await aptosChain.getTransaction(txHash)
 * } catch (error) {
 *   if (error instanceof CCIPAptosTransactionTypeUnexpectedError) {
 *     console.log(`Unexpected type: ${error.context.type}`)
 *   }
 * }
 * ```
 */
export class CCIPAptosTransactionTypeUnexpectedError extends CCIPError {
  override readonly name = 'CCIPAptosTransactionTypeUnexpectedError'
  /** Creates an Aptos transaction type unexpected error. */
  constructor(type: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.APTOS_TX_TYPE_UNEXPECTED, `Unexpected transaction type="${type}"`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, type },
    })
  }
}

/**
 * Thrown when Aptos address with module is required.
 *
 * @example
 * ```typescript
 * try {
 *   await aptosChain.getLogs({ address: '0x1', startBlock: 0 }) // Missing module
 * } catch (error) {
 *   if (error instanceof CCIPAptosAddressModuleRequiredError) {
 *     console.log('Provide address with module name')
 *   }
 * }
 * ```
 */
export class CCIPAptosAddressModuleRequiredError extends CCIPError {
  override readonly name = 'CCIPAptosAddressModuleRequiredError'
  /** Creates an Aptos address module required error. */
  constructor(options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.APTOS_ADDRESS_MODULE_REQUIRED,
      'Aptos address with module name is required for this operation',
      {
        ...options,
        isTransient: false,
      },
    )
  }
}

/**
 * Thrown when Aptos topic is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   await aptosChain.getLogs({ startBlock: 0, topics: ['invalid'] })
 * } catch (error) {
 *   if (error instanceof CCIPAptosTopicInvalidError) {
 *     console.log(`Invalid topic: ${error.context.topic}`)
 *   }
 * }
 * ```
 */
export class CCIPAptosTopicInvalidError extends CCIPError {
  override readonly name = 'CCIPAptosTopicInvalidError'
  /** Creates an Aptos topic invalid error. */
  constructor(topic?: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.APTOS_TOPIC_INVALID,
      topic ? `Unknown topic event handler="${topic}"` : 'single string topic required',
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, topic },
      },
    )
  }
}

// Borsh

/**
 * Thrown when Borsh type is unknown.
 *
 * @example
 * ```typescript
 * try {
 *   decodeBorsh(data, 'UnknownType')
 * } catch (error) {
 *   if (error instanceof CCIPBorshTypeUnknownError) {
 *     console.log(`Unknown type: ${error.context.name}`)
 *   }
 * }
 * ```
 */
export class CCIPBorshTypeUnknownError extends CCIPError {
  override readonly name = 'CCIPBorshTypeUnknownError'
  /** Creates a Borsh type unknown error. */
  constructor(name: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.BORSH_TYPE_UNKNOWN, `Unknown type: ${name}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, name },
    })
  }
}

/**
 * Thrown when Borsh method is unknown.
 *
 * @example
 * ```typescript
 * try {
 *   callBorshMethod('unknownMethod')
 * } catch (error) {
 *   if (error instanceof CCIPBorshMethodUnknownError) {
 *     console.log(`Unknown method: ${error.context.method}`)
 *   }
 * }
 * ```
 */
export class CCIPBorshMethodUnknownError extends CCIPError {
  override readonly name = 'CCIPBorshMethodUnknownError'
  /** Creates a Borsh method unknown error. */
  constructor(method: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.BORSH_METHOD_UNKNOWN, `Unknown method: ${method}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, method },
    })
  }
}

// CLI & Validation

/**
 * Thrown when CLI argument is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   parseArguments(['--invalid-arg'])
 * } catch (error) {
 *   if (error instanceof CCIPArgumentInvalidError) {
 *     console.log(`${error.context.argument}: ${error.context.reason}`)
 *   }
 * }
 * ```
 */
export class CCIPArgumentInvalidError extends CCIPError {
  override readonly name = 'CCIPArgumentInvalidError'
  /** Creates an argument invalid error. */
  constructor(argument: string, reason: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.ARGUMENT_INVALID, `Invalid argument "${argument}": ${reason}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, argument, reason },
    })
  }
}

/**
 * Thrown when execution receipt not found in tx logs. Transient: receipt may not be indexed yet.
 *
 * @example
 * ```typescript
 * try {
 *   const receipt = await chain.getExecutionReceiptInTx(txHash)
 * } catch (error) {
 *   if (error instanceof CCIPReceiptNotFoundError) {
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 5000)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPReceiptNotFoundError extends CCIPError {
  override readonly name = 'CCIPReceiptNotFoundError'
  /** Creates a receipt not found error. */
  constructor(txHash: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.RECEIPT_NOT_FOUND, `Could not find receipt in tx logs: ${txHash}`, {
      ...options,
      isTransient: true,
      retryAfterMs: 5000,
      context: { ...options?.context, txHash },
    })
  }
}

/**
 * Thrown when data cannot be parsed.
 *
 * @example
 * ```typescript
 * try {
 *   const parsed = Chain.parse(data)
 * } catch (error) {
 *   if (error instanceof CCIPDataParseError) {
 *     console.log(`Parse failed for: ${error.context.data}`)
 *   }
 * }
 * ```
 */
export class CCIPDataParseError extends CCIPError {
  override readonly name = 'CCIPDataParseError'
  /** Creates a data parse error. */
  constructor(data: string, options?: CCIPErrorOptions) {
    const truncated = data.length > 66 ? `${data.slice(0, 66)}...` : data
    super(CCIPErrorCode.DATA_PARSE_FAILED, `Could not parse data: ${truncated}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, data },
    })
  }
}

/**
 * Thrown when token not found in supported tokens list.
 *
 * @example
 * ```typescript
 * try {
 *   const tokens = await chain.getSupportedTokens(router, destChainSelector)
 * } catch (error) {
 *   if (error instanceof CCIPTokenNotFoundError) {
 *     console.log(`Token not found: ${error.context.token}`)
 *   }
 * }
 * ```
 */
export class CCIPTokenNotFoundError extends CCIPError {
  override readonly name = 'CCIPTokenNotFoundError'
  /** Creates a token not found error. */
  constructor(token: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TOKEN_NOT_FOUND, `Token not found: ${token}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, token },
    })
  }
}

/** Thrown when account has insufficient balance for operation. */
export class CCIPInsufficientBalanceError extends CCIPError {
  override readonly name = 'CCIPInsufficientBalanceError'
  /** Creates an insufficient balance error. */
  constructor(have: string, need: string, symbol = 'UNKNOWN', options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.INSUFFICIENT_BALANCE,
      `Insufficient balance: have ${have} ${symbol}, need ${need} ${symbol}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, have, need, symbol },
      },
    )
  }
}

/**
 * Thrown when an operation requires user interaction (prompt, Ledger USB) but the CLI
 * is running in non-interactive mode (`--no-interactive` or piped stdin).
 */
export class CCIPInteractiveRequiredError extends CCIPError {
  override readonly name = 'CCIPInteractiveRequiredError'
  /** Creates an interactive-required error. */
  constructor(message: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.INTERACTIVE_REQUIRED, message, {
      ...options,
      isTransient: false,
    })
  }
}

// Solana-specific (additional)

/**
 * Thrown when router config not found at PDA.
 *
 * @example
 * ```typescript
 * try {
 *   await solanaChain.getOnRampForRouter(router, destChainSelector)
 * } catch (error) {
 *   if (error instanceof CCIPSolanaRouterConfigNotFoundError) {
 *     console.log(`Config not found at: ${error.context.configPda}`)
 *   }
 * }
 * ```
 */
export class CCIPSolanaRouterConfigNotFoundError extends CCIPError {
  override readonly name = 'CCIPSolanaRouterConfigNotFoundError'
  /** Creates a Solana router config not found error. */
  constructor(configPda: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.SOLANA_ROUTER_CONFIG_NOT_FOUND, `Router config not found at ${configPda}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, configPda },
    })
  }
}

/**
 * Thrown when the CCIP 2.0 account resolution flow cannot complete: a stage returned no or
 * foreign return data, or resolution did not terminate within the round limit.
 *
 * @example
 * ```typescript
 * try {
 *   await resolveAccounts(ctx, { programId, caller, ixData })
 * } catch (error) {
 *   if (error instanceof CCIPSolanaAccountResolutionError) {
 *     console.log(`Resolution failed at round ${error.context.round}: ${error.message}`)
 *   }
 * }
 * ```
 */
export class CCIPSolanaAccountResolutionError extends CCIPError {
  override readonly name = 'CCIPSolanaAccountResolutionError'
  /** Creates a Solana account resolution error. */
  constructor(
    reason: string,
    context: { programId: string; round: number; stage: string },
    options?: CCIPErrorOptions,
  ) {
    super(
      CCIPErrorCode.SOLANA_ACCOUNT_RESOLUTION_FAILED,
      `Account resolution failed for ${context.programId} at round ${context.round} (${context.stage}): ${reason}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, ...context, reason },
      },
    )
  }
}

/**
 * Thrown when a buffered CCIP 2.0 execution is generated before its execution inputs buffer is
 * complete: `execute_v2`'s accounts are resolved on-chain from the buffer, which needs all of its
 * chunks. `context.missingChunks` is how many are left to write; `context.stale` is set when the
 * buffer holds other inputs, and must be closed and rewritten first.
 *
 * @example
 * ```typescript
 * try {
 *   await solanaChain.generateUnsignedExecute({ messageId, payer, forceBuffer: true })
 * } catch (error) {
 *   if (error instanceof CCIPSolanaExecutionBufferIncompleteError) {
 *     const buffering = await solanaChain.generateUnsignedExecuteBuffer({ messageId, payer })
 *     // sign and send buffering.instructions, then retry
 *   }
 * }
 * ```
 */
export class CCIPSolanaExecutionBufferIncompleteError extends CCIPError {
  override readonly name = 'CCIPSolanaExecutionBufferIncompleteError'
  /** Creates a Solana execution inputs buffer incomplete error. */
  constructor(
    context: { buffer: string; bufferId: string; missingChunks: number; stale: boolean },
    options?: CCIPErrorOptions,
  ) {
    super(
      CCIPErrorCode.SOLANA_EXECUTION_BUFFER_INCOMPLETE,
      `Execution inputs buffer ${context.buffer} is ${context.stale ? 'holding other inputs' : 'incomplete'}: ${context.missingChunks} chunk(s) left to write before execute_v2 can be resolved from it`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, ...context },
      },
    )
  }
}

/** Why a lane can't take a Solana CCIP 2.0 message; see {@link CCIPSolanaV2LaneUnavailableError}. */
export type SolanaV2LaneUnavailableReason =
  | 'lane-not-configured'
  | 'router-without-v2-support'
  | 'allowlist-enabled'

/**
 * Thrown when a Solana message requires a CCIP 2.0 lane (its extraArgs are GenericExtraArgsV3),
 * but the router can't send it over one: the lane isn't configured for 2.0, the router doesn't
 * have 2.0 support yet, or the lane has its sender allowlist enabled, which the SDK doesn't send
 * 2.0 messages over while the router has a 1.6 lane to fall back to.
 *
 * @example
 * ```typescript
 * try {
 *   await solanaChain.sendMessage({ router, destChainSelector, message, wallet })
 * } catch (error) {
 *   if (error instanceof CCIPSolanaV2LaneUnavailableError) {
 *     console.log(`No 2.0 lane (${error.context.reason}); retry with legacy extraArgs`)
 *   }
 * }
 * ```
 */
export class CCIPSolanaV2LaneUnavailableError extends CCIPError {
  override readonly name = 'CCIPSolanaV2LaneUnavailableError'
  /** Creates a Solana CCIP 2.0 lane unavailable error. */
  constructor(
    reason: SolanaV2LaneUnavailableReason,
    context: { router: string; destChainSelector: bigint },
    options?: CCIPErrorOptions,
  ) {
    const why = {
      'lane-not-configured': 'the lane is not configured for CCIP 2.0',
      'router-without-v2-support': "the router doesn't have CCIP 2.0 support yet",
      'allowlist-enabled': 'the lane has its sender allowlist enabled',
    }[reason]
    super(
      CCIPErrorCode.SOLANA_V2_LANE_UNAVAILABLE,
      `Message requires a CCIP 2.0 lane from router ${context.router} to ${context.destChainSelector}, but ${why}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, ...context, reason },
      },
    )
  }
}

/**
 * Thrown when a Solana receiver's `ReceiverRegistry` account (under the router, seeds
 * `[receiver_registry, receiver]`) exists but isn't a valid registry: wrong discriminator or an
 * unknown schema version. A 2.0 OffRamp rejects messages to such a receiver.
 *
 * @example
 * ```typescript
 * try {
 *   await solanaChain.estimateReceiveExecution({ offRamp, message })
 * } catch (error) {
 *   if (error instanceof CCIPSolanaReceiverRegistryInvalidError) {
 *     console.log(`Bad registry ${error.context.registry} for ${error.context.receiver}`)
 *   }
 * }
 * ```
 */
export class CCIPSolanaReceiverRegistryInvalidError extends CCIPError {
  override readonly name = 'CCIPSolanaReceiverRegistryInvalidError'
  /** Creates a Solana receiver registry invalid error. */
  constructor(
    context: { registry: string; receiver: string; reason: string },
    options?: CCIPErrorOptions,
  ) {
    super(
      CCIPErrorCode.SOLANA_RECEIVER_REGISTRY_INVALID,
      `Invalid ReceiverRegistry ${context.registry} for receiver ${context.receiver}: ${context.reason}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, ...context },
      },
    )
  }
}

/**
 * Thrown when fee result from router is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   const fee = await solanaChain.getFee(router, message)
 * } catch (error) {
 *   if (error instanceof CCIPSolanaFeeResultInvalidError) {
 *     console.log(`Invalid fee result: ${error.context.result}`)
 *   }
 * }
 * ```
 */
export class CCIPSolanaFeeResultInvalidError extends CCIPError {
  override readonly name = 'CCIPSolanaFeeResultInvalidError'
  /** Creates a Solana fee result invalid error. */
  constructor(result: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.SOLANA_FEE_RESULT_INVALID, `Invalid fee result from router: ${result}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, result },
    })
  }
}

/**
 * Thrown when token mint not found.
 *
 * @example
 * ```typescript
 * try {
 *   await solanaChain.getTokenInfo(mintAddress)
 * } catch (error) {
 *   if (error instanceof CCIPTokenMintNotFoundError) {
 *     console.log(`Mint not found: ${error.context.token}`)
 *   }
 * }
 * ```
 */
export class CCIPTokenMintNotFoundError extends CCIPError {
  override readonly name = 'CCIPTokenMintNotFoundError'
  /** Creates a token mint not found error. */
  constructor(token: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.TOKEN_MINT_NOT_FOUND, `Mint ${token} not found`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, token },
    })
  }
}

/**
 * Thrown when token mint exists but is not a valid SPL token (wrong owner program).
 *
 * @example
 * ```typescript
 * try {
 *   const tokenInfo = await solanaChain.getTokenInfo(mintAddress)
 * } catch (error) {
 *   if (error instanceof CCIPTokenMintInvalidError) {
 *     console.log(`Invalid mint: ${error.context.token}`)
 *     console.log(`Owner: ${error.context.actualOwner}`)
 *     console.log(`Expected: ${error.context.expectedOwners.join(' or ')}`)
 *   }
 * }
 * ```
 */
export class CCIPTokenMintInvalidError extends CCIPError {
  override readonly name = 'CCIPTokenMintInvalidError'
  /** Creates a token mint invalid error. */
  constructor(
    token: string,
    actualOwner: string,
    expectedOwners: string[],
    options?: CCIPErrorOptions,
  ) {
    super(
      CCIPErrorCode.TOKEN_MINT_INVALID,
      `Token ${token} is not a valid SPL token mint. ` +
        `Account is owned by ${actualOwner}, but expected one of: ${expectedOwners.join(' or ')}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, token, actualOwner, expectedOwners },
      },
    )
  }
}

/**
 * Thrown when token amount is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.sendMessage({ tokenAmounts: [{ token: '', amount: 0n }] })
 * } catch (error) {
 *   if (error instanceof CCIPTokenAmountInvalidError) {
 *     console.log('Token address and positive amount required')
 *   }
 * }
 * ```
 */
export class CCIPTokenAmountInvalidError extends CCIPError {
  override readonly name = 'CCIPTokenAmountInvalidError'
  /** Creates a token amount invalid error. */
  constructor(options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.TOKEN_AMOUNT_INVALID,
      'Invalid token amount: token address and positive amount required',
      {
        ...options,
        isTransient: false,
      },
    )
  }
}

/**
 * Thrown when token account (e.g., Solana ATA) does not exist for holder.
 *
 * @example
 * ```typescript
 * try {
 *   const balance = await solanaChain.getBalance({ address: holder, token: mint })
 * } catch (error) {
 *   if (error instanceof CCIPTokenAccountNotFoundError) {
 *     console.log(`No ATA for token ${error.context.token}`)
 *     console.log(`Holder: ${error.context.holder}`)
 *   }
 * }
 * ```
 */
export class CCIPTokenAccountNotFoundError extends CCIPError {
  override readonly name = 'CCIPTokenAccountNotFoundError'
  /** Creates a token account not found error. */
  constructor(token: string, holder: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.TOKEN_ACCOUNT_NOT_FOUND,
      `Token account not found for token ${token} and holder ${holder}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, token, holder },
      },
    )
  }
}

/**
 * Thrown when transaction not finalized after timeout. Transient: may need more time.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.waitFinalized(txHash)
 * } catch (error) {
 *   if (error instanceof CCIPTransactionNotFinalizedError) {
 *     if (error.isTransient) {
 *       await sleep(error.retryAfterMs ?? 10000)
 *     }
 *   }
 * }
 * ```
 */
export class CCIPTransactionNotFinalizedError extends CCIPError {
  override readonly name = 'CCIPTransactionNotFinalizedError'
  /** Creates a transaction not finalized error. */
  constructor(signature: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.TRANSACTION_NOT_FINALIZED,
      `Transaction ${signature} not finalized after timeout`,
      {
        ...options,
        isTransient: true,
        retryAfterMs: 10000,
        context: { ...options?.context, signature },
      },
    )
  }
}

/**
 * Thrown when CCTP event decode fails.
 *
 * @example
 * ```typescript
 * try {
 *   const cctpData = decodeCctpEvent(log)
 * } catch (error) {
 *   if (error instanceof CCIPCctpDecodeError) {
 *     console.log(`CCTP decode failed: ${error.context.log}`)
 *   }
 * }
 * ```
 */
export class CCIPCctpDecodeError extends CCIPError {
  override readonly name = 'CCIPCctpDecodeError'
  /** Creates a CCTP decode error. */
  constructor(log: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.CCTP_DECODE_FAILED, `Failed to decode CCTP event: ${log}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, log },
    })
  }
}

/**
 * @deprecated Deprecated in v1.7 (2026-05-25). Use {@link CCIPHasherVersionUnsupportedError} with chain='Sui' instead.
 *
 * Thrown when Sui hasher version is unsupported.
 *
 * @example
 * ```typescript
 * try {
 *   const hasher = SuiChain.getDestLeafHasher(lane)
 * } catch (error) {
 *   if (error instanceof CCIPSuiHasherVersionUnsupportedError) {
 *     console.log(`Unsupported hasher: ${error.context.version}`)
 *   }
 * }
 * ```
 */
export class CCIPSuiHasherVersionUnsupportedError extends CCIPError {
  override readonly name = 'CCIPSuiHasherVersionUnsupportedError'
  /** Creates a Sui hasher version unsupported error. */
  constructor(version: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.HASHER_VERSION_UNSUPPORTED,
      `Unsupported hasher version for Sui: ${version}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, version },
      },
    )
  }
}

/**
 * Thrown when Sui message version is invalid.
 *
 * @example
 * ```typescript
 * try {
 *   const message = SuiChain.decodeMessage(log)
 * } catch (error) {
 *   if (error instanceof CCIPSuiMessageVersionInvalidError) {
 *     console.log('Only CCIP v1.6 format is supported for Sui')
 *   }
 * }
 * ```
 */
export class CCIPSuiMessageVersionInvalidError extends CCIPError {
  override readonly name = 'CCIPSuiMessageVersionInvalidError'
  /** Creates a Sui message version invalid error. */
  constructor(options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.MESSAGE_VERSION_INVALID,
      'Invalid Sui message: only CCIP v1.6 format is supported',
      {
        ...options,
        isTransient: false,
      },
    )
  }
}

/**
 * @deprecated Deprecated in v1.7 (2026-05-25). Use {@link CCIPLogDataInvalidError} with chain='Sui' instead.
 *
 * Thrown when Sui log data is invalid.
 *
 * This error occurs when attempting to decode a Sui event log that doesn't
 * conform to the expected CCIP message format.
 *
 * @example
 * ```typescript
 * try {
 *   const message = SuiChain.decodeMessage(log)
 * } catch (error) {
 *   if (error instanceof CCIPSuiLogInvalidError) {
 *     console.log('Invalid Sui log format:', error.context.log)
 *   }
 * }
 * ```
 */
export class CCIPSuiLogInvalidError extends CCIPError {
  override readonly name = 'CCIPSuiLogInvalidError'
  /**
   * Creates a Sui log invalid error.
   *
   * @param log - The invalid log data
   * @param options - Additional error options
   */
  constructor(log: unknown, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LOG_DATA_INVALID, `Invalid sui log: ${String(log)}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, log },
    })
  }
}

/**
 * @deprecated Deprecated in v1.7 (2026-05-25). Use {@link CCIPLaneVersionUnsupportedError} instead.
 *
 * Thrown when Solana lane version is unsupported.
 *
 * @example
 * ```typescript
 * try {
 *   const lane = await solanaChain.getLane(onRamp, offRamp)
 * } catch (error) {
 *   if (error instanceof CCIPSolanaLaneVersionUnsupportedError) {
 *     console.log(`Unsupported version: ${error.context.version}`)
 *   }
 * }
 * ```
 */
export class CCIPSolanaLaneVersionUnsupportedError extends CCIPError {
  override readonly name = 'CCIPSolanaLaneVersionUnsupportedError'
  /** Creates a Solana lane version unsupported error. */
  constructor(version: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.LANE_VERSION_UNSUPPORTED, `Unsupported lane version: ${version}`, {
      ...options,
      isTransient: false,
      context: { ...options?.context, version },
    })
  }
}

/**
 * @deprecated Deprecated in v1.7 (2026-05-25). Use {@link CCIPHasherVersionUnsupportedError} with chain='Aptos' instead.
 *
 * Thrown when Aptos hasher version is unsupported.
 *
 * @example
 * ```typescript
 * try {
 *   const hasher = AptosChain.getDestLeafHasher(lane)
 * } catch (error) {
 *   if (error instanceof CCIPAptosHasherVersionUnsupportedError) {
 *     console.log(`Unsupported hasher: ${error.context.version}`)
 *   }
 * }
 * ```
 */
export class CCIPAptosHasherVersionUnsupportedError extends CCIPError {
  override readonly name = 'CCIPAptosHasherVersionUnsupportedError'
  /** Creates an Aptos hasher version unsupported error. */
  constructor(version: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.APTOS_HASHER_VERSION_UNSUPPORTED,
      `Unsupported hasher version for Aptos: ${version}`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, version },
      },
    )
  }
}

// API Client

/**
 * Thrown when API client is not available (explicitly opted out).
 *
 * @example
 * ```typescript
 * const chain = await EVMChain.fromUrl(rpc, { apiClient: null }) // Opt-out of API
 * try {
 *   await chain.getLaneLatency(destChainSelector)
 * } catch (error) {
 *   if (error instanceof CCIPApiClientNotAvailableError) {
 *     console.log('API client disabled - initialize with apiClient or remove opt-out')
 *   }
 * }
 * ```
 */
export class CCIPApiClientNotAvailableError extends CCIPError {
  override readonly name = 'CCIPApiClientNotAvailableError'
  /**
   * Creates an API client not available error.
   * @param options - Additional error options
   */
  constructor(options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.API_CLIENT_NOT_AVAILABLE,
      'CCIP API client is not available. Initialize with an apiClient or remove the explicit opt-out (apiClient: null).',
      { ...options, isTransient: false },
    )
  }
}

/**
 * Thrown when API returns hasNextPage=true unexpectedly (more than 100 messages).
 *
 * @example
 * ```typescript
 * try {
 *   const messages = await chain.getMessagesInTx(txHash)
 * } catch (error) {
 *   if (error instanceof CCIPUnexpectedPaginationError) {
 *     console.log(`Too many messages in tx: ${error.context.txHash}`)
 *     console.log(`Message count: ${error.context.messageCount}+`)
 *   }
 * }
 * ```
 */
export class CCIPUnexpectedPaginationError extends CCIPError {
  override readonly name = 'CCIPUnexpectedPaginationError'
  /**
   * Creates an unexpected pagination error.
   * @param txHash - Source transaction hash.
   * @param messageCount - Number of messages returned in the first page.
   * @param options - Optional error options.
   */
  constructor(txHash: string, messageCount: number, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.API_UNEXPECTED_PAGINATION,
      `Transaction ${txHash} contains more CCIP messages than expected (${messageCount}+ returned with hasNextPage=true)`,
      {
        ...options,
        isTransient: false,
        context: { ...options?.context, txHash, messageCount },
      },
    )
  }
}

// Viem Adapter

/**
 * Thrown when viem adapter encounters an issue.
 *
 * @example
 * ```typescript
 * import { fromViemClient } from '@chainlink/ccip-sdk/viem'
 *
 * try {
 *   const chain = await fromViemClient(viemClient)
 * } catch (error) {
 *   if (error instanceof CCIPViemAdapterError) {
 *     console.log(`Viem adapter error: ${error.message}`)
 *   }
 * }
 * ```
 */
export class CCIPViemAdapterError extends CCIPError {
  override readonly name = 'CCIPViemAdapterError'
  /**
   * Creates a viem adapter error.
   * @param message - Error message describing the issue
   * @param options - Additional error options including recovery hints
   */
  constructor(message: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.VIEM_ADAPTER_ERROR, message, {
      ...options,
      isTransient: false,
    })
  }
}

// Finality

/**
 * Thrown when a receiver contract, or the token pool of a transferred token, rejects the
 * requested finality.
 *
 * The receiver (or pool) either does not support `"safe"` (FCR) finality, or requires a higher
 * minimum confirmation depth than what was requested. Inspect `context.requested` and
 * `context.allowed` for the exact mismatch; a pool rejection also has `context.tokenPool` and
 * `context.token`.
 *
 * @example
 * ```typescript
 * try {
 *   await chain.estimateReceiveExecution({ offRamp, message })
 * } catch (error) {
 *   if (error instanceof CCIPFinalityNotAllowedError) {
 *     console.log(
 *       `Receiver ${error.context.receiver} rejected finality`,
 *       `requested=${error.context.requested}`,
 *       `allowed=${JSON.stringify(error.context.allowed)}`,
 *     )
 *   }
 * }
 * ```
 */
export class CCIPFinalityNotAllowedError extends CCIPError {
  override readonly name = 'CCIPFinalityNotAllowedError'
  /**
   * Creates a finality not allowed error.
   * @param requested - The finality value that was requested (`"safe"` or a block depth number).
   * @param allowed - The finality config the receiver (or token pool) actually accepts.
   * @param options - Optional error options; a `context.tokenPool` names the pool as the rejecter.
   */
  constructor(requested: FinalityRequested, allowed: FinalityAllowed, options?: CCIPErrorOptions) {
    const tokenPool = options?.context?.tokenPool
    const subject = typeof tokenPool === 'string' ? `TokenPool ${tokenPool}` : 'Receiver'
    const detail =
      requested === 'safe'
        ? `${subject} does not support "safe" finality`
        : allowed.finalityDepth
          ? `${subject} requires minimum finality depth of ${allowed.finalityDepth}, but ${requested} was requested`
          : `${subject} does not support block depth finality, but ${requested} was requested`
    super(CCIPErrorCode.FINALITY_NOT_ALLOWED, detail, {
      ...options,
      isTransient: false,
      context: { ...options?.context, requested, allowed },
    })
  }
}

/**
 * Thrown when the destination pool's `releaseOrMint` simulation reverts. A revert means the
 * message would not execute on the destination, so the send is blocked — regardless of whether the
 * SDK recognizes the specific error. Rather than classify the revert into bespoke error subclasses,
 * this single error carries the raw encoded revert in `context.revert` so the caller can decode it
 * with the SDK's standard parse (`EVMChain.parse(context.revert)`) and branch on the exact cause;
 * the message also includes a best-effort decoded name for convenience.
 *
 * `isTransient` reflects whether the specific revert typically clears on its own — a liquidity
 * shortfall, an inbound rate/bridge limit, or an RMN curse (`true`, retry may later succeed) versus
 * a mint-authority or lane-config problem (`false`, needs a fix). It is passed in by the caller via
 * `options.isTransient`; when omitted it defaults to `false`.
 *
 * @example
 * ```typescript
 * import { CCIPDestExecutionRevertError, EVMChain } from '@chainlink/ccip-sdk'
 *
 * try {
 *   await estimateReceiveExecution({ source, dest, routerOrRamp, message })
 * } catch (error) {
 *   if (error instanceof CCIPDestExecutionRevertError) {
 *     const parsed = EVMChain.parse(error.context.revert) // decode the raw revert
 *     console.log(`Dest execution would revert: ${parsed?.error}`, 'retryable:', error.isTransient)
 *   }
 * }
 * ```
 */
export class CCIPDestExecutionRevertError extends CCIPError {
  override readonly name = 'CCIPDestExecutionRevertError'
  /**
   * Creates a destination-execution revert error.
   * @param detail - Best-effort decoded revert for the message (name + data, or raw selector).
   * @param options - Optional error options. Put the raw encoded revert in `context.revert` for
   *   the caller to parse, and pass `isTransient` when the revert is one that recovers on its own.
   */
  constructor(detail: string, options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.DEST_EXECUTION_REVERT,
      `Destination pool releaseOrMint would revert: ${detail}`,
      { ...options, isTransient: options?.isTransient ?? false },
    )
  }
}

/**
 * Thrown when the source pool's `lockOrBurn` simulation reverts with a genuine on-chain gate —
 * sender allowlist, outbound rate limit, finality gate, chain not allowed. The real `ccipSend`
 * would revert with the same cause, so the send is blocked at preflight. Like
 * {@link CCIPDestExecutionRevertError}, the raw encoded revert is carried in `context.revert` for
 * the caller to decode with `EVMChain.parse` and branch on the exact cause.
 *
 * Reverts attributable to the simulation setup itself (the pool's token balance is only
 * best-effort state-overridden) are NOT raised as this error — they fall back to the decimals
 * default instead of blocking.
 *
 * @example
 * ```typescript
 * import { CCIPSourcePoolRevertError, EVMChain } from '@chainlink/ccip-sdk'
 *
 * try {
 *   await estimateReceiveExecution({ source, dest, routerOrRamp, message })
 * } catch (error) {
 *   if (error instanceof CCIPSourcePoolRevertError) {
 *     const parsed = EVMChain.parse(error.context.revert)
 *     console.log(`ccipSend would revert: ${parsed?.error}`, 'retryable:', error.isTransient)
 *   }
 * }
 * ```
 */
export class CCIPSourcePoolRevertError extends CCIPError {
  override readonly name = 'CCIPSourcePoolRevertError'
  /**
   * Creates a source-pool revert error.
   * @param detail - Best-effort decoded revert for the message (name + data, or raw selector).
   * @param options - Optional error options. Put the raw encoded revert in `context.revert` for
   *   the caller to parse, and pass `isTransient` when the revert is one that recovers on its own.
   */
  constructor(detail: string, options?: CCIPErrorOptions) {
    super(CCIPErrorCode.SOURCE_POOL_REVERT, `Source pool lockOrBurn would revert: ${detail}`, {
      ...options,
      isTransient: options?.isTransient ?? false,
    })
  }
}

/**
 * Thrown when the destination pool's `releaseOrMint` simulation could not be performed at all, so
 * executability is undetermined (neither proven nor disproven). It is distinct from
 * {@link CCIPDestExecutionRevertError}, which means the call did revert and the message would not
 * execute. The `reason` (also in `context.reason`) tells why the check could not run:
 *
 * - `'transport'`: the `eth_call` failed with an RPC/transport error rather than a contract
 *   revert. **Transient** (`isTransient === true`) — retry, optionally against a different
 *   destination RPC.
 * - `'attestation-required'`: the destination pool consumes offchain token data (a CCTP
 *   attestation or bridge proof — e.g. USDC/CCTP v1, Lombard v1 pools) that only exists after the
 *   message is sent, so the check is fundamentally unavailable pre-send. **Not transient** —
 *   retrying pre-send can never succeed; the check becomes possible post-send (e.g.
 *   `manual-exec --estimate-gas-limit`, where the real attestation is supplied).
 *
 * @example
 * ```typescript
 * try {
 *   await estimateReceiveExecution({ source, dest, routerOrRamp, message })
 * } catch (error) {
 *   if (error instanceof CCIPDestSimulationUnavailableError && error.isTransient) {
 *     // retry, optionally with a different dest RPC
 *   }
 * }
 * ```
 */
export class CCIPDestSimulationUnavailableError extends CCIPError {
  override readonly name = 'CCIPDestSimulationUnavailableError'
  /** Why the simulation could not be performed. */
  readonly reason: 'transport' | 'attestation-required'
  /**
   * Creates a destination-simulation-unavailable error.
   * @param reason - `'transport'` for RPC/transport failures (transient),
   *   `'attestation-required'` for pools whose `releaseOrMint` needs offchain token data that
   *   doesn't exist pre-send (not transient).
   * @param options - Optional error options; pass the underlying RPC error as `cause`.
   */
  constructor(reason: 'transport' | 'attestation-required', options?: CCIPErrorOptions) {
    super(
      CCIPErrorCode.DEST_SIMULATION_UNAVAILABLE,
      reason === 'transport'
        ? 'Destination releaseOrMint simulation could not be performed (RPC/transport error)'
        : 'Destination releaseOrMint cannot be simulated pre-send: pool requires offchain token data (attestation/proof) that only exists after sending',
      {
        ...options,
        isTransient: reason === 'transport',
        context: { ...options?.context, reason },
      },
    )
    this.reason = reason
  }
}
