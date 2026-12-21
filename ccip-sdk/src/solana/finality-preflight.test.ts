import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { type Connection, type PublicKey, type VersionedTransaction, Keypair } from '@solana/web3.js'

import '../index.ts' // registers the chain families
import { CCIPFinalityNotAllowedError } from '../errors/index.ts'
import { networkInfo } from '../networks.ts'
import { CCIPVersion } from '../types.ts'
import { sizedCoder } from './coder.ts'
import { IDL as CCIP_COMMON_IDL } from './idl/2.0.0/CCIP_COMMON.ts'
import {
  GET_CCVS_FOR_MSG_DISCRIMINATOR,
  RESOLVE_ACCOUNTS_START_DISCRIMINATOR,
} from './resolution.ts'
import { SolanaChain } from './index.ts'

const randomKey = () => Keypair.generate().publicKey

// get_ccvs_for_msg rejects the finality, as the 2.0 OffRamp does for a fast message to a v1 receiver
function rejectingOfframp(offramp: PublicKey) {
  const resolved = sizedCoder(CCIP_COMMON_IDL).types.encode('ResolveAccountsResponse', {
    askAgainWith: [],
    accountsToSave: [],
    lookupTablesToSave: [],
    nextIxDiscriminator: null,
    metadata: Buffer.from([]),
  })
  const simulateTransaction = mock.fn(async (tx: VersionedTransaction) => {
    const { compiledInstructions, staticAccountKeys } = tx.message
    const ix = compiledInstructions.findLast((i) =>
      staticAccountKeys[i.programIdIndex]!.equals(offramp),
    )
    const discriminator = ix && Buffer.from(ix.data).subarray(0, 8)
    if (discriminator?.equals(RESOLVE_ACCOUNTS_START_DISCRIMINATOR))
      return {
        value: {
          err: null,
          logs: [],
          unitsConsumed: 1000,
          returnData: {
            programId: offramp.toBase58(),
            data: [resolved.toString('base64'), 'base64'],
          },
        },
      }
    if (discriminator?.equals(GET_CCVS_FOR_MSG_DISCRIMINATOR))
      return {
        value: {
          err: { InstructionError: [1, { Custom: 9046 }] },
          logs: [
            'Program log: AnchorError occurred. Error Code: RequestedFinalityNotAllowed. Error Number: 9046. Error Message: Message requested finality not allowed by the receiver.',
          ],
          unitsConsumed: 1000,
        },
      }
    return { value: { err: null, logs: [], unitsConsumed: 5000 } }
  })
  return {
    rpcEndpoint: 'fake',
    simulateTransaction,
    _rpcRequest: mock.fn(async () => ({ error: { code: -32602, message: 'invalid params' } })),
    // no receiver registry account: a v1 receiver
    getAccountInfo: mock.fn(async () => null),
    getAccountInfoAndContext: mock.fn(async () => ({ context: { slot: 1 }, value: null })),
    getSignaturesForAddress: mock.fn(async () => []),
    getAddressLookupTable: mock.fn(async () => ({ value: null })),
  } as unknown as Connection
}

describe('SolanaChain.estimateReceiveExecution finality preflight', () => {
  it('rejects a fast message the 2.0 OffRamp would refuse for a v1 receiver', async () => {
    // #given
    const offRamp = randomKey()
    const solana = new SolanaChain(rejectingOfframp(offRamp), networkInfo('solana-devnet'), {
      apiClient: null,
      logger: { debug: () => {}, warn: () => {} } as unknown as Console,
    })
    Object.assign(solana, {
      typeAndVersion: async () => ['ccip-offramp', CCIPVersion.V2_0, 'ccip-offramp 2.0.0'],
      getRouterForOffRamp: async () => randomKey().toBase58(),
    })

    // #when
    const estimate = solana.estimateReceiveExecution({
      offRamp: offRamp.toBase58(),
      message: {
        sourceChainSelector: networkInfo('ethereum-testnet-sepolia').chainSelector,
        receiver: randomKey().toBase58(),
        sender: '0x00000000000000000000000000000000000000aa',
        data: '0x1234',
        finality: 1,
      },
    })

    // #then
    await assert.rejects(
      estimate,
      CCIPFinalityNotAllowedError,
      'Solana destination preflight let through a fast message its OffRamp rejects',
    )
  })
})
