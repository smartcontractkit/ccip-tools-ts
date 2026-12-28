import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { rpc } from '@stellar/stellar-sdk'

import {
  CCIPStellarTxFailedError,
  CCIPStellarViewFailedError,
  CCIPTransactionNotFoundError,
} from '../errors/index.ts'
import { SorobanClient } from './client.ts'
import { u32FromScVal, u32ToScVal } from './scval.ts'
import { STELLAR_STAGING } from './staging.test.data.ts'

// Fake rpc.Server (injected per the three-state pattern); overrides per test.
const fakeServer = (overrides: Record<string, unknown> = {}) =>
  ({
    getNetwork: async () => ({ passphrase: STELLAR_STAGING.networkPassphrase }),
    getLatestLedger: async () => ({ sequence: 42, closeTime: '1700000000' }),
    ...overrides,
  }) as unknown as rpc.Server

describe('SorobanClient', () => {
  it('derives the chain id as sha256(passphrase)', () => {
    const client = new SorobanClient(fakeServer(), STELLAR_STAGING.networkPassphrase)
    assert.equal(client.chainId, STELLAR_STAGING.chainId)
  })

  it('builds and returns simulated view calls', async () => {
    let captured: unknown
    const client = new SorobanClient(
      fakeServer({
        simulateTransaction: async (tx: unknown) => {
          captured = tx
          return { transactionData: {}, result: { retval: u32ToScVal(7) } }
        },
      }),
      STELLAR_STAGING.networkPassphrase,
    )
    assert.equal(u32FromScVal(await client.view(STELLAR_STAGING.router, 'get_fee_tokens')), 7)
    type InvokeCall = { functionName: { toString(): string }; args: unknown[] }
    // built Transactions expose high-level ops: { type, func: HostFunction arm, auth }
    const op = (captured as { operations: unknown[] }).operations[0] as {
      func: { invokeContract: InvokeCall }
    }
    const call = op.func.invokeContract
    assert.equal(call.functionName.toString(), 'get_fee_tokens')
    assert.equal(call.args.length, 0)
  })

  it('throws CCIPStellarViewFailedError on simulation errors and empty results', async () => {
    const erroring = new SorobanClient(
      fakeServer({ simulateTransaction: async () => ({ error: 'Error(WasmVm, UnexpectedSize)' }) }),
      STELLAR_STAGING.networkPassphrase,
    )
    await assert.rejects(
      erroring.view(STELLAR_STAGING.router, 'get_fee_tokens'),
      (err: CCIPStellarViewFailedError) => {
        assert.ok(err instanceof CCIPStellarViewFailedError)
        assert.match(err.message, /get_fee_tokens/)
        assert.match(err.message, /UnexpectedSize/)
        return true
      },
    )
    const empty = new SorobanClient(
      fakeServer({ simulateTransaction: async () => ({}) }),
      STELLAR_STAGING.networkPassphrase,
    )
    await assert.rejects(
      empty.view(STELLAR_STAGING.router, 'get_fee_tokens'),
      CCIPStellarViewFailedError,
    )
  })

  it('maps the latest ledger to BlockInfo', async () => {
    const client = new SorobanClient(fakeServer(), STELLAR_STAGING.networkPassphrase)
    assert.deepEqual(await client.getLatestLedger(), { number: 42, timestamp: 1700000000 })
  })

  it('returns successful transactions, throws on failed and missing', async () => {
    const client = new SorobanClient(
      fakeServer({
        getTransaction: async (hash: string) => {
          if (hash === 'ok') return { status: rpc.Api.GetTransactionStatus.SUCCESS }
          if (hash === 'bad') return { status: rpc.Api.GetTransactionStatus.FAILED }
          return { status: rpc.Api.GetTransactionStatus.NOT_FOUND }
        },
      }),
      STELLAR_STAGING.networkPassphrase,
    )
    assert.equal((await client.getTransaction('ok')).status, rpc.Api.GetTransactionStatus.SUCCESS)
    await assert.rejects(client.getTransaction('bad'), CCIPStellarTxFailedError)
    await assert.rejects(client.getTransaction('missing'), CCIPTransactionNotFoundError)
  })
})
