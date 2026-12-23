/**
 * Unit tests for the receiver contract resolution (`resolveReceiverContract` /
 * `getCCIPReceiver`): ICCIPReceiver interface-view matching, explicit
 * selectors (contract ID / instance address / GTSR) and the unset-selector
 * fallback behavior.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { CCIPErrorCode } from '../errors/index.ts'
import { RawInstanceAddress } from './addressCodec.ts'
import { packageId as ccipUserV1PackageId } from './bindings/ccip-user-v1-1.0.0/index.js'
import { hashedRawInstanceAddress } from './ccv-addresses.ts'
import { CantonChain } from './index.ts'

const silentLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

const ACTIVE_PARTY = `party::1220${'ab'.repeat(32)}`
const CCIP_PARTY = `ccipOwner::1220${'cd'.repeat(32)}`
const CCV_RAW = `ccv-1@ccvOwner::1220${'12'.repeat(32)}`

function chainWith(entries: unknown[], opts: { disableAutomaticContractCreation?: boolean } = {}) {
  const gtsrCalls: string[] = []
  const eds = {
    ccipClientFor: () => ({
      GET: async (path: string) => {
        if (path === '/ccip/v1/global/tokenSenderReceiver') {
          gtsrCalls.push(path)
          return {
            data: {
              contractId: '#gtsr-cid',
              instanceAddress: '0xgtsr',
              rawInstanceAddress: `gtsr-1@${CCIP_PARTY}`,
              disclosedContracts: [
                {
                  templateId: 'gtsr-tpl',
                  contractId: 'gtsr-disclosed',
                  createdEventBlob: 'blob',
                  synchronizerId: 'sync',
                },
              ],
            },
            error: undefined,
          }
        }
        return { data: undefined, error: { error: `unexpected GET ${path}` } }
      },
      POST: async () => ({ data: undefined, error: { error: 'unexpected POST' } }),
    }),
  }
  const chain = Object.assign(Object.create(CantonChain.prototype), {
    logger: silentLogger,
    activeParty: ACTIVE_PARTY,
    ccipParty: CCIP_PARTY,
    disableAutomaticContractCreation: opts.disableAutomaticContractCreation ?? false,
    edsClientProvider: eds,
    ledgerApiClient: {
      getLedgerEnd: async () => ({ offset: 100 }),
      getActiveContracts: async () => entries,
    },
  }) as CantonChain
  return { chain, gtsrCalls }
}

/** An active contract implementing `ICCIPReceiver` with the given view fields. */
function iccipReceiverContract(
  contractId: string,
  view: {
    owner: string
    instanceId: string
    requiredCCVs?: string[]
    receiverFinalityConfig?: { tag: string; value: Record<string, unknown> }
  },
  offset = 10,
) {
  return {
    contractEntry: {
      JsActiveContract: {
        synchronizerId: 'sync-1',
        createdEvent: {
          offset,
          contractId,
          templateId: '#pkg:CCIP.CCIPReceiver:CCIPReceiver',
          createdEventBlob: `blob-${contractId}`,
          signatories: [view.owner],
          interfaceViews: [
            {
              interfaceId: `${ccipUserV1PackageId}:CCIP.UserV1.Receiver:ICCIPReceiver`,
              viewValue: {
                owner: view.owner,
                instanceId: view.instanceId,
                requiredCCVs: (view.requiredCCVs ?? []).map((unpack) => ({ unpack })),
                receiverFinalityConfig: view.receiverFinalityConfig ?? {
                  tag: 'WaitForFinality',
                  value: {},
                },
                context: { values: {} },
              },
            },
          ],
        },
      },
    },
  }
}

const FINALIZED = 'finalized' as const

describe('CantonChain.getCCIPReceiver (ICCIPReceiver interface views)', () => {
  it('matches an implementation by finality and required CCVs', async () => {
    const { chain } = chainWith([
      iccipReceiverContract('#receiver-1', {
        owner: ACTIVE_PARTY,
        instanceId: 'receiver-1',
        requiredCCVs: [CCV_RAW],
      }),
    ])

    const got = await chain.getCCIPReceiver(FINALIZED, [RawInstanceAddress.fromString(CCV_RAW)])
    assert.equal(got, '#receiver-1')
  })

  it('skips implementations with a different finality', async () => {
    const { chain } = chainWith([
      iccipReceiverContract('#receiver-1', {
        owner: ACTIVE_PARTY,
        instanceId: 'receiver-1',
        requiredCCVs: [CCV_RAW],
        receiverFinalityConfig: { tag: 'WaitForSafe', value: {} },
      }),
    ])

    const got = await chain.getCCIPReceiver(FINALIZED, [RawInstanceAddress.fromString(CCV_RAW)])
    assert.equal(got, undefined)
  })

  it('skips implementations with mismatched required CCVs', async () => {
    const other = `ccv-2@ccvOwner::1220${'34'.repeat(32)}`
    const { chain } = chainWith([
      iccipReceiverContract('#receiver-1', {
        owner: ACTIVE_PARTY,
        instanceId: 'receiver-1',
        requiredCCVs: [other],
      }),
    ])

    const got = await chain.getCCIPReceiver(FINALIZED, [RawInstanceAddress.fromString(CCV_RAW)])
    assert.equal(got, undefined)
  })

  it('skips contracts with no ICCIPReceiver interface view', async () => {
    const { chain } = chainWith([
      {
        contractEntry: {
          JsActiveContract: {
            synchronizerId: 'sync-1',
            createdEvent: {
              offset: 10,
              contractId: '#other-1',
              templateId: '#pkg:Other:Template',
              createdEventBlob: 'blob',
              signatories: [ACTIVE_PARTY],
            },
          },
        },
      },
    ])

    const got = await chain.getCCIPReceiver(FINALIZED, [RawInstanceAddress.fromString(CCV_RAW)])
    assert.equal(got, undefined)
  })
})

