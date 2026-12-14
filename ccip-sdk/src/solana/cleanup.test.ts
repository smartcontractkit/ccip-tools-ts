import { Buffer } from 'buffer'
import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import {
  type Connection,
  type VersionedTransaction,
  AddressLookupTableProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
} from '@solana/web3.js'
import { sha256, toUtf8Bytes } from 'ethers'

import { CCIPArgumentInvalidError } from '../errors/index.ts'
import { cleanUpBuffers } from './cleanup.ts'
import {
  BUFFER_EXECUTION_INPUTS_DISCRIMINATOR,
  CLOSE_EXECUTION_INPUTS_BUFFER_DISCRIMINATOR,
} from './exec-v2.ts'
import { getExecutionInputsBufferPda, getExecutionReportBufferPda } from './utils.ts'
import type { SolanaChain, SolanaLog, SolanaTransaction } from './index.ts'

const silent = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Console
const randomKey = () => Keypair.generate().publicKey
const recentBlockhash = '11111111111111111111111111111112'
const u32 = (value: number) => {
  const data = Buffer.alloc(4)
  data.writeUInt32LE(value)
  return data
}
const u64 = (value: bigint) => {
  const data = Buffer.alloc(8)
  data.writeBigUInt64LE(value)
  return data
}
const bytes = (data: Buffer) => Buffer.concat([u32(data.length), data])
const accountDiscriminator = (name: string) =>
  Buffer.from(sha256(toUtf8Bytes(`account:${name}`)).slice(2, 18), 'hex')

function v1BufferData(contents = Buffer.alloc(0)) {
  return Buffer.concat([
    accountDiscriminator('ExecutionReportBuffer'),
    Buffer.from([1]),
    u64(0n),
    Buffer.from([0]),
    u32(0),
    bytes(contents),
  ])
}

function v2BufferData(authority: PublicKey, bufferId: Buffer, contents = Buffer.alloc(0)) {
  return Buffer.concat([
    accountDiscriminator('Buffer'),
    Buffer.from([1, 0]),
    bufferId,
    authority.toBuffer(),
    u64(0n),
    Buffer.from([0]),
    u32(0),
    bytes(contents),
  ])
}

type HarnessOpts = {
  allowedOffRamps?: readonly string[]
  version?: 'v1' | 'v2'
  signer?: PublicKey
  failed?: boolean
  logProgram?: PublicKey
  instructionProgram?: PublicKey
  instructionAuthority?: PublicKey
  instructionAuthorityIsSigner?: boolean
  instructionBuffer?: PublicKey
  includeForeignInstruction?: boolean
  includeShortInstruction?: boolean
  accountOwner?: PublicKey
  accountData?: Buffer
  accountDataFactory?: (authority: PublicKey, bufferId: Buffer) => Buffer
  accountAuthority?: PublicKey
  accountBufferId?: Buffer
  bufferId?: Buffer
}

