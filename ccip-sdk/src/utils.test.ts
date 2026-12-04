import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { describe, it, mock } from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

import { NATIVE_MINT } from '@solana/spl-token'
import { AbiCoder, dataLength, hexlify, toUtf8Bytes } from 'ethers'

import { DEFAULT_API_RETRY_CONFIG } from './chain.ts'
import { CCIPHttpError, CCIPTimeoutError } from './errors/index.ts'
import { networkInfo } from './networks.ts'
import { CCIPVersion } from './types.ts'
import {
  blockRangeGenerator,
  convertKeysToCamelCase,
  decodeAddress,
  decodeOnRampAddress,
  fromUIAmount,
  getAddressBytes,
  getBlockNumberAtOrAfter,
  getDataBytes,
  getSourceDecimalsFromExtraData,
  getSourceTokenFromExtraData,
  isBase64,
  isPrintableAscii,
  jsonParse,
  jsonStringify,
  leToBigInt,
  linkAbortSignals,
  memoizeBlockInfo,
  parseTypeAndVersion,
  passesTypeAndVersion,
  scaleDecimals,
  sleep,
  snakeToCamel,
  toLeArray,
  toUIAmount,
  withRetry,
} from './utils.ts'
import { type Logger, ChainFamily, encodeAddressToAny, isCantonPartyId } from './index.ts'

describe('getBlockNumberAtOrAfter', () => {
  /** Regular chain: ts(n) = base + n*blockTime. */
  const regular = (base: number, blockTime: number) =>
    mock.fn(async (num: number) => base + num * blockTime)

  it('returns the EXACT first block at or after the timestamp', async () => {
    const base = 1_700_000_000
    const getBlockTimestamp = regular(base, 12)

    // Target lands exactly on block 9500 -> that block itself is the answer.
    assert.equal(await getBlockNumberAtOrAfter(getBlockTimestamp, 10_000, base + 9_500 * 12), 9_500)
    // One second later the boundary moves to the next block.
    assert.equal(
      await getBlockNumberAtOrAfter(getBlockTimestamp, 10_000, base + 9_500 * 12 + 1),
      9_501,
    )
  })

  it('is exact even with irregular block times, and still converges quickly', async () => {
    const avgBlockTime = 12
    const rand = Math.random() * (avgBlockTime - 1) + 1 // [1, 12[
    const now = Math.trunc(Date.now() / 1e3)
    const ts = (num: number) =>
      now - (15000 - num) * avgBlockTime - Math.trunc(rand ** (num % avgBlockTime) % avgBlockTime)
    const getBlockTimestamp = mock.fn(async (num: number) => ts(num))

    const targetTs = ts(800)
    const blockNumber = await getBlockNumberAtOrAfter(getBlockTimestamp, 15000, targetTs)

    // Asserted against the oracle rather than a tolerance window: the result must
    // reach the target and its predecessor must not.
    assert.ok(ts(blockNumber) >= targetTs, 'result must be at or after the target')
    assert.ok(ts(blockNumber - 1) < targetTs, 'the block before it must be strictly before')
    assert.ok(
      getBlockTimestamp.mock.calls.length < 40,
      `expected interpolation to converge, got ${getBlockTimestamp.mock.calls.length} calls`,
    )
  })

  it('returns the LOWEST block when several share the boundary timestamp', async () => {
    // Blocks 500..510 all carry the same timestamp; nothing at the boundary may be
    // skipped, so the first of them is the answer.
    const base = 1_700_000_000
    const getBlockTimestamp = mock.fn(async (num: number) =>
      num < 500 ? base + num : num <= 510 ? base + 500 : base + 500 + (num - 510),
    )

    assert.equal(await getBlockNumberAtOrAfter(getBlockTimestamp, 10_000, base + 500), 500)
  })

  it('returns block 1 when the target predates the chain', async () => {
    const base = 1_700_000_000
    const getBlockTimestamp = regular(base, 12)
    // Previously threw CCIPBlockBeforeTimestampNotFoundError: unanswerable for "a
    // block BEFORE t", but perfectly answerable for "the first block at/after t".
    assert.equal(await getBlockNumberAtOrAfter(getBlockTimestamp, 10_000, base - 10_000), 1)
  })

  it('returns the tip when the target is at or beyond it', async () => {
    const base = 1_700_000_000
    const getBlockTimestamp = regular(base, 12)
    assert.equal(
      await getBlockNumberAtOrAfter(getBlockTimestamp, 10_000, base + 10_000 * 12),
      10_000,
    )
    assert.equal(
      await getBlockNumberAtOrAfter(getBlockTimestamp, 10_000, base + 99_999_999),
      10_000,
    )
  })

  it('uses the recent block timestamp, not wall-clock time', async () => {
    // base is far in the past; a wall-clock-anchored search would run off the end.
    const base = 1_600_000_000
    const getBlockTimestamp = regular(base, 12)
    assert.equal(await getBlockNumberAtOrAfter(getBlockTimestamp, 10_000, base + 9_500 * 12), 9_500)
  })
})

describe('isPrintableAscii', () => {
  it('accepts only bytes from space through tilde', () => {
    assert.equal(isPrintableAscii(new Uint8Array([32, 65, 126])), true)
    for (const byte of [0, 31, 127, 255]) {
      assert.equal(isPrintableAscii(new Uint8Array([32, byte, 126])), false, `byte ${byte}`)
    }
  })
})

