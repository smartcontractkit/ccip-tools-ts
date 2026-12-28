import { type xdr, Account, Contract, TransactionBuilder, rpc } from '@stellar/stellar-sdk'
import { sha256, toUtf8Bytes } from 'ethers'

import type { BlockInfo } from '../chain.ts'
import {
  CCIPStellarTxFailedError,
  CCIPStellarViewFailedError,
  CCIPTransactionNotFoundError,
} from '../errors/index.ts'

// Null-key source account; Soroban simulation does not validate the tx source.
const DUMMY_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'

/**
 * Minimal Soroban RPC client: network identity, simulated view calls, ledger and transaction
 * reads. The `server` is injectable (three-state pattern) so tests can pass a fake.
 */
export class SorobanClient {
  readonly server: rpc.Server
  readonly networkPassphrase: string
  /** sha256(network passphrase) hex — the Stellar chain id convention (D2/D3). */
  readonly chainId: string

  constructor(server: rpc.Server, networkPassphrase: string) {
    this.server = server
    this.networkPassphrase = networkPassphrase
    this.chainId = sha256(toUtf8Bytes(networkPassphrase)).slice(2)
  }

  static async fromUrl(url: string): Promise<SorobanClient> {
    const server = new rpc.Server(url)
    const { passphrase } = await server.getNetwork()
    return new SorobanClient(server, passphrase)
  }

  /** Simulated read-only contract call. */
  async view(contractId: string, method: string, ...args: xdr.ScVal[]): Promise<xdr.ScVal> {
    const tx = new TransactionBuilder(new Account(DUMMY_SOURCE, '0'), {
      fee: '100',
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build()
    const sim = await this.server.simulateTransaction(tx)
    if (rpc.Api.isSimulationError(sim))
      throw new CCIPStellarViewFailedError(
        `${contractId}.${method}`,
        String(sim.error).slice(0, 300),
      )
    if (!rpc.Api.isSimulationSuccess(sim) || !sim.result)
      throw new CCIPStellarViewFailedError(`${contractId}.${method}`, 'empty simulation result')
    return sim.result.retval
  }

  /** Ledgers finalize on close, so latest == finalized (no reorgs). */
  async getLatestLedger(): Promise<BlockInfo> {
    const { sequence, closeTime } = await this.server.getLatestLedger()
    return { number: sequence, timestamp: Number(closeTime) }
  }

  async getTransaction(hash: string): Promise<rpc.Api.GetTransactionResponse> {
    const tx = await this.server.getTransaction(hash)
    switch (tx.status) {
      case rpc.Api.GetTransactionStatus.SUCCESS:
        return tx
      case rpc.Api.GetTransactionStatus.FAILED:
        throw new CCIPStellarTxFailedError(hash)
      default:
        throw new CCIPTransactionNotFoundError(hash)
    }
  }
}
