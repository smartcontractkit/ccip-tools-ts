/**
 * Unit tests for the GlobalTokenSenderReceiver pure-token-transfer check
 * (`isPureTokenTransfer` / `isEncodedMessagePureTokenTransfer`), over both
 * decoded `MessageV1` values and real Canton-encoded MessageV1 wire bytes
 * (decoded via the shared `decodeMessageV1Raw`).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type MessageV1, decodeMessageV1Raw } from '../messages.ts'
import { isEncodedMessagePureTokenTransfer, isPureTokenTransfer } from './encoded-message.ts'

/** u8/u16/u32/u64 big-endian hex (n bytes). */
const uint = (value: number, bytes: number) => value.toString(16).padStart(bytes * 2, '0')
/** u8/u16 length-prefixed hex field. */
const field = (hex: string, prefixBytes: 1 | 2) => uint(hex.length / 2, prefixBytes) + hex

const TOKEN_TRANSFER =
  // version + amount (32 bytes) + four length-prefixed address fields + u16 extraData
  '01' +
  '01'.repeat(32) +
  field('aa', 1) +
  field('bb', 1) +
  field('cc', 1) +
  field('dd', 1) +
  field('', 2)

/**
 * A Canton-encoded MessageV1 (`CCIP.CodecV2.MessageCodecV1.encodeMessageV1`
 * wire format): 69-byte static section, then the length-prefixed variable
 * fields onRamp/offRamp/sender/receiver/destBlob/tokenTransfer/messageData.
 */
function encodedMessage({
  messageData = '',
  tokenTransfer = '',
  ccipReceiveGasLimit = 0,
}: { messageData?: string; tokenTransfer?: string; ccipReceiveGasLimit?: number } = {}) {
  return (
    uint(1, 1) + // version
    uint(1, 8) + // sourceChainSelector
    uint(2, 8) + // destChainSelector
    uint(3, 8) + // sequenceNumber
    uint(10, 4) + // executionGasLimit
    uint(ccipReceiveGasLimit, 4) + // ccipReceiveGasLimit
    uint(0, 4) + // finality
    'ab'.repeat(32) + // ccvAndExecutorHash
    field('6f6e72616d70', 1) + // onRampAddress
    field('6f666672616d70', 1) + // offRampAddress
    field('73656e646572', 1) + // sender
    field('7265636569766572', 1) + // receiver
    field('', 2) + // destBlob
    field(tokenTransfer, 2) +
    field(messageData, 2)
  )
}

function messageV1(overrides: Partial<MessageV1> = {}): MessageV1 {
  return {
    sourceChainSelector: 1n,
    destChainSelector: 2n,
    messageNumber: 3n,
    executionGasLimit: 10,
    ccipReceiveGasLimit: 0,
    finality: 0,
    ccvAndExecutorHash: `0x${'ab'.repeat(32)}`,
    onRampAddress: '0x',
    offRampAddress: '0x',
    sender: '0x',
    receiver: '0x',
    destBlob: '0x',
    tokenTransfer: [],
    data: '0x',
    ...overrides,
  } as MessageV1
}

const withTransfer = (overrides: Partial<MessageV1> = {}): MessageV1 =>
  messageV1({
    tokenTransfer: [
      {
        amount: 1n,
        sourcePoolAddress: '0xaa',
        sourceTokenAddress: '0xbb',
        destTokenAddress: '0xcc',
        tokenReceiver: '0xdd',
        extraData: '0x',
      },
    ],
    ...overrides,
  })

describe('isPureTokenTransfer', () => {
  it('accepts a token transfer with no payload and no receiver gas limit', () => {
    assert.equal(isPureTokenTransfer(withTransfer()), true)
  })

  it('rejects message-only messages', () => {
    assert.equal(isPureTokenTransfer(messageV1()), false)
  })

  it('rejects payload-bearing messages', () => {
    assert.equal(isPureTokenTransfer(withTransfer({ data: '0xdeadbeef' })), false)
  })

  it('rejects a non-zero ccipReceiveGasLimit', () => {
    assert.equal(isPureTokenTransfer(withTransfer({ ccipReceiveGasLimit: 300_000 })), false)
  })
})

describe('isEncodedMessagePureTokenTransfer', () => {
  it('detects a pure token transfer', () => {
    assert.equal(
      isEncodedMessagePureTokenTransfer(encodedMessage({ tokenTransfer: TOKEN_TRANSFER })),
      true,
    )
  })

  it('detects message-only messages', () => {
    assert.equal(
      isEncodedMessagePureTokenTransfer(encodedMessage({ messageData: 'deadbeef' })),
      false,
    )
  })

  it('detects payload-bearing messages', () => {
    assert.equal(
      isEncodedMessagePureTokenTransfer(
        encodedMessage({ tokenTransfer: TOKEN_TRANSFER, messageData: 'deadbeef' }),
      ),
      false,
    )
  })

  it('detects a non-zero ccipReceiveGasLimit', () => {
    assert.equal(
      isEncodedMessagePureTokenTransfer(
        encodedMessage({ tokenTransfer: TOKEN_TRANSFER, ccipReceiveGasLimit: 300_000 }),
      ),
      false,
    )
  })

  it('decodes the shared MessageV1 wire format (agrees with decodeMessageV1Raw)', () => {
    const message = decodeMessageV1Raw(encodedMessage({ tokenTransfer: TOKEN_TRANSFER }))
    assert.equal(message.ccipReceiveGasLimit, 0)
    assert.equal(message.tokenTransfer.length, 1)
    assert.equal(isPureTokenTransfer(message), true)
  })
})