describe('decodeAddress', () => {
  describe('EVM addresses', () => {
    it('should decode standard EVM addresses', () => {
      const address = '0x1234567890123456789012345678901234567890'
      const decoded = decodeAddress(address)
      assert.equal(decoded, '0x1234567890123456789012345678901234567890')
    })

    it('should decode EVM addresses with explicit family', () => {
      const address = '0x1234567890123456789012345678901234567890'
      const decoded = decodeAddress(address, ChainFamily.EVM)
      assert.equal(decoded, '0x1234567890123456789012345678901234567890')
    })

    it('should handle lowercase EVM addresses', () => {
      const address = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd'
      const decoded = decodeAddress(address)
      assert.equal(decoded, '0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD')
    })

    it('should handle 32-byte padded EVM addresses', () => {
      const paddedAddress = '0x0000000000000000000000001234567890123456789012345678901234567890'
      const decoded = decodeAddress(paddedAddress)
      assert.equal(decoded, '0x1234567890123456789012345678901234567890')
    })

    it('should handle Uint8Array input for EVM addresses', () => {
      const addressBytes = new Uint8Array([
        0x12, 0x34, 0x56, 0x78, 0x90, 0x12, 0x34, 0x56, 0x78, 0x90, 0x12, 0x34, 0x56, 0x78, 0x90,
        0x12, 0x34, 0x56, 0x78, 0x90,
      ])
      const decoded = decodeAddress(addressBytes)
      assert.equal(decoded, '0x1234567890123456789012345678901234567890')
    })

    it('should zero-pad short hex input for EVM addresses', () => {
      // canonical short form (leading zeroes stripped) is now accepted:
      // getAddressBytes restores the full byte shape before the EVM decode
      const shortAddress = '0x12345678901234567890' // 10 bytes
      const decoded = decodeAddress(shortAddress)
      assert.equal(decoded, '0x0000000000000000000012345678901234567890')
    })

    it('should throw error for too long EVM address without proper padding', () => {
      const tooLongAddress =
        '0x123456789012345678901234567890123456789012345678901234567890123456789012'
      assert.throws(() => decodeAddress(tooLongAddress))
    })
  })

  describe('Solana addresses', () => {
    it('should decode Solana addresses to Base58', () => {
      // 32-byte Solana public key
      const solanaBytes = '0x0000000000000000000000000000000000000000000000000000000000000001'
      const decoded = decodeAddress(solanaBytes, ChainFamily.Solana)
      assert.equal(decoded, '11111111111111111111111111111112')
    })

    it('should handle 32-byte hex Solana addresses', () => {
      const solanaBytes = '0x0000000000000000000000000000000000000000000000000000000000000000'
      const decoded = decodeAddress(solanaBytes, ChainFamily.Solana)
      assert.equal(decoded, '11111111111111111111111111111111')
    })

    it('should handle Base58 string input for Solana', () => {
      const base58Address = 'So11111111111111111111111111111111111111112'
      const decoded = decodeAddress(base58Address, ChainFamily.Solana)
      assert.equal(decoded, 'So11111111111111111111111111111111111111112')
    })

    it('should handle hex string for Solana addresses', () => {
      const hexAddress = '0x0000000000000000000000000000000000000000000000000000000000000001'
      const decoded = decodeAddress(hexAddress, ChainFamily.Solana)
      assert.equal(decoded, '11111111111111111111111111111112')
    })
  })

  describe('Aptos addresses', () => {
    it('should decode Aptos addresses as hex', () => {
      const aptosAddress = '0x0000000000000000000000000000000000000000000000000000000000000001'
      const decoded = decodeAddress(aptosAddress, ChainFamily.Aptos)
      // canonical short form: leading zero nibbles stripped
      assert.equal(decoded, '0x1')
    })

    it('should handle shorter Aptos addresses', () => {
      const aptosAddress = '0x0000000000000000000000000000000000000000000000000000000000000123'
      let decoded = decodeAddress(aptosAddress, ChainFamily.Aptos)
      assert.equal(decoded, '0x123')

      const aptosToken = '0xf22bede237a07e121b56d91a491eb7bcdfd1f5907926a9e58338f964a01b17fa'
      decoded = decodeAddress(aptosToken, ChainFamily.Aptos)
      assert.equal(decoded, '0xf22bede237a07e121b56d91a491eb7bcdfd1f5907926a9e58338f964a01b17fa')
    })

    it('should handle Uint8Array for Aptos addresses', () => {
      const aptosBytes = new Uint8Array(32).fill(1)
      const decoded = decodeAddress(aptosBytes, ChainFamily.Aptos)
      // canonical short form strips a leading zero nibble, leaving odd-length hex
      assert.equal(decoded, '0x101010101010101010101010101010101010101010101010101010101010101')
    })
  })

  describe('Sui addresses', () => {
    it('should decode UTF-8-encoded coin types from EVM remote token configs', () => {
      const coinType =
        '0xde9a44c43b1e5cf3bee4ae5d6c1aa53f2981513ab3354ebace4fba470f44f92a::ccip_burn_mint_token::CCIP_BURN_MINT_TOKEN'
      const encoded = hexlify(toUtf8Bytes(coinType))
      assert.equal(decodeAddress(encoded, ChainFamily.Sui), coinType)
    })
  })

  describe('default behavior', () => {
    it('should default to EVM family when not specified', () => {
      const address = '0x1234567890123456789012345678901234567890'
      const decoded = decodeAddress(address)
      assert.equal(decoded, '0x1234567890123456789012345678901234567890')
    })
  })

  describe('error handling', () => {
    it('should throw error for unsupported chain family', () => {
      const address = '0x1234567890123456789012345678901234567890'
      assert.throws(
        () => decodeAddress(address, 'InvalidFamily' as ChainFamily),
        /Unsupported chain family/,
      )
    })

    it('should decode empty bytes as the EVM zero address', () => {
      // getAddressBytes restores the 32-byte shape of empty/short hex first
      const emptyBytes = '0x'
      assert.equal(decodeAddress(emptyBytes), '0x0000000000000000000000000000000000000000')
    })

    it('should handle null/undefined input gracefully', () => {
      assert.throws(() => decodeAddress(null as unknown as string))
      assert.throws(() => decodeAddress(undefined as unknown as string))
    })
  })

  describe('edge cases', () => {
    it('should handle zero address for EVM', () => {
      const zeroAddress = '0x0000000000000000000000000000000000000000'
      const decoded = decodeAddress(zeroAddress)
      assert.equal(decoded, '0x0000000000000000000000000000000000000000')
    })

    it('should handle maximum EVM address', () => {
      const maxAddress = '0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF'
      const decoded = decodeAddress(maxAddress)
      assert.equal(decoded, '0xFFfFfFffFFfffFFfFFfFFFFFffFFFffffFfFFFfF')
    })

    it('should handle 32-byte zero-padded addresses correctly', () => {
      const paddedZeroAddress = '0x000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF'
      const decoded = decodeAddress(paddedZeroAddress)
      assert.equal(decoded, '0xFFfFfFffFFfffFFfFFfFFFFFffFFFffffFfFFFfF')
    })

    it('should handle uppercase hex input', () => {
      const mixedCaseAddress = '0XABCDEF1234567890ABCDEF1234567890ABCDEF12'
      const decoded = decodeAddress(mixedCaseAddress)
      assert.equal(decoded, '0xabCDEF1234567890ABcDEF1234567890aBCDeF12')
    })

    it('should handle different byte lengths for non-EVM chains', () => {
      // Solana accepts 32-byte addresses
      const shortBytes = '0x0000000000000000000000000000000000000000000000000000000000000001'
      const decodedShort = decodeAddress(shortBytes, ChainFamily.Solana)
      assert.equal(decodedShort, '11111111111111111111111111111112')

      // Aptos accepts variable length and reports its canonical short form
      const longBytes = '0x0000000000000000000000000000000000000000000000000000000000000001'
      const decodedLong = decodeAddress(longBytes, ChainFamily.Aptos)
      assert.equal(decodedLong, '0x1')
    })
  })
})

