import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { xdr } from '@stellar/stellar-sdk'

import { CCIPDataFormatUnsupportedError } from '../errors/index.ts'
import {
  addressFromScVal,
  addressToScVal,
  boolFromScVal,
  boolToScVal,
  bytesFromScVal,
  bytesToScVal,
  i128FromScVal,
  i128ToScVal,
  mapFromScVal,
  mapToObject,
  mapToScVal,
  stringFromScVal,
  stringToScVal,
  symbolFromScVal,
  symbolToScVal,
  u32FromScVal,
  u32ToScVal,
  u64FromScVal,
  u64ToScVal,
  vecFromScVal,
  vecToScVal,
  voidScVal,
} from './scval.ts'
import { STELLAR_STAGING } from './staging.test.data.ts'

const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex')

describe('scval builders/parsers', () => {
  it('roundtrips scalars', () => {
    for (const n of [0, 7, 2 ** 32 - 1]) assert.equal(u32FromScVal(u32ToScVal(n)), n)
    for (const n of [0n, 42n, 2n ** 64n - 1n]) assert.equal(u64FromScVal(u64ToScVal(n)), n)
    assert.equal(boolFromScVal(boolToScVal(true)), true)
    assert.equal(boolFromScVal(boolToScVal(false)), false)
    assert.equal((voidScVal() as unknown as { type: string }).type, 'scvVoid')
  })

  it('roundtrips bytes, symbol, string, vec', () => {
    assert.equal(toHex(bytesFromScVal(bytesToScVal(new Uint8Array()))), '')
    assert.equal(toHex(bytesFromScVal(bytesToScVal(new Uint8Array([1, 2, 254])))), '0102fe')
    assert.equal(toHex(bytesFromScVal(bytesToScVal(new Uint8Array(32).fill(7)))), '07'.repeat(32))
    assert.equal(symbolFromScVal(symbolToScVal('fee_token')), 'fee_token')
    assert.equal(stringFromScVal(stringToScVal('héllo')), 'héllo')
    const vec = vecToScVal([u32ToScVal(1), symbolToScVal('x'), bytesToScVal(new Uint8Array([9]))])
    const items = vecFromScVal(vec)
    assert.equal(items.length, 3)
    assert.equal(u32FromScVal(items[0]!), 1)
    assert.equal(symbolFromScVal(items[1]!), 'x')
    assert.deepEqual(bytesFromScVal(items[2]!), new Uint8Array([9]))
  })

  it('sorts map keys (XDR canonical order)', () => {
    const map = mapToScVal({
      gas_limit: u32ToScVal(1),
      ccvs: vecToScVal([]),
      token_receiver: bytesToScVal(new Uint8Array()),
    })
    const keys = mapFromScVal(map).map((e) =>
      symbolFromScVal((e as unknown as { key: xdr.ScVal }).key),
    )
    assert.deepEqual(keys, ['ccvs', 'gas_limit', 'token_receiver'])
    assert.deepEqual(Object.keys(mapToObject(map)), keys)
  })

  it('roundtrips addresses and validates them', () => {
    const contract = addressToScVal(STELLAR_STAGING.feeToken)
    assert.equal(addressFromScVal(contract), STELLAR_STAGING.feeToken)
    const account = addressToScVal(STELLAR_STAGING.feeTokenIssuer)
    assert.equal(addressFromScVal(account), STELLAR_STAGING.feeTokenIssuer)
    assert.throws(() => addressToScVal('not-an-address'), CCIPDataFormatUnsupportedError)
    assert.throws(() => addressFromScVal(u32ToScVal(1)), CCIPDataFormatUnsupportedError)
  })

  it('splits and joins i128 exactly like Go (hi<<64|lo, sign-extended hi)', () => {
    const cases = [
      0n,
      1n,
      -1n,
      42n,
      2n ** 64n - 1n,
      2n ** 64n,
      -(2n ** 64n),
      2n ** 63n,
      -(2n ** 63n),
      2n ** 127n - 1n,
      -(2n ** 127n),
    ]
    for (const v of cases) assert.equal(i128FromScVal(i128ToScVal(v)), v, String(v))
    // documented signed-128 range [-2^127, 2^127-1]: both bounds pass, one past either throws
    assert.doesNotThrow(() => i128ToScVal(2n ** 127n - 1n))
    assert.doesNotThrow(() => i128ToScVal(-(2n ** 127n)))
    assert.throws(() => i128ToScVal(2n ** 127n), CCIPDataFormatUnsupportedError)
    assert.throws(() => i128ToScVal(-(2n ** 127n) - 1n), CCIPDataFormatUnsupportedError)
  })

  it('pins the i128 -1 wire form (hi = -1, lo = max u64)', () => {
    assert.equal(i128ToScVal(-1n).toXDR('hex'), '0000000affffffffffffffffffffffffffffffff')
  })

  it('rejects shape mismatches', () => {
    assert.throws(() => u32FromScVal(u64ToScVal(1n)), CCIPDataFormatUnsupportedError)
    assert.throws(() => u64FromScVal(u32ToScVal(1)), CCIPDataFormatUnsupportedError)
    assert.throws(() => bytesFromScVal(symbolToScVal('x')), CCIPDataFormatUnsupportedError)
    assert.throws(() => vecFromScVal(mapToScVal({})), CCIPDataFormatUnsupportedError)
    assert.throws(() => mapFromScVal(vecToScVal([])), CCIPDataFormatUnsupportedError)
    assert.throws(() => i128FromScVal(u64ToScVal(1n)), CCIPDataFormatUnsupportedError)
    assert.throws(() => symbolFromScVal(stringToScVal('x')), CCIPDataFormatUnsupportedError)
  })
})
