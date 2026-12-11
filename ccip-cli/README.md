# @chainlink/ccip-cli

## TypeScript CLI to interact with CCIP

This tool can be used to query and interact with [CCIP](https://ccip.chain.link) contracts deployed
in supported blockchains, through its publicly accessible data and methods, requiring only
compatible RPCs for each involved network.

> [!IMPORTANT]
> This tool is provided under an MIT license and is for convenience and illustration purposes only.

📖 **[Full Documentation](https://docs.chain.link/ccip/tools/cli/)** - Complete command reference, all options, and troubleshooting guide.

## Installation

To install it from latest NpmJS release, do:

```sh
npm install -g @chainlink/ccip-cli
ccip-cli --help
```

To run it directly with NPX, do:

```
npx @chainlink/ccip-cli --help
```

Or run it directly from github or a local clone of the repo (useful for local development):

```sh
git clone https://github.com/smartcontractkit/ccip-tools-ts
cd ccip-tools-ts
npm install  # install dependencies
./ccip-cli/ccip-cli --help  # shell script to run `./ccip-cli/src/index.ts`
alias ccip-cli="$PWD/ccip-cli/ccip-cli"  # optional, to run from local repo directly from anywhere
```

> [!NOTE]
> In dev context below, we'll assume you are on `ccip-cli` folder.

## RPCs

All commands require a list of RPCs endpoints for the networks of interest (source and destination).
Both `http[s]` and `ws[s]` (websocket) URLs are supported.

This list can be passed in the command line, through the `--rpc/--rpcs` option; it may be passed
multiple times, e.g. `--rpc <source_rpc> --rpc <dest_rpc>`, and are merged with those fetched from the
rpcs file (`--rpcs-file`, default=`./.env`), which may contain multiple endpoints, one per line,
with any prefix or suffix (only URLs are parsed).

The default filename is just for compatibility with previous tools, and isn't required to be an
actual env file. `.txt`, `.csv` or `.json` arrays should work out of the box.

> [!IMPORTANT]
> We recommend .env files. Do not upload RPCs with your API secrets in the URL to source countrol like github.

Example `.env` file:

```
https://ethereum-sepolia-rpc.publicnode.com
ARB_SEPOLIA_RPC: https://arbitrum-sepolia.drpc.org
RPC_AVALANCHE_TESTNET=https://avalanche-fuji-c-chain-rpc.publicnode.com
https://api.devnet.solana.com  # solana devnet public rpc
https://api.testnet.aptoslabs.com/v1  // `testnet` only would also work
```

Environment variables starting with `RPC_` are also ingested. Suffix is not relevant.

Once the list is gathered, CLI connects to all RPCs in parallel on startup and uses the fastest
to reply for each network.

## Wallet

Commands which need to send transactions try to get a private key from a `PRIVATE_KEY` environment
variable. Alternative names `USER_KEY` and `OWNER_KEY` are also supported (checked in that order).

Wallet options can also be passed as `--wallet`, where each chain family may interpret it however it
can:

- EVM can receive a 0x-hex private key, or the path to an encrypted json file (e.g. from geth,
  decrypted using the `USER_KEY_PASSWORD` environment variable or prompted password).
- EVM also supports **named keystores** (Foundry Cast or Hardhat) via `--wallet foundry:<name>` /
  `--wallet hardhat:<name>`. The password is taken from
  `$FOUNDRY_KEYSTORE_PASSWORD` / `$HARDHAT_KEYSTORE_PASSWORD` (tool-specific), then `$USER_KEY_PASSWORD`, or prompted interactively.
  Foundry directory can be overridden with `$FOUNDRY_DIR` (default: `~/.foundry`).
  Hardhat support delegates to `node_modules/.bin/hardhat keystore get` — Hardhat must be installed in your project:

  ```sh
  # Foundry
  cast wallet import sender --interactive
  ccip-cli send ... --wallet foundry:sender

  # Hardhat (run from inside your Hardhat project)
  npx hardhat keystore set sender
  ccip-cli send ... --wallet hardhat:sender
  ```

- Solana can receive base58 private key, or the path to an `id.json` file
  (default=`~/.config/solana/id.json`) containing a private key encoded as a json array of numbers.
- Aptos can receive 0x-hex private key string, or the path of a text file containing it.

Additionally, `--wallet ledger` (or `--wallet "ledger:<derivationPath>"`) can be used to connect to
a Ledger USB device. The derivation path defaults to Ledger Live derivations on each supported
network, and passing an index selects an account of this derivation:
E.g. `--wallet ledger:1` uses derivation `m/44'/60'/1'/0/0` for EVM accounts.
The CLI waits up to 2 minutes for you to connect and unlock the device, and opens the network's
Ledger app (e.g. Ethereum, Solana) when another app or the dashboard is open.

## Chain names and selectors

Where required, networks can be referred by ChainID, name or selector from [chain-selectors](https://github.com/smartcontractkit/chain-selectors).
ChainIDs depend on the chain family and must be passed using this pattern:

- `EVM`: numeric chain id; e.g. `1` for `ethereum-mainnet`.
- `Solana`: genesis hash; e.g. `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` for `solana-mainnet`
- `Aptos`, `Sui`: numeric chain id, prefixed with chain family and colon: e.g `aptos:1` for `aptos-mainnet`
- `Canton`: prefixed chain id: e.g. `canton:TestNet`, `canton:DevNet`, `canton:MainNet`

### Local devnets and unbundled chains

The selector table is bundled from the public
[chain-selectors](https://github.com/smartcontractkit/chain-selectors) registry, so a chain that
isn't in it — a local devnet with an arbitrary chain id, or a network newer than your installed CLI
— can't be resolved, and `send` / `show` fail with `CHAIN_NOT_FOUND`. Add such chains at runtime with
`--chain-selectors` (or `CCIP_CHAIN_SELECTORS`, which takes a comma/space-separated list):

```sh
# a new chain: <chainId>=<selector>; family inferred from the chain id, networkType=TESTNET
ccip-cli show <txHash> --rpcs http://localhost:8545 --rpcs http://localhost:8555 --no-api \
  --chain-selectors 2337=12922642891491394802

# a fork served under another chain id: <chainId>=<forked chain name>
ccip-cli show <txHash> --rpcs $TENDERLY_VIRTUAL_ENV_RPC --no-api \
  --chain-selectors 735711155111=ethereum-testnet-sepolia

# or a JSON/YAML file — including a chain-selectors `selectors:` document, as-is
ccip-cli send -s 1337 -d 2337 -r 0x5FC8... --chain-selectors ./local-selectors.yml
```

```yaml
# local-selectors.yml
selectors:
  2337:
    selector: 12922642891491394802
    name: local-anvil-dst
    network_type: testnet # family defaults to EVM
```

From the SDK, write the entry into the exported `SELECTORS` table:

```typescript
import { SELECTORS, networkInfo } from '@chainlink/ccip-sdk'

SELECTORS['2337'] = {
  selector: 12922642891491394802n,
  name: 'local-anvil-dst',
  family: 'EVM',
  network_type: 'TESTNET',
}
networkInfo(12922642891491394802n).chainId // 2337
```

Note that the hosted CCIP API never indexes local networks, so `--no-api` is required for any local
lane.

## Shell Completion

The CLI supports shell tab-completion for commands and options. To enable it, add the completion script to your shell profile:

```sh
# bash
ccip-cli completion >> ~/.bashrc

# zsh
ccip-cli completion >> ~/.zshrc
```

Then restart your shell or source the profile. After setup, pressing `<TAB>` will autocomplete commands and flags:

```sh
ccip-cli s<TAB>        # completes to: send, show, get-supported-tokens
ccip-cli send --<TAB>  # lists all send options
```

## Quick command reference:

### Common options

- `-v`: Verbose/debug output
- `--format=pretty` (default): Human-readable tabular output
- `--format=log`: Basic console logging, may show some more details (e.g. token addresses)
- `--format=json`: Machine-readable JSON. Large integers (`chainSelector`, amounts, fees) are
  plain JSON numbers and lose precision in JavaScript's `JSON.parse`. Use `jsonParse` from
  `@chainlink/ccip-sdk`, or see
  [Reading JSON Output](https://docs.chain.link/ccip/tools/cli/guides/reading-json-output).
- `--no-api`: Disable CCIP API integration (fully decentralized mode, RPC-only)
- `--chain-selectors`: Add chains missing from the bundled selector table (see
  [Local devnets and unbundled chains](#local-devnets-and-unbundled-chains))
- `--api=<url>`: Use a custom CCIP API URL instead of the default `api.ccip.chain.link`

**Environment variable prefix:** All CLI options can be set via environment variables using the
`CCIP_` prefix. For example:

- `CCIP_API=false` → same as `--no-api`
- `CCIP_API=https://custom-api.example.com` → same as `--api=https://custom-api.example.com`
- `CCIP_VERBOSE=true` → same as `--verbose`
- `CCIP_FORMAT=json` → same as `--format=json`

### `send`

```sh
ccip-cli send \
    --source ethereum-testnet-sepolia \
    --dest ethereum-testnet-sepolia-arbitrum-1 \
    --router 0x0BF3dE8c5D3e8A2B34D2BEeB17ABfCeBaf363A59 \
    --receiver 0xAB4f961939BFE6A93567cC57C59eEd7084CE2131 \
    --data 'hello world' \
    --gas-limit 300000 \
    --fee-token 0x779877A7B0D9E8603169DdbD7836e478b4624789 \
    --transfer-tokens 0xFd57b4ddBf88a4e07fF4e34C487b99af2Fe82a05=0.1
```

Sends a CCIP message from source to destination chain.

**Required options:**

| Option     | Alias | Description                                    |
| ---------- | ----- | ---------------------------------------------- |
| `--source` | `-s`  | Source chain (chainId, selector, or name)      |
| `--dest`   | `-d`  | Destination chain (chainId, selector, or name) |
| `--router` | `-r`  | Router contract address on source              |

**Message options:**

| Option                      | Alias   | Description                                                                                 |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------- |
| `--receiver`                | `--to`  | Receiver address; defaults to sender if same chain family                                   |
| `--data`                    |         | Data payload (non-hex = UTF-8 encoded)                                                      |
| `--gas-limit`               | `-L`    | Gas limit for receiver callback (default: ramp config)                                      |
| `--estimate-gas-limit`      |         | Auto-estimate with % margin; conflicts with `--gas-limit`                                   |
| `--allow-out-of-order-exec` | `--ooo` | Skip sender nonce enforcement (v1.5+ lanes)                                                 |
| `--extra`                   | `-x`    | Extra args as `key=value` (parsed as JSON with bigint support; repeated keys become arrays) |

**Token options:**

| Option              | Alias | Description                                             |
| ------------------- | ----- | ------------------------------------------------------- |
| `--fee-token`       |       | Pay fee in ERC20 (default: native token)                |
| `--transfer-tokens` | `-t`  | Token transfers as `token=amount` (e.g., `0xToken=0.1`; decimals are read from the token, else its pool, else the chain family default — no input needed) |
| `--approve-max`     |       | Approve max allowance instead of exact                  |

**Utility options:**

| Option            | Alias | Description                                                   |
| ----------------- | ----- | ------------------------------------------------------------- |
| `--only-get-fee`  |       | Print fee and exit                                            |
| `--only-estimate` |       | Print gas estimate and exit (requires `--estimate-gas-limit`) |
| `--wait`          |       | Wait for execution on destination                             |
| `--wallet`        | `-w`  | Wallet (ledger[:index] or private key)                        |

**Solana/Sui options:**

| Option             | Description                                                   |
| ------------------ | ------------------------------------------------------------- |
| `--token-receiver` | Solana token receiver if different from program               |
| `--account`        | Solana accounts (append `=rw` for writable) or Sui object IDs |

### `show` (default command)

```sh
ccip-cli [show] <tx_hash_or_message_id> [--log-index num] [--wait]
```

Accepts a transaction hash or CCIP message ID (both are 32-byte hex strings). When given a tx hash,
it looks for `CCIPSendRequested` (<=v1.5) or `CCIPMessageSent` (>=1.6) events in the transaction,
trying every available RPC and using the first network to respond. When the CCIP API is enabled
(default), it also tries to look up the input as a message ID via the API; whichever resolves first
wins.

If more than one CCIP message request is present in a transaction, the user is prompted to select
one from a list, with some basic info on the screen.
The `--log-index` option allows to pre-select a request non-interactively.

`--wait` watches for execution on the destination chain instead of exiting after showing current state.

If an RPC for dest is also available, scans for the CommitReport for this request, and Execution
Receipts until a `success` receipt or latest block is hit.

### `manual-exec`

```sh
ccip-cli manual-exec <tx-hash-or-id> [--log-index num] [--gas-limit num] [--tokens-gas-limit num] [--wallet wallet]
```

Try to manually execute the message identified by a source transaction hash or CCIP message ID (32-byte hex).
When a message ID is provided and the API is available (default), execution inputs are fetched from the CCIP API,
removing the need for source chain RPC access. If more than one message is found, user is prompted
same as with `show` command above. `--log-index` allows pre-selecting a message non-interactively.

`--gas-limit` (aliases `-L`, `--compute-units`) allows to override the exec limit for this message
(in the OffRamp, not transaction, which is always estimated). `--gas-limit=0` default re-uses limit
specified in original request.

`--tokens-gas-limit` allows to override the gas limit for the token pool operations, if any.

`--estimate-gas-limit` option will try to estimate automatically the gas limit override for the
message execution, based on the current state of the network. That's only for main `ccipReceive`
exec callback. Tokens gas limit override estimation is not supported for estimation.

#### Solana Special Cases

`--force-buffer` to force using a buffer for messages too large to fit in a single transaction

`--force-lookup-table` creates a lookup table for all the accounts used in the message, to fit in
the transaction.

A CCIP 2.0 message signs its receiver's compute budget, and the Solana OffRamp has no override for
it: `--estimate-gas-limit` only reports the estimate, and warns if it exceeds the signed budget.
`--tx-gas-limit` sets the execute transaction's compute budget, not the receiver's.

If a solana message fails serialization, it's recommended to try with buffer first, then with lookup
table. The former gets auto-cleared upon successful execution, while the latter is deactivated, and
needs a grace period (~513 slots) to be closed.
`--clear-leftover-accounts` resets a buffer left by an aborted attempt, and after a successful
execution scans the wallet's recent transactions for leftover buffers and lookup tables to close
(which can be slow on a rate-limited RPC).

#### Sui Special Cases

`--receiver-object-ids` specifies receiver object IDs required for Sui execution (e.g., `--receiver-object-ids 0xabc... 0xdef...`).

#### Canton Special Cases

Canton requires a config file with connection parameters via `--canton-config <path>`.

**Config file format (JSON):**

```json
{
  "apiType": "json",
  "apiUrl": "https://ledger.example.com/api/json",
  "chainId": "canton:testnet",
  "party": "sender::1220...",
  "ccipParty": "ccip::1220...",
  "auth": {
    "type": "clientCredentials",
    "authUrl": "https://auth.example.com/oauth2/default"
  },
  "externalEdsUrlsByOwner": {
    "owner::1220...": "https://external-eds.example.com",
    "{party}": "https://eds.example.com/{party}",
    "*": ["https://eds-1.example.com", "https://eds-2.example.com"]
  },
  "indexerUrl": "https://indexer.example.com"
}
```

Set `CANTON_CLIENT_ID` and `CANTON_CLIENT_SECRET` env vars for the `clientCredentials` flow, or use `"jwt": "eyJ..."` in place of the `auth` block for a pre-obtained token.

> [!NOTE]
> The top-level `jwt` field is shorthand for `auth: { type: "static", jwt }` — both are equivalent. If both are present, `jwt` takes precedence.

**CLI-only fields** (used by the CLI to build its Canton provider; the SDK never sees them):  
**Required:** `apiType` (`json`), `apiUrl`, `chainId` (CAIP-2, e.g. `canton:testnet`), `party` — plus either `jwt` (pre-obtained token) or `auth` (OIDC config, see below)  
**Optional:** `jwt`, `auth`

**SDK fields** (forwarded to the SDK's `CantonConfig`):  
**Optional:** `ccipParty`, `disableAutomaticContractCreation`, `externalEdsUrlsByOwner`, `externalTokenStandardUrlsByOwner`, `indexerUrl`, `defaultSendGasLimit`, `ccvs`

> [!NOTE]
> The SDK's `provider` field is not user-configurable — the CLI constructs it from `apiType`/`apiUrl`/`chainId`/`party`/`jwt` and passes it to the SDK.

`ccipParty` (CCIP operator party) is optional: when set it overrides the network's default CCIP owner party; when omitted the chain default is used.

`externalEdsUrlsByOwner` and `externalTokenStandardUrlsByOwner` map an owner/admin party to the EDS / Token Standard API base URL respectively, merged over (and overriding, per key) the SDK's built-in per-network defaults. Both support the same keys:

- **Party ID** (e.g. `owner::1220...`): dedicated base URL for that party
- **`{party}`**: URL template applied to any party without an explicit entry — the `{party}` placeholder is replaced with the resolved party, for URLs that embed the party (e.g. `https://eds.example.com/{party}`)
- **`*`**: plain fallback used when the party cannot be determined (e.g. an opaque hashed instance address)

An `externalEdsUrlsByOwner` value may also be a list of URLs in failover order: a request that hits a network error, a 10s timeout or a 5xx response is retried on the next URL (4xx responses are returned as is). Built-in testnet defaults already fail over across the EDS hosts.

> [!NOTE]
> Token Standard base URLs ship with built-in per-network defaults: parties without an explicit entry resolve to a `{party}`-templated DA Registry URL (e.g. `https://api.utilities.digitalasset.com/api/token-standard/v0/registrars/{party}` on mainnet), so no configuration is needed for DA Registry instruments. Use `externalTokenStandardUrlsByOwner` to override.

#### Canton authentication

The `auth` object supports three flows. The `static` flow wraps a pre-obtained JWT (equivalent to the top-level `jwt` field); `clientCredentials` and `authorizationCode` obtain a JWT automatically via [OpenID Connect (OIDC)](https://openid.net/connect/):

| `auth.type`           | Use case                         | Required fields                          |
| --------------------- | -------------------------------- | ---------------------------------------- |
| `static`              | Pre-obtained JWT                 | `jwt`                                    |
| `clientCredentials`   | Machine-to-machine (CI/CD)       | `authUrl`, `clientId`†, `clientSecret`†  |
| `authorizationCode`   | Interactive browser login (PKCE) | `authUrl`, `clientId`†                   |

† `clientId` and `clientSecret` may be omitted from the config file and resolved from `CANTON_CLIENT_ID` / `CANTON_CLIENT_SECRET` env vars. **Keep secrets in env vars, not in config files.**

```json
{
  "party": "sender::1220...",
  "ccipParty": "ccip::1220...",
  "auth": {
    "type": "clientCredentials",
    "authUrl": "https://auth.example.com"
  }
}
```

```bash
export CANTON_CLIENT_ID="my-client-id"
export CANTON_CLIENT_SECRET="my-client-secret"
```

When `auth` is set, the CLI resolves a JWT upfront (before connecting to the ledger) via the SDK's runtime-agnostic OAuth 2.0 protocol helpers (backed by [`oauth4webapi`](https://github.com/panva/oauth4webapi)). For `clientCredentials` and `authorizationCode`, the CLI injects a `() => Promise<string>` getter as `jwt` so tokens are refreshed automatically per request. If both `jwt` and `auth` are present, `jwt` takes precedence.

> [!NOTE]
> The `authorizationCode` flow is orchestrated by the CLI: it starts a local callback server (`node:http`) and opens the default browser (`open`/`xdg-open`). These Node-specific steps live in the CLI, not the SDK, so the SDK stays runtime-agnostic (no `node:*` imports) and can be embedded in web/Electron apps. Web embedders compose the SDK's protocol helpers (`buildAuthorizationRequest`, `validateAuthorizationCallback`, `exchangeAuthorizationCode`) with their own redirect/callback handling.

#### Example

```sh
ccip-cli manual-exec 0xafd36a0b99d5457e403c918194cb69cd070d991dcbadc99576acfce5020c0b6b \
  --wallet ledger \
  --compute-units 500000 \
  --force-buffer \
  --clear-leftover-accounts
```

### `parse`

```sh
ccip-cli parse 0xbf16aab6000000000000000000000000779877a7b0d9e8603169ddbd7836e478b4624789

Error: EVM2EVMOnRamp_1.2.0.UnsupportedToken(address)
Args: { token: '0x779877A7B0D9E8603169DdbD7836e478b4624789' }
```

Attempts to parse function call data, error and revert reasons for CCIP contracts. Supports hex (EVM), base64 (Solana), and other chain-specific formats.

It'll recursively try to decode `returnData` and `error` arguments.

### `get-supported-tokens`

```sh
ccip-cli get-supported-tokens --network <network> --address <address> [--token <token>]
```

List supported tokens in a given Router/OnRamp/TokenAdminRegistry, or show info about a specific token/pool.

**Required options:**

| Option      | Alias | Description                                                 |
| ----------- | ----- | ----------------------------------------------------------- |
| `--network` | `-n`  | Source network: chainId or name                             |
| `--address` | `-a`  | Router/OnRamp/TokenAdminRegistry/TokenPool contract address |

**Optional:**

| Option         | Alias | Description                                                             |
| -------------- | ----- | ----------------------------------------------------------------------- |
| `--token`      | `-t`  | Token address to query (pre-selects from list if address is a registry) |
| `--fee-tokens` |       | List fee tokens instead of transferable tokens                          |

#### Examples

```sh
# List all supported tokens from a router
ccip-cli get-supported-tokens -n ethereum-mainnet -a 0x80226fc0Ee2b096224EeAc085Bb9a8cba1146f7D

# Get details for a specific token
ccip-cli get-supported-tokens -n ethereum-mainnet -a 0x80226fc0Ee2b096224EeAc085Bb9a8cba1146f7D -t 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48

# Query a token pool directly
ccip-cli get-supported-tokens -n ethereum-mainnet -a 0xTokenPoolAddress
```

#### Output Format Options

- `--format pretty` (default): Human-readable output
- `--format log`: Basic console logging
- `--format json`: Machine-readable JSON

### `token`

```sh
ccip-cli token --network <network> [--holder <address|wallet>] [--token <token>]
```

Query native or token balance for an address.

**Required options:**

| Option      | Alias | Description                                                      |
| ----------- | ----- | ---------------------------------------------------------------- |
| `--network` | `-n`  | Network: chainId or name (e.g., ethereum-mainnet, solana-devnet) |

**Optional:**

| Option     | Alias | Description                                                                                    |
| ---------- | ----- | ---------------------------------------------------------------------------------------------- |
| `--holder` | `-H`  | Address to query (default: address of the wallet)                                              |
| `--wallet` | `-w`  | [Wallet](#wallet) to read the address from, without `--holder` (default: wallet from env vars) |
| `--token`  | `-t`  | Token address (omit for native token balance)                                                  |

#### Examples

```sh
# Native ETH balance
ccip-cli token -n ethereum-mainnet -H 0x1234...abcd

# ERC-20 token balance
ccip-cli token -n ethereum-mainnet -H 0x1234...abcd -t 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48

# Solana native SOL balance
ccip-cli token -n solana-devnet -H EPUjBP3Xf76K1VKsDSc6GupBWE8uykNksCLJgXZn87CB

# Native ETH balance of the first Ledger account
ccip-cli token -n ethereum-mainnet --wallet ledger
```

### `lane-latency`

```sh
ccip-cli lane-latency <source> <dest> [--api=<url>] [--block-confirmations=<n>]
```

Query real-time lane latency between source and destination chains using the CCIP API.

**Arguments:**

| Argument   | Description                                      |
| ---------- | ------------------------------------------------ |
| `<source>` | Source network (chainId, selector, or name)      |
| `<dest>`   | Destination network (chainId, selector, or name) |

**Options:**

| Option                        | Description                                                  |
| ----------------------------- | ------------------------------------------------------------ |
| `--api`                       | Custom CCIP API URL (default: https://api.ccip.chain.link)   |
| `--block-confirmations`, `-c` | Number of block confirmations to use for latency calculation |

> **Note:** This command requires CCIP API access and respects the `--no-api` flag.

#### Example

```sh
ccip-cli lane-latency ethereum-mainnet arbitrum-mainnet
```

## Supported Chains

| Chain Family | Status    | Notes                                     |
| ------------ | --------- | ----------------------------------------- |
| EVM          | Supported | Full functionality                        |
| Solana       | Supported | Full functionality                        |
| Aptos        | Supported | Full functionality                        |
| Sui          | Partial   | Manual execution only                     |
| TON          | Partial   | No token pool/registry queries            |
| Canton       | Partial   | Requires config file; no fee/balance APIs |

## Related

- [CLI Documentation](https://docs.chain.link/ccip/tools/cli/) - Full CLI documentation
- [@chainlink/ccip-sdk](https://www.npmjs.com/package/@chainlink/ccip-sdk) - TypeScript SDK
- [CCIP Official Docs](https://docs.chain.link/ccip) - Protocol documentation
- [CCIP Directory](https://docs.chain.link/ccip/directory) - Router addresses