describe('networkInfo', () => {
  describe('bigint selector input', () => {
    it('should handle EVM chain selector as bigint', () => {
      const info = networkInfo(5009297550715157269n) // Ethereum mainnet selector
      assert.equal(info.chainId, 1)
      assert.equal(info.chainSelector, 5009297550715157269n)
      assert.equal(info.name, 'ethereum-mainnet')
      assert.equal(info.family, ChainFamily.EVM)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle Aptos chain selector as bigint', () => {
      const info = networkInfo(4741433654826277614n) // Aptos mainnet selector
      assert.equal(info.chainId, 'aptos:1')
      assert.equal(info.chainSelector, 4741433654826277614n)
      assert.equal(info.name, 'aptos-mainnet')
      assert.equal(info.family, ChainFamily.Aptos)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle Solana chain selector as bigint', () => {
      const info = networkInfo(124615329519749607n) // Solana mainnet selector
      assert.equal(info.chainId, '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d')
      assert.equal(info.chainSelector, 124615329519749607n)
      assert.equal(info.name, 'solana-mainnet')
      assert.equal(info.family, ChainFamily.Solana)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle testnet chain selector as bigint', () => {
      const info = networkInfo(16015286601757825753n) // Sepolia selector
      assert.equal(info.chainId, 11155111)
      assert.equal(info.chainSelector, 16015286601757825753n)
      assert.equal(info.name, 'ethereum-testnet-sepolia')
      assert.equal(info.family, ChainFamily.EVM)
      assert.equal(info.networkType, 'TESTNET')
    })
  })

  describe('number chain ID input', () => {
    it('should handle EVM chain ID as number', () => {
      const info = networkInfo(1) // Ethereum mainnet
      assert.equal(info.chainId, 1)
      assert.equal(info.chainSelector, 5009297550715157269n)
      assert.equal(info.name, 'ethereum-mainnet')
      assert.equal(info.family, ChainFamily.EVM)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle BSC chain ID as number', () => {
      const info = networkInfo(56) // BSC mainnet
      assert.equal(info.chainId, 56)
      assert.equal(info.chainSelector, 11344663589394136015n)
      assert.equal(info.name, 'binance_smart_chain-mainnet')
      assert.equal(info.family, ChainFamily.EVM)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle testnet chain ID as number', () => {
      const info = networkInfo(11155111) // Sepolia
      assert.equal(info.chainId, 11155111)
      assert.equal(info.chainSelector, 16015286601757825753n)
      assert.equal(info.name, 'ethereum-testnet-sepolia')
      assert.equal(info.family, ChainFamily.EVM)
      assert.equal(info.networkType, 'TESTNET')
    })
  })

  describe('string chain ID input', () => {
    it('should handle EVM chain ID as string', () => {
      const info = networkInfo('1')
      assert.equal(info.chainId, 1)
      assert.equal(info.chainSelector, 5009297550715157269n)
      assert.equal(info.name, 'ethereum-mainnet')
      assert.equal(info.family, ChainFamily.EVM)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle Aptos chain ID as string', () => {
      const info = networkInfo('aptos:1')
      assert.equal(info.chainId, 'aptos:1')
      assert.equal(info.chainSelector, 4741433654826277614n)
      assert.equal(info.name, 'aptos-mainnet')
      assert.equal(info.family, ChainFamily.Aptos)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle Aptos testnet chain ID as string', () => {
      const info = networkInfo('aptos:2')
      assert.equal(info.chainId, 'aptos:2')
      assert.equal(info.chainSelector, 743186221051783445n)
      assert.equal(info.name, 'aptos-testnet')
      assert.equal(info.family, ChainFamily.Aptos)
      assert.equal(info.networkType, 'TESTNET')
    })

    it('should handle Solana chain ID as string', () => {
      const info = networkInfo('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d')
      assert.equal(info.chainId, '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d')
      assert.equal(info.chainSelector, 124615329519749607n)
      assert.equal(info.name, 'solana-mainnet')
      assert.equal(info.family, ChainFamily.Solana)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle Solana testnet chain ID as string', () => {
      const info = networkInfo('4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY')
      assert.equal(info.chainId, '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY')
      assert.equal(info.chainSelector, 6302590918974934319n)
      assert.equal(info.name, 'solana-testnet')
      assert.equal(info.family, ChainFamily.Solana)
      assert.equal(info.networkType, 'TESTNET')
    })
  })

  describe('string selector input', () => {
    it('should handle selector as string when valid selector exists', () => {
      const info = networkInfo('5009297550715157269')
      assert.equal(info.chainId, 1)
      assert.equal(info.chainSelector, 5009297550715157269n)
      assert.equal(info.name, 'ethereum-mainnet')
      assert.equal(info.family, ChainFamily.EVM)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle EVM chainID as bigint', () => {
      const info = networkInfo(BigInt(1))
      assert.equal(info.chainId, 1)
      assert.equal(info.chainSelector, 5009297550715157269n)
      assert.equal(info.name, 'ethereum-mainnet')
      assert.equal(info.family, ChainFamily.EVM)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle Aptos chain ID as string when not a valid selector', () => {
      const info = networkInfo('aptos:1')
      assert.equal(info.chainId, 'aptos:1')
      assert.equal(info.chainSelector, 4741433654826277614n)
      assert.equal(info.name, 'aptos-mainnet')
      assert.equal(info.family, ChainFamily.Aptos)
      assert.equal(info.networkType, 'MAINNET')
    })
  })

  describe('string chain name input', () => {
    it('should handle EVM chain name', () => {
      const info = networkInfo('ethereum-mainnet')
      assert.equal(info.chainId, 1)
      assert.equal(info.chainSelector, 5009297550715157269n)
      assert.equal(info.name, 'ethereum-mainnet')
      assert.equal(info.family, ChainFamily.EVM)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle Aptos chain name', () => {
      const info = networkInfo('aptos-mainnet')
      assert.equal(info.chainId, 'aptos:1')
      assert.equal(info.chainSelector, 4741433654826277614n)
      assert.equal(info.name, 'aptos-mainnet')
      assert.equal(info.family, ChainFamily.Aptos)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle Solana chain name', () => {
      const info = networkInfo('solana-mainnet')
      assert.equal(info.chainId, '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d')
      assert.equal(info.chainSelector, 124615329519749607n)
      assert.equal(info.name, 'solana-mainnet')
      assert.equal(info.family, ChainFamily.Solana)
      assert.equal(info.networkType, 'MAINNET')
    })

    it('should handle EVM testnet chain name', () => {
      const info = networkInfo('ethereum-testnet-sepolia')
      assert.equal(info.chainId, 11155111)
      assert.equal(info.chainSelector, 16015286601757825753n)
      assert.equal(info.name, 'ethereum-testnet-sepolia')
      assert.equal(info.family, ChainFamily.EVM)
      assert.equal(info.networkType, 'TESTNET')
    })
  })

  describe('edge cases and error handling', () => {
    it('should throw error for invalid selector', () => {
      assert.throws(() => networkInfo(999999n))
    })

    it('should throw error for invalid chain ID', () => {
      assert.throws(() => networkInfo(999999))
    })

    it('should throw error for invalid chain name', () => {
      assert.throws(() => networkInfo('invalid-chain-name'))
    })

    it('should throw error for numeric string that is neither selector nor chain ID nor name', () => {
      assert.throws(() => networkInfo('999999999999999999999'))
    })

    it('should handle large numeric strings gracefully', () => {
      const largeSelector = '5009297550715157269'
      const info = networkInfo(largeSelector)
      assert.equal(info.chainSelector, 5009297550715157269n)
    })

    it('should throw error for empty string', () => {
      assert.throws(() => networkInfo(''))
    })

    it('should handle zero values', () => {
      // Zero is not a valid chain ID or selector
      assert.throws(() => networkInfo(0))
      assert.throws(() => networkInfo(0n))
    })
  })

  describe('networkType detection', () => {
    it('should correctly identify mainnet chains', () => {
      assert.equal(networkInfo(1).networkType, 'MAINNET') // Ethereum mainnet
      assert.equal(networkInfo(56).networkType, 'MAINNET') // BSC mainnet
      assert.equal(networkInfo('aptos-mainnet').networkType, 'MAINNET') // Aptos mainnet
    })

    it('should correctly identify testnet chains', () => {
      assert.equal(networkInfo(11155111).networkType, 'TESTNET') // Sepolia
      assert.equal(networkInfo('aptos-testnet').networkType, 'TESTNET') // Aptos testnet
      assert.equal(networkInfo('solana-testnet').networkType, 'TESTNET') // Solana testnet
    })

    it('should correctly identify devnet/localnet as testnet', () => {
      assert.equal(networkInfo('solana-devnet').networkType, 'TESTNET')
      assert.equal(networkInfo('aptos-localnet').networkType, 'TESTNET')
    })
  })
})

describe('blockRangeGenerator', () => {
  it('should generate block ranges forwards', () => {
    const ranges = [...blockRangeGenerator({ startBlock: 1000, endBlock: 50000 })]
    assert.equal(ranges.length, 5)
    assert.equal(ranges[0]!.fromBlock, 1000)
    assert.equal(ranges[0]!.toBlock, 10999)
    assert.ok('progress' in ranges[0]!)
    assert.equal(ranges[1]!.fromBlock, 11000)
    assert.equal(ranges[1]!.toBlock, 20999)
    assert.equal(ranges[4]!.fromBlock, 41000)
    assert.equal(ranges[4]!.toBlock, 50000)
  })

  it('should generate single block range', () => {
    const ranges = [...blockRangeGenerator({ singleBlock: 42 })]
    assert.deepEqual(ranges, [{ fromBlock: 42, toBlock: 42 }])
  })

  it('should handle custom step size', () => {
    const ranges = [...blockRangeGenerator({ startBlock: 1, endBlock: 1000, page: 200 })]
    assert.equal(ranges.length, 5)
    assert.equal(ranges[0]!.fromBlock, 1)
    assert.equal(ranges[0]!.toBlock, 200)
    assert.equal(ranges[4]!.fromBlock, 801)
    assert.equal(ranges[4]!.toBlock, 1000)
  })

  it('should handle when endBlock equals startBlock', () => {
    const ranges = [...blockRangeGenerator({ startBlock: 100, endBlock: 100 })]
    assert.deepEqual(ranges, [{ fromBlock: 100, toBlock: 100, progress: '0%' }])
  })
})

describe('snakeToCamel', () => {
  it('should convert snake_case to camelCase', () => {
    assert.equal(snakeToCamel('snake_case'), 'snakeCase')
    assert.equal(snakeToCamel('foo_bar'), 'fooBar')
    assert.equal(snakeToCamel('test_string_here'), 'testStringHere')
    assert.equal(snakeToCamel('source_token_data'), 'sourceTokenData')
    assert.equal(snakeToCamel('dest_token_address'), 'destTokenAddress')
  })

  it('should handle single underscore', () => {
    assert.equal(snakeToCamel('a_b'), 'aB')
    assert.equal(snakeToCamel('_start'), 'Start')
  })

  it('should handle strings without underscores', () => {
    assert.equal(snakeToCamel('nounderscores'), 'nounderscores')
    assert.equal(snakeToCamel('CamelCase'), 'CamelCase')
    assert.equal(snakeToCamel('already'), 'already')
  })

  it('should handle empty string', () => {
    assert.equal(snakeToCamel(''), '')
  })

  it('should handle multiple consecutive underscores', () => {
    assert.equal(snakeToCamel('test__double'), 'test_Double')
    assert.equal(snakeToCamel('a___b'), 'a__B')
  })

  it('should handle leading underscores', () => {
    assert.equal(snakeToCamel('_private'), 'Private')
    // a `__` meta key (e.g. the Move enum tag `__variant__`) passes through unchanged
    assert.equal(snakeToCamel('__dunder'), '__dunder')
    assert.equal(snakeToCamel('__variant__'), '__variant__')
  })

  it('should handle trailing underscores', () => {
    assert.equal(snakeToCamel('trailing_'), 'trailing_')
    assert.equal(snakeToCamel('double_trailing__'), 'doubleTrailing__')
  })
})

