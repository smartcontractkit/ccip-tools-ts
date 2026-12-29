import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { xdr } from '@stellar/stellar-sdk'

import {
  OFFRAMP_EXEC_STATE_CHANGED_TOPIC,
  ONRAMP_CCIP_MESSAGE_SENT_TOPIC,
  parseCCIPMessageSentEvent,
  parseExecStateChangedEvent,
} from './events.ts'
import {
  STAGING_EVM_TO_STELLAR_MESSAGE,
  STAGING_STELLAR_TO_EVM_MESSAGE,
  STELLAR_STAGING,
} from './staging.test.data.ts'
import { isAccountStrkey, isContractStrkey } from './strkey.ts'

describe('event parsers (fixture events)', () => {
  it('parses the fixture onramp_2_0_CCIPMessageSent event', () => {
    const event = parseCCIPMessageSentEvent(
      xdr.ScVal.fromXDR(STAGING_STELLAR_TO_EVM_MESSAGE.valueXdr, 'base64'),
    )
    assert.equal(event.destChainSelector, STELLAR_STAGING.sepolia.chainSelector)
    assert.equal(event.sequenceNumber, STAGING_STELLAR_TO_EVM_MESSAGE.sequenceNumber)
    assert.equal(event.messageId, STAGING_STELLAR_TO_EVM_MESSAGE.messageId)
    assert.equal(event.encodedMessage, STAGING_STELLAR_TO_EVM_MESSAGE.encodedMessage)
    assert.equal(event.feeToken, STELLAR_STAGING.feeToken)
    assert.equal(event.tokenAmountBeforeFees, 0n, 'data-only message has no token amount')
    assert.ok(isAccountStrkey(event.sender), `sender ${event.sender} is an account strkey`)
    // the fee is the sum of the per-verifier receipts' fee_token_amount
    assert.equal(event.receipts.length, 3)
    assert.equal(
      event.receipts.reduce((sum, r) => sum + r.feeTokenAmount, 0n),
      484600000n,
    )
    assert.ok(event.receipts.every((r) => isContractStrkey(r.issuer)))
    assert.ok(event.verifierBlobs.every((b) => /^[0-9a-f]+$/.test(b)))
  })

  it('parses the fixture offramp_2_0_ExecStateChanged event', () => {
    const event = parseExecStateChangedEvent(
      xdr.ScVal.fromXDR(STAGING_EVM_TO_STELLAR_MESSAGE.event.valueXdr, 'base64'),
    )
    assert.equal(event.messageId, STAGING_EVM_TO_STELLAR_MESSAGE.messageId)
    assert.equal(event.sequenceNumber, STAGING_EVM_TO_STELLAR_MESSAGE.sequenceNumber)
    assert.equal(event.sourceChainSelector, STELLAR_STAGING.sepolia.chainSelector)
    assert.equal(event.state, STAGING_EVM_TO_STELLAR_MESSAGE.state)
    assert.equal(event.returnData, undefined)
  })

  it('topic constants match the contract event topics', () => {
    // fixtures carry the exact topic symbols the contracts emit
    const sentTopics = STAGING_STELLAR_TO_EVM_MESSAGE.topicXdr.map((t) =>
      String(xdr.ScVal.fromXDR(t, 'base64').value),
    )
    assert.deepEqual(sentTopics, [ONRAMP_CCIP_MESSAGE_SENT_TOPIC])
    const execTopics = STAGING_EVM_TO_STELLAR_MESSAGE.event.topicXdr.map((t) =>
      String(xdr.ScVal.fromXDR(t, 'base64').value),
    )
    assert.deepEqual(execTopics, [OFFRAMP_EXEC_STATE_CHANGED_TOPIC])
    assert.ok(isContractStrkey(STAGING_STELLAR_TO_EVM_MESSAGE.contractId))
  })
})
