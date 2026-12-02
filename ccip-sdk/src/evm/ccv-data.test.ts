import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  type Provider,
  Interface,
  SigningKey,
  computeAddress,
  concat,
  getBytes,
  hexlify,
  keccak256,
  toBeHex,
} from 'ethers'

import type { Logger } from '../types.ts'
import {
  createCCVDataValidator,
  decodeCommitteeData,
  encodeCommitteeData,
  rebuildCommitteeData,
  recoverCommitteeSigner,
} from './ccv-data.ts'

const MESSAGE_ID = '0x' + '42'.repeat(32)
const VERSION_TAG = '0xe9a05a20'
const KEYS = [1, 2, 3].map((n) => {
  const key = new Uint8Array(32)
  key[31] = n
  return key
})
const SIGNERS = KEYS.map((key) => computeAddress(hexlify(key)))
const DEST = '0x345AEDB0988Ff1e897c26f9ad3AE84603Ed517E2'

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n

function sign(key: Uint8Array): Uint8Array {
  const { r, s, yParity } = new SigningKey(key).sign(keccak256(concat([VERSION_TAG, MESSAGE_ID])))
  // CommitteeVerifier always calls ecrecover with v=27 (recovery id 0). Flipping s also
  // flips the recovery id, so produce the equivalent (high-s) signature the contract accepts.
  return getBytes(concat([r, yParity ? toBeHex(N - BigInt(s), 32) : s]))
}

function blob(...indexes: number[]) {
  return encodeCommitteeData(
    VERSION_TAG,
    indexes.map((i) => sign(KEYS[i]!)),
  )
}

function result(ccvData: string) {
  return { ccvData, destAddress: DEST, sourceAddress: '' }
}

describe('CommitteeVerifier ccvData', () => {
  it('round-trips and recovers signatures without normalizing high-s', () => {
    const data = blob(0, 1, 2)
    const decoded = decodeCommitteeData(data)
    assert.equal(decoded.versionTag, VERSION_TAG)
    assert.deepEqual(
      decoded.signatures.map((signature) =>
        recoverCommitteeSigner(MESSAGE_ID, VERSION_TAG, signature),
      ),
      SIGNERS,
    )
  })

  it('merges sources, drops decommissioned signers, and sorts the quorum', () => {
    const current = new Set([SIGNERS[0]!.toLowerCase(), SIGNERS[2]!.toLowerCase()])
    const rebuilt = rebuildCommitteeData(
      [result(blob(0, 1)), result(blob(2))],
      MESSAGE_ID,
      VERSION_TAG,
      current,
      2,
    )
    assert.ok(rebuilt)
    assert.deepEqual(
      decodeCommitteeData(rebuilt).signatures.map((signature) =>
        recoverCommitteeSigner(MESSAGE_ID, VERSION_TAG, signature),
      ),
      [SIGNERS[0]!, SIGNERS[2]!].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)),
    )
  })

  it('deduplicates a signer across sources', () => {
    const current = new Set(SIGNERS.map((signer) => signer.toLowerCase()))
    const rebuilt = rebuildCommitteeData(
      [result(blob(0)), result(blob(0, 1))],
      MESSAGE_ID,
      VERSION_TAG,
      current,
      2,
    )
    assert.ok(rebuilt)
    assert.equal(decodeCommitteeData(rebuilt).signatures.length, 2)
  })

  it('returns undefined when current signatures cannot reach the threshold', () => {
    const current = new Set([SIGNERS[0]!.toLowerCase(), SIGNERS[2]!.toLowerCase()])
    assert.equal(
      rebuildCommitteeData([result(blob(0, 1))], MESSAGE_ID, VERSION_TAG, current, 2),
      undefined,
    )
  })

  const resolverInterface = new Interface([
    'function getInboundImplementation(bytes) returns (address)',
  ])
  const verifierInterface = new Interface([
    'function typeAndVersion() returns (string)',
    'function getSignatureConfig(uint64) returns (address[],uint8)',
  ])
  const implementation = computeAddress('0x' + '04'.repeat(32))

  function mockProvider(typeAndVersion = 'CommitteeVerifier 2.0.0', resolverFails = false) {
    const calls: string[] = []
    const provider = {
      call: ({ to, data }: { to: string; data: string }) => {
        calls.push(data.slice(0, 10))
        if (to.toLowerCase() === DEST.toLowerCase()) {
          if (resolverFails) return Promise.reject(new Error('rpc down'))
          return Promise.resolve(
            resolverInterface.encodeFunctionResult('getInboundImplementation', [implementation]),
          )
        }
        if (data.startsWith(verifierInterface.getFunction('typeAndVersion')!.selector)) {
          return Promise.resolve(
            verifierInterface.encodeFunctionResult('typeAndVersion', [typeAndVersion]),
          )
        }
        return Promise.resolve(
          verifierInterface.encodeFunctionResult('getSignatureConfig', [
            [SIGNERS[0]!, SIGNERS[2]!],
            2,
          ]),
        )
      },
    } as unknown as Provider
    return { provider, calls }
  }

  const validator = (provider: Provider) =>
    createCCVDataValidator({ provider, messageId: MESSAGE_ID, sourceChainSelector: 1n })

  it('reads the current signer set once and merges sources', async () => {
    const { provider, calls } = mockProvider()
    const validate = validator(provider)
    assert.equal(await validate([result(blob(0, 1))]), undefined)
    const validated = await validate([result(blob(0, 1)), result(blob(2))])
    assert.ok(validated)
    assert.deepEqual(
      decodeCommitteeData(validated.ccvData).signatures.map((signature) =>
        recoverCommitteeSigner(MESSAGE_ID, VERSION_TAG, signature),
      ),
      [SIGNERS[0]!, SIGNERS[2]!].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)),
    )
    // resolver + typeAndVersion + getSignatureConfig, cached across both calls
    assert.equal(calls.length, 3)
  })

  it('keeps the first blob of a CCV that is not a CommitteeVerifier', async () => {
    const first = result('0x' + 'ab'.repeat(8))
    const { provider } = mockProvider('CCTPVerifier 2.0.0')
    assert.equal(await validator(provider)([first, result(blob(2))]), first)
  })

  it('keeps the first blob when the signer config cannot be read', async () => {
    const first = result(blob(0, 1))
    const { provider } = mockProvider(undefined, true)
    const logs: unknown[][] = []
    const logger = { debug: (...args: unknown[]) => logs.push(args) } as unknown as Logger
    const validate = createCCVDataValidator({
      provider,
      messageId: MESSAGE_ID,
      sourceChainSelector: 1n,
      logger,
    })
    assert.equal(await validate([first]), first)
    assert.equal(logs.length, 1)
    assert.match(String(logs[0]![2]), /signer config read failed/)
  })
})