describe('convertKeysToCamelCase', () => {
  it('should convert snake_case keys in simple objects', () => {
    const input = {
      snake_case: 'value1',
      another_key: 'value2',
      normalKey: 'value3',
    }
    const expected = {
      snakeCase: 'value1',
      anotherKey: 'value2',
      normalKey: 'value3',
    }
    assert.deepEqual(convertKeysToCamelCase(input), expected)
  })

  it('should handle nested objects', () => {
    const input = {
      normalKey2: 'value1',
      outer_key: {
        inner_key: 'value',
        another_inner: {
          deep_key: 'deep_value',
        },
      },
      normal_key: 'value',
    }
    const expected = {
      outerKey: {
        innerKey: 'value',
        anotherInner: {
          deepKey: 'deep_value',
        },
      },
      normalKey: 'value',
      normalKey2: 'value1',
    }
    assert.deepEqual(convertKeysToCamelCase(input), expected)
  })

  it('should handle arrays', () => {
    const input = {
      token_amounts: [
        { source_token: 'A', dest_token: 'B' },
        { source_token: 'C', dest_token: 'D' },
      ],
    }
    const expected = {
      tokenAmounts: [
        { sourceToken: 'A', destToken: 'B' },
        { sourceToken: 'C', destToken: 'D' },
      ],
    }
    assert.deepEqual(convertKeysToCamelCase(input), expected)
  })

  it('should handle primitive values', () => {
    assert.equal(convertKeysToCamelCase('string'), 'string')
    assert.equal(convertKeysToCamelCase(123), 123)
    assert.equal(convertKeysToCamelCase(true), true)
    assert.equal(convertKeysToCamelCase(null), null)
  })

  it('should handle arrays of primitives', () => {
    const input = [1, 2, 3, 'four', true]
    assert.deepEqual(convertKeysToCamelCase(input), [1, 2, 3, 'four', true])
  })

  it('should only convert keys with underscores', () => {
    const input = {
      normalKey: 'value1',
      snake_case_key: 'value2',
      camelCaseKey: 'value3',
      PascalCaseKey: 'value4',
    }
    const expected = {
      normalKey: 'value1',
      snakeCaseKey: 'value2',
      camelCaseKey: 'value3',
      PascalCaseKey: 'value4',
    }
    assert.deepEqual(convertKeysToCamelCase(input), expected)
  })

  it('should handle complex nested structure', () => {
    const input = {
      user_info: {
        first_name: 'John',
        last_name: 'Doe',
        contact_details: {
          email_address: 'john@example.com',
          phone_number: '123-456-7890',
        },
      },
      data_items: [
        { item_name: 'Item 1', item_value: 100 },
        { item_name: 'Item 2', item_value: 200 },
      ],
    }
    const expected = {
      userInfo: {
        firstName: 'John',
        lastName: 'Doe',
        contactDetails: {
          emailAddress: 'john@example.com',
          phoneNumber: '123-456-7890',
        },
      },
      dataItems: [
        { itemName: 'Item 1', itemValue: 100 },
        { itemName: 'Item 2', itemValue: 200 },
      ],
    }
    assert.deepEqual(convertKeysToCamelCase(input), expected)
  })

  it('should handle empty objects and arrays', () => {
    assert.deepEqual(convertKeysToCamelCase({}), {})
    assert.deepEqual(convertKeysToCamelCase([]), [])
  })

  it('should handle custom mapValues function', () => {
    const input = {
      string_value: 'test',
      number_value: 42,
    }
    const mapValues = (value: unknown) => {
      if (typeof value === 'string') return value.toUpperCase()
      if (typeof value === 'number') return value * 2
      return value
    }
    const result = convertKeysToCamelCase(input, mapValues)
    assert.deepEqual(result, {
      stringValue: 'TEST',
      numberValue: 84,
    })
  })

  it('should not pass null/undefined values to mapValues callback', () => {
    const input = {
      valid_value: '42',
      null_value: null,
      undefined_value: undefined,
      nested: { also_null: null, ok_value: '7' },
    }
    const mapValues = (value: unknown) => {
      if (value == null) throw new Error('mapValues should not receive null/undefined')
      if (typeof value === 'string' && value.match(/^\d+$/)) return Number(value)
      return value
    }
    assert.deepEqual(convertKeysToCamelCase(input, mapValues), {
      validValue: 42,
      nullValue: null,
      undefinedValue: undefined,
      nested: { alsoNull: null, okValue: 7 },
    })
  })

  it('should handle undefined and null values', () => {
    const input = {
      null_value: null,
      undefined_value: undefined,
      nested_obj: {
        also_null: null,
      },
    }
    const expected = {
      nullValue: null,
      undefinedValue: undefined,
      nestedObj: {
        alsoNull: null,
      },
    }
    assert.deepEqual(convertKeysToCamelCase(input), expected)
  })
})

describe('decodeOnRampAddress', () => {
  it('should decode EVM addresses without modification', () => {
    const address = '0x1234567890123456789012345678901234567890'
    const decoded = decodeOnRampAddress(address, ChainFamily.EVM)
    assert.equal(decoded, '0x1234567890123456789012345678901234567890')
  })

  it('should append ::onramp for Aptos addresses', () => {
    const aptosAddress = '0x0000000000000000000000000000000000000000000000000000000000000001'
    const decoded = decodeOnRampAddress(aptosAddress, ChainFamily.Aptos)
    assert.equal(decoded, '0x1::onramp')
    assert.equal(
      decodeOnRampAddress(aptosAddress, ChainFamily.Aptos, CCIPVersion.V1_6),
      '0x1::onramp',
    )
  })

  it('should keep a 2.0 Aptos OnRamp (state address) without a module', () => {
    const aptosAddress = '0x0000000000000000000000000000000000000000000000000000000000000001'
    assert.equal(decodeOnRampAddress(aptosAddress, ChainFamily.Aptos, CCIPVersion.V2_0), '0x1')
  })

  it('should decode Solana addresses without ::onramp', () => {
    const solanaBytes = '0x0000000000000000000000000000000000000000000000000000000000000001'
    const decoded = decodeOnRampAddress(solanaBytes, ChainFamily.Solana)
    assert.ok(!decoded.includes('::onramp'))
  })

  it('should use EVM as default family', () => {
    const address = '0x1234567890123456789012345678901234567890'
    const decoded = decodeOnRampAddress(address)
    assert.equal(decoded, '0x1234567890123456789012345678901234567890')
  })
})

describe('leToBigInt', () => {
  it('should convert little-endian bytes to bigint', () => {
    const bytes = new Uint8Array([0x01, 0x00, 0x00, 0x00])
    const result = leToBigInt(bytes)
    assert.equal(result, 1n)
  })

  it('should handle array input', () => {
    const bytes = [0x01, 0x00, 0x00, 0x00]
    const result = leToBigInt(bytes)
    assert.equal(result, 1n)
  })

  it('should convert larger values correctly', () => {
    const bytes = new Uint8Array([0xff, 0x00, 0x00, 0x00])
    const result = leToBigInt(bytes)
    assert.equal(result, 255n)
  })

  it('should handle multi-byte values', () => {
    const bytes = new Uint8Array([0x00, 0x01, 0x00, 0x00])
    const result = leToBigInt(bytes)
    assert.equal(result, 256n)
  })

  it('should handle hex string input', () => {
    const hexString = '0x01000000'
    const result = leToBigInt(hexString)
    assert.equal(result, 1n)
  })

  it('should handle large numbers', () => {
    const bytes = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    const result = leToBigInt(bytes)
    assert.equal(result, 18446744073709551615n)
  })
})

