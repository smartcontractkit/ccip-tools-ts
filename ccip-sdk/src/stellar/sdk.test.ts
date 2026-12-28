import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'

import { STELLAR_STAGING } from './staging.test.data.ts'

// ESM smoke: the Soroban dependency imports and its core surface works under Node 24.
describe('stellar-sdk smoke', () => {
  it('imports and round-trips strkeys', async () => {
    const { Keypair, StrKey, Contract, rpc, xdr } = await import('@stellar/stellar-sdk')
    const kp = Keypair.random()
    assert.ok(StrKey.isValidEd25519PublicKey(kp.publicKey()))
    assert.equal(StrKey.encodeEd25519PublicKey(kp.rawPublicKey()), kp.publicKey())
    assert.equal(typeof Contract, 'function')
    assert.equal(typeof rpc.Server, 'function')
    assert.equal(typeof xdr.ScVal, 'function')
  })

  it('derives the testnet chain id as sha256(passphrase)', async () => {
    const { Networks } = await import('@stellar/stellar-sdk')
    assert.equal(Networks.TESTNET, STELLAR_STAGING.networkPassphrase)
    const chainId = createHash('sha256').update(Networks.TESTNET).digest('hex')
    assert.equal(chainId, STELLAR_STAGING.chainId)
  })

  // Not a credential: the devenv FEE issuer is deliberately public — this sha256 recipe is the
  // shared deployment one (chainlink-stellar sac_devenv_token.go) so tests can self-fund.
  it('pins the FEE fee token SAC to its deterministic public issuer', async () => {
    const { Asset, Keypair } = await import('@stellar/stellar-sdk')
    const issuerSeed = createHash('sha256')
      .update('fee-token-issuer-' + STELLAR_STAGING.networkPassphrase)
      .digest()
    const issuer = Keypair.fromRawEd25519Seed(issuerSeed)
    assert.equal(issuer.publicKey(), STELLAR_STAGING.feeTokenIssuer)
    assert.equal(
      new Asset('FEE', issuer.publicKey()).contractId(STELLAR_STAGING.networkPassphrase),
      STELLAR_STAGING.feeToken,
    )
  })
})
