import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'

import { CCIPTimeoutError } from '@chainlink/ccip-sdk/src/index.ts'
import HIDTransport from '@ledgerhq/hw-transport-node-hid/lib/TransportNodeHid'

import { openLedgerApp } from './ledger.ts'

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const appInfo = (name: string) =>
  Buffer.from([1, name.length, ...Buffer.from(name), 5, ...Buffer.from('1.0.0'), 0x90, 0x00])
const statusError = (statusCode: number) => Object.assign(new Error('status'), { statusCode })

/**
 * Mocks one device session per `open`: each step answers the APDUs of that session in order.
 * A promise step is an APDU that the device does not answer.
 */
function mockDevice(sessions: (Buffer | Error | Promise<never> | undefined)[][]) {
  const sent: string[] = []
  mock.method(HIDTransport.default, 'open', async () => {
    const session = sessions.shift()
    if (!session) throw new Error('NoDevice')
    return {
      send: async (cla: number, ins: number) => {
        sent.push(`${cla.toString(16)}:${ins.toString(16)}`)
        const res = await session.shift()
        if (res instanceof Error) throw res
        return res ?? Buffer.from([0x90, 0x00])
      },
      close: async () => {},
    }
  })
  return sent
}

/** Runs the mocked clock, 1 s per step, until `promise` settles. */
function settle<T>(promise: Promise<T>) {
  const clock = setInterval(() => mock.timers.tick(1000))
  return promise.finally(() => clearInterval(clock))
}

describe('openLedgerApp', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'] }))
  afterEach(() => {
    mock.timers.reset()
    mock.restoreAll()
  })

  it('returns the transport when the app is already open', async () => {
    const sent = mockDevice([[appInfo('Ethereum')]])
    assert.ok(await openLedgerApp('Ethereum', silent))
    assert.deepEqual(sent, ['b0:1'])
  })

  it('waits for unlock, quits another app, and opens the app from the dashboard', async () => {
    const sent = mockDevice([
      [statusError(0x5515)], // locked
      [appInfo('Solana'), undefined], // other app: quitApp
      [appInfo('BOLOS'), undefined], // dashboard: openApp
      [appInfo('Ethereum')],
    ])
    assert.ok(await settle(openLedgerApp('Ethereum', silent)))
    assert.deepEqual(sent, ['b0:1', 'b0:1', 'b0:a7', 'b0:1', 'e0:d8', 'b0:1'])
  })

  it('fails when the app is not installed', async () => {
    mockDevice([[appInfo('BOLOS'), statusError(0x6807)]])
    await assert.rejects(openLedgerApp('Ethereum', silent), /Ethereum app is not installed/)
  })

  it('fails when the user refuses to open the app', async () => {
    mockDevice([[appInfo('BOLOS'), statusError(0x5501)]])
    await assert.rejects(openLedgerApp('Ethereum', silent), /was refused on the device/)
  })

  it('fails with the device error on an unknown status', async () => {
    mockDevice([[statusError(0x6d00)]])
    await assert.rejects(openLedgerApp('Ethereum', silent), { statusCode: 0x6d00 })
  })

  it('times out with the last error as the cause, and shows it in the first hint', async () => {
    mockDevice([])
    const warn = mock.fn()
    await assert.rejects(settle(openLedgerApp('Ethereum', { ...silent, warn })), (err) => {
      assert.ok(err instanceof CCIPTimeoutError)
      assert.match((err.cause as Error).message, /NoDevice/)
      return true
    })
    assert.equal(warn.mock.callCount(), 1)
    assert.match(String(warn.mock.calls[0]!.arguments[1]), /connect and unlock.*NoDevice/)
  })

  it('times out when the request to open the app gets no answer', async () => {
    const sent = mockDevice([[appInfo('BOLOS'), new Promise<never>(() => {})]])
    await assert.rejects(settle(openLedgerApp('Ethereum', silent)), CCIPTimeoutError)
    assert.deepEqual(sent, ['b0:1', 'e0:d8'])
  })
})
