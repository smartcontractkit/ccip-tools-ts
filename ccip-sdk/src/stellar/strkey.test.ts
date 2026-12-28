import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { CCIPDataFormatUnsupportedError } from '../errors/index.ts'
import { getAddressBytes } from '../shared/codec.ts'
import {
  NO_EXECUTION_STRKEY,
  STRKEY_ASCII_LENGTH,
  USE_DEFAULT_EXECUTOR_STRKEY,
  decodeStrkey,
  encodeAccountStrkey,
  encodeContractStrkey,
  isStrkey,
  parseScvalAddressXdr,
  renderStellarAddress,
} from './strkey.ts'
import { StellarChain } from './index.ts'

// Golden vectors: staging addresses (staging.test.data.ts) + executor sentinels from
// chainlink-stellar contracts/common/message/src/lib.rs; XDR forms produced by stellar-sdk 17.5.0.
const CONTRACTS: [string, string][] = [
  [
    'CD44TQ6TEMM7FMP56B3LW2I4NEHJMVPODUE3HQC7Q3GJFP6HGSVO5NWK',
    'f9c9c3d32319f2b1fdf076bb691c690e9655ee1d09b3c05f86cc92bfc734aaee',
  ],
  [
    'CDFAZQDPCAIC7ZAK22ZT66N3HM3AXNMUAKOTPASEEKM5O4VZKIEUJJDV',
    'ca0cc06f10102fe40ad6b33f79bb3b360bb594029d3782442299d772b9520944',
  ],
  [
    'CDPSUEPCAXTNNMRAWJSZST2LLGTHIKDGF4QA2AI6Z2PPT7T6WK2PTQN4',
    'df2a11e205e6d6b220b265994f4b59a67428662f200d011ece9ef9fe7eb2b4f9',
  ],
]
const ACCOUNT = [
  'GAZZHE3DJ4DUQEHEJBYNNVZIQXUGFYURCU3JYBGGBFWKFEFQC4SG44PG',
  '339393634f074810e44870d6d72885e862e29115369c04c6096ca290b017246e',
] as const
const SENTINELS: [string, string][] = [
  [USE_DEFAULT_EXECUTOR_STRKEY, '72068b3700000000000000000000000000000000000000000000000000000000'],
  [NO_EXECUTION_STRKEY, 'eba517d200000000000000000000000000000000000000000000000000000000'],
]
const XDR_CONTRACT =
  '0000001200000001ca0cc06f10102fe40ad6b33f79bb3b360bb594029d3782442299d772b9520944'
const XDR_ACCOUNT =
  '000000120000000000000000339393634f074810e44870d6d72885e862e29115369c04c6096ca290b017246e'

const hexToBytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex')