describe('CantonChain.resolveReceiverContract', () => {
  const ccvs = [RawInstanceAddress.fromString(CCV_RAW)]

  const resolve = (
    chain: CantonChain,
    selector: unknown,
    opts: { pureTokenTransfer?: boolean } = {},
  ): Promise<{ contractId: string; disclosedContracts?: unknown[] }> =>
    (
      chain as unknown as {
        resolveReceiverContract: (
          selector: unknown,
          finality: typeof FINALIZED,
          ccvs: RawInstanceAddress[],
          opts: { pureTokenTransfer: boolean },
        ) => Promise<{ contractId: string; disclosedContracts?: unknown[] }>
      }
    ).resolveReceiverContract(selector, FINALIZED, ccvs, opts as { pureTokenTransfer: boolean })

  it('uses a contractId selector as-is', async () => {
    const { chain } = chainWith([])
    const got = await resolve(chain, { type: 'contractId', value: '#receiver-custom' })
    assert.equal(got.contractId, '#receiver-custom')
  })

  it('resolves an implementation by raw instance address', async () => {
    const { chain } = chainWith([
      iccipReceiverContract(
        '#receiver-1',
        {
          owner: ACTIVE_PARTY,
          instanceId: 'receiver-1',
          requiredCCVs: [CCV_RAW],
        },
        10,
      ),
      iccipReceiverContract(
        '#receiver-2',
        {
          owner: ACTIVE_PARTY,
          instanceId: 'receiver-2',
          requiredCCVs: [CCV_RAW],
        },
        20,
      ),
    ])
    const got = await resolve(chain, {
      type: 'instanceAddress',
      value: `receiver-2@${ACTIVE_PARTY}`,
    })
    assert.equal(got.contractId, '#receiver-2')
  })

  it('resolves an implementation by hashed instance address', async () => {
    const { chain } = chainWith([
      iccipReceiverContract('#receiver-1', {
        owner: ACTIVE_PARTY,
        instanceId: 'receiver-1',
        requiredCCVs: [CCV_RAW],
      }),
    ])
    const got = await resolve(chain, {
      type: 'instanceAddress',
      value: `0x${hashedRawInstanceAddress(`receiver-1@${ACTIVE_PARTY}`)}`,
    })
    assert.equal(got.contractId, '#receiver-1')
  })

  it('rejects an instance-address selector with no matching implementation', async () => {
    const { chain } = chainWith([])
    await assert.rejects(
      () => resolve(chain, { type: 'instanceAddress', value: `missing@${ACTIVE_PARTY}` }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, CCIPErrorCode.ADDRESS_INVALID)
        assert.match((error as Error).message, /no active ICCIPReceiver implementation matches/)
        return true
      },
    )
  })

  it('uses the GlobalTokenSenderReceiver for pure token transfers', async () => {
    const { chain, gtsrCalls } = chainWith([])
    const got = await resolve(chain, { type: 'global' }, { pureTokenTransfer: true })
    assert.equal(got.contractId, '#gtsr-cid')
    assert.deepEqual(got.disclosedContracts, [
      {
        templateId: 'gtsr-tpl',
        contractId: 'gtsr-disclosed',
        createdEventBlob: 'blob',
        synchronizerId: 'sync',
      },
    ])
    assert.equal(gtsrCalls.length, 1)
  })

  it('rejects the GlobalTokenSenderReceiver for non-pure-token messages', async () => {
    const { chain } = chainWith([])
    await assert.rejects(
      () => resolve(chain, { type: 'global' }, { pureTokenTransfer: false }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, CCIPErrorCode.METHOD_UNSUPPORTED)
        assert.match((error as Error).message, /only supports pure token transfers/)
        return true
      },
    )
  })

  it('falls back to a matching ICCIPReceiver implementation when no selector is given', async () => {
    const { chain } = chainWith([
      iccipReceiverContract('#receiver-1', {
        owner: ACTIVE_PARTY,
        instanceId: 'receiver-1',
        requiredCCVs: [CCV_RAW],
      }),
    ])
    const got = await resolve(chain, undefined)
    assert.equal(got.contractId, '#receiver-1')
  })

  it('rejects when no selector matches and automatic creation is disabled', async () => {
    const { chain } = chainWith([], { disableAutomaticContractCreation: true })
    await assert.rejects(
      () => resolve(chain, undefined),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, CCIPErrorCode.METHOD_UNSUPPORTED)
        assert.match((error as Error).message, /automatic contract creation disabled/)
        return true
      },
    )
  })
})
