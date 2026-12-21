import { Buffer } from 'buffer'

import { Address, scValToNative, xdr } from '@stellar/stellar-sdk'

import { CCIPDataFormatUnsupportedError } from '../errors/index.ts'
import { decodeStrkey, isStrkey } from './strkey.ts'

// Typed ScVal builders/parsers mirroring chainlink-stellar bindings/scval/scval.go: strict
// shapes, Go-exact i128 split/join, symbol-sorted maps (XDR canonical order). Addresses use the
// strkey.ts codec, the module's single address implementation.

function expectType(v: xdr.ScVal, type: string): void {
  if ((v as unknown as { type: string }).type !== type)
    throw new CCIPDataFormatUnsupportedError(
      `expected ${type}, got ${(v as unknown as { type?: string }).type}`,
    )
}

export const u32ToScVal = (v: number): xdr.ScVal => xdr.ScVal.scvU32(v)
export const u64ToScVal = (v: bigint): xdr.ScVal =>
  xdr.ScVal.scvU64(xdr.Uint64.fromString(v.toString()))
export const boolToScVal = (v: boolean): xdr.ScVal => xdr.ScVal.scvBool(v)
export const voidScVal = (): xdr.ScVal => xdr.ScVal.scvVoid()
export const bytesToScVal = (b: Uint8Array): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(b))
export const symbolToScVal = (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s)
export const stringToScVal = (s: string): xdr.ScVal => xdr.ScVal.scvString(s)
export const vecToScVal = (items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items)

/** Struct-style map with symbol keys sorted, mirroring Go BuildStructScVal. */
export const mapToScVal = (fields: Record<string, xdr.ScVal>): xdr.ScVal =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: symbolToScVal(k), val: fields[k]! })),
  )

/** strkey (`C…`/`G…`) → address ScVal; throws on anything else. */
export function addressToScVal(strkey: string): xdr.ScVal {
  if (!isStrkey(strkey)) throw new CCIPDataFormatUnsupportedError(`address: ${strkey}`)
  return Address.fromString(strkey).toScVal()
}

const MAX_U64 = (1n << 64n) - 1n
// Go I128ToScVal documents [-2^127, 2^127-1]; its impl check is asymmetric and would silently
// overflow hi at +2^127 (sdk's xdr.Int64 rejects it anyway) — use the documented range.
const I128_MIN = -(1n << 127n)
const I128_MAX = (1n << 127n) - 1n

/** Go I128ToScVal: range check, low 64 bits, arithmetic shift for the high word. */
export function i128ToScVal(v: bigint): xdr.ScVal {
  if (v < I128_MIN || v > I128_MAX)
    throw new CCIPDataFormatUnsupportedError(`i128 out of range: ${v}`)
  return xdr.ScVal.scvI128(
    new xdr.Int128Parts({
      hi: xdr.Int64.fromString((v >> 64n).toString()),
      lo: xdr.Uint64.fromString((v & MAX_U64).toString()),
    }),
  )
}

/** Go I128FromScVal: (hi << 64) | lo with a sign-extended high word. */
export function i128FromScVal(v: xdr.ScVal): bigint {
  expectType(v, 'scvI128')
  const { hi, lo } = (v as unknown as { i128: { hi: bigint; lo: bigint } }).i128
  return (hi << 64n) | (lo & MAX_U64)
}

export function u32FromScVal(v: xdr.ScVal): number {
  expectType(v, 'scvU32')
  return scValToNative(v) as number
}

export function u64FromScVal(v: xdr.ScVal): bigint {
  expectType(v, 'scvU64')
  return scValToNative(v) as bigint
}

export function boolFromScVal(v: xdr.ScVal): boolean {
  expectType(v, 'scvBool')
  return scValToNative(v) as boolean
}

export function bytesFromScVal(v: xdr.ScVal): Uint8Array {
  expectType(v, 'scvBytes')
  return new Uint8Array(scValToNative(v) as Buffer)
}

export function symbolFromScVal(v: xdr.ScVal): string {
  expectType(v, 'scvSymbol')
  return scValToNative(v) as string
}

export function stringFromScVal(v: xdr.ScVal): string {
  expectType(v, 'scvString')
  return scValToNative(v) as string
}

export function vecFromScVal(v: xdr.ScVal): xdr.ScVal[] {
  expectType(v, 'scvVec')
  return (v as unknown as { vec: xdr.ScVal[] }).vec
}

export function mapFromScVal(v: xdr.ScVal): xdr.ScMapEntry[] {
  expectType(v, 'scvMap')
  return (v as unknown as { map: xdr.ScMapEntry[] }).map
}

/** Struct-style map → object keyed by symbol names (config views). */
export function mapToObject(v: xdr.ScVal): Record<string, xdr.ScVal> {
  return Object.fromEntries(
    mapFromScVal(v).map((e) => {
      const { key, val } = e as unknown as { key: xdr.ScVal; val: xdr.ScVal }
      return [symbolFromScVal(key), val]
    }),
  )
}

/** address ScVal → strkey; throws unless it decodes as `C…`/`G…`. */
export function addressFromScVal(v: xdr.ScVal): string {
  expectType(v, 'scvAddress')
  const strkey = scValToNative(v) as string
  if (typeof strkey !== 'string' || !decodeStrkey(strkey))
    throw new CCIPDataFormatUnsupportedError(`address: ${String(strkey)}`)
  return strkey
}