describe('toLeArray', () => {
  it('should convert bigint to little-endian byte array', () => {
    const result = toLeArray(1n)
    assert.deepEqual(result, new Uint8Array([0x01]))
  })

  it('should handle larger values', () => {
    const result = toLeArray(256n)
    assert.deepEqual(result, new Uint8Array([0x00, 0x01]))
  })

  it('should handle zero', () => {
    const result = toLeArray(0n)
    assert.deepEqual(result, new Uint8Array([]))
  })

  it('should handle custom width', () => {
    const result = toLeArray(1n, 4)
    assert.deepEqual(result, new Uint8Array([0x01, 0x00, 0x00, 0x00]))
  })

  it('should handle number input', () => {
    const result = toLeArray(255, 2)
    assert.deepEqual(result, new Uint8Array([0xff, 0x00]))
  })

  it('should handle large numbers with width', () => {
    const result = toLeArray(65535n, 4)
    assert.deepEqual(result, new Uint8Array([0xff, 0xff, 0x00, 0x00]))
  })
})

describe('isBase64', () => {
  it('should return true for valid base64 strings', () => {
    assert.equal(isBase64('SGVsbG8gV29ybGQ='), true)
    assert.equal(isBase64('YWJjZGVmZ2g='), true)
    assert.equal(isBase64('MTIzNDU2Nzg='), true)
  })

  it('should return true for base64 with double padding', () => {
    assert.equal(isBase64('YQ=='), true) // "a" in base64
    assert.equal(isBase64('SGVsbG8gV29ybGQ='), true) // Valid with groups of 4 then padding
  })

  it('should return false for incorrectly padded strings', () => {
    assert.equal(isBase64('YWI=='), false) // "ab" should be "YWI=" not "YWI=="
    assert.equal(isBase64('YWJjZA'), false) // Missing padding
  })

  it('should return false for invalid characters', () => {
    assert.equal(isBase64('Hello World!'), false)
    assert.equal(isBase64('abc@def'), false)
  })

  it('should return false for non-string inputs', () => {
    assert.equal(isBase64(123 as any), false)
    assert.equal(isBase64(null as any), false)
    assert.equal(isBase64(undefined as any), false)
    assert.equal(isBase64({} as any), false)
  })

  it('should return false for empty string', () => {
    assert.equal(isBase64(''), true) // Empty string is technically valid base64
  })

  it('should return false for hex strings', () => {
    assert.equal(isBase64('0x1234567890abcdef'), false)
  })

  it('should handle long base64 strings', () => {
    const longBase64 =
      'VGhpcyBpcyBhIHZlcnkgbG9uZyBiYXNlNjQgZW5jb2RlZCBzdHJpbmcgdGhhdCBzaG91bGQgc3RpbGwgYmUgdmFsaWRhdGVkIGNvcnJlY3RseQ=='
    assert.equal(isBase64(longBase64), true)
  })
})

describe('getDataBytes', () => {
  it('should handle hex string input', () => {
    const result = getDataBytes('0x1234')
    assert.deepEqual(result, new Uint8Array([0x12, 0x34]))
  })

  it('should handle Uint8Array input', () => {
    const input = new Uint8Array([0x12, 0x34])
    const result = getDataBytes(input)
    assert.deepEqual(result, input)
  })

  it('should handle base64 string input', () => {
    const base64 = 'SGVsbG8=' // "Hello"
    const result = getDataBytes(base64)
    assert.ok(result instanceof Uint8Array)
    assert.ok(result.length > 0)
  })

  it('should throw error for invalid input', () => {
    assert.throws(() => getDataBytes('not-hex-or-base64'), /Unsupported data format/)
  })

  it('should handle empty hex string', () => {
    const result = getDataBytes('0x')
    assert.deepEqual(result, new Uint8Array([]))
  })
})

describe('getAddressBytes', () => {
  it('should handle hex string input', () => {
    const address = '0x1234567890123456789012345678901234567890'
    const result = getAddressBytes(address)
    assert.ok(result instanceof Uint8Array)
    assert.equal(result.length, 20)
  })

  it('should handle Uint8Array input', () => {
    const input = new Uint8Array(20).fill(0x12)
    const result = getAddressBytes(input)
    assert.deepEqual(result, input)
  })

  it('should strip leading zeros from 32-byte padded addresses', () => {
    const paddedAddress = '0x0000000000000000000000001234567890123456789012345678901234567890'
    const result = decodeAddress(getAddressBytes(paddedAddress))
    assert.equal(dataLength(result), 20)
  })

  it('should handle base58 Solana addresses', () => {
    const solanaAddress = NATIVE_MINT.toBase58()
    const result = getAddressBytes(solanaAddress)
    assert.ok(result instanceof Uint8Array)
    assert.equal(result.length, 32)
  })

  it('should restore empty hex to the 32-byte zero address', () => {
    const result = getAddressBytes('0x')
    assert.ok(result instanceof Uint8Array)
    assert.equal(result.length, 32)
    assert.ok(result.every((b) => b === 0))
  })

  it('should preserve 20-byte addresses without modification', () => {
    const address = new Uint8Array(20).fill(0xff)
    const result = getAddressBytes(address)
    assert.deepEqual(result, address)
    assert.equal(result.length, 20)
  })
})

describe('encodeAddressToAny', () => {
  it('should left-pad a 20-byte EVM address to 32 bytes', () => {
    const result = encodeAddressToAny('0x1234567890123456789012345678901234567890')
    assert.equal(
      result.toString('hex'),
      '0000000000000000000000001234567890123456789012345678901234567890',
    )
  })

  it('should encode a Canton party as keccak256 of its ID', () => {
    const party = 'ccipOwner::1220e382f4e57b0815e6be737006e381e6b7de448e06bd033ece6df498017879f551'
    assert.equal(isCantonPartyId(party), true)
    const result = encodeAddressToAny(party)
    assert.equal(
      result.toString('hex'),
      '952fd8afa071fc6bc441ebb7165af56f9c527d143754dbd086a971933fff74a5',
    )
  })
})

describe('sleep', () => {
  it('should delay execution for specified milliseconds', async () => {
    const start = Date.now()
    await sleep(50)
    const elapsed = Date.now() - start
    assert.ok(elapsed >= 45) // Allow some margin
    assert.ok(elapsed < 150) // Should not take too long
  })

  it('should work with zero milliseconds', async () => {
    const start = Date.now()
    await sleep(0)
    const elapsed = Date.now() - start
    assert.ok(elapsed < 50)
  })

  it('should return a promise', () => {
    const result = sleep(10)
    assert.ok(result instanceof Promise)
  })
})

describe('parseTypeAndVersion', () => {
  it('should parse standard typeAndVersion format', () => {
    const result = parseTypeAndVersion('EVM2EVMOnRamp 1.2.0')
    assert.deepEqual(result, ['EVM2EVMOnRamp', '1.2.0', 'EVM2EVMOnRamp 1.2.0'])
  })

  it('should parse with v prefix', () => {
    const result = parseTypeAndVersion('EVM2EVMOffRamp v1.5.0')
    assert.deepEqual(result, ['EVM2EVMOffRamp', '1.5.0', 'EVM2EVMOffRamp v1.5.0'])
  })

  it('should normalize CCIP casing', () => {
    const result = parseTypeAndVersion('ccipOnRamp 1.0.0')
    assert.ok(result[0].includes('CCIP'))
  })

  it('should normalize OnRamp/OffRamp casing', () => {
    const result = parseTypeAndVersion('CCIPOnramp 1.0.0')
    assert.equal(result[0], 'CCIPOnRamp')
  })

  it('should normalize OffRamp casing', () => {
    const result = parseTypeAndVersion('CCIPOfframp 1.0.0')
    assert.equal(result[0], 'CCIPOffRamp')
  })

  it('should convert kebab-case to camelCase and normalize OnRamp', () => {
    const result = parseTypeAndVersion('evm-to-evm-onramp 1.0.0')
    assert.equal(result[0], 'evmToEvmOnRamp')
  })

  it('should handle version without patch number', () => {
    const result = parseTypeAndVersion('Router 2.1')
    assert.deepEqual(result, ['Router', '2.1.0', 'Router 2.1'])
  })

  it('should capture suffix if present', () => {
    const result = parseTypeAndVersion('OnRamp 1.0.0-beta')
    assert.equal(result.length, 4)
    assert.equal(result[3], '-beta')
  })

  it('should throw error for invalid format', () => {
    assert.throws(() => parseTypeAndVersion('InvalidFormat'), /Invalid typeAndVersion/)
    assert.throws(() => parseTypeAndVersion(''), /Invalid typeAndVersion/)
    assert.throws(() => parseTypeAndVersion('NoVersion'), /Invalid typeAndVersion/)
  })

  it('should handle whitespace variations', () => {
    const result = parseTypeAndVersion('Router  v1.0.0')
    assert.equal(result[0], 'Router')
    assert.equal(result[1], '1.0.0')
  })
})

