import type { ChainFamily } from '../networks.ts'

/**
 * Unsigned Stellar transactions, TransactionEnvelope XDR.
 */
export type UnsignedStellarTx = {
  family: typeof ChainFamily.Stellar
  transactions: Uint8Array[]
}
