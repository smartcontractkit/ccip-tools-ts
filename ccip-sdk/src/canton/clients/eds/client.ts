import createClient from 'openapi-fetch'

import { CCIPErrorCode } from '../../../errors/index.ts'
import type { Logger } from '../../../types.ts'
import { type CantonAddress, type PartyId, RawInstanceAddress } from '../../addressCodec.ts'
import { failoverFetch } from '../failover-fetch.ts'
import { resolvePartyUrls } from '../url-template.ts'
import type { paths as ccipPaths } from './generated/eds-ccip.generated.d.ts'
import type { paths as ccvPaths } from './generated/eds-ccv.generated.d.ts'
import type { components as commonComponents } from './generated/eds-common.generated.d.ts'
import type { paths as executorPaths } from './generated/eds-executor.generated.d.ts'
import type { paths as globalPaths } from './generated/eds-global.generated.d.ts'
import type { paths as tokenPoolPaths } from './generated/eds-tokenpool.generated.d.ts'

export type Message = commonComponents['schemas']['Message']
export type TokenTransfer = commonComponents['schemas']['TokenTransfer']
export type InstrumentId = commonComponents['schemas']['InstrumentId']

interface EdsClientProviderConfig {
  edsUrlsByOwner: Record<string, string | readonly string[]>
  /** Logger for failover warnings. */
  logger?: Logger
  /** `fetch` implementation; defaults to `globalThis.fetch`. */
  fetch?: (request: Request) => Promise<Response>
}

export class EdsClientProvider {
  // maps PartyId => EDS base URL, or a list of base URLs in failover order
  // wildcards:
  // - '{party}' acts as a URL template for any known party ({party} is replaced
  //   with the resolved party ID, e.g. for DA Registry URLs embedding the party)
  // - '*' acts as a plain fallback, also used when the party cannot be
  //   determined (opaque hashed InstanceAddress)
  private readonly edsUrlsByOwner: Record<string, string | readonly string[]>
  private readonly logger?: Logger
  private readonly fetch?: (request: Request) => Promise<Response>

  constructor(config: EdsClientProviderConfig) {
    this.edsUrlsByOwner = config.edsUrlsByOwner
    this.logger = config.logger
    this.fetch = config.fetch
  }

  /** Primary EDS base URL for the given party or address. */
  urlFor(partyOrAddress: PartyId | CantonAddress) {
    return this.urlsFor(partyOrAddress)[0]
  }

  /** All EDS base URLs for the given party or address, in failover order. */
  urlsFor(partyOrAddress: PartyId | CantonAddress) {
    // Determine the owner party for the given input.
    // If it's a PartyId, use it directly.
    // If it's a CantonAddress, extract the owner.
    // If it's an InstanceAddress (which is opaque), the owner is unknown.
    const owner =
      typeof partyOrAddress === 'string'
        ? partyOrAddress
        : partyOrAddress instanceof RawInstanceAddress
          ? partyOrAddress.owner
          : undefined

    return resolvePartyUrls(this.edsUrlsByOwner, owner, {
      code: CCIPErrorCode.API_CLIENT_NOT_AVAILABLE,
      subject: 'EDS',
    })
  }

  // With more than one URL, requests fail over to the next one (see failoverFetch).
  private clientOptions(partyOrAddress: PartyId | CantonAddress) {
    const urls = this.urlsFor(partyOrAddress)
    if (urls.length === 1) return { baseUrl: urls[0], fetch: this.fetch }
    return {
      baseUrl: urls[0],
      fetch: failoverFetch(urls, { subject: 'EDS', logger: this.logger, fetch: this.fetch }),
    }
  }

  ccipClientFor(partyOrAddress: PartyId | CantonAddress) {
    return createClient<ccipPaths>(this.clientOptions(partyOrAddress))
  }

  ccvClientFor(partyOrAddress: PartyId | CantonAddress) {
    return createClient<ccvPaths>(this.clientOptions(partyOrAddress))
  }

  executorClientFor(partyOrAddress: PartyId | CantonAddress) {
    return createClient<executorPaths>(this.clientOptions(partyOrAddress))
  }

  globalClientFor(partyOrAddress: PartyId | CantonAddress) {
    return createClient<globalPaths>(this.clientOptions(partyOrAddress))
  }

  tokenPoolClientFor(partyOrAddress: PartyId | CantonAddress) {
    return createClient<tokenPoolPaths>(this.clientOptions(partyOrAddress))
  }
}