describe('passesTypeAndVersion', () => {
  const RAW = 'EVM2EVMOnRamp 1.6.0'
  const PARSED: Awaited<ReturnType<typeof parseTypeAndVersion>> = ['OnRamp', '1.6.0', RAW]

  function makeChain(
    result: Awaited<ReturnType<typeof parseTypeAndVersion>> | Error,
    logger?: Pick<Logger, 'debug'>,
  ) {
    return {
      logger,
      typeAndVersion: mock.fn(async (_address: string) => {
        if (result instanceof Error) throw result
        return result
      }),
    }
  }

  it('matches a string pattern equal to the bare type', async () => {
    const chain = makeChain(PARSED)
    assert.equal(await passesTypeAndVersion(chain, '0xabc', ['OnRamp']), true)
  })

  it('matches a string pattern equal to the raw typeAndVersion string', async () => {
    const chain = makeChain(PARSED)
    assert.equal(await passesTypeAndVersion(chain, '0xabc', [RAW]), true)
  })

  it('matches a string pattern equal to `${type} ${version}`', async () => {
    const chain = makeChain(PARSED)
    assert.equal(await passesTypeAndVersion(chain, '0xabc', ['OnRamp 1.6.0']), true)
  })

  it('does not match an unrelated string pattern', async () => {
    const chain = makeChain(PARSED)
    assert.equal(await passesTypeAndVersion(chain, '0xabc', ['OffRamp']), false)
  })

  it('matches a RegExp tested against the raw typeAndVersion string', async () => {
    const chain = makeChain(PARSED)
    assert.equal(await passesTypeAndVersion(chain, '0xabc', [/^EVM2EVMOnRamp\b/]), true)
  })

  it('matches a RegExp tested against `${type} ${version}`', async () => {
    const chain = makeChain(PARSED)
    assert.equal(await passesTypeAndVersion(chain, '0xabc', [/^OnRamp 1\.6\.0$/]), true)
  })

  it('does not match a RegExp only satisfied by the bare type', async () => {
    // /^OnRamp$/ matches neither the raw string ("EVM2EVMOnRamp 1.6.0") nor "OnRamp 1.6.0" —
    // a RegExp is deliberately never tested against the bare `type` alone.
    const chain = makeChain(PARSED)
    assert.equal(await passesTypeAndVersion(chain, '0xabc', [/^OnRamp$/]), false)
  })

  it('resolves false (without throwing) when typeAndVersion rejects', async () => {
    const debugCalls: unknown[][] = []
    const logger = { debug: (...args: unknown[]) => debugCalls.push(args) }
    const chain = makeChain(new Error('no typeAndVersion() on this contract'), logger)
    await assert.doesNotReject(async () => {
      const result = await passesTypeAndVersion(chain, '0xabc', ['OnRamp'])
      assert.equal(result, false)
    })
    assert.equal(debugCalls.length, 1)
    assert.equal(debugCalls[0]![1], '0xabc')
  })

  it('resolves true and never calls typeAndVersion when typeAndVersions is undefined', async () => {
    const chain = makeChain(PARSED)
    assert.equal(await passesTypeAndVersion(chain, '0xabc', undefined), true)
    assert.equal(chain.typeAndVersion.mock.calls.length, 0)
  })

  it('resolves true and never calls typeAndVersion when typeAndVersions is empty', async () => {
    const chain = makeChain(PARSED)
    assert.equal(await passesTypeAndVersion(chain, '0xabc', []), true)
    assert.equal(chain.typeAndVersion.mock.calls.length, 0)
  })
})

describe('withRetry', () => {
  it('should return result on first attempt success', async () => {
    const operation = mock.fn(() => Promise.resolve('success'))

    const result = await withRetry(operation, {
      ...DEFAULT_API_RETRY_CONFIG,
      initialDelayMs: 10,
    })

    assert.equal(result, 'success')
    assert.equal(operation.mock.calls.length, 1)
  })

  it('should return result after transient failure then success', async () => {
    let attempts = 0
    const operation = mock.fn(() => {
      attempts++
      if (attempts < 2) {
        throw new CCIPTimeoutError('test', 1000)
      }
      return Promise.resolve('success')
    })

    const result = await withRetry(operation, {
      ...DEFAULT_API_RETRY_CONFIG,
      initialDelayMs: 10,
      respectRetryAfterHint: false,
    })

    assert.equal(result, 'success')
    assert.equal(operation.mock.calls.length, 2)
  })

  it('should retry on CCIPHttpError with 5xx status', async () => {
    let attempts = 0
    const operation = mock.fn(() => {
      attempts++
      if (attempts <= 2) {
        throw new CCIPHttpError(503, 'Service Unavailable')
      }
      return Promise.resolve('recovered')
    })

    const result = await withRetry(operation, {
      ...DEFAULT_API_RETRY_CONFIG,
      initialDelayMs: 10,
      respectRetryAfterHint: false,
    })

    assert.equal(result, 'recovered')
    assert.equal(operation.mock.calls.length, 3)
  })

  it('should NOT retry on CCIPHttpError with 4xx status (non-transient)', async () => {
    const operation = mock.fn(() => {
      throw new CCIPHttpError(400, 'Bad Request')
    })

    await assert.rejects(() => withRetry(operation, DEFAULT_API_RETRY_CONFIG), {
      name: 'CCIPHttpError',
    })

    assert.equal(operation.mock.calls.length, 1)
  })

  it('should throw last error after exhausting retries', async () => {
    const operation = mock.fn(() => {
      throw new CCIPTimeoutError('persistent timeout', 1000)
    })

    await assert.rejects(
      () =>
        withRetry(operation, {
          ...DEFAULT_API_RETRY_CONFIG,
          maxAttempts: 2,
          initialDelayMs: 10,
          respectRetryAfterHint: false,
        }),
      {
        name: 'CCIPTimeoutError',
      },
    )

    // 1 initial + 2 retries = 3 total
    assert.equal(operation.mock.calls.length, 3)
  })

  it('should apply exponential backoff', async () => {
    const operation = mock.fn(() => {
      throw new CCIPTimeoutError('test', 1000)
    })

    const startTime = Date.now()

    await assert.rejects(() =>
      withRetry(operation, {
        maxAttempts: 2,
        initialDelayMs: 50,
        backoffMultiplier: 2,
        maxDelayMs: 1000,
        respectRetryAfterHint: false,
      }),
    )

    const totalTime = Date.now() - startTime
    // With backoff: 50ms + 100ms = 150ms minimum
    // Without backoff (fixed 50ms): 50ms + 50ms = 100ms
    // So we should see total time closer to 150ms
    assert.ok(totalTime >= 130, `Total time ${totalTime}ms should show backoff effect (>= 130ms)`)
    assert.equal(operation.mock.calls.length, 3) // initial + 2 retries
  })

  it('should cap delay at maxDelayMs', async () => {
    const operation = mock.fn(() => {
      throw new CCIPTimeoutError('test', 1000)
    })

    const startTime = Date.now()

    await assert.rejects(() =>
      withRetry(operation, {
        maxAttempts: 3,
        initialDelayMs: 100,
        backoffMultiplier: 10, // Aggressive multiplier
        maxDelayMs: 150, // But capped
        respectRetryAfterHint: false,
      }),
    )

    const totalTime = Date.now() - startTime
    // 4 attempts with max 150ms delays should be under 700ms
    assert.ok(totalTime < 700, `Total time ${totalTime}ms exceeded expected`)
  })

  it('should respect retryAfterMs hint when configured', async () => {
    const operation = mock.fn(() => {
      throw new CCIPTimeoutError('test', 200) // 200ms hint
    })

    const startTime = Date.now()

    await assert.rejects(() =>
      withRetry(operation, {
        maxAttempts: 1,
        initialDelayMs: 10, // Lower than hint
        backoffMultiplier: 1,
        maxDelayMs: 1000,
        respectRetryAfterHint: true,
      }),
    )

    const totalTime = Date.now() - startTime
    // Should use the hint (200ms) since it's higher than initialDelayMs (10ms)
    assert.ok(totalTime >= 180, `Should respect retryAfterMs hint, got ${totalTime}ms`)
  })

  it('should log retry attempts when logger provided', async () => {
    const debugFn = mock.fn<(...args: unknown[]) => void>()
    const warnFn = mock.fn<(...args: unknown[]) => void>()
    const logger = { debug: debugFn, warn: warnFn }

    let attempts = 0
    const operation = mock.fn(() => {
      attempts++
      if (attempts <= 2) {
        throw new CCIPTimeoutError('test', 1000)
      }
      return Promise.resolve('success')
    })

    await withRetry(operation, {
      ...DEFAULT_API_RETRY_CONFIG,
      initialDelayMs: 10,
      respectRetryAfterHint: false,
      logger,
    })

    // Should have logged retry attempts
    assert.ok(debugFn.mock.calls.length >= 2)
    const firstLog = debugFn.mock.calls[0]!.arguments
    assert.ok(String(firstLog[0]).includes('Retry attempt'))
  })

  it('should wrap non-CCIPError errors', async () => {
    const operation = mock.fn(() => {
      throw new TypeError('something went wrong')
    })

    await assert.rejects(() => withRetry(operation, DEFAULT_API_RETRY_CONFIG), {
      name: 'CCIPError',
      code: 'UNKNOWN',
    })

    // Should not retry non-transient errors
    assert.equal(operation.mock.calls.length, 1)
  })
})

