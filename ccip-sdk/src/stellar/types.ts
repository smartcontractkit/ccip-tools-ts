import type { OffRampConfig, OnRampConfig } from '../chain.ts'
import type { ChainFamily } from '../networks.ts'

/**
 * Unsigned Stellar transactions, TransactionEnvelope XDR.
 */
export type UnsignedStellarTx = {
  family: typeof ChainFamily.Stellar
  transactions: Uint8Array[]
}

/** Stellar FeeQuoter's own static + per-destination config (EVM feeQuoterConfig parity). */
export interface StellarFeeQuoterConfig {
  maxFeeJuelsPerMsg: bigint
  linkToken: string
  isEnabled: boolean
  maxDataBytes: number
  maxPerMsgGasLimit: number
  destGasOverhead: number
  destGasPerPayloadByte: number
  defaultTokenFeeUsd: number
  defaultTokenDestGas: number
  defaultTxGasLimit: number
  networkFeeUsdCents: number
  linkPremiumPercent: number
  typeAndVersion: string
}

/** Richer OnRamp lane config from the Stellar contract's static/dynamic/dest views. */
export interface StellarOnRampConfig extends OnRampConfig {
  feeAggregator: string
  addressBytesLength: number
  tokenReceiverAllowed: boolean
  messageNetworkFeeUsdCents: number
  tokenNetworkFeeUsdCents: number
  baseExecutionGasCost: number
  executionFeeUsdCents: number
  defaultExecutor: string
  laneMandatedCCVs: string[]
  defaultCCVs: string[]
  /** OffRamp address rendered in the destination family's format. */
  offRamp: string
  feeQuoterConfig: StellarFeeQuoterConfig
}

/** Richer OffRamp lane config from the Stellar contract's static/source views. */
export interface StellarOffRampConfig extends OffRampConfig {
  /** Local chain selector from the static config (named like the EVM display). */
  localChainSelector: bigint
  rmnProxy: string
  /** RMN home contract, resolved through the proxy (EVM `rmn` parity). */
  rmn: string
  tokenAdminRegistry: string
  isEnabled: boolean
  defaultCCVs: string[]
  laneMandatedCCVs: string[]
}
