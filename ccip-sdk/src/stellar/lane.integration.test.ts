import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { useResource } from '../../../scripts/useResource.ts'
import { EVMChain as _EVMChain } from '../evm/index.ts'
import { STELLAR_STAGING } from './staging.test.data.ts'
import { StellarChain } from './index.ts'

// Live lane reads against shared staging; runs in test:live, skipped by SKIP_INTEGRATION_TESTS.
const skip = !!process.env.SKIP_INTEGRATION_TESTS
await useResource(['stellar-testnet'])

describe('StellarChain lane reads (shared staging)', { skip }, () => {
  it('fromUrl resolves the stellar-testnet network', async () => {
    const chain = await StellarChain.fromUrl(STELLAR_STAGING.rpcUrl)
    assert.equal(chain.network.name, 'stellar-testnet')
    assert.equal(chain.network.chainId, STELLAR_STAGING.chainId)
    assert.equal(chain.network.chainSelector, STELLAR_STAGING.chainSelector)
  })

  it('reads component versions and ramp addresses', async () => {
    const chain = await StellarChain.fromUrl(STELLAR_STAGING.rpcUrl)
    assert.match((await chain.typeAndVersion(STELLAR_STAGING.router))[2], /^Router/)
    assert.equal(
      await chain.getOnRampForRouter(STELLAR_STAGING.router, STELLAR_STAGING.sepolia.chainSelector),
      STELLAR_STAGING.onramp,
    )
    assert.deepEqual(
      await chain.getOffRampsForRouter(
        STELLAR_STAGING.router,
        STELLAR_STAGING.sepolia.chainSelector,
      ),
      [STELLAR_STAGING.offramp],
    )
  })

  it('reads the onramp lane config', async () => {
    const chain = await StellarChain.fromUrl(STELLAR_STAGING.rpcUrl)
    const cfg = await chain.getOnRampConfig(
      STELLAR_STAGING.onramp,
      STELLAR_STAGING.sepolia.chainSelector,
    )
    assert.equal(cfg.router, STELLAR_STAGING.router)
    assert.equal(cfg.feeQuoter, STELLAR_STAGING.feeQuoter)
    assert.equal(cfg.addressBytesLength, 20)
    assert.equal(cfg.defaultExecutor, STELLAR_STAGING.defaultExecutor)
    assert.deepEqual(cfg.defaultCCVs, [STELLAR_STAGING.ccvResolver])
    assert.equal(cfg.offRamp, STELLAR_STAGING.sepolia.offramp)
    assert.match(cfg.typeAndVersion, /2\.0\.0$/)
    assert.equal(cfg.feeQuoterConfig.isEnabled, true)
    assert.equal(cfg.feeQuoterConfig.linkToken, STELLAR_STAGING.feeToken)
    assert.match(cfg.feeQuoterConfig.typeAndVersion, /2\.0\.0$/)
    assert.ok(cfg.feeQuoterConfig.maxFeeJuelsPerMsg > 0n)
    assert.ok(cfg.feeQuoterConfig.maxDataBytes > 0)
  })

  it('reads the offramp lane config', async () => {
    const chain = await StellarChain.fromUrl(STELLAR_STAGING.rpcUrl)
    const cfg = await chain.getOffRampConfig(
      STELLAR_STAGING.offramp,
      STELLAR_STAGING.sepolia.chainSelector,
    )
    assert.equal(cfg.isEnabled, true)
    assert.equal(cfg.router, STELLAR_STAGING.router)
    assert.deepEqual(cfg.onRamps, [STELLAR_STAGING.sepolia.onramp])
    assert.deepEqual(cfg.defaultCCVs, [STELLAR_STAGING.ccvResolver])
    assert.match(cfg.typeAndVersion, /2\.0\.0$/)
    assert.equal(cfg.localChainSelector, STELLAR_STAGING.chainSelector)
    assert.ok(cfg.rmnProxy.startsWith('C') && cfg.rmn.startsWith('C'))
    assert.ok(cfg.tokenAdminRegistry.startsWith('C'))
  })
})