describe('jsonStringify', () => {
  it('should serialize plain objects', () => {
    // integers get .0 suffix to distinguish from bigints in the output
    assert.equal(jsonStringify({ a: 1, b: 'hello' }), '{"a":1.0,"b":"hello"}')
  })

  it('should serialize bigints as bare JSON numbers (no string quotes around value)', () => {
    const result = jsonStringify({ val: 123456789012345678901234567890n })
    assert.equal(result, '{"val":123456789012345678901234567890}')
    // value must not be quoted — check no quote immediately before/after digits
    assert.doesNotMatch(result, /"123456789012345678901234567890"/)
  })

  it('should serialize small bigints as bare numbers (no quotes)', () => {
    assert.equal(jsonStringify({ n: 42n }), '{"n":42}')
  })

  it('should serialize integer numbers with .0 suffix to distinguish from bigints', () => {
    assert.equal(jsonStringify({ n: 7 }), '{"n":7.0}')
  })

  it('should serialize float numbers normally', () => {
    assert.equal(jsonStringify({ f: 1.5 }), '{"f":1.5}')
  })

  it('should drop circular object references', () => {
    const obj: Record<string, unknown> = { a: 1 }
    obj['self'] = obj
    const result = jsonStringify(obj)
    const parsed = JSON.parse(result) as Record<string, unknown>
    assert.equal(parsed['a'], 1)
    assert.equal(parsed['self'], undefined)
  })

  it('should drop circular items from arrays', () => {
    const arr: unknown[] = [1, 2]
    arr.push(arr)
    const result = jsonStringify(arr)
    const parsed = JSON.parse(result) as unknown[]
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0], 1)
    assert.equal(parsed[1], 2)
  })

  it('should serialize arrays with bigints', () => {
    assert.equal(jsonStringify([1n, 2n, 3n]), '[1,2,3]')
  })

  it('should serialize null and booleans', () => {
    assert.equal(jsonStringify(null), 'null')
    assert.equal(jsonStringify(true), 'true')
    assert.equal(jsonStringify(false), 'false')
  })

  it('should serialize undefined as null', () => {
    assert.equal(jsonStringify(undefined), 'null')
  })

  it('should handle nested objects with bigints', () => {
    const result = jsonStringify({ outer: { inner: 9999999999999999999n } })
    assert.equal(result, '{"outer":{"inner":9999999999999999999}}')
  })

  it('should round-trip with jsonParse for bigint values', () => {
    const original = {
      amount: 115792089237316195423570985008687907853269984665640564039457584007913129639935n,
    }
    const json = jsonStringify(original)
    const parsed = jsonParse<typeof original>(json)
    assert.equal(parsed.amount, original.amount)
  })
})

describe('jsonParse', () => {
  it('should parse basic JSON', () => {
    const result = jsonParse<{ a: number }>('{"a":1}')
    assert.equal(result.a, 1n)
  })

  it('should parse large integers as BigInt', () => {
    const result = jsonParse<{ n: bigint }>(
      '{"n":115792089237316195423570985008687907853269984665640564039457584007913129639935}',
    )
    assert.equal(typeof result.n, 'bigint')
    assert.equal(
      result.n,
      115792089237316195423570985008687907853269984665640564039457584007913129639935n,
    )
  })

  it('should parse small integers as BigInt', () => {
    const result = jsonParse<{ n: bigint }>('{"n":42}')
    assert.equal(typeof result.n, 'bigint')
    assert.equal(result.n, 42n)
  })

  it('should parse strings, booleans, null', () => {
    const result = jsonParse<{ s: string; b: boolean; n: null }>('{"s":"hello","b":true,"n":null}')
    assert.equal(result.s, 'hello')
    assert.equal(result.b, true)
    assert.equal(result.n, null)
  })

  it('should parse arrays', () => {
    const result = jsonParse<bigint[]>('[1,2,3]')
    assert.deepEqual(result, [1n, 2n, 3n])
  })

  it('should parse nested objects', () => {
    const result = jsonParse<{ a: { b: bigint } }>('{"a":{"b":99}}')
    assert.equal(result.a.b, 99n)
  })

  it('should parse .0 integers as number not BigInt', () => {
    // jsonStringify encodes plain integers with .0 suffix; jsonParse must recover them as number
    const result = jsonParse<{ n: number }>('{"n":7.0}')
    assert.equal(typeof result.n, 'number')
    assert.equal(result.n, 7)
  })

  it('should distinguish .0 integer (number) from bare integer (BigInt)', () => {
    const withDot = jsonParse<{ n: unknown }>('{"n":7.0}')
    const bare = jsonParse<{ n: unknown }>('{"n":7}')
    assert.equal(typeof withDot.n, 'number')
    assert.equal(typeof bare.n, 'bigint')
  })

  it('should throw on malformed input', () => {
    // yaml parser throws on unclosed brackets
    assert.throws(() => jsonParse('{unclosed'))
  })

  it('should round-trip with jsonStringify', () => {
    const val = { x: 12345678901234567890n, y: 'text', z: true }
    const parsed = jsonParse<typeof val>(jsonStringify(val))
    assert.equal(parsed.x, val.x)
    assert.equal(parsed.y, val.y)
    assert.equal(parsed.z, val.z)
  })
})

describe('getSourceDecimalsFromExtraData', () => {
  const word = (n: bigint) => '0x' + n.toString(16).padStart(64, '0')

  it('reads a 32-byte decimals word, including 0', () => {
    assert.equal(getSourceDecimalsFromExtraData(word(0n)), 0)
    assert.equal(getSourceDecimalsFromExtraData(word(6n)), 6)
    assert.equal(getSourceDecimalsFromExtraData(word(18n)), 18)
    assert.equal(getSourceDecimalsFromExtraData(word(36n)), 36)
  })

  it('declares nothing for absent, wrong-length or implausible payloads', () => {
    for (const extraData of [
      undefined,
      '0x',
      word(0n).slice(0, -2), // 31 bytes
      word(0n) + '00', // 33 bytes
      word(37n),
      word(2n ** 251n), // a Lombard-style payload hash
      'not-hex',
    ]) {
      assert.equal(getSourceDecimalsFromExtraData(extraData), undefined, String(extraData))
    }
  })

  describe('multi-token pool long pool data', () => {
    const coder = AbiCoder.defaultAbiCoder()
    const sourceToken = coder.encode(['address'], ['0x8FE4D867DB59E38E7bA7D98DC14ac1826c79CF9f'])
    const long = (decimals: bigint, additionalPoolData = '0x') =>
      coder.encode(['uint256', 'bytes', 'bytes'], [decimals, sourceToken, additionalPoolData])

    it('reads the decimals of the 192-byte form and with additional pool data', () => {
      assert.equal(getDataBytes(long(6n)).length, 192)
      assert.equal(getSourceDecimalsFromExtraData(long(6n)), 6)
      assert.equal(getDataBytes(long(18n, word(42n))).length, 224)
      assert.equal(getSourceDecimalsFromExtraData(long(18n, word(42n))), 18)
      assert.equal(getSourceDecimalsFromExtraData(long(0n, '0x1234')), 0)
    })

    it('declares nothing for implausible decimals or non-canonical payloads', () => {
      assert.equal(getSourceDecimalsFromExtraData(long(37n)), undefined)
      // a 192-byte payload of other words: offsets do not decode to the long form
      assert.equal(getSourceDecimalsFromExtraData('0x' + word(6n).slice(2).repeat(6)), undefined)
      // the long form with trailing junk does not re-encode to the same bytes
      assert.equal(getSourceDecimalsFromExtraData(long(6n) + word(1n).slice(2)), undefined)
    })

    it('reads the source token of the long form only', () => {
      const TOKEN = '0x8FE4D867DB59E38E7bA7D98DC14ac1826c79CF9f'
      assert.equal(getSourceTokenFromExtraData(long(6n), ChainFamily.EVM), TOKEN)
      assert.equal(getSourceTokenFromExtraData(long(18n, word(42n)), ChainFamily.EVM), TOKEN)
      for (const extraData of [undefined, '0x', word(6n), long(6n) + word(1n).slice(2)])
        assert.equal(getSourceTokenFromExtraData(extraData, ChainFamily.EVM), undefined)
    })
  })
})

