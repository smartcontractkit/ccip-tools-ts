/**
 * Token balance query command.
 * Queries native or token balance for an address.
 */

import {
  type ChainStatic,
  CCIPArgumentInvalidError,
  jsonStringify,
  networkInfo,
  toUIAmount,
} from '@chainlink/ccip-sdk/src/index.ts'
import { formatUnits } from 'ethers'
import type { Argv } from 'yargs'

import type { GlobalOpts } from '../index.ts'
import { fetchChainsFromRpcs, loadChainWallet } from '../providers/index.ts'
import { type Ctx, Format } from './types.ts'
import {
  formatDisplayAddress,
  formatTokenAmount,
  formatUIMultiplier,
  getCtx,
  logParsedError,
  prettyTable,
} from './utils.ts'

export const command = 'token'
export const describe = 'Query token balance for an address'

/**
 * Yargs builder for the token command.
 * @param yargs - Yargs instance.
 * @returns Configured yargs instance with command options.
 */
export const builder = (yargs: Argv) =>
  yargs
    .option('network', {
      alias: 'n',
      type: 'string',
      demandOption: true,
      describe: 'Network: chainId or name (e.g., ethereum-mainnet, solana-devnet)',
    })
    .option('holder', {
      alias: 'H',
      type: 'string',
      describe: 'Address to query balance for (default: address of the wallet)',
    })
    .option('wallet', {
      alias: 'w',
      type: 'string',
      describe:
        'Wallet to read the address from, without --holder: ledger[:index], foundry:<name>, hardhat:<name>, key file, or private key (default: wallet from env vars)',
    })
    .option('token', {
      alias: 't',
      type: 'string',
      demandOption: false,
      describe: 'Token address (omit for native token balance)',
    })
    .example([
      ['ccip-cli token -n ethereum-mainnet -H 0x1234...abcd', 'Query native ETH balance'],
      [
        'ccip-cli token -n ethereum-mainnet -H 0x1234... -t 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
        'Query USDC token balance',
      ],
      [
        'ccip-cli token -n solana-devnet -H EPUjBP3Xf76K1VKsDSc6GupBWE8uykNksCLJgXZn87CB',
        'Query native SOL balance',
      ],
      ['ccip-cli token -n ethereum-mainnet --wallet ledger', 'Query native ETH balance of Ledger'],
    ])

/**
 * Handler for the token command.
 * @param argv - Command line arguments.
 */
export async function handler(argv: Awaited<ReturnType<typeof builder>['argv']> & GlobalOpts) {
  const [ctx, destroy] = getCtx(argv)
  return queryTokenBalance(ctx, argv)
    .catch((err) => {
      process.exitCode = 1
      if (!logParsedError.call(ctx, err)) ctx.logger.error(err)
    })
    .finally(destroy)
}

async function queryTokenBalance(ctx: Ctx, argv: Parameters<typeof handler>[0]) {
  const { output } = ctx
  const network = networkInfo(argv.network)
  const networkName = network.name
  const getChain = fetchChainsFromRpcs(ctx, argv)
  const chain = await getChain(networkName)

  const [holder] = argv.holder
    ? [(chain.constructor as ChainStatic).getAddress(argv.holder)]
    : await loadChainWallet(chain, argv, ctx.logger).catch((err: unknown) => {
        // loadChainWallet also sets argv.wallet from the env vars: still unset, there is no wallet
        if (argv.wallet) throw err
        throw new CCIPArgumentInvalidError(
          'holder',
          'give --holder or --wallet, or set a wallet in env vars',
          { cause: err as Error },
        )
      })

  const balance = await chain.getBalance({ holder, token: argv.token })

  // Get token info for formatting (only for tokens, not native)
  let tokenInfo
  if (argv.token) {
    argv.token = (chain.constructor as ChainStatic).getAddress(argv.token)
    tokenInfo = await chain.getTokenInfo(argv.token)
  }

  const tokenLabel = tokenInfo?.symbol ?? 'native'
  const formatted = formatUnits(
    balance,
    tokenInfo ? tokenInfo.decimals : (chain.constructor as ChainStatic).decimals,
  )
  // ERC-8056 tokens: the balance in UI units (e.g. shares) at the current multiplier
  const uiBalance =
    tokenInfo?.uiMultiplier && toUIAmount(balance, tokenInfo.uiMultiplier.uiMultiplier)
  const ui = uiBalance != null && {
    uiBalance,
    uiFormatted: formatUnits(uiBalance, tokenInfo!.decimals),
  }

  switch (argv.format) {
    case Format.json:
      output.write(
        jsonStringify(
          {
            network: networkName,
            holder,
            token: tokenLabel,
            balance: balance.toString(),
            formatted,
            ...(ui && { uiBalance: ui.uiBalance.toString(), uiFormatted: ui.uiFormatted }),
            ...tokenInfo,
          },
          2,
        ),
      )
      return
    case Format.log:
      output.write(
        `Balance of`,
        tokenInfo ? argv.token : tokenLabel,
        ':',
        balance,
        `=`,
        tokenInfo ? formatTokenAmount(balance, tokenInfo) : formatted,
      )
      return
    case Format.pretty:
    default:
      prettyTable.call(ctx, {
        network: networkName,
        holder: formatDisplayAddress(holder, network.family),
        token: argv.token ? formatDisplayAddress(argv.token, network.family) : tokenLabel,
        balance,
        formatted,
        ...ui,
        ...tokenInfo,
        ...(tokenInfo?.uiMultiplier && {
          uiMultiplier: formatUIMultiplier(tokenInfo.uiMultiplier),
        }),
      })
      return
  }
}
