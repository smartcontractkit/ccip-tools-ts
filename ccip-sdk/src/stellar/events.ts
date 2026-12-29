import { Buffer } from 'buffer'

import { type xdr, Address } from '@stellar/stellar-sdk'

import {
  addressFromScVal,
  bytesFromScVal,
  i128FromScVal,
  mapToObject,
  u32FromScVal,
  u64FromScVal,
  vecFromScVal,
} from './scval.ts'
import {
  encodeAccountStrkey,
  encodeContractStrkey,
  isAccountStrkey,
  isContractStrkey,
  parseScvalAddressXdr,
} from './strkey.ts'

// Event topics, verbatim from chainlink-stellar contracts/onramp|offramp/src/events.rs.
export const ONRAMP_CCIP_MESSAGE_SENT_TOPIC = 'onramp_2_0_CCIPMessageSent'
export const OFFRAMP_EXEC_STATE_CHANGED_TOPIC = 'offramp_2_0_ExecStateChanged'

/** Renders an RPC event contractId (string, ContractId hex, Contract wrapper, or ScAddress). */
export function renderContractId(c: unknown): string {
  if (!c) return ''
  if (typeof c === 'string') return c
  const s = (c as { toString(): string }).toString()
  if (isContractStrkey(s) || isAccountStrkey(s)) return s
  if (/^[0-9a-f]{64}$/i.test(s)) return encodeContractStrkey(new Uint8Array(Buffer.from(s, 'hex')))
  const id = (c as { _id?: Record<string, number> })._id
  if (id) return encodeContractStrkey(Uint8Array.from(Object.values(id)))
  try {
    return Address.fromScAddress(c as Parameters<typeof Address.fromScAddress>[0]).toString()
  } catch {
    return '' // non-account/contract event owners (muxed, pools) carry no strkey
  }
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

export type CCIPFeeReceipt = {
  destBytesOverhead: number
  destGasLimit: number
  extraArgs: string
  feeTokenAmount: bigint
  issuer: string
}

export type CCIPMessageSentEvent = {
  destChainSelector: bigint
  sequenceNumber: bigint
  sender: string
  messageId: string
  feeToken: string
  tokenAmountBeforeFees: bigint
  encodedMessage: string
  receipts: CCIPFeeReceipt[]
  verifierBlobs: string[]
}

export type ExecStateChangedEvent = {
  messageId: string
  returnData: string | undefined
  sequenceNumber: bigint
  sourceChainSelector: bigint
  state: number
}

/** Parses the OnRamp's CCIPMessageSent ScMap value (onramp/src/events.rs fields). */
export function parseCCIPMessageSentEvent(value: xdr.ScVal): CCIPMessageSentEvent {
  const map = mapToObject(value)
  // sender is an Address in the event (the 44B account XDR form is only in the wire message)
  const senderRaw = map.sender!
  const sender =
    (senderRaw as unknown as { type: string }).type === 'scvAddress'
      ? addressFromScVal(senderRaw)
      : encodeAccountStrkey(parseScvalAddressXdr(bytesFromScVal(senderRaw))!.bytes32)
  return {
    destChainSelector: u64FromScVal(map.dest_chain_selector!),
    sequenceNumber: u64FromScVal(map.sequence_number!),
    sender,
    messageId: hex(bytesFromScVal(map.message_id!)),
    feeToken: addressFromScVal(map.fee_token!),
    tokenAmountBeforeFees: i128FromScVal(map.token_amount_before_fees!),
    encodedMessage: hex(bytesFromScVal(map.encoded_message!)),
    receipts: vecFromScVal(map.receipts!).map((r) => {
      const receipt = mapToObject(r)
      return {
        destBytesOverhead: u32FromScVal(receipt.dest_bytes_overhead!),
        destGasLimit: u32FromScVal(receipt.dest_gas_limit!),
        extraArgs: hex(bytesFromScVal(receipt.extra_args!)),
        feeTokenAmount: i128FromScVal(receipt.fee_token_amount!),
        issuer: addressFromScVal(receipt.issuer!),
      }
    }),
    verifierBlobs: vecFromScVal(map.verifier_blobs!).map((b) => hex(bytesFromScVal(b))),
  }
}

/** Parses the OffRamp's ExecStateChanged ScMap value (offramp/src/events.rs fields). */
export function parseExecStateChangedEvent(value: xdr.ScVal): ExecStateChangedEvent {
  const map = mapToObject(value)
  const returnData = bytesFromScVal(map.return_data!)
  return {
    messageId: hex(bytesFromScVal(map.message_id!)),
    returnData: returnData.length ? hex(returnData) : undefined,
    sequenceNumber: u64FromScVal(map.sequence_number!),
    sourceChainSelector: u64FromScVal(map.source_chain_selector!),
    state: u32FromScVal(map.state!),
  }
}
