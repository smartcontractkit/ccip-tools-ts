import {
  type BytesLike,
  type Provider,
  Contract,
  concat,
  getBytes,
  hexlify,
  keccak256,
  recoverAddress,
  toBeHex,
} from 'ethers'

import type { FetchVerificationsOpts } from '../commits.ts'
import { CCIPArgumentInvalidError } from '../errors/index.ts'
import type { VerifierResult, WithLogger } from '../types.ts'
import { interfaces } from './const.ts'

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const COMMITTEE_VERIFIER_ABI = [
  'function typeAndVersion() view returns (string)',
  'function getSignatureConfig(uint64) view returns (address[] signers, uint8 threshold)',
]

interface DecodedCommitteeData {
  versionTag: string
  signatures: Uint8Array[]
}

/** Decode CommitteeVerifier's versionTag || uint16(signatureLength) || r||s... payload. */
export function decodeCommitteeData(data: BytesLike): DecodedCommitteeData {
  const bytes = getBytes(data)
  if (bytes.length < 6) throw new CCIPArgumentInvalidError('ccvData', 'shorter than its header')
  const signatureLength = (bytes[4]! << 8) | bytes[5]!
  if (signatureLength % 64)
    throw new CCIPArgumentInvalidError('ccvData', 'signature length is not a multiple of 64')
  if (bytes.length < 6 + signatureLength)
    throw new CCIPArgumentInvalidError('ccvData', 'shorter than its signatures')
  return {
    versionTag: hexlify(bytes.subarray(0, 4)),
    signatures: Array.from({ length: signatureLength / 64 }, (_, i) =>
      bytes.subarray(6 + i * 64, 6 + (i + 1) * 64),
    ),
  }
}

/** Encode CommitteeVerifier signatures in the supplied order. */
export function encodeCommitteeData(versionTag: string, signatures: Uint8Array[]): string {
  const signatureLength = signatures.length * 64
  if (signatureLength > 0xffff) throw new CCIPArgumentInvalidError('ccvData', 'too many signatures')
  return hexlify(
    concat([
      versionTag,
      Uint8Array.of(signatureLength >> 8, signatureLength & 0xff),
      ...signatures,
    ]),
  )
}

/** Recover the signer of one r||s signature. CommitteeVerifier always recovers with v=27. */
export function recoverCommitteeSigner(
  messageId: BytesLike,
  versionTag: BytesLike,
  signature: Uint8Array,
): string {
  // The contract accepts high-s with v=27; (r, n-s, v=28) is the same signature in low-s form
  const s = BigInt(hexlify(signature.subarray(32, 64)))
  const high = s > SECP256K1_N / 2n
  return recoverAddress(keccak256(concat([versionTag, messageId])), {
    r: hexlify(signature.subarray(0, 32)),
    s: toBeHex(high ? SECP256K1_N - s : s, 32),
    v: high ? 28 : 27,
  })
}

/**
 * Merge CommitteeVerifier blobs, dropping signatures outside the current signer set.
 * Returns at most `threshold` signatures in ascending signer order, or undefined without quorum.
 */
export function rebuildCommitteeData(
  results: readonly VerifierResult[],
  messageId: BytesLike,
  versionTag: string,
  signers: ReadonlySet<string>,
  threshold: number,
): string | undefined {
  const candidates = new Map<string, { signer: string; signature: Uint8Array }>()
  for (const result of results) {
    let signatures: Uint8Array[]
    try {
      signatures = decodeCommitteeData(result.ccvData).signatures
    } catch {
      continue // malformed blob
    }
    for (const signature of signatures) {
      let signer: string
      try {
        signer = recoverCommitteeSigner(messageId, versionTag, signature)
      } catch {
        continue
      }
      const key = signer.toLowerCase()
      if (signers.has(key) && !candidates.has(key)) candidates.set(key, { signer, signature })
    }
  }
  if (candidates.size < threshold) return
  const chosen = [...candidates.values()]
    .sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1))
    .slice(0, threshold)
  return encodeCommitteeData(
    versionTag,
    chosen.map(({ signature }) => signature),
  )
}

/**
 * Validate CommitteeVerifier blobs against the current on-chain signer set and threshold.
 * Blobs are grouped by version tag, and their current signers are merged into one blob.
 * The signer config is read once per CCV and version tag. A failed read, or a CCV that is not a
 * CommitteeVerifier, keeps the first blob unchanged. Only a CommitteeVerifier whose current signers
 * do not reach the threshold returns undefined, so the caller waits for more sources.
 */
export function createCCVDataValidator(
  opts: {
    provider: Provider
    messageId: BytesLike
    sourceChainSelector: bigint
  } & WithLogger,
): NonNullable<FetchVerificationsOpts['validate']> {
  const configs = new Map<
    string,
    Promise<{ signers: Set<string>; threshold: number } | undefined>
  >()
  const getConfig = (ccv: string, ccvData: string, versionTag: string) => {
    const key = `${ccv.toLowerCase()}:${versionTag}`
    let config = configs.get(key)
    if (!config) {
      config = (async () => {
        const resolver = new Contract(ccv, interfaces.VersionedVerifierResolver_v2_0, opts.provider)
        const implementation = (await resolver.getInboundImplementation!(ccvData)) as string
        const verifier = new Contract(implementation, COMMITTEE_VERIFIER_ABI, opts.provider)
        const [typeAndVersion, [signers, threshold]] = (await Promise.all([
          verifier.typeAndVersion!(),
          verifier.getSignatureConfig!(opts.sourceChainSelector),
        ])) as [string, [string[], bigint]]
        if (!typeAndVersion.startsWith('CommitteeVerifier ') || !threshold) return
        return {
          signers: new Set(signers.map((s) => s.toLowerCase())),
          threshold: Number(threshold),
        }
      })().catch((err: unknown) => {
        opts.logger?.debug('ccvData of', ccv, 'kept unvalidated, signer config read failed:', err)
        return undefined
      })
      configs.set(key, config)
    }
    return config
  }

  return async (results) => {
    let checked = false
    const tagOf = ({ ccvData }: VerifierResult) => hexlify(getBytes(ccvData).subarray(0, 4))
    for (const versionTag of new Set(results.map(tagOf))) {
      const blobs = results.filter((result) => tagOf(result) === versionTag)
      const config = await getConfig(blobs[0]!.destAddress, hexlify(blobs[0]!.ccvData), versionTag)
      if (!config) continue
      checked = true
      const ccvData = rebuildCommitteeData(
        blobs,
        opts.messageId,
        versionTag,
        config.signers,
        config.threshold,
      )
      if (ccvData) return { ...blobs[0]!, ccvData }
    }
    return checked ? undefined : results[0]
  }
}
