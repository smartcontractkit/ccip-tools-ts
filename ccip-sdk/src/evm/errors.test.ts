import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'

import { ErrorFragment, EventFragment, FunctionFragment, Result } from 'ethers'

import { networkInfo } from '../networks.ts'
import { defaultAbiCoder } from './const.ts'
import { getErrorData, parseWithFragment, recursiveParseError } from './errors.ts'

beforeEach(() => {
  // No mocks to clear in this test file
})

describe('parseWithFragment', () => {
  it('should get function by name', () => {
    const result = parseWithFragment('ccipSend')
    assert.ok(result)
    assert.equal(result.length, 2)
    assert.ok(result[0] instanceof FunctionFragment)
    assert.equal(result[0].name, 'ccipSend')
    assert.equal(result[1], 'Router')
  })

  it('should get function by 4-byte selector and deep data', () => {
    const result = parseWithFragment(
      '0x96f4e9f9',
      '0x000000000000000000000000000000000000000000000000314b66b9a0a5001a000000000000000000000000000000000000000000000000000000000000004000000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000300000000000000000000000000779877a7b0d9e8603169ddbd7836e478b4624789000000000000000000000000000000000000000000000000000000000000032000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000362d649ea8ba590faa930471daeea6e0972cc1e00000000000000000000000000000000000000000000000000000000000001f4776b304c4a6a52373768544272635866304c555a30646444646f62756854724f30374631492d47567a45647554726336615770313447466a5f79476f48785747485955425845765f434c6c636e50574b356f654d356766416d79337238456e7a595a7a674979446170724551635659454d414e336257546b632d6668676d427a4658506176735a6b58703265584f5a566a4b45554362754f56787849543968616a39553452375f5754614c6f4b7a45726236626849756243584d38363947755532416c5041415a696c6b517564574535424d2d7475392d36636b55326d736f6d326e3978355f725a566d54544c634843535f33727a5f753748484163336a61464d566d464d4b517649684a5868774c62357448662d5a676b32564d516b6e6d79614a4a554a73455239573679564443615f4a44514c375f4c686b3038454e675a4c3758706c6846704e555163626533627235526f746c39456e5151565f39493370564d5357414c6b763666654e4a6a6a72584a74706f343644666f7431427237432d4554316736754e61525a542d6552794147616a7839384956585932634169387953435f595f6e747371656e70554d3352437955676f4538365f33413655367453566b7459414466454d7a5a794a6f6f32566e704d5749576f676a6a33486b634e7a4847665f3150375455704666654956506b00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000044181dcf100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000',
    )
    assert.ok(result)
    assert.equal(result.length, 3)
    assert.ok(result[0] instanceof FunctionFragment)
    assert.equal(result[0].name, 'ccipSend')
    assert.equal(result[1], 'Router')
    assert.ok(result[2] instanceof Result)
    const resultObj = result[2].toObject(true)
    assert.equal(resultObj.destinationChainSelector, networkInfo(44787).chainSelector)
    assert.equal(resultObj.message.feeToken, '0x779877A7B0D9E8603169DdbD7836e478b4624789')
  })

  it('should parse error and data', () => {
    const result = parseWithFragment(
      '0x728fe07b',
      '0x000000000000000000000000f6db68333d14f6a0c1123cc420ea60980aeda0eb',
    )
    assert.ok(result)
    assert.equal(result.length, 3)
    assert.ok(result[0] instanceof ErrorFragment)
    assert.equal(result[0].name, 'CallerIsNotARampOnRouter')
    assert.ok(result[1].includes('TokenPool'))
    assert.ok(result[2])
    assert.equal(result[2].length, 1)
    assert.equal(result[2].caller, '0xF6dB68333D14f6a0c1123cc420ea60980aEDA0Eb')
  })

  it('should parse event and data', () => {
    const result = parseWithFragment(
      '0xd4f851956a5d67c3997d1c9205045fef79bae2947fdee7e9e2641abc7391ef65',
      '0x000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000400000000000000000000000000000000000000000000000000000000000000000',
    )
    assert.ok(result)
    assert.equal(result.length, 3)
    assert.ok(result[0] instanceof EventFragment)
    assert.equal(result[0].name, 'ExecutionStateChanged')
    assert.ok(result[1].includes('OffRamp'))
    assert.ok(result[2])
    assert.equal(result[2].length, 2)
    assert.equal(result[2].state, 2n)
    assert.equal(result[2].returnData, '0x')
  })

  it('should get the fragment of the first interface and ignore hex case', () => {
    const result = parseWithFragment('0x79BA5097')
    assert.ok(result)
    assert.ok(result[0] instanceof FunctionFragment)
    assert.equal(result[0].name, 'acceptOwnership')
    assert.equal(result[1], 'Router')
  })

  it('should get builtin errors by name, signature, and selector', () => {
    for (const key of ['Error', 'Error(string)', 'Panic', 'Panic(uint256)']) {
      const result = parseWithFragment(key)
      assert.ok(result)
      assert.ok(result[0] instanceof ErrorFragment)
      assert.equal(result[0].name, key.split('(')[0])
      assert.equal(result[1], 'Router')
    }

    const stringData = defaultAbiCoder.encode(['string'], ['failure'])
    const stringResult = parseWithFragment(`0x08C379A0${stringData.slice(2)}`)
    assert.ok(stringResult)
    assert.ok(stringResult[0] instanceof ErrorFragment)
    assert.equal(stringResult[0].name, 'Error')
    assert.equal(stringResult[1], 'Router')
    assert.ok(stringResult[2] instanceof Result)
    assert.equal(stringResult[2][0], 'failure')

    const panicResult = parseWithFragment('0x4e487b71', defaultAbiCoder.encode(['uint256'], [17n]))
    assert.ok(panicResult)
    assert.ok(panicResult[0] instanceof ErrorFragment)
    assert.equal(panicResult[0].name, 'Panic')
    assert.equal(panicResult[1], 'Router')
    assert.ok(panicResult[2] instanceof Result)
    assert.equal(panicResult[2][0], 17n)
  })

  it('should parse embedded data only without separate data', () => {
    const selector = '0x728fe07b'
    const embeddedAddress = '0x0000000000000000000000000000000000000001'
    const separateAddress = '0x0000000000000000000000000000000000000002'
    const embeddedData = defaultAbiCoder.encode(['address'], [embeddedAddress])
    const separateData = defaultAbiCoder.encode(['address'], [separateAddress])

    const embeddedResult = parseWithFragment(`${selector}${embeddedData.slice(2)}`)
    assert.ok(embeddedResult)
    assert.ok(embeddedResult[2] instanceof Result)
    assert.equal(embeddedResult[2].caller, embeddedAddress)

    const separateResult = parseWithFragment(`${selector}${embeddedData.slice(2)}`, separateData)
    assert.ok(separateResult)
    assert.ok(separateResult[2] instanceof Result)
    assert.equal(separateResult[2].caller, separateAddress)
  })

  it('should prefer a full event topic to an error with the same first 4 bytes', () => {
    // event AlreadyAttempted(uint64) and error AlreadyAttempted(uint64) have the same hash
    const topic = '0x67d9ba0f63d427c482c2736300e6d5a34c6691dbcdea8ad35828a1f1ba47e872'
    const data = defaultAbiCoder.encode(['uint64'], [7n])

    const event = parseWithFragment(`${topic}${data.slice(2)}`)
    assert.ok(event)
    assert.ok(event[0] instanceof EventFragment)
    assert.equal(event[0].name, 'AlreadyAttempted')
    assert.equal(event[1], 'EVM2EVMOffRamp_v1_5')
    assert.ok(event[2] instanceof Result)
    assert.equal(event[2].sequenceNumber, 7n)
    assert.equal(parseWithFragment(topic)?.[0], event[0])

    const error = parseWithFragment(`${topic.slice(0, 10)}${data.slice(2)}`)
    assert.ok(error)
    assert.ok(error[0] instanceof ErrorFragment)
    assert.equal(error[0].name, 'AlreadyAttempted')
    assert.equal(error[1], 'EVM2EVMOffRamp_v1_2')
    assert.ok(error[2] instanceof Result)
    assert.equal(error[2].sequenceNumber, 7n)
  })

  it('should get a pool error after a miss in the main interfaces', () => {
    const result = parseWithFragment('0x1d56c21d')
    assert.ok(result)
    assert.ok(result[0] instanceof ErrorFragment)
    assert.equal(result[0].name, 'MustSpecifyUnderThresholdCCVsForThresholdCCVs')
    assert.equal(result[1], 'AdvancedPoolHooks_2_0')
  })

  it('should get an error by signature', () => {
    const result = parseWithFragment('CallerIsNotARampOnRouter(address)')
    assert.ok(result)
    assert.ok(result[0] instanceof ErrorFragment)
    assert.equal(result[0].name, 'CallerIsNotARampOnRouter')
    assert.equal(result[1], 'TokenPool_v2_0')
  })

  it('should ignore truncated and odd-length hex selectors', () => {
    for (const key of ['0x', '0x08c379', '0x08c379a00']) {
      assert.equal(parseWithFragment(key), undefined)
    }
  })

  it('should return undefined on unknown selectors', () => {
    const result = parseWithFragment(
      'unknownEvent',
      '0x0000000000000000000000000000000000000000000000000000000000000002',
    )
    assert.equal(result, undefined)
  })
})