describe('toUIAmount / fromUIAmount', () => {
  const ONE = 10n ** 18n
  it('converts with an 18-decimal multiplier and rounds down', () => {
    assert.equal(toUIAmount(10n, 2n * ONE), 20n)
    assert.equal(fromUIAmount(20n, 2n * ONE), 10n)
    assert.equal(toUIAmount(5n, ONE / 2n), 2n) // 2.5 rounds down
    assert.equal(fromUIAmount(5n, 3n * ONE), 1n) // 1.66 rounds down: never above the balance
    assert.equal(toUIAmount(fromUIAmount(5n, 3n * ONE), 3n * ONE) <= 5n, true)
  })
})

describe('scaleDecimals', () => {
  it('scales up, down and not at all', () => {
    assert.equal(scaleDecimals(10n ** 15n, 18, 9), 10n ** 6n)
    assert.equal(scaleDecimals(10n ** 6n, 9, 18), 10n ** 15n)
    assert.equal(scaleDecimals(1234n, 6, 6), 1234n)
  })

  it('truncates like the pools do', () => {
    assert.equal(scaleDecimals(1n, 18, 9), 0n)
    assert.equal(scaleDecimals(1_999_999_999n, 18, 9), 1n)
  })
})

// ---------------------------------------------------------------------------
// AbortSignal utilities: no gcPersistentSignals pins, deterministic detach
// ---------------------------------------------------------------------------

/** Exposes V8's GC for this process (node --test does not pass --expose-gc). */
function forceGc(): () => void {
  const direct = globalThis.gc as (() => void) | undefined
  if (direct) return () => void direct()
  setFlagsFromString('--expose_gc')
  return runInNewContext('gc') as () => void
}

describe('linkAbortSignals', () => {
  it('fires with the source reason when any source aborts', () => {
    const a = new AbortController()
    const b = new AbortController()
    const link = linkAbortSignals([a.signal, b.signal])
    assert.equal(link.signal.aborted, false)
    const err = new Error('boom')
    a.abort(err)
    assert.equal(link.signal.aborted, true)
    assert.equal(link.signal.reason, err)
    // a fired link is terminal: it detaches from the other source immediately
    assert.equal(getEventListeners(b.signal, 'abort').length, 0)
  })

  it('stops propagating after unlink and leaves no listeners behind', () => {
    const a = new AbortController()
    const link = linkAbortSignals([a.signal])
    link.unlink()
    assert.equal(getEventListeners(a.signal, 'abort').length, 0)
    a.abort()
    assert.equal(link.signal.aborted, false)
  })

  it('is aborted from the start when a source already aborted', () => {
    const a = new AbortController()
    a.abort()
    const link = linkAbortSignals([undefined, a.signal])
    assert.equal(link.signal.aborted, true)
    assert.ok(link.signal.reason instanceof DOMException)
    assert.equal((link.signal.reason as DOMException).name, 'AbortError')
  })

  it('supports manual abort with a custom reason', () => {
    const link = linkAbortSignals([])
    link.abort('because')
    assert.equal(link.signal.aborted, true)
    assert.equal(link.signal.reason, 'because')
  })
})

describe('linkAbortSignals GC behavior', () => {
  it('releases caller-created pinned composites on unlink', async () => {
    // The pinned shape (.repro-abort S1): a bare AbortSignal.any composite over
    // a kTimeout source, never listened to directly. The link's attach/detach
    // must release even that (S7: listener-count drop is a set exit condition).
    const gc = forceGc()
    const N = 20
    const refs: WeakRef<AbortSignal>[] = []
    for (let i = 0; i < N; i++) {
      const caller = AbortSignal.any([new AbortController().signal, AbortSignal.timeout(60_000)])
      refs.push(new WeakRef(caller))
      const link = linkAbortSignals([caller])
      link.unlink()
    }
    for (let i = 0; i < 8; i++) gc()
    await new Promise((resolve) => setImmediate(resolve))
    for (let i = 0; i < 8; i++) gc()
    // The final iteration's bindings can stay reachable from the frame.
    const alive = refs.filter((r) => r.deref()).length
    assert.ok(alive <= 1, `caller composites still reachable: ${alive}/${N}`)
  })

  it('is Disposable: `using` disposes the link at scope exit', () => {
    const a = new AbortController()
    let linkedSignal!: AbortSignal
    {
      using link = linkAbortSignals([a.signal])
      linkedSignal = link.signal
      assert.equal(getEventListeners(a.signal, 'abort').length, 1)
    }
    assert.equal(getEventListeners(a.signal, 'abort').length, 0)
    a.abort()
    assert.equal(linkedSignal.aborted, false)
  })
})

describe('sleep abort hygiene', () => {
  it('leaves no listener on a long-lived signal after waking', async () => {
    const controller = new AbortController()
    for (let i = 0; i < 20; i++) await sleep(1, controller.signal)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })

  it('wakes early on abort and detaches', async () => {
    const controller = new AbortController()
    const start = Date.now()
    const pending = sleep(60_000, controller.signal)
    setTimeout(() => controller.abort(), 10)
    await pending
    assert.ok(Date.now() - start < 5_000, 'sleep returned before its full duration')
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })
})

describe('memoizeBlockInfo', () => {
  type Block = number | bigint | 'latest' | 'finalized'
  const fake = () => {
    const calls: Block[] = []
    const state = { fail: false }
    const fn = (block: Block) => {
      calls.push(block)
      if (state.fail) return Promise.reject(new Error('503 Service Unavailable'))
      const number = typeof block === 'string' ? 100 : Number(block)
      return Promise.resolve({ number, timestamp: number * 10 })
    }
    return { calls, fn, state }
  }

  it('caches a positive block number, and calls fn for every tag or depth', async () => {
    const { calls, fn } = fake()
    const getBlockInfo = memoizeBlockInfo(fn)
    assert.deepEqual(await getBlockInfo(5), { number: 5, timestamp: 50 })
    await getBlockInfo(5)
    await getBlockInfo(5n)
    await getBlockInfo('latest')
    await getBlockInfo('latest')
    await getBlockInfo(-3)
    await getBlockInfo(-3)
    assert.deepEqual(calls, [5, 5n, 'latest', 'latest', -3, -3])
  })

  it('serves a seeded positive block from .cache', async () => {
    const { calls, fn } = fake()
    const getBlockInfo = memoizeBlockInfo(fn)
    getBlockInfo.cache.set([7], Promise.resolve({ number: 7, timestamp: 1 }))
    assert.deepEqual(await getBlockInfo(7), { number: 7, timestamp: 1 })
    assert.deepEqual(calls, [])
  })

  it('a failed tag call rejects only to its caller (no unhandled rejection)', async () => {
    const { fn, state } = fake()
    const getBlockInfo = memoizeBlockInfo(fn)
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      // With micro-memoize's forceUpdate, a success cached the tag; the next,
      // failed call went through the forced path and left an unread cached
      // wrapper that rejected unhandled.
      await getBlockInfo('latest')
      state.fail = true
      await assert.rejects(getBlockInfo('latest'), /503/)
      await new Promise((resolve) => setImmediate(resolve))
      assert.deepEqual(unhandled, [])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
