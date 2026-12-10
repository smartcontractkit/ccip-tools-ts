import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  type Logger,
  CCIPArgumentInvalidError,
  CCIPInteractiveRequiredError,
} from '@chainlink/ccip-sdk/src/index.ts'
import { LedgerSigner } from '@ethers-ext/signer-ledger'
import { password } from '@inquirer/prompts'
import HIDTransport from '@ledgerhq/hw-transport-node-hid/lib/TransportNodeHid'
import {
  type JsonRpcApiProvider,
  type Provider,
  type Signer,
  BaseWallet,
  SigningKey,
  Wallet,
} from 'ethers'

import { openLedgerApp } from './ledger.ts'

// monkey-patch @ethers-ext/signer-ledger to preserve path when `.connect`ing provider
Object.assign(LedgerSigner.prototype, {
  connect: function (this: LedgerSigner, provider?: Provider | null) {
    return new LedgerSigner(HIDTransport, provider, this.path)
  },
})

/**
 * Registry of named keystore providers, keyed by --wallet prefix (e.g. "foundry", "hardhat").
 * Each entry defines a human-readable label and an async function that resolves
 * the private key from an account name.
 * Add a new entry here to support additional keystore formats.
 */
const KEYSTORE_PROVIDERS: Record<
  string,
  {
    label: string
    resolvePrivateKey: (name: string, interactive?: boolean) => Promise<string>
  }
> = {
  foundry: {
    label: 'Foundry',
    resolvePrivateKey: async (name: string, interactive?: boolean) => {
      const dir = process.env['FOUNDRY_DIR'] ?? join(homedir(), '.foundry')
      const keystorePath = join(dir, 'keystores', name)
      if (!existsSync(keystorePath)) {
        throw new CCIPArgumentInvalidError(
          'wallet',
          `Foundry keystore '${name}' not found at ${keystorePath}`,
        )
      }
      let pw = process.env['FOUNDRY_KEYSTORE_PASSWORD'] ?? process.env['USER_KEY_PASSWORD']
      // A passwordless keystore is unlocked with the empty string (""), which is a valid password,
      // not a missing one. Only `undefined` (env var unset) is genuinely missing, so gate on that;
      // `!pw` wrongly rejected "" and made passwordless keystores unusable with --no-interactive.
      if (pw === undefined && interactive === false) {
        throw new CCIPInteractiveRequiredError(
          'Keystore password required but --no-interactive is set',
          { recovery: 'Set FOUNDRY_KEYSTORE_PASSWORD or USER_KEY_PASSWORD environment variable' },
        )
      }
      pw ??= await password({ message: `Enter password for Foundry keystore '${name}'` })
      return (await Wallet.fromEncryptedJson(await readFile(keystorePath, 'utf8'), pw)).privateKey
    },
  },
  hardhat: {
    label: 'Hardhat',
    resolvePrivateKey: async (name: string, interactive?: boolean) => {
      const hardhatBin = join(process.cwd(), 'node_modules', '.bin', 'hardhat')
      if (!existsSync(hardhatBin)) {
        throw new CCIPArgumentInvalidError(
          'wallet',
          `Hardhat not found at ${hardhatBin}. Run ccip-cli from inside a Hardhat project with Hardhat installed as a dependency.`,
        )
      }
      let pw = process.env['HARDHAT_KEYSTORE_PASSWORD'] ?? process.env['USER_KEY_PASSWORD']
      // "" is a valid (empty) password; only an unset env var (undefined) is genuinely missing.
      if (pw === undefined && interactive === false) {
        throw new CCIPInteractiveRequiredError(
          'Keystore password required but --no-interactive is set',
          { recovery: 'Set HARDHAT_KEYSTORE_PASSWORD or USER_KEY_PASSWORD environment variable' },
        )
      }
      pw ??= await password({ message: `Enter password for Hardhat keystore '${name}'` })
      const result = spawnSync(hardhatBin, ['keystore', 'get', name], {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'inherit'],
        input: pw + '\n',
      })
      if (result.status !== 0) {
        throw new CCIPArgumentInvalidError(
          'wallet',
          `Failed to get Hardhat keystore '${name}'. Ensure ccip-cli is run from inside a Hardhat project directory with Hardhat installed as a dependency.`,
        )
      }
      // Hardhat writes its prompt ("[hardhat-keystore] Enter the password: ") to stdout,
      // so we extract the private key by matching the first 0x-prefixed 32-byte hex string.
      const key = result.stdout.match(/0x[0-9a-fA-F]{64}/)?.[0]
      if (!key) {
        throw new CCIPArgumentInvalidError(
          'wallet',
          `No output from 'hardhat keystore get ${name}'. Ensure Hardhat is installed in the project.`,
        )
      }
      return key
    },
  },
}

