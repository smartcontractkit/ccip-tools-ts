import { Buffer } from 'buffer'

import { type Wallet as AnchorWallet, AnchorProvider } from '@coral-xyz/anchor'
import {
  type Connection,
  AddressLookupTableProgram,
  PublicKey,
  SystemProgram,
} from '@solana/web3.js'
import { hexlify } from 'ethers'
import { memoize } from 'micro-memoize'

import { CCIPArgumentInvalidError } from '../errors/index.ts'
import type { WithLogger } from '../types.ts'
import { sleep } from '../utils.ts'
import { newProgram, sizedCoder } from './coder.ts'
import { BUFFER_EXECUTION_INPUTS_DISCRIMINATOR, closeExecutionInputsBufferIx } from './exec-v2.ts'
import { IDL as CCIP_OFFRAMP_IDL } from './idl/1.6.0/CCIP_OFFRAMP.ts'
import { IDL as CCIP_OFFRAMP_V2_IDL } from './idl/2.0.0/CCIP_OFFRAMP.ts'
import type { Wallet } from './types.ts'
import {
  getExecutionInputsBufferPda,
  getExecutionReportBufferPda,
  simulateAndSendTxs,
} from './utils.ts'
import type { SolanaChain } from './index.ts'

const offrampV2Coder = sizedCoder(CCIP_OFFRAMP_V2_IDL)
const V1_BUFFER_INSTRUCTION_DISCRIMINATOR = Buffer.from('23cafcdc0252bd1720000000', 'hex')

function hasExactBytesLength(data: Buffer, lengthOffset: number): boolean {
  return (
    data.length >= lengthOffset + 4 &&
    data.readUInt32LE(lengthOffset) === data.length - lengthOffset - 4
  )
}

/**
 * Clean up and recycle buffers and Address Lookup Tables owned by wallet.
 * @param ctx - Context object containing the Solana connection instance and logger.
 * @param wallet - Wallet instance to sign txs.
 * @param opts - Cleanup parameters. `allowedOffRamps` restricts buffer cleanup to trusted programs;
 *   an empty list permits lookup-table cleanup only. Set `waitDeactivation` to wait for lookup table
 *   deactivation cool down period (513 slots) to pass before closing; by default, we deactivate
 *   (if needed) and leave close to be done in the future.
 */