describe('getErrorData', () => {
  it('should return error data if found in err.data', () => {
    const err = { data: '0x1337' }

    const result = getErrorData(err)

    assert.equal(result, '0x1337')
  })

  it('should return error data if found in err.info.error.data', () => {
    const err = {
      info: {
        error: {
          data: 'Revert reason: 0xdeadbeed',
        },
      },
    }

    const result = getErrorData(err)

    assert.equal(result, '0xdeadbeed')
  })

  it('should return undefined if no error data is found', () => {
    assert.equal(getErrorData({}), undefined)
    assert.equal(getErrorData(null), undefined)
    assert.equal(getErrorData(123), undefined)
    assert.equal(getErrorData({ info: { error: { data: 'Unknown' } } }), undefined)
  })
})

describe('recursiveParseError', () => {
  it('should parse object error data', () => {
    const data =
      '0xcf19edfd000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000440a8d6e8c0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
    const res = recursiveParseError('', data)
    assert.equal(res.length, 3)
    assert.equal(res[0]![0], 'error')
    assert.ok((res[0]![1] as string).includes('ExecutionError'))
    assert.equal(res[1]![0], 'err.error')
    assert.ok((res[1]![1] as string).includes('ReceiverError'))
    assert.equal(res[2]![0], 'err.err')
    assert.equal(res[2]![1], '0x')
  })

  it('should parse array error data', () => {
    const data =
      '0xe1cd55090000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000006408c379a0000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000156d73672e73656e646572206e6f74206d696e746572000000000000000000000000000000000000000000000000000000000000000000000000000000'
    const res = recursiveParseError('', data)
    assert.equal(res.length, 3)
    assert.equal(res[0]![0], 'error')
    assert.ok((res[0]![1] as string).includes('TokenHandlingError'))
    assert.equal(res[1]![0], 'err.error')
    assert.ok((res[1]![1] as string).includes('Error(string)'))
    assert.equal(res[2]![0], 'err[0]')
    assert.equal(res[2]![1], 'msg.sender not minter')
  })

  it('should keep decodable fields when the payload is truncated', () => {
    // Real OffRamp ExecutionStateChanged.returnData, capped at Internal.MAX_RET_BYTES
    // (132 bytes): the nested Error(string) loses its string data.
    const data =
      '0x9fe2f95a000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000008408c379a000000000000000000000000000000000000000000000000000000000'
    const res = Object.fromEntries(recursiveParseError('', data))
    assert.equal(res.error, 'TokenHandlingError(address target, bytes err)')
    assert.equal(res.target, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48')
    assert.equal(res['err.error'], 'Error(string)')
    // only the bytes after the 4-byte selector (named by err.error)
    assert.equal(res['err.data'], '0x00000000000000000000000000000000000000000000000000000000')
    assert.equal(res['err.truncated'], '132 bytes declared, 32 available')
  })

  it('should keep the text prefix of a truncated string', () => {
    const reason = 'ERC20: transfer amount exceeds balance'
    const inner = '0x08c379a0' + defaultAbiCoder.encode(['string'], [reason]).slice(2)
    const full =
      '0x9fe2f95a' +
      defaultAbiCoder
        .encode(['address', 'bytes'], ['0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', inner])
        .slice(2)
    // cut after the first 20 bytes of the reason
    const res = Object.fromEntries(
      recursiveParseError('', full.slice(0, 2 + 2 * (4 + 96 + 68 + 20))),
    )
    assert.equal(res['err.error'], 'Error(string)')
    assert.equal(res['err[0]'], reason.slice(0, 20))
    assert.equal(res['err[0].truncated'], `${reason.length} bytes declared, 20 available`)
  })

  it('should show only the bytes after the selector when a known error cannot be decoded', () => {
    const res = Object.fromEntries(recursiveParseError('', '0x9fe2f95a' + 'ab'.repeat(5)))
    assert.equal(res.error, 'TokenHandlingError(address target, bytes err)')
    assert.equal(res.data, '0x' + 'ab'.repeat(5))
  })

  it('should omit data when a known error has only its selector', () => {
    const res = Object.fromEntries(recursiveParseError('', '0x9fe2f95a'))
    assert.equal(res.error, 'TokenHandlingError(address target, bytes err)')
    assert.equal('data' in res, false)
  })
})