function cleanupHarness(opts: HarnessOpts = {}) {
  const warnings: unknown[][] = []
  const logger = {
    ...silent,
    warn: (...args: unknown[]) => warnings.push(args),
  } as unknown as Console
  const version = opts.version ?? 'v2'
  const offramp = randomKey()
  const bufferId = opts.bufferId ?? Buffer.alloc(32, 7)
  const keypair = Keypair.generate()
  const wallet = {
    publicKey: keypair.publicKey,
    signTransaction: mock.fn(async <T>(tx: T): Promise<T> => {
      if (tx instanceof Transaction) tx.sign(keypair)
      else (tx as VersionedTransaction).sign([keypair])
      return tx
    }),
  }
  const signer = opts.signer ?? wallet.publicKey
  const instructionProgram = opts.instructionProgram ?? offramp
  const buffer =
    version === 'v1'
      ? getExecutionReportBufferPda(offramp, bufferId, wallet.publicKey)
      : getExecutionInputsBufferPda(offramp, bufferId, wallet.publicKey)
  const instructionData =
    version === 'v1'
      ? Buffer.concat([Buffer.from('23cafcdc0252bd1720000000', 'hex'), bufferId])
      : Buffer.concat([BUFFER_EXECUTION_INPUTS_DISCRIMINATOR, bufferId])
  const instructionAuthority = opts.instructionAuthority ?? wallet.publicKey
  const instruction = new TransactionInstruction({
    programId: instructionProgram,
    keys: [
      { pubkey: opts.instructionBuffer ?? buffer, isSigner: false, isWritable: true },
      {
        pubkey: PublicKey.findProgramAddressSync([Buffer.from('config')], offramp)[0],
        isSigner: false,
        isWritable: false,
      },
      {
        pubkey: instructionAuthority,
        isSigner: opts.instructionAuthorityIsSigner ?? instructionAuthority.equals(signer),
        isWritable: true,
      },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: instructionData,
  })
  const extraInstructions = []
  if (opts.includeForeignInstruction) {
    const foreignProgram = randomKey()
    const foreignId = Buffer.alloc(32, 8)
    const foreignBuffer =
      version === 'v1'
        ? getExecutionReportBufferPda(foreignProgram, foreignId, wallet.publicKey)
        : getExecutionInputsBufferPda(foreignProgram, foreignId, wallet.publicKey)
    extraInstructions.push(
      new TransactionInstruction({
        programId: foreignProgram,
        keys: [
          { pubkey: foreignBuffer, isSigner: false, isWritable: true },
          {
            pubkey: PublicKey.findProgramAddressSync([Buffer.from('config')], foreignProgram)[0],
            isSigner: false,
            isWritable: false,
          },
          { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data:
          version === 'v1'
            ? Buffer.concat([Buffer.from('23cafcdc0252bd1720000000', 'hex'), foreignId])
            : Buffer.concat([BUFFER_EXECUTION_INPUTS_DISCRIMINATOR, foreignId]),
      }),
    )
  }
  if (opts.includeShortInstruction) {
    const discriminatorLength = version === 'v1' ? 12 : 8
    for (const length of [8, discriminatorLength + 16]) {
      extraInstructions.push(
        new TransactionInstruction({
          programId: offramp,
          keys: instruction.keys,
          data: instructionData.subarray(0, length),
        }),
      )
    }
  }
  const message = new TransactionMessage({
    payerKey: signer,
    recentBlockhash,
    instructions: [...extraInstructions, instruction],
  }).compileToV0Message()
  const error = opts.failed ? { InstructionError: [0, 'Custom'] } : null
  const tx = {
    hash: 'historical-tx',
    logs: [],
    blockNumber: 1,
    timestamp: 1,
    from: signer.toBase58(),
    error,
    tx: {
      slot: 1,
      blockTime: 1,
      meta: {
        err: error,
        loadedAddresses: { writable: [], readonly: [] },
      },
      transaction: { message, signatures: [] },
    },
  } as unknown as SolanaTransaction
  const log = {
    address: (opts.logProgram ?? offramp).toBase58(),
    blockNumber: 1,
    blockTimestamp: 1,
    transactionHash: tx.hash,
    index: 0,
    topics: [],
    data:
      version === 'v1'
        ? 'Instruction: BufferExecutionReport'
        : 'Instruction: BufferExecutionInputs',
    level: 0,
    type: 'log',
    tx,
  } as SolanaLog

  const accountData =
    opts.accountData ??
    opts.accountDataFactory?.(wallet.publicKey, bufferId) ??
    (version === 'v1'
      ? v1BufferData()
      : v2BufferData(opts.accountAuthority ?? wallet.publicKey, opts.accountBufferId ?? bufferId))
  const sent: VersionedTransaction[] = []
  const getAccountInfo = mock.fn(async (key: PublicKey) =>
    key.equals(buffer) ? { owner: opts.accountOwner ?? offramp, data: accountData } : null,
  )
  const sendRawTransaction = mock.fn(async () => 'cleanup-signature')
  const connection = {
    getAccountInfo,
    getAddressLookupTable: mock.fn(async () => ({ value: null })),
    getSlot: mock.fn(async () => 1),
    simulateTransaction: mock.fn(async () => ({
      value: { err: null, logs: [], unitsConsumed: 1000 },
    })),
    getLatestBlockhash: mock.fn(async () => ({
      blockhash: recentBlockhash,
      lastValidBlockHeight: 100,
    })),
    sendTransaction: mock.fn(async (tx: VersionedTransaction) => {
      sent.push(tx)
      return 'cleanup-signature'
    }),
    sendRawTransaction,
    confirmTransaction: mock.fn(async () => ({ value: { err: null } })),
  } as unknown as Connection
  let filter: Parameters<SolanaChain['getLogs']>[0] | undefined
  const getLogs = async function* (opts_: Parameters<SolanaChain['getLogs']>[0]) {
    filter = opts_
    yield log
  } as SolanaChain['getLogs']

  const runWithAllowedOffRamps = (allowedOffRamps: readonly string[]) =>
    cleanUpBuffers({ connection, getLogs, logger }, wallet, { allowedOffRamps })

  return {
    buffer,
    bufferId,
    connection,
    getAccountInfo,
    offramp,
    sendRawTransaction,
    sent,
    wallet,
    warnings,
    get filter() {
      return filter
    },
    run: () => runWithAllowedOffRamps(opts.allowedOffRamps ?? [offramp.toBase58()]),
    runWithAllowedOffRamps,
  }
}

function altCleanupHarness(
  opts: { allowedOffRamps?: readonly string[]; allowedOffRampElsewhere?: boolean } = {},
) {
  const keypair = Keypair.generate()
  const wallet = {
    publicKey: keypair.publicKey,
    signTransaction: mock.fn(async <T>(tx: T): Promise<T> => {
      if (tx instanceof Transaction) tx.sign(keypair)
      else (tx as VersionedTransaction).sign([keypair])
      return tx
    }),
  }
  const [createIx, lookupTable] = AddressLookupTableProgram.createLookupTable({
    authority: wallet.publicKey,
    payer: wallet.publicKey,
    recentSlot: 1,
  })
  const decoy = randomKey()
  const decoyIx = new TransactionInstruction({
    programId: randomKey(),
    keys: [{ pubkey: decoy, isSigner: false, isWritable: true }],
    data: Buffer.alloc(0),
  })
  const message = new TransactionMessage({
    payerKey: wallet.publicKey,
    recentBlockhash,
    instructions: [decoyIx, createIx],
  }).compileToV0Message()
  assert.ok(message.staticAccountKeys[1]!.equals(decoy))
  const tx = {
    hash: 'alt-history',
    logs: [],
    blockNumber: 1,
    timestamp: 1,
    from: wallet.publicKey.toBase58(),
    error: null,
    tx: {
      slot: 1,
      blockTime: 1,
      meta: { err: null, loadedAddresses: { writable: [], readonly: [] } },
      transaction: { message, signatures: [] },
    },
  } as unknown as SolanaTransaction
  const log = {
    address: AddressLookupTableProgram.programId.toBase58(),
    blockNumber: 1,
    blockTimestamp: 1,
    transactionHash: tx.hash,
    index: 0,
    topics: [],
    data: 'Instruction: CreateLookupTable',
    level: 0,
    type: 'log',
    tx,
  } as SolanaLog

  const offramp = randomKey()
  const addresses = Array.from({ length: 13 }, randomKey)
  addresses[4] = opts.allowedOffRampElsewhere ? randomKey() : offramp
  addresses[5] = wallet.publicKey
  if (opts.allowedOffRampElsewhere) addresses[7] = offramp
  addresses[0] = PublicKey.findProgramAddressSync([Buffer.from('config')], addresses[4])[0]
  const getAddressLookupTable = mock.fn(async (key: PublicKey) => ({
    value: key.equals(lookupTable)
      ? {
          state: {
            authority: wallet.publicKey,
            deactivationSlot: 2n ** 64n - 1n,
            addresses,
          },
        }
      : null,
  }))
  const sent: VersionedTransaction[] = []
  const connection = {
    getAddressLookupTable,
    getSlot: mock.fn(async () => 1),
    simulateTransaction: mock.fn(async () => ({
      value: { err: null, logs: [], unitsConsumed: 1000 },
    })),
    getLatestBlockhash: mock.fn(async () => ({
      blockhash: recentBlockhash,
      lastValidBlockHeight: 100,
    })),
    sendTransaction: mock.fn(async (tx: VersionedTransaction) => {
      sent.push(tx)
      return 'cleanup-signature'
    }),
    confirmTransaction: mock.fn(async () => ({ value: { err: null } })),
  } as unknown as Connection
  const getLogs = async function* () {
    yield log
  } as SolanaChain['getLogs']

  return {
    decoy,
    getAddressLookupTable,
    lookupTable,
    sent,
    run: () =>
      cleanUpBuffers({ connection, getLogs, logger: silent }, wallet, {
        allowedOffRamps: opts.allowedOffRamps ?? [offramp.toBase58()],
      }),
  }
}

describe('cleanUpBuffers validation', () => {
  it('closes a valid v2 buffer through the allowed offramp', async () => {
    const h = cleanupHarness()
    await h.run()

    const programs = h.filter?.programs
    assert.ok(Array.isArray(programs))
    assert.deepEqual(
      new Set(programs),
      new Set([h.offramp.toBase58(), AddressLookupTableProgram.programId.toBase58()]),
    )
    assert.deepEqual(h.warnings, [])
    assert.equal(h.sent.length, 1)
    assert.equal(h.wallet.signTransaction.mock.calls.length, 1)
    const message = h.sent[0]!.message
    const close = message.compiledInstructions.find(({ data }) =>
      CLOSE_EXECUTION_INPUTS_BUFFER_DISCRIMINATOR.equals(Buffer.from(data.subarray(0, 8))),
    )
    assert.ok(close)
    assert.ok(message.staticAccountKeys[close.programIdIndex]!.equals(h.offramp))
  })

  it('permits lookup-table-only cleanup when no offramp is trusted', async () => {
    const h = cleanupHarness({ allowedOffRamps: [] })
    await h.run()

    const filter = h.filter
    assert.ok(filter)
    assert.deepEqual(filter.programs, [AddressLookupTableProgram.programId.toBase58()])
    assert.ok(!filter.topics?.includes('Instruction: BufferExecutionInputs'))
    assert.equal(h.sent.length, 0)
    assert.equal(h.getAccountInfo.mock.calls.length, 0)
  })

  it('deactivates the ALT selected by the native instruction, not a transaction key', async () => {
    const h = altCleanupHarness()
    await h.run()

    assert.equal(h.sent.length, 1)
    const message = h.sent[0]!.message
    const deactivate = message.compiledInstructions.find(
      ({ programIdIndex, data }) =>
        message.staticAccountKeys[programIdIndex]!.equals(AddressLookupTableProgram.programId) &&
        Buffer.from(data).readUInt32LE(0) === 3,
    )
    assert.ok(deactivate)
    const selected = message.staticAccountKeys[deactivate.accountKeyIndexes[0]!]!
    assert.ok(selected.equals(h.lookupTable))
    assert.ok(!selected.equals(h.decoy))
    assert.equal(h.getAddressLookupTable.mock.calls.length, 1)
    assert.ok(h.getAddressLookupTable.mock.calls[0]!.arguments[0]!.equals(h.lookupTable))
  })

  it('skips active ALT deactivation when no OffRamp is trusted', async () => {
    const h = altCleanupHarness({ allowedOffRamps: [] })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.getAddressLookupTable.mock.calls.length, 1)
  })

  it('skips an active ALT with the allowed OffRamp only outside its program slot', async () => {
    const h = altCleanupHarness({ allowedOffRampElsewhere: true })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.getAddressLookupTable.mock.calls.length, 1)
  })

  it('rejects a transaction that references but was not signed by the wallet', async () => {
    const h = cleanupHarness({ signer: randomKey() })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.getAccountInfo.mock.calls.length, 0)
  })

  it('rejects a failed historical transaction', async () => {
    const h = cleanupHarness({ failed: true })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.getAccountInfo.mock.calls.length, 0)
  })

  it('rejects a matching log from a disallowed program', async () => {
    const h = cleanupHarness({ logProgram: randomKey() })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.getAccountInfo.mock.calls.length, 0)
  })

  it('ignores matching instruction data from another program', async () => {
    const h = cleanupHarness({ instructionProgram: randomKey() })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.getAccountInfo.mock.calls.length, 0)
  })

  it('rejects a historical instruction with another buffer authority', async () => {
    const h = cleanupHarness({
      instructionAuthority: randomKey(),
      instructionAuthorityIsSigner: true,
    })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.getAccountInfo.mock.calls.length, 0)
  })

  it('rejects a historical instruction with another buffer address', async () => {
    const h = cleanupHarness({ instructionBuffer: randomKey() })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.getAccountInfo.mock.calls.length, 0)
  })

  it('closes only the trusted instruction in a mixed transaction', async () => {
    const h = cleanupHarness({ includeForeignInstruction: true })
    await h.run()

    assert.equal(h.sent.length, 1)
    assert.equal(h.getAccountInfo.mock.calls.length, 1)
    assert.ok(h.getAccountInfo.mock.calls[0]!.arguments[0]!.equals(h.buffer))
  })

  for (const version of ['v1', 'v2'] as const) {
    it(`skips short ${version} instructions without aborting cleanup`, async () => {
      const h = cleanupHarness({ version, includeShortInstruction: true })
      await h.run()

      assert.deepEqual(h.warnings, [])
      assert.equal(h.sendRawTransaction.mock.calls.length + h.sent.length, 1)
      assert.equal(h.getAccountInfo.mock.calls.length, 1)
    })
  }

  it('rejects a missing allowlist with a migration error', async () => {
    const h = cleanupHarness()

    await assert.rejects(
      h.runWithAllowedOffRamps(undefined as unknown as string[]),
      CCIPArgumentInvalidError,
    )
    assert.equal(h.sent.length, 0)
  })

  it('rejects a buffer owned by another program', async () => {
    const h = cleanupHarness({ accountOwner: randomKey() })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.wallet.signTransaction.mock.calls.length, 0)
  })

  it('rejects a v2 buffer with another authority', async () => {
    const h = cleanupHarness({ accountAuthority: randomKey() })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.wallet.signTransaction.mock.calls.length, 0)
  })

  it('rejects a v2 buffer with another buffer ID', async () => {
    const h = cleanupHarness({ accountBufferId: Buffer.alloc(32, 8) })
    await h.run()

    assert.equal(h.sent.length, 0)
    assert.equal(h.wallet.signTransaction.mock.calls.length, 0)
  })

  for (const version of ['v1', 'v2'] as const) {
    it(`rejects malformed ${version} buffer data`, async () => {
      const h = cleanupHarness({ version, accountData: Buffer.alloc(16) })
      await h.run()

      assert.equal(h.sent.length, 0)
      assert.equal(h.wallet.signTransaction.mock.calls.length, 0)
    })

    it(`rejects a truncated ${version} trailing byte vector`, async () => {
      const h = cleanupHarness({
        version,
        accountDataFactory: (authority, bufferId) => {
          const full =
            version === 'v1'
              ? v1BufferData(Buffer.alloc(4))
              : v2BufferData(authority, bufferId, Buffer.alloc(4))
          return full.subarray(0, full.length - 1)
        },
      })
      await h.run()

      assert.equal(h.sent.length, 0)
      assert.equal(h.wallet.signTransaction.mock.calls.length, 0)
    })
  }

  it('closes a valid v1 buffer after checking its layout', async () => {
    const h = cleanupHarness({ version: 'v1' })
    await h.run()

    assert.deepEqual(h.warnings, [])
    assert.equal(h.wallet.signTransaction.mock.calls.length, 1)
    assert.equal(h.sendRawTransaction.mock.calls.length + h.sent.length, 1)
  })
})
