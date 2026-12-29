import {
  Account,
  Contract,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk'
import { sha256, toUtf8Bytes } from 'ethers'

import type { BlockInfo } from '../chain.ts'
import {
  CCIPStellarTxFailedError,
  CCIPStellarViewFailedError,
  CCIPTransactionNotFoundError,
} from '../errors/index.ts'
import { renderContractId } from './events.ts'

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

  async getTransaction(hash: string): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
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

  // Bounded ≤10k-ledger windows: on the public RPC a wide getEvents range silently returns
  // an empty first page even when matches exist mid-range (observed 2026-12-18).
  async *getEventsInRange({
    startLedger,
    endLedger,
    contractIds,
    topicSymbols,
  }: {
    startLedger: number
    endLedger: number
    contractIds?: string[]
    topicSymbols?: string[]
  }): AsyncIterableIterator<StellarContractEvent> {
    const topics = topicSymbols?.length
      ? [[...topicSymbols.map((s) => xdr.ScVal.scvSymbol(s).toXDR('base64'))]]
      : undefined
    const seen = new Set<string>()
    for (let start = startLedger; start <= endLedger; start += EVENT_WINDOW) {
      const end = Math.min(endLedger, start + EVENT_WINDOW - 1)
      let cursor: string | undefined
      do {
        const page = await this.server.getEvents({
          ...(cursor ? { cursor } : { startLedger: start, endLedger: end + 1 }),
          filters: [
            { type: 'contract', ...(contractIds && { contractIds }), ...(topics && { topics }) },
          ],
          limit: EVENT_PAGE_LIMIT,
        })
        for (const ev of page.events) {
          if (seen.has(ev.id)) continue
          seen.add(ev.id)
          yield {
            id: ev.id,
            ledger: ev.ledger,
            ledgerCloseTime:
              (ev as unknown as { ledgerClosedAt?: string }).ledgerClosedAt ?? undefined,
            contractId: renderContractId(ev.contractId),
            topics: ev.topic.map((t) => String(scValToNative(t))),
            valueXdr: ev.value.toXDR('base64'),
            txHash: ev.txHash,
            index: Number(ev.id.split('-')[1]),
          }
        }
        cursor = page.events.length >= EVENT_PAGE_LIMIT ? page.cursor : undefined
      } while (cursor)
    }
  }
}

const EVENT_WINDOW = 10_000
const EVENT_PAGE_LIMIT = 100

export type StellarContractEvent = {
  id: string
  ledger: number
  ledgerCloseTime: string | undefined
  contractId: string
  topics: string[]
  valueXdr: string
  txHash: string
  index: number
}