describe('strkey codec', () => {
  it('decodes and re-encodes contract strkeys', () => {
    for (const [strkey, raw] of CONTRACTS) {
      const decoded = decodeStrkey(strkey)
      assert.equal(decoded?.kind, 'contract')
      assert.equal(toHex(decoded!.bytes32), raw)
      assert.equal(encodeContractStrkey(hexToBytes(raw)), strkey)
    }
  })

  it('decodes and re-encodes account strkeys', () => {
    const decoded = decodeStrkey(ACCOUNT[0])
    assert.equal(decoded?.kind, 'account')
    assert.equal(toHex(decoded!.bytes32), ACCOUNT[1])
    assert.equal(encodeAccountStrkey(hexToBytes(ACCOUNT[1])), ACCOUNT[0])
  })

  it('roundtrips the executor sentinels (4-byte tag + 28 zero bytes)', () => {
    for (const [strkey, raw] of SENTINELS) {
      assert.equal(toHex(decodeStrkey(strkey)!.bytes32), raw)
      assert.equal(encodeContractStrkey(hexToBytes(raw)), strkey)
    }
  })

  it('rejects invalid strkeys', () => {
    const [valid] = CONTRACTS[0]!
    assert.equal(decodeStrkey(valid.slice(0, -1) + 'A'), undefined, 'bad crc')
    assert.equal(decodeStrkey(valid.slice(0, -1)), undefined, 'short')
    assert.equal(decodeStrkey(valid.toLowerCase()), undefined, 'lowercase')
    assert.equal(decodeStrkey('S' + valid.slice(1)), undefined, 'seed version')
    assert.equal(isStrkey(valid), true)
    assert.equal(isStrkey('0x' + 'ab'.repeat(20)), false)
  })

  it('parses ScVal XDR address forms (40B contract, 44B account)', () => {
    const contract = parseScvalAddressXdr(hexToBytes(XDR_CONTRACT))
    assert.equal(contract?.kind, 'contract')
    assert.equal(toHex(contract!.bytes32), CONTRACTS[1]![1])
    const account = parseScvalAddressXdr(hexToBytes(XDR_ACCOUNT))
    assert.equal(account?.kind, 'account')
    assert.equal(toHex(account!.bytes32), ACCOUNT[1])
    assert.equal(parseScvalAddressXdr(hexToBytes('00'.repeat(40))), undefined)
    assert.equal(parseScvalAddressXdr(hexToBytes(XDR_CONTRACT.slice(0, -2))), undefined)
  })

  it('renders by width: 56B ASCII, 44B/40B XDR, 32B raw, 20B EVM', () => {
    assert.equal(renderStellarAddress(hexToBytes(XDR_ACCOUNT)), ACCOUNT[0])
    assert.equal(renderStellarAddress(hexToBytes(XDR_CONTRACT)), CONTRACTS[1]![0])
    assert.equal(renderStellarAddress(hexToBytes(CONTRACTS[0]![1])), CONTRACTS[0]![0])
    assert.equal(
      renderStellarAddress(hexToBytes('386577d8350d5814198974d16c3c756a638fbd62')),
      '0x386577d8350D5814198974d16c3C756a638fBd62',
    )
    assert.equal(
      renderStellarAddress(new Uint8Array(Buffer.from(CONTRACTS[0]![0], 'utf8'))),
      CONTRACTS[0]![0],
    )
    assert.equal(renderStellarAddress(new Uint8Array(10)), undefined)
  })
})

describe('getAddressBytes StrKey branch', () => {
  it('returns the 56-byte ASCII form for strkeys', () => {
    for (const [strkey] of [...CONTRACTS, [ACCOUNT[0]] as const]) {
      assert.equal(strkey.length, STRKEY_ASCII_LENGTH)
      assert.deepEqual(getAddressBytes(strkey), new Uint8Array(Buffer.from(strkey, 'utf8')))
    }
  })

  it('leaves non-strkey 56-char strings to the existing fallthroughs', () => {
    const hex56 = 'ab'.repeat(28)
    assert.equal(getAddressBytes(hex56).length, 32, 'hex path pads to 32')
    const notStrkey = 'C' + 'A'.repeat(54) + 'B'
    assert.notDeepEqual(
      getAddressBytes(notStrkey),
      new Uint8Array(Buffer.from(notStrkey, 'utf8')),
      'failing crc must not take the strkey branch',
    )
  })
})

describe('StellarChain.getAddress', () => {
  it('passes valid strkeys through', () => {
    assert.equal(StellarChain.getAddress(CONTRACTS[0]![0]), CONTRACTS[0]![0])
    assert.equal(StellarChain.getAddress(ACCOUNT[0]), ACCOUNT[0])
  })

  it('renders raw ids, XDR forms and EVM addresses', () => {
    assert.equal(StellarChain.getAddress('0x' + CONTRACTS[1]![1]), CONTRACTS[1]![0])
    assert.equal(StellarChain.getAddress('0x' + XDR_ACCOUNT), ACCOUNT[0])
    assert.equal(
      StellarChain.getAddress('0x386577d8350d5814198974d16c3c756a638fbd62'),
      '0x386577d8350D5814198974d16c3C756a638fBd62',
    )
  })

  it('throws CCIPDataFormatUnsupportedError on garbage', () => {
    // short hex pads to 32B and renders as a contract; an unknown byte width is the error case
    assert.doesNotThrow(() => StellarChain.getAddress('0x0102'))
    assert.throws(() => StellarChain.getAddress(new Uint8Array(10)), CCIPDataFormatUnsupportedError)
  })
})
