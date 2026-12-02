import assert from 'node:assert/strict'
import { afterEach, describe, it, mock } from 'node:test'

import HIDTransport from '@ledgerhq/hw-transport-node-hid/lib/TransportNodeHid'

import { openLedgerApp } from './ledger.ts'

const silent = { debug() {}, info() {}, warn() {}, error() {} }
const appInfo = (name: string) =>
  Buffer.from([1, name.length, ...Buffer.from(name), 5, ...Buffer.from('1.0.0'), 0x90, 0x00])
const statusError = (statusCode: number) => Object.assign(new Error('status'), { statusCode })

/** Mocks one device session per `open`: each step answers the APDUs of that session in order. */
function mockDevice(sessions: (Buffer | Error | undefined)[][]) {
  const sent: string[] = []
  mock.method(HIDTransport.default, 'open', async () => {
    const session = sessions.shift()
    if (!session) throw new Error('NoDevice')
    return {
      send: async (cla: number, ins: number) => {
        sent.push(`${cla.toString(16)}:${ins.toString(16)}`)
        const res = session.shift()
        if (res instanceof Error) throw res
        return res ?? Buffer.from([0x90, 0x00])
      },
      close: async () => {},
    }
  })
  return sent
}

describe('openLedgerApp', () => {
  afterEach(() => mock.restoreAll())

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
    assert.ok(await openLedgerApp('Ethereum', silent))
    assert.deepEqual(sent, ['b0:1', 'b0:1', 'b0:a7', 'b0:1', 'e0:d8', 'b0:1'])
  })

  it('fails when the app is not installed', async () => {
    mockDevice([[appInfo('BOLOS'), statusError(0x6807)]])
    await assert.rejects(openLedgerApp('Ethereum', silent), /Ethereum app is not installed/)
  })
})