/**
 * Overwrite EVMChain.getWallet to support reading private key from file, env var or Ledger
 * @param provider - provider instance to be connected to signers
 * @param wallet - wallet options (as passed to yargs argv)
 * @returns Promise to Signer instance
 */
export async function loadEvmWallet(
  provider: JsonRpcApiProvider,
  { wallet: walletOpt, interactive }: { wallet?: unknown; interactive?: boolean },
  logger: Logger = console,
): Promise<Signer> {
  if (
    typeof walletOpt === 'number' ||
    (typeof walletOpt === 'string' && walletOpt.match(/^(\d+|0x[a-fA-F0-9]{40})$/))
  ) {
    // if given a number, numeric string or address, use ethers `provider.getSigner` (e.g. geth or MM)
    return provider.getSigner(
      typeof walletOpt === 'string' && walletOpt.match(/^0x[a-fA-F0-9]{40}$/)
        ? walletOpt
        : Number(walletOpt),
    )
  }
  if (typeof walletOpt !== 'string') throw new CCIPArgumentInvalidError('wallet', String(walletOpt))
  if (walletOpt.startsWith('ledger')) {
    if (interactive === false) {
      throw new CCIPInteractiveRequiredError('Ledger wallet requires USB interaction', {
        recovery:
          'Use a private key or keystore wallet with password env var for non-interactive mode',
      })
    }
    let derivationPath = walletOpt.split(':')[1]
    if (derivationPath && !isNaN(Number(derivationPath)))
      derivationPath = `m/44'/60'/${derivationPath}'/0/0`
    const ledger = new LedgerSigner(
      await openLedgerApp('Ethereum', logger),
      provider,
      derivationPath,
    )
    logger.info('Ledger connected:', await ledger.getAddress(), ', derivationPath:', ledger.path)
    return ledger
  }
  for (const [prefix, keystoreProvider] of Object.entries(KEYSTORE_PROVIDERS)) {
    if (walletOpt.startsWith(`${prefix}:`)) {
      const accountName = walletOpt.slice(prefix.length + 1)
      const privateKey = await keystoreProvider.resolvePrivateKey(accountName, interactive)
      return new BaseWallet(new SigningKey(privateKey), provider)
    }
  }
  if (existsSync(walletOpt)) {
    let pw = process.env['USER_KEY_PASSWORD']
    // "" is a valid (empty) password; only an unset env var (undefined) is genuinely missing.
    if (pw === undefined && interactive === false) {
      throw new CCIPInteractiveRequiredError(
        'JSON wallet password required but --no-interactive is set',
        { recovery: 'Set USER_KEY_PASSWORD environment variable' },
      )
    }
    if (pw === undefined) pw = await password({ message: 'Enter password for json wallet' })
    return (await Wallet.fromEncryptedJson(await readFile(walletOpt, 'utf8'), pw)).connect(provider)
  }
  return new BaseWallet(
    new SigningKey((walletOpt.startsWith('0x') ? '' : '0x') + walletOpt),
    provider,
  )
}