export async function cleanUpBuffers(
  ctx: { connection: Connection; getLogs: SolanaChain['getLogs'] } & WithLogger,
  wallet: Wallet,
  opts: { waitDeactivation?: boolean; allowedOffRamps: readonly string[] },
): Promise<void> {
  const { connection, logger = console } = ctx
  if (!Array.isArray(opts.allowedOffRamps)) {
    throw new CCIPArgumentInvalidError(
      'allowedOffRamps',
      'must be an array of trusted OffRamp addresses; use [] for lookup-table-only cleanup',
    )
  }
  const allowedOffRamps = new Set(
    opts.allowedOffRamps.map((offramp) => new PublicKey(offramp).toBase58()),
  )
  logger.debug(
    'Starting cleaning up buffers and lookup tables for account',
    wallet.publicKey.toString(),
  )

  const seenAccs = new Set<string>()
  const pendingPromises = []
  const getCurrentSlot = memoize(
    async () => {
      let lastErr
      for (let i = 0; i < 10; i++) {
        try {
          return await connection.getSlot()
        } catch (err) {
          lastErr = err
          logger.warn('Failed to get current slot', i, err)
          await sleep(500)
        }
      }
      throw lastErr
    },
    { maxAge: 1000, async: true },
  )

  const closeAlt = async (lookupTable: PublicKey, deactivationSlot: number) => {
    const altAddr = lookupTable.toBase58()
    let sig
    while (!sig) {
      const delta = deactivationSlot + 513 - (await getCurrentSlot())
      if (delta > 0) {
        if (!opts.waitDeactivation) {
          logger.warn(
            'Skipping: lookup table',
            altAddr,
            'not yet ready for close until',
            0.4 * delta,
            'seconds',
          )
          return
        }
        logger.debug(
          'Waiting for slot',
          deactivationSlot + 513,
          'to be reached in',
          0.4 * delta,
          'seconds before closing lookup table',
          altAddr,
        )
        await sleep(400 * delta)
      }

      const closeIx = AddressLookupTableProgram.closeLookupTable({
        authority: wallet.publicKey,
        recipient: wallet.publicKey,
        lookupTable,
      })
      try {
        ;({ hash: sig } = await simulateAndSendTxs(ctx, wallet, { instructions: [closeIx] }))
        logger.info('🗑️  Closed lookup table', altAddr, ': tx =>', sig)
      } catch (err) {
        const info = await connection.getAddressLookupTable(lookupTable)
        if (!info.value) break
        else if (info.value.state.deactivationSlot < BigInt(2) ** BigInt(63))
          deactivationSlot = Number(info.value.state.deactivationSlot)
        logger.warn('Failed to close lookup table', altAddr, err)
      }
    }
  }

  // closes a buffer through `close`, unless it was seen before or is already closed
  const closeBuffer = async (
    bufferId: Buffer,
    buffer: PublicKey,
    offramp: PublicKey,
    isValid: (data: Buffer) => boolean,
    close: () => Promise<string>,
  ) => {
    if (seenAccs.has(buffer.toBase58())) return
    seenAccs.add(buffer.toBase58())

    const accInfo = await connection.getAccountInfo(buffer)
    if (!accInfo) {
      logger.debug(
        'Buffer with bufferId',
        hexlify(bufferId),
        'at',
        buffer.toBase58(),
        'already closed',
      )
      return
    }
    try {
      if (!accInfo.owner.equals(offramp) || !isValid(accInfo.data)) {
        logger.warn(
          'Skipping buffer with unexpected owner, layout, authority, or ID',
          hexlify(bufferId),
          'at',
          buffer.toBase58(),
        )
        return
      }
    } catch (err) {
      logger.warn('Skipping invalid bufferId', hexlify(bufferId), 'at', buffer.toBase58(), err)
      return
    }
    try {
      const sig = await close()
      logger.info('🗑️  Closed bufferId', hexlify(bufferId), 'at', buffer.toBase58(), ': tx =>', sig)
    } catch (err) {
      logger.warn('Failed to close bufferId', hexlify(bufferId), 'at', buffer.toBase58(), err)
    }
  }

  let alreadyClosed = 0
  for await (const log of ctx.getLogs({
    address: wallet.publicKey.toBase58(),
    startBlock: 0,
    topics: [
      ...(allowedOffRamps.size
        ? ['Instruction: BufferExecutionReport', 'Instruction: BufferExecutionInputs']
        : []),
      'Instruction: CreateLookupTable',
      'Instruction: DeactivateLookupTable',
    ],
    programs: [...allowedOffRamps, AddressLookupTableProgram.programId.toBase58()],
  })) {
    const tx = log.tx
    if (!tx || tx.error != null || tx.tx.meta?.err != null) {
      logger.debug('Skipping unavailable or failed transaction', log.transactionHash)
      continue
    }
    const message = tx.tx.transaction.message
    if (
      !message.staticAccountKeys
        .slice(0, message.header.numRequiredSignatures)
        .some((key) => key.equals(wallet.publicKey))
    ) {
      logger.debug('Skipping transaction not signed by wallet', log.transactionHash)
      continue
    }
    const accountKeys = (() => {
      try {
        return message.getAccountKeys({
          accountKeysFromLookups: tx.tx.meta?.loadedAddresses,
        })
      } catch {
        return null
      }
    })()
    if (!accountKeys) {
      logger.debug('Skipping transaction with unresolved account keys', log.transactionHash)
      continue
    }
    const accountKey = (index?: number) => {
      if (index == null) return
      try {
        return accountKeys.get(index)
      } catch {
        return
      }
    }
    const bufferCandidates = (
      offramp: PublicKey,
      idOffset: number,
      discriminator: Buffer,
      deriveBuffer: (bufferId: Buffer) => PublicKey,
    ) =>
      message.compiledInstructions.flatMap(({ programIdIndex, accountKeyIndexes, data }) => {
        const instructionData = Buffer.from(data)
        if (
          !accountKey(programIdIndex)?.equals(offramp) ||
          instructionData.length < idOffset + 32 ||
          !discriminator.equals(instructionData.subarray(0, idOffset))
        )
          return []
        const bufferId = Buffer.from(instructionData.subarray(idOffset, idOffset + 32))
        const buffer = deriveBuffer(bufferId)
        if (
          !accountKey(accountKeyIndexes[0])?.equals(buffer) ||
          !accountKey(accountKeyIndexes[2])?.equals(wallet.publicKey)
        )
          return []
        return [{ bufferId, buffer }]
      })
    switch (log.data) {
      case 'Instruction: BufferExecutionReport': {
        if (!allowedOffRamps.has(log.address)) continue
        const offramp = new PublicKey(log.address)
        const offrampProgram = newProgram(
          CCIP_OFFRAMP_IDL,
          offramp,
          new AnchorProvider(connection, wallet as AnchorWallet, { commitment: 'confirmed' }),
        )
        const candidates = bufferCandidates(
          offramp,
          8 + 4,
          V1_BUFFER_INSTRUCTION_DISCRIMINATOR,
          (bufferId) => getExecutionReportBufferPda(offramp, bufferId, wallet.publicKey),
        )

        for (const { bufferId, buffer: executionReportBuffer } of candidates) {
          await closeBuffer(
            bufferId,
            executionReportBuffer,
            offramp,
            (data) => {
              offrampProgram.coder.accounts.decode('executionReportBuffer', data)
              return hasExactBytesLength(data, 8 + 1 + 8 + 1 + 4)
            },
            () =>
              offrampProgram.methods
                .closeExecutionReportBuffer(bufferId)
                .accounts({
                  executionReportBuffer,
                  config: PublicKey.findProgramAddressSync([Buffer.from('config')], offramp)[0],
                  authority: wallet.publicKey,
                  systemProgram: SystemProgram.programId,
                })
                .rpc(),
          )
        }
        break
      }
      case 'Instruction: BufferExecutionInputs': {
        if (!allowedOffRamps.has(log.address)) continue
        // CCIP 2.0 buffers: the bufferId is the first param, a fixed 32B array
        const offramp = new PublicKey(log.address)
        const candidates = bufferCandidates(
          offramp,
          8,
          BUFFER_EXECUTION_INPUTS_DISCRIMINATOR,
          (bufferId) => getExecutionInputsBufferPda(offramp, bufferId, wallet.publicKey),
        )

        for (const { bufferId, buffer } of candidates) {
          await closeBuffer(
            bufferId,
            buffer,
            offramp,
            (data) => {
              const decoded = offrampV2Coder.accounts.decode<{
                bufferId: number[]
                authority: PublicKey
              }>('buffer', data)
              return (
                decoded.authority.equals(wallet.publicKey) &&
                Buffer.from(decoded.bufferId).equals(bufferId) &&
                hasExactBytesLength(data, 8 + 1 + 1 + 32 + 32 + 8 + 1 + 4)
              )
            },
            async () =>
              (
                await simulateAndSendTxs(ctx, wallet, {
                  instructions: [closeExecutionInputsBufferIx(offramp, wallet.publicKey, bufferId)],
                })
              ).hash,
          )
        }
        break
      }
      case 'Instruction: DeactivateLookupTable':
      case 'Instruction: CreateLookupTable': {
        if (log.address !== AddressLookupTableProgram.programId.toBase58()) continue
        const instructionType = log.data === 'Instruction: CreateLookupTable' ? 0 : 3
        const lookupTables = message.compiledInstructions.flatMap(
          ({ programIdIndex, accountKeyIndexes, data }) => {
            const instructionData = Buffer.from(data)
            if (
              !accountKey(programIdIndex)?.equals(AddressLookupTableProgram.programId) ||
              instructionData.length < 4 ||
              instructionData.readUInt32LE(0) !== instructionType ||
              !accountKey(accountKeyIndexes[1])?.equals(wallet.publicKey)
            )
              return []
            const lookupTable = accountKey(accountKeyIndexes[0])
            return lookupTable ? [lookupTable] : []
          },
        )
        for (const lookupTable of lookupTables) {
          if (seenAccs.has(lookupTable.toBase58())) continue
          seenAccs.add(lookupTable.toBase58())

          const info = await connection.getAddressLookupTable(lookupTable)
          if (!info.value) {
            alreadyClosed++ // assume we're done when we hit Nth closed ALT; maybe add an option to keep going?
            logger.debug('Lookup table', lookupTable.toBase58(), 'already closed')
          } else if (info.value.state.authority?.toBase58() !== wallet.publicKey.toBase58()) {
            logger.debug(
              'Lookup table',
              lookupTable.toBase58(),
              'not owned by us, but by',
              info.value.state.authority?.toBase58(),
            )
          } else if (info.value.state.deactivationSlot < BigInt(2) ** BigInt(63)) {
            // non-deactivated have deactivationSlot=MAX_UINT64
            pendingPromises.push(closeAlt(lookupTable, Number(info.value.state.deactivationSlot)))
          } else if (
            allowedOffRamps.size > 0 &&
            info.value.state.addresses[4] &&
            allowedOffRamps.has(info.value.state.addresses[4].toBase58()) &&
            ((info.value.state.addresses.length >= 18 &&
              info.value.state.addresses[6]!.equals(wallet.publicKey)) ||
              isExecuteV2LookupTable(info.value.state.addresses, wallet.publicKey))
          ) {
            // Active tables must match both a CCIP layout and a trusted OffRamp. Deactivated tables
            // are closed above only after their onchain authority matches the wallet.
            const deactivateIx = AddressLookupTableProgram.deactivateLookupTable({
              authority: wallet.publicKey,
              lookupTable: lookupTable,
            })

            try {
              const { hash: sig } = await simulateAndSendTxs(ctx, wallet, {
                instructions: [deactivateIx],
              })
              logger.info('⤵️  Deactivated lookup table', lookupTable.toBase58(), ': tx =>', sig)
              pendingPromises.push(closeAlt(lookupTable, await getCurrentSlot()))
            } catch (err) {
              logger.warn('Failed to deactivate lookup table', lookupTable.toBase58(), err)
            }
          }
        }
        break // case
      }
    }
    if (alreadyClosed >= 3) break // loop
  }

  await Promise.allSettled(pendingPromises)
}

// Whether an ALT holds the accounts of an `execute_v2` signed by `authority`: its offramp's config
// PDA first, then the offramp, and the authority right after
function isExecuteV2LookupTable(addresses: readonly PublicKey[], authority: PublicKey): boolean {
  if (addresses.length < 13 || !addresses[5]!.equals(authority)) return false
  const [config] = PublicKey.findProgramAddressSync([Buffer.from('config')], addresses[4]!)
  return config.equals(addresses[0]!)
}
