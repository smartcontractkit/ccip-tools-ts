import {
  type Logger,
  CCIPArgumentInvalidError,
  CCIPTimeoutError,
} from '@chainlink/ccip-sdk/src/index.ts'
import HIDTransport from '@ledgerhq/hw-transport-node-hid/lib/TransportNodeHid'

/** How long to wait for the user to connect, unlock, or confirm an app on the Ledger device. */
const LEDGER_WAIT_MS = 120_000
// device status words: locked (current, and older firmware), app not installed, user refused
const SW_LOCKED = [0x5515, 0x6982]
const SW_APP_NOT_INSTALLED = 0x6807
const SW_USER_REFUSED = 0x5501

/**
 * Opens the Ledger device with `appName` running on it. Waits for the device to be connected
 * and unlocked, quits another open app, and asks the dashboard to open `appName`.
 * @param appName - name of the Ledger app, as the device shows it (e.g. `Ethereum`).
 * @param logger - logger for the instructions to the user.
 * @returns an open HID transport to `appName`.
 */
export async function openLedgerApp(appName: string, logger: Logger = console) {
  const deadline = Date.now() + LEDGER_WAIT_MS
  let lastHint: string | undefined
  const hint = (msg: string) => msg !== lastHint && logger.warn('Ledger:', (lastHint = msg))
  let lastErr: Error | undefined
  const timedOut = () =>
    new CCIPTimeoutError(`Ledger ${appName} app`, LEDGER_WAIT_MS, { cause: lastErr })
  for (;;) {
    let transport
    try {
      transport = await HIDTransport.default.open('')
      // getAppAndVersion: [format, nameLength, ...name, versionLength, ...version, ...]
      const res = await transport.send(0xb0, 0x01, 0x00, 0x00)
      const name = res.subarray(2, 2 + res[1]!).toString('ascii')
      if (name === appName) return transport
      if (name === 'BOLOS' || name === 'OLOS\0') {
        hint(`open the ${appName} app (confirm on the device if asked)`)
        // the device answers only when the user confirms or refuses: do not wait past the deadline
        let timer: NodeJS.Timeout | undefined
        await Promise.race([
          transport.send(0xe0, 0xd8, 0x00, 0x00, Buffer.from(appName, 'ascii')), // openApp
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(timedOut()), deadline - Date.now())
          }),
        ]).finally(() => clearTimeout(timer))
      } else {
        hint(`quitting the ${name} app to open the ${appName} app`)
        await transport.send(0xb0, 0xa7, 0x00, 0x00) // quitApp
      }
    } catch (err) {
      // the openApp request is still pending, and `close` waits for it: leave the transport open
      if (err instanceof CCIPTimeoutError) throw err
      const sw = (err as { statusCode?: number }).statusCode
      if (sw === SW_APP_NOT_INSTALLED || sw === SW_USER_REFUSED) {
        await transport?.close().catch(() => {})
        throw new CCIPArgumentInvalidError(
          'wallet',
          sw === SW_USER_REFUSED
            ? `Ledger: opening the ${appName} app was refused on the device`
            : `Ledger: the ${appName} app is not installed on the device`,
          { cause: err as Error },
        )
      }
      if (sw != null && !SW_LOCKED.includes(sw)) {
        await transport?.close().catch(() => {})
        throw err
      }
      // locked, not connected, or re-connecting after an app change: wait and retry
      lastErr = err as Error
      if (sw != null) hint('unlock the device')
      else if (!lastHint) hint(`connect and unlock the device (${lastErr.message})`)
    }
    // the device re-connects with a new USB path after an app change, so open it again
    await transport?.close().catch(() => {})
    if (Date.now() > deadline) throw timedOut()
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}
