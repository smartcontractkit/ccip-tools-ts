/**
 * Live replay of an Ethereum -> BSC CCIP 2.0 message whose CommitteeVerifier attestations became
 * invalid. The message was signed while a committee signer was still in the signer set; that
 * signer was removed before execution. The CCIP API and both indexers serve 9-of-15 blobs that all
 * include the removed signer, so the OffRamp rejects each of them with `UnauthorizedSigner()`.
 * The indexers hold different subsets, though, and their union has 9 current signers.
 *
 * `getVerifications` must merge them into a blob the OffRamp accepts. Both are checked by
 * simulating the real `execute` at the block before the manual execution that unblocked the
 * message, where the message is still in its failed state.
 *
 * If the indexers are later fixed to serve a valid set, the first test fails by design; pin the
 * stale blobs as fixtures then. The rebuild reads the latest signer config, so a later committee
 * rotation also invalidates this replay.
 */
import assert from 'node:assert/strict'
import { Console } from 'node:console'
import { after, before, describe, it } from 'node:test'

import { Contract, getAddress, hexlify } from 'ethers'

import { reachableRpcEndpoint } from '../../../scripts/test-endpoints.ts'
import { useResourceForDescribe } from '../../../scripts/useResource.ts'
import { CCIPAPIClient } from '../api/index.ts'
import { MAINNET_INDEXER_URLS, fetchVerifications } from '../commits.ts'
import type { CCIPRequest, CCIPVerifications, VerifierResult } from '../types.ts'
import { decodeCommitteeData, recoverCommitteeSigner } from './ccv-data.ts'
import { interfaces } from './const.ts'
import { recursiveParseError } from './errors.ts'
import { EVMChain } from './index.ts'

// computed before any network call: a SKIP_INTEGRATION_TESTS run must not probe endpoints
const skip = !!process.env.SKIP_INTEGRATION_TESTS

const MESSAGE_ID = '0xb75bdb71c217e5f344758ff0a1ba75c286e38c01825e85c21125526ca56c73ab'
const ETHEREUM_SELECTOR = 5009297550715157269n
const VERSION_TAG = '0xe9a05a20'
const COMMITTEE_CCV = '0x2CaAfd3B4Cf606220580c885Bd2B448FB93dC03b'
/** The committee signer removed between signing and execution. */
const REMOVED_SIGNER = '0x7525ED84C59ac01F095f25b60cb2c0A1561fF858'

const testLogger = new Console(process.stdout, process.stderr)
if (!process.env.VERBOSE) testLogger.debug = () => {}

const signersOf = (ccvData: VerifierResult['ccvData']) => {
  const { versionTag, signatures } = decodeCommitteeData(ccvData)
  return signatures.map((signature) => recoverCommitteeSigner(MESSAGE_ID, versionTag, signature))
}

