import { MAINNET_INDEXER_URLS, TESTNET_INDEXER_URLS } from '../commits.ts'
import type { CantonTokenInfo } from './types.ts'

/**
 * Mapping from lower-cased CAIP-2 chain ID variants to the chain's default values
 */
/** Built-in default values for a Canton chain, keyed by lower-cased CAIP-2 chain ID. */
export type CantonChainDefaults = {
  chainId: string
  ccipPartyId: string
  /**
   * Party => URL, or URLs in failover order; `'{party}'` key = URL template for any known
   * party, `'*'` = plain fallback.
   */
  edsUrls: ReadonlyMap<string, string | readonly string[]>
  /** Party => URL; `'{party}'` key = URL template for any known admin, `'*'` = plain fallback. */
  tokenStandardUrls: ReadonlyMap<string, string>
  indexerUrls: ReadonlyArray<string>
  nativeToken: CantonTokenInfo
}

/**
 * Mapping from lower-cased CAIP-2 chain ID variants to the chain's default values
 */
export const CAIP2_TO_CHAIN_DEFAULTS: ReadonlyMap<string, CantonChainDefaults> = new Map([
  [
    'canton:localnet',
    {
      chainId: 'canton:LocalNet',
      ccipPartyId: '',
      edsUrls: new Map(),
      tokenStandardUrls: new Map(),
      indexerUrls: [],
      nativeToken: {
        instrumentId: '',
        symbol: '',
        decimals: 0,
      },
    },
  ],
  [
    'canton:devnet',
    {
      chainId: 'canton:DevNet',
      ccipPartyId: '',
      edsUrls: new Map(),
      tokenStandardUrls: new Map(),
      indexerUrls: [],
      nativeToken: {
        instrumentId:
          'Amulet@DSO::1220be58c29e65de40bf273be1dc2b266d43a9a002ea5b18955aeef7aac881bb471a',
        symbol: 'CC',
        decimals: 10,
      },
    },
  ],
  [
    'canton:testnet',
    {
      chainId: 'canton:TestNet',
      ccipPartyId:
        'ccipOwner::1220e382f4e57b0815e6be737006e381e6b7de448e06bd033ece6df498017879f551',
      edsUrls: new Map([
        [
          'ccipOwner::1220e382f4e57b0815e6be737006e381e6b7de448e06bd033ece6df498017879f551',
          ['https://eds.testnet.ccip.chain.link'],
        ],
        [
          'ccvOwner::1220e382f4e57b0815e6be737006e381e6b7de448e06bd033ece6df498017879f551',
          ['https://eds.testnet.ccip.chain.link'],
        ],
        [
          '*',
          [
            'https://eds-external-1.testnet.ccip.chain.link',
            'https://eds-external-2.testnet.ccip.chain.link',
          ],
        ],
      ]),
      tokenStandardUrls: new Map([
        [
          'ccipOwner::1220e382f4e57b0815e6be737006e381e6b7de448e06bd033ece6df498017879f551',
          'https://eds.testnet.ccip.chain.link',
        ],
        [
          '{party}',
          'https://api.utilities.digitalasset-staging.com/api/token-standard/v0/registrars/{party}',
        ],
        ['*', 'https://eds.testnet.ccip.chain.link'],
      ]),
      indexerUrls: TESTNET_INDEXER_URLS,
      nativeToken: {
        instrumentId:
          'Amulet@DSO::1220f22a8b8f2d813c25b9a684dc4dd52b532a0174d8e73a13cdf2baabfff7518337',
        symbol: 'CC',
        decimals: 10,
      },
    },
  ],
  [
    'canton:mainnet',
    {
      chainId: 'canton:MainNet',
      ccipPartyId:
        'ccipOwner::122012714685760dc1927c4cfe119ce2126c48756154e95c06f5c181da05a5519093',
      edsUrls: new Map([
        [
          'ccipOwner::122012714685760dc1927c4cfe119ce2126c48756154e95c06f5c181da05a5519093',
          'https://eds.ccip.chain.link',
        ],
        [
          'ccvOwner::122096accf0a84fc7d80d5fce5ea3135317a03eb22e62e0d8cdd7548865f984f11ff',
          'https://eds.ccip.chain.link',
        ],
        ['*', 'https://eds.ccip.chain.link'],
      ]),
      tokenStandardUrls: new Map([
        [
          'ccipOwner::122012714685760dc1927c4cfe119ce2126c48756154e95c06f5c181da05a5519093',
          'https://eds.ccip.chain.link',
        ],
        [
          // fall back to DA Registry API if party is known
          '{party}',
          'https://api.utilities.digitalasset.com/api/token-standard/v0/registrars/{party}',
        ],
        ['*', 'https://eds.ccip.chain.link'],
      ]),
      indexerUrls: MAINNET_INDEXER_URLS,
      nativeToken: {
        instrumentId:
          'Amulet@DSO::1220b1431ef217342db44d516bb9befde802be7d8899637d290895fa58880f19accc',
        symbol: 'CC',
        decimals: 10,
      },
    },
  ],
])
