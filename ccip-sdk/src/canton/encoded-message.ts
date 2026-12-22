import { type BytesLike, dataLength } from 'ethers'

import { type MessageV1, decodeMessageV1Raw } from '../messages.ts'

/**
 * Whether a CCIP message is a pure token transfer — the only kind the
 * GlobalTokenSenderReceiver accepts. Mirrors the contract's own on-ledger
 * assertions: a token transfer must be present, with no message payload and
 * no receiver gas limit.
 */
export function isPureTokenTransfer(message: MessageV1): boolean {
  return (
    message.tokenTransfer.length > 0 &&
    !dataLength(message.data) &&
    message.ccipReceiveGasLimit === 0
  )
}

/**
 * Whether the Canton-encoded CCIP message (the MessageV1 wire format built by
 * `CCIP.CodecV2.MessageCodecV1.encodeMessageV1`, byte-compatible with the EVM
 * `MessageV1Codec`) is a pure token transfer — see {@link isPureTokenTransfer}.
 *
 * Decoded with {@link decodeMessageV1Raw}, which leaves addresses as raw hex
 * (no chain-family rendering, and no `networkInfo` selector lookups).
 */
export function isEncodedMessagePureTokenTransfer(encodedMessage: BytesLike): boolean {
  return isPureTokenTransfer(decodeMessageV1Raw(encodedMessage))
}