describe(
  'CommitteeVerifier ccvData rebuild (live RPC, read-only)',
  { skip, timeout: 300_000 },
  () => {
    // Reads BSC mainnet, the prod CCIP API and the prod indexers.
    useResourceForDescribe(['bsc-mainnet', 'api'])

    let api: CCIPAPIClient
    let dest: EVMChain
    let request: CCIPRequest
    let offRamp: string
    let receiptTx: string
    let blockTag: number
    let current: { signers: Set<string>; threshold: number }

    before(async () => {
      api = CCIPAPIClient.fromUrl(undefined, { logger: testLogger })
      dest = await EVMChain.fromUrl(await reachableRpcEndpoint('RPC_BSC_MAINNET'), {
        apiClient: api,
        logger: testLogger,
      })
      request = await api.getMessageById(MESSAGE_ID)
      offRamp = request.metadata!.offRamp!
      receiptTx = request.metadata!.receiptTransactionHash!
      blockTag = (await dest.getTransaction(receiptTx)).blockNumber - 1

      // the signer config the OffRamp checks, read independently of the SDK's validator
      const implementation = (await new Contract(
        COMMITTEE_CCV,
        interfaces.VersionedVerifierResolver_v2_0,
        dest.provider,
      ).getFunction('getInboundImplementation')(VERSION_TAG, { blockTag })) as string
      const [signers, threshold] = (await new Contract(
        implementation,
        ['function getSignatureConfig(uint64) view returns (address[], uint8)'],
        dest.provider,
      ).getFunction('getSignatureConfig')(ETHEREUM_SELECTOR, { blockTag })) as [string[], bigint]
      current = {
        signers: new Set(signers.map((s) => getAddress(s))),
        threshold: Number(threshold),
      }
    })

    after(() => (dest as EVMChain | undefined)?.destroy())

    /** Simulate the OffRamp's `execute` with `verifications`, before the message's receipt. */
    const simulateExecute = async (verifications: readonly VerifierResult[]) => {
      const { encodedMessage } = request.message as { encodedMessage: string }
      const tx = await new Contract(offRamp, interfaces.OffRamp_v2_0, dest.provider)
        .getFunction('execute')
        .populateTransaction(
          encodedMessage,
          verifications.map((v) => v.destAddress),
          verifications.map((v) => hexlify(v.ccvData)),
          0n,
        )
      await dest.provider.call({ ...tx, from: offRamp, blockTag })
    }

    /** The committee blob each managed source serves, fetched one source at a time. */
    const fetchEachSource = async () => {
      const sources: Record<string, readonly VerifierResult[]> = {
        api: await api.getVerifications(MESSAGE_ID),
      }
      for (const url of MAINNET_INDEXER_URLS)
        sources[url] = await fetchVerifications(MESSAGE_ID, { indexer: [url], apiClient: null })
      return Object.entries(sources).map(([source, results]) => {
        const committee = results.find((r) => getAddress(r.destAddress) === COMMITTEE_CCV)
        assert.ok(committee, `${source} must serve the committee CCV's blob`)
        return { source, committee }
      })
    }

    it('rejects the blob of every managed source', async () => {
      const sources = await fetchEachSource()
      assert.equal(sources.length, 1 + MAINNET_INDEXER_URLS.length)
      for (const { source, committee } of sources) {
        const signers = signersOf(committee.ccvData)
        assert.equal(signers.length, current.threshold, `${source}: a threshold-sized blob`)
        assert.ok(signers.includes(REMOVED_SIGNER), `${source}: signed by the removed signer`)
        assert.ok(!current.signers.has(REMOVED_SIGNER), 'the removed signer is not current')
        await assert.rejects(simulateExecute([committee]), (err: { data?: string }) => {
          const parsed = Object.fromEntries(recursiveParseError('', err.data))
          assert.equal(parsed['err.error'], 'UnauthorizedSigner()', `${source}: ${err.data}`)
          return true
        })
      }
    })

    it('rebuilds a ccvData from current signers that the OffRamp accepts', async () => {
      const sources = await fetchEachSource()
      const served = new Set(sources.flatMap(({ committee }) => signersOf(committee.ccvData)))

      const { verifications } = (await dest.getVerifications({ offRamp, request })) as Extract<
        CCIPVerifications,
        { verifications: unknown }
      >
      const rebuilt = verifications.find((v) => getAddress(v.destAddress) === COMMITTEE_CCV)
      assert.ok(rebuilt, 'getVerifications must return the committee CCV')
      assert.ok(
        sources.every(({ committee }) => hexlify(committee.ccvData) !== hexlify(rebuilt.ccvData)),
        'the result must be a new blob, not one served by a source',
      )

      const signers = signersOf(rebuilt.ccvData)
      assert.equal(signers.length, current.threshold)
      for (const signer of signers) {
        assert.ok(current.signers.has(signer), `${signer} must be a current signer`)
        assert.ok(served.has(signer), `${signer} must come from a served blob`)
      }
      const ascending = signers.every((s, i) => !i || BigInt(signers[i - 1]!) < BigInt(s))
      assert.ok(ascending, 'signers must be in ascending order')

      await simulateExecute(verifications)

      // the manual execution that unblocked the message used the same rebuilt blob
      const receipt = await dest.provider.getTransaction(receiptTx)
      const executed = interfaces.OffRamp_v2_0.parseTransaction(receipt!)!
      assert.equal(executed.name, 'execute')
      assert.equal(hexlify((executed.args[2] as string[])[0]!), hexlify(rebuilt.ccvData))
    })
  },
)
