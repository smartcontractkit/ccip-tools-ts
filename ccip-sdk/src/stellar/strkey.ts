import { Buffer } from 'buffer'

import { getAddress as toEvmAddress, hexlify } from 'ethers'

// Stellar strkey (SEP-23) codec, hand-rolled so this leaf module stays dependency-free:
// shared/codec.ts imports it for every family, and @stellar/stellar-sdk must stay out of it.

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const BASE32_REV = new Map(BASE32_ALPHABET.split('').map((c, i) => [c, i] as const))

export const STRKEY_ASCII_LENGTH = 56
const STRKEY_DECODED_LENGTH = 35 // 1 version + 32 payload + 2 crc
const VERSION_ED25519_PUBLIC_KEY = 6 << 3
const VERSION_CONTRACT = 2 << 3

// Executor sentinels (chainlink-stellar contracts/common/message/src/lib.rs:152-185, verbatim).
export const USE_DEFAULT_EXECUTOR_STRKEY =
  'CBZANCZXAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVP2'
export const NO_EXECUTION_STRKEY = 'CDV2KF6SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEJ6'

function crc16Xmodem(data: Uint8Array): number {
  let crc = 0
  for (const b of data) {
    crc ^= b << 8
    for (let i = 0; i < 8; i++)
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
  }
  return crc
}

function base32Decode(s: string): Uint8Array | undefined {
  if (s.length % 8 !== 0) return undefined
  const out = new Uint8Array((s.length / 8) * 5)
  let buf = 0,
    bits = 0,
    o = 0
  for (const c of s) {
    const v = BASE32_REV.get(c)
    if (v === undefined) return undefined
    buf = (buf << 5) | v
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out[o++] = (buf >> bits) & 0xff
    }
  }
  if (bits > 0 && (buf & ((1 << bits) - 1)) !== 0) return undefined // non-zero trailing bits
  return out
}

function base32Encode(data: Uint8Array): string {
  let out = '',
    buf = 0,
    bits = 0
  for (const b of data) {
    buf = (buf << 8) | b
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32_ALPHABET[(buf >> bits) & 31]
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buf << (5 - bits)) & 31]
  return out
}

export type StrkeyKind = 'account' | 'contract'

/** Decodes a strkey, validating length, alphabet, and CRC; undefined when invalid. */
export function decodeStrkey(s: string): { kind: StrkeyKind; bytes32: Uint8Array } | undefined {
  if (typeof s !== 'string' || s.length !== STRKEY_ASCII_LENGTH || !/^[CG][A-Z2-7]{55}$/.test(s))
    return undefined
  const decoded = base32Decode(s)
  if (!decoded || decoded.length !== STRKEY_DECODED_LENGTH) return undefined
  const crc = crc16Xmodem(decoded.subarray(0, 33))
  if (decoded[33] !== (crc & 0xff) || decoded[34] !== crc >> 8) return undefined
  if (decoded[0] === VERSION_CONTRACT) return { kind: 'contract', bytes32: decoded.subarray(1, 33) }
  if (decoded[0] === VERSION_ED25519_PUBLIC_KEY)
    return { kind: 'account', bytes32: decoded.subarray(1, 33) }
  return undefined
}

function encodeStrkey(version: number, bytes32: Uint8Array): string {
  const data = new Uint8Array(STRKEY_DECODED_LENGTH)
  data[0] = version
  data.set(bytes32, 1)
  const crc = crc16Xmodem(data.subarray(0, 33))
  data[33] = crc & 0xff
  data[34] = crc >> 8
  return base32Encode(data)
}

export const encodeContractStrkey = (bytes32: Uint8Array): string =>
  encodeStrkey(VERSION_CONTRACT, bytes32)
export const encodeAccountStrkey = (bytes32: Uint8Array): string =>
  encodeStrkey(VERSION_ED25519_PUBLIC_KEY, bytes32)

// Plain booleans, not type guards: a guard narrows `else` branches to never in the getAddressBytes
// else-if chain (the isCantonPartyId precedent).
export const isContractStrkey = (s: unknown): boolean =>
  decodeStrkey(s as string)?.kind === 'contract'
export const isAccountStrkey = (s: unknown): boolean =>
  decodeStrkey(s as string)?.kind === 'account'
export const isStrkey = (s: unknown): boolean => decodeStrkey(s as string) !== undefined

const SCVAL_TYPE_ADDRESS = 0x12
const SC_ADDRESS_ACCOUNT = 0
const SC_ADDRESS_CONTRACT = 1
export const SCVAL_XDR_CONTRACT_LEN = 40
export const SCVAL_XDR_ACCOUNT_LEN = 44

/** Parses the ScVal XDR address forms used by wire address fields; undefined when not matching. */
export function parseScvalAddressXdr(
  bytes: Uint8Array,
): { kind: StrkeyKind; bytes32: Uint8Array } | undefined {
  if (bytes.length !== SCVAL_XDR_CONTRACT_LEN && bytes.length !== SCVAL_XDR_ACCOUNT_LEN)
    return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0) !== SCVAL_TYPE_ADDRESS) return undefined
  const kind = view.getUint32(4)
  if (kind === SC_ADDRESS_CONTRACT && bytes.length === SCVAL_XDR_CONTRACT_LEN)
    return { kind: 'contract', bytes32: bytes.subarray(8, SCVAL_XDR_CONTRACT_LEN) }
  if (
    kind === SC_ADDRESS_ACCOUNT &&
    bytes.length === SCVAL_XDR_ACCOUNT_LEN &&
    view.getUint32(8) === 0
  )
    return { kind: 'account', bytes32: bytes.subarray(12, SCVAL_XDR_ACCOUNT_LEN) }
  return undefined
}

// Width-disambiguated rendering: 56B ASCII strkey, 44B account XDR, 40B contract XDR, 32B raw
// contract id, 20B EVM address. Undefined for anything else.
export function renderStellarAddress(bytes: Uint8Array): string | undefined {
  if (bytes.length === STRKEY_ASCII_LENGTH) {
    const s = Buffer.from(bytes).toString('utf8')
    return isStrkey(s) ? s : undefined
  }
  const xdr = parseScvalAddressXdr(bytes)
  if (xdr)
    return xdr.kind === 'contract'
      ? encodeContractStrkey(xdr.bytes32)
      : encodeAccountStrkey(xdr.bytes32)
  if (bytes.length === 32) return encodeContractStrkey(bytes)
  if (bytes.length === 20) return toEvmAddress(hexlify(bytes))
  return undefined
}
