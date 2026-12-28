# Contributing

For project overview and architecture, see the [documentation](docs/index.md).

## Prerequisites

- Node.js v24+
- npm

## Quick Start

```bash
npm ci           # Install dependencies
npm run test:unit  # Unit tests only (no network access; integration/e2e/fork excluded)
npm run test:live # Run integration, e2e, and fork tests only
npm test         # Run all tests (unit + integration + e2e + fork)
npm run check   # Lint + typecheck
```

## Quality Gates

Run before submitting a PR:

```bash
npm run lint        # Oxfmt + Oxlint
npm run typecheck   # TypeScript validation
npm run test:unit   # Unit tests only with coverage
npm run test        # All tests with coverage
npm run build       # Full build
```

CI keeps `build-and-test` as the required check. It builds the packages, runs `npm run check`, and reports unit test coverage.

The separate `live-network-tests` job runs integration, e2e, and fork tests. Its failures do not block pull requests. Check that job's log for results. The job has a 25-minute limit. The live test runner exits after tests and hooks finish, even if an RPC socket stays open.

TypeScript 7 provides the `tsc` compiler used by the SDK, CLI, and docs
typechecks. The root `typescript` alias points to the official TypeScript 6
compatibility package because TypeDoc still requires TypeScript's classic API;
this bridge can be removed when TypeDoc supports TypeScript 7.

### Dependency overrides and accepted advisories

The root `package.json` `overrides` block pins transitive dependencies. Keep it minimal.
Each entry must still change resolution. Use `npm audit` and `npm ls` to test that. An
entry that no longer changes resolution only makes the tree semver-inconsistent; `npm ls`
then reports `invalid`.

Prefer stable releases that are at least 10 days old. Permit a newer release only when it
carries an audit fix. Record the reason for each exception.

**Retained overrides**

- **Version pins** — `tar`, `protobufjs` (under `@ledgerhq/hw-app-canton`), `postcss`,
  `uuid`, `yaml@1`, `serialize-javascript`, `toml`, `ws@8`, `tmp`, `jayson`,
  `postcss-selector-parser`, and `test-exclude` (`glob`, `minimatch`).
  `openapi-to-postmanv2` pins `js-yaml` to the 4.x line from `4.3.2`, the first patched
  release. Prefer a range over an exact pin so later patches flow in.
- **Ledger compatibility** — `@ledgerhq/hw-transport` forces `6.37.0` across the CLI's Ledger dependencies.
  The current app releases pin `6.36.1`; the deprecated HID transport pins `6.35.5`.
  Those versions select incompatible `LocalTracer` types through different `@ledgerhq/logs` versions.
  The override aligns all transports with `logs@6.20.0`. Do not replace it with type casts.
  The CLI uses Aptos `6.40.0`, Canton `0.16.0`, and Solana `7.13.0` Ledger apps.
  These apps and transport `6.37.0` are approved exceptions to the 10-day preference.
  Remove the override when compatible upstream releases no longer pin older transports.
- **Line swap** — `tinypool` forces the 2.x line over `@docusaurus/core`'s `^1`. The
  advisory covers all of 1.x, and the fix landed in `2.1.2`. The docs build exercises the
  swap.
- **OpenZeppelin line** — a nested override under `@arbitrum/nitro-contracts` moves its
  plain `@openzeppelin/contracts` and `@openzeppelin/contracts-upgradeable` to `4.9.6`.
  This also covers the nested upgrade executor. The version-named OZ packages stay fixed;
  do not bump those.
- **TON validation** — `@ton/ton` uses `zod@4.6.7`. Zod 4.6.6 fixes the unbounded-collection
  advisory, and TON 16.3.0 accepts the updated schema behavior. Unit tests cover the TON paths.
- **Fork swap** — `bigint-buffer` maps to `@trufflesuite/bigint-buffer@1.1.10`. The
  original `<=1.1.5` has a buffer overflow, and its native build no longer compiles.
- **The faker stub** — `postman-collection` pins `@faker-js/faker@5.5.3` and reads the
  pre-v8 API at import time. Every release that fixes GHSA-qxc2-j82w-r537 (`>=10.5`)
  dropped that API. The override points that one dependency at
  [`scripts/vendor/faker-postman-stub`](scripts/vendor/faker-postman-stub), a no-op
  stand-in. The docs pipeline never evaluates a Postman dynamic variable, so the stub is
  inert.

**Removed overrides**

- `braces`: GHSA-vfj7-8cjw-p6xm was withdrawn on 2026-10-23. Upstream `3.0.3` replaces
  the vendored guard. The root `fill-range` devDependency is no longer necessary.
- `image-size`: Docusaurus accepts patched upstream releases without an override.
  The lockfile selects `2.1.0`, which provides the CJS `./fromFile` entry.
  Release `2.0.3` and later fix the parser DoS. The fork is no longer necessary.

The old `stream-json` acceptance is also gone; that advisory is not in the current audit.

**Accepted advisories**

After the 2026-11-20 dependency bump, `npm audit` reports 27 findings:
18 low, 8 moderate, and 1 high. The earlier audit reported 32 findings.

- `elliptic` (low, GHSA-848j-6mx2-7j84) — `6.6.1` is the newest release, so no patched
  version exists. It reaches the CLI through `ethers` v5
  (`@ethers-ext/signer-ledger` → `@ledgerhq/hw-app-eth` → `@ethersproject/*`).
  The remaining low findings follow this chain.
- The version-named `@openzeppelin/contracts-4.7.3`, `-4.8.3`, and `-5.3.0` packages remain
  vulnerable. Policy keeps these names and versions unchanged. They are the only high finding.
  `@chainlink/contracts` and `@chainlink/contracts-ccip` stay moderate through those aliases.
  This repo consumes only vendored ABIs and never compiles or deploys the affected Solidity.
- `typedoc@0.28.20` → `minimatch@10.2.6` (GHSA-g3hv-75wg-m249) — the fix is `11.0.1`, but
  it removes the public `Minimatch#matchOne` API and breaks the docs build. Keep the
  compatible 10.x line until TypeDoc supports minimatch 11.

`npm ls --all` still reports the intentional faker stub as `invalid`.
It also reports two optional-peer mismatches: Solana codecs expect TypeScript 5, and `ws@7` expects `utf-8-validate@5`.
The root provides TypeScript 6 and `utf-8-validate@6`. No required dependency is missing.
Typechecks, unit tests, and the documentation build pass with this tree.
The TON override and the documentation build are the checks for the two compatibility overrides.

## Test Suite Layout

Test files are classified by filename suffix:

| Suffix                  | Category                                       | Included in `test:unit` |
| ----------------------- | ---------------------------------------------- | ----------------------- |
| `*.test.ts`             | Unit — mocked, no network access               | ✅                      |
| `*.integration.test.ts` | Integration — live RPCs / staging API          | ❌                      |
| `*.e2e.test.ts`         | End-to-end — CLI spawned against live networks | ❌                      |
| `*.fork.test.ts`        | Fork — anvil/surfpool forking live state       | ❌                      |

A bare `integration.test.ts` (e.g. `src/evm/integration.test.ts`) is recognized as integration exactly like `logs.integration.test.ts` — the suffix is what matters, and `fork.test.data.ts` is a data helper, not a test.

### CCIP version fixtures

- Use an operational lane for live fee quotes and forked sends. Check the [CCIP Directory](https://docs.chain.link/ccip/directory) or [CCIP API](https://api.ccip.chain.link/v2/lanes) before you select one.
- Check the OnRamp version, not the router version. Keep pre-v2 quote tests for routes that still use them.
- Pin the original message or ramp for historical reads and manual execution. Do not use the current lane version to interpret an old message.
- Test the TokenPool version separately. A v2 lane can use a legacy TokenPool.

### Networked tests and the `useResource` lock

`node --test` runs every test file concurrently, so networked suites that share public RPC endpoints would trip their rate limiters. Each networked suite instead declares the networks it talks to with an OS-level lock:

```ts
import { useResource } from "../../../scripts/useResource.ts";

// Module top-level: the suite's tests do not start before every lock is held.
// Right for suites that use the same networks throughout.
await useResource(["sepolia", "fuji"]);
```

Suites whose describe blocks touch DIFFERENT networks hold each network only for the block that needs it, so unrelated blocks don't queue other suites on networks they aren't even using:

```ts
import { useResourceForDescribe } from "../../../scripts/useResource.ts";

describe("EVM to Solana", () => {
  useResourceForDescribe(["base-sepolia", "solana-devnet"]);
  // tests...
});
```

Follow these rules when moving fixtures or adding suites:

- **Lock exactly what you touch.** An e2e CLI invocation races every `--rpc` endpoint of its fixture's chains, so pass only those chains' endpoints and lock only those networks. Overshooting (locking a network you never reach) serializes other suites for nothing; undershooting (reaching a network you never locked) reintroduces the rate-limit contention the locks exist to prevent.
- **Acquire related locks together.** Take one lock set per block. Do not wait for another lock while holding part of the set. Use `api` for the production CCIP API and `api-staging` for the staging CCIP API.
- **Prefer uncontended chains for new fixtures.** sepolia/fuji are held by several suites; quieter lanes (see `e2e-helpers.test.ts` endpoint groups and the fixtures in the existing suites) keep a suite parallel with everything else. Verify reachability from CI, not just locally — some public gateways answer residential IPs but hang from datacenter egress.

Each network tag is a directory in a well-known lock root (`<tmpdir>/ccip-tools-ts-network-locks`), created atomically with `fs.mkdir`, so exactly one test process holds a tag at a time. The filesystem is the queue: when a suite finishes, its tags release and the next suite waiting on them starts immediately — there is no batch/round scheduling. Locks auto-release on process exit; crashed holders are detected by pid liveness (or owner-file age) and self-heal on the next acquisition.

Locks are per-machine, so all networked suites must run inside a single CI job/runner. The `test:live` script runs both workspaces in one root-level `node --test` invocation — the locks arbitrate across workspaces exactly as they do within one. That script also raises `--test-concurrency` above the default (`availableParallelism - 1`): on CI's 4-vCPU runners the default would be 3 file slots for the entire tree, and a suite waiting on a lock occupies its slot while it waits, so the extra slots are what let lock-queued suites overlap. Configure via env:

| Variable                  | Effect                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| `NETWORK_LOCK_DIR`        | Lock root directory (default: `<os.tmpdir()>/ccip-tools-ts-network-locks`)               |
| `NETWORK_LOCK_TIMEOUT_MS` | Max wait for all locks before failing (default: 60 min)                                  |
| `NETWORK_TEST_TIMINGS=1`  | Log lock wait and hold times, plus RPC probe and selection times. CI sets this variable. |

### RPC endpoint env vars

Every networked suite resolves its endpoints from one env var per network, named after it. A value may hold several endpoints for the same network, comma-separated — the e2e suites race them per chain, single-chain suites take the first. Unset variables resolve to the keyless public defaults centralised in [`scripts/test-endpoints.ts`](scripts/test-endpoints.ts), so locally you only set what you want to override.

Suites that would otherwise bind a single endpoint race their candidates with a health probe instead (`raceRpcEndpoint`), and that race always keeps the network's public defaults as a fallback tier behind whatever the env var configures: a secret that has gone dead (rotated key, exhausted quota) then costs the race nothing instead of failing the suite outright.

| Variable                                                                                                                                  | Network                 |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `RPC_SEPOLIA`                                                                                                                             | Ethereum Sepolia        |
| `RPC_BASE_SEPOLIA` / `RPC_ARBITRUM_SEPOLIA` / `RPC_OPTIMISM_SEPOLIA`                                                                      | L2 Sepolia testnets     |
| `RPC_FUJI`                                                                                                                                | Avalanche Fuji          |
| `RPC_BSC_TESTNET`                                                                                                                         | BNB Smart Chain testnet |
| `RPC_APTOS_TESTNET` / `RPC_SOLANA_DEVNET` / `RPC_SUI_TESTNET` / `RPC_TON_TESTNET` / `RPC_HEDERA_TESTNET` / `RPC_ROBINHOOD_TESTNET` / `RPC_STELLAR_TESTNET` | Non-EVM testnets        |
| `RPC_ETHEREUM_MAINNET` / `RPC_BASE_MAINNET` / `RPC_POLYGON_MAINNET` / `RPC_GNOSIS_MAINNET` / `RPC_MONAD_MAINNET` / `RPC_ARBITRUM_MAINNET` | Mainnets                |
| `RPC_BSC_MAINNET`                                                                                                                         | BNB Smart Chain mainnet |

In CI these are wired to GitHub secrets of the same names (see the `Run tests with coverage` step in `.github/workflows/ci.yml`). Unset secrets fall back to the public defaults — set one when a keyed or faster endpoint is wanted: CI runners share an egress IP whose keyless per-IP budgets (toncenter, BlockVision) are exhausted quickly, and the suites’ retry ladders turn that throttling into wall time.

Secret hygiene: endpoint URLs are never logged with credentials — the SDK redacts them from all debug/error output (`redactEndpointUrl`: query strings dropped, long path segments masked) — and the uploaded coverage artifact is trimmed to the c8 table before upload, because Actions’ `***` masking covers the job-log view but not downloaded artifacts.

## Fork Tests

Fork tests exercise the SDK against real chain state. They use [Anvil](https://book.getfoundry.sh/reference/anvil/) (via the `prool` library) to fork live testnets (Sepolia, Fuji) and run SDK methods against real CCIP messages — decoding, fee estimation, sending, manual execution, etc.

### Prerequisites

- **Anvil** — install [Foundry](https://getfoundry.sh/). If `anvil` is not on your `PATH`, fork tests are automatically skipped.

### Running

Fork tests run as part of `npm test`. You can control their behaviour with environment variables:

| Variable                    | Effect                                                                            |
| --------------------------- | --------------------------------------------------------------------------------- |
| `SKIP_INTEGRATION_TESTS=1`  | Skip fork tests entirely                                                          |
| `RPC_SEPOLIA=<url>`         | Custom Sepolia RPC (default: public node)                                         |
| `RPC_FUJI=<url>`            | Custom Fuji RPC (default: public node)                                            |
| `RUN_HIGH_RPC_LOAD_TESTS=1` | Enable tests that scan wide block ranges (slow, may hit rate limits on free RPCs) |
| `VERBOSE=1`                 | Enable debug logging                                                              |

```bash
# Run everything including fork tests
npm test

# Skip fork tests
SKIP_INTEGRATION_TESTS=1 npm test

# Run with custom RPCs and verbose output
RPC_SEPOLIA=https://my-sepolia.example.com VERBOSE=1 npm test
```

### Test data

Fork tests use curated real testnet CCIP messages defined in [`ccip-sdk/src/evm/fork.test.data.ts`](ccip-sdk/src/evm/fork.test.data.ts). Each entry is a `ForkTestMessage` with a message ID, transaction hash, expected status, protocol version, and a short description.

To add a new test message, append an entry to the appropriate lane array (e.g. `SEPOLIA_TO_FUJI`, `FUJI_TO_SEPOLIA`) with the real on-chain data. Pick messages with stable, terminal statuses (`Success`, `Failed`) so they don't change as the chain advances.

## Error Handling

The SDK defines specialized `CCIPError` classes in `ccip-sdk/src/errors/`. Never throw generic `Error`.

```
CCIPError (base)
├── code: CCIPErrorCode         # Machine-readable
├── message: string             # Human-readable
├── context: Record<...>        # Structured data
├── isTransient: boolean        # Retry hint
├── retryAfterMs?: number       # Retry delay
└── recovery?: string           # Actionable fix
```

| Scenario             | Error Class                    |
| -------------------- | ------------------------------ |
| Chain not found      | `CCIPChainNotFoundError`       |
| Invalid input        | `CCIPArgumentInvalidError`     |
| Transaction pending  | `CCIPTransactionNotFoundError` |
| Message not in batch | `CCIPMessageNotInBatchError`   |
| HTTP/RPC failure     | `CCIPHttpError`                |
| Not implemented      | `CCIPNotImplementedError`      |
| Interactive required | `CCIPInteractiveRequiredError` |

To add a new error type:

1. `codes.ts` - Define the error code
1. `specialized.ts` - Create the error class
1. `recovery.ts` - Add recovery hints (actionable fix suggestions)
1. `index.ts` - Export the new class

Oxlint enforces `CCIPError` usage. Generic `throw new Error()` fails linting.

## Cross-Platform Portability

The SDK runs in **Node.js** (CLI, scripts) and **browsers** (frontend apps). All code must work in both environments.

### Quick Reference

| Do                                 | Don't                             |
| ---------------------------------- | --------------------------------- |
| `import { Buffer } from 'buffer'`  | Use `Buffer` as global            |
| `globalThis.fetch(url)`            | `import fetch from 'node-fetch'`  |
| `import { x } from 'ethers'`       | `import { x } from 'node:crypto'` |
| ES module syntax (`import/export`) | CommonJS (`require()`)            |

### Rules

1. **Always import `Buffer`** - Node.js has `Buffer` as a global; browsers don't. Always use explicit import:

   ```typescript
   import { Buffer } from "buffer";

   // Now safe to use in browser and Node.js
   const bytes = Buffer.from(data, "hex");
   ```

2. **Use `globalThis.fetch`** - Available in Node.js 18+ and all browsers. Never use `node-fetch` or `http`/`https` modules:

   ```typescript
   // ✅ Cross-platform
   const response = await globalThis.fetch(url);

   // ❌ Node.js only
   import fetch from "node-fetch";
   ```

3. **No `node:*` imports in production code** - Node.js built-in modules (`node:fs`, `node:crypto`, `node:path`) are not available in browsers. Use them only in test files (`.test.ts`):

   ```typescript
   // ✅ OK in test files
   import assert from "node:assert/strict";
   import { describe, it } from "node:test";

   // ❌ Never in production code (src/*.ts excluding tests)
   import { readFileSync } from "node:fs";
   ```

### Tree-Shaking

`package.json`'s `sideEffects` lists only `all-chains`, so frontend bundlers drop every chain family the app never references:

```typescript
// Only EVMChain is bundled and registered (Solana, Sui, TON, Aptos, Canton excluded)
import { EVMChain } from "@chainlink/ccip-sdk";

// Registers every family, also as a side-effect-only import
import "@chainlink/ccip-sdk/all";
```

Family-generic helpers (`decodeAddress`, `decodeExtraArgs`, `decodeMessage`, `getLeafHasher`, ...) dispatch through `supportedChains`, which only holds the classes that got bundled (an unused import is dropped; `supportedChains.SVM ??= SolanaChain` keeps and registers one); they throw `CCIPChainFamilyUnsupportedError`, with a `recovery` hint, for a family that isn't registered. Chain classes register themselves with the static block pattern documented in [Chain Registration](#chain-registration). `src/bundling.test.ts` bundles small apps with esbuild to check this behavior.

The Anchor 0.29 buffer-size workaround lives in per-instance coders (`sizedCoder`/`newProgram` in `solana/coder.ts`); never patch dependency prototypes, since bundlers may resolve another build (e.g. `browser`) of the package than a deep import does.

## Code Patterns

### Quick Reference

| Pattern                 | Rule                                                             | Example File                              |
| ----------------------- | ---------------------------------------------------------------- | ----------------------------------------- |
| Object Parameters       | Use `*Opts` types for methods with 3+ parameters                 | [chain.ts](ccip-sdk/src/chain.ts)         |
| Injectable Dependencies | Three-state: `undefined` (default) / instance / `null` (opt-out) | [chain.ts](ccip-sdk/src/chain.ts)         |
| TSDoc                   | Document public APIs with `@example` and `@throws`               | [api/index.ts](ccip-sdk/src/api/index.ts) |
| Const + Type            | Use `const X = {} as const` + `type X = typeof...` (not enums)   | [types.ts](ccip-sdk/src/types.ts)         |
| Named Exports           | No default exports; use barrel files                             | [index.ts](ccip-sdk/src/index.ts)         |
| Async Iteration         | Return `AsyncIterableIterator` for paginated results             | [chain.ts](ccip-sdk/src/chain.ts)         |
| Error Classes           | Extend `CCIPError`, never throw generic `Error`                  | [errors/](ccip-sdk/src/errors/)           |
| Factory Methods         | Use `static async fromUrl()` for async construction              | [evm/index.ts](ccip-sdk/src/evm/index.ts) |
| Memoization             | Cache expensive RPC calls with `memoize()`                       | [evm/index.ts](ccip-sdk/src/evm/index.ts) |
| Chain Registration      | Use `static { supportedChains[...] = this }`                     | [evm/index.ts](ccip-sdk/src/evm/index.ts) |

### Object Parameters

Prefer options objects over positional arguments for readability, extensibility, and self-documentation:

```typescript
// ✅ Good: Clear at call site, new optional fields don't break existing code
export type SendMessageOpts = {
  router: string
  destChainSelector: bigint
  message: AnyMessage & { fee?: bigint }
  approveMax?: boolean  // Adding this didn't break existing callers
}
async sendMessage(opts: SendMessageOpts & { wallet: unknown }): Promise<CCIPRequest>

// ❌ Avoid: Positional args are hard to read and break on new params
async sendMessage(router: string, dest: bigint, msg: AnyMessage, wallet: unknown, approveMax?: boolean)
```

### Injectable Dependencies (Three-State Pattern)

For optional dependencies, use a three-state pattern that enables features by default but allows explicit opt-out:

```typescript
export type ChainContext = {
  logger?: Logger                       // undefined → use console
  apiClient?: CCIPAPIClient | null      // undefined → create default, null → disable
}

// Constructor implementation (from chain.ts):
constructor(network: NetworkInfo, ctx?: ChainContext) {
  const { logger = console, apiClient } = ctx ?? {}
  this.logger = logger

  // Three-state initialization
  if (apiClient === null) {
    this.apiClient = null                              // Explicit opt-out
  } else if (apiClient !== undefined) {
    this.apiClient = apiClient                         // Use provided instance
  } else {
    this.apiClient = CCIPAPIClient.fromUrl(undefined, ctx)  // Default
  }
}
```

**Usage:**

```typescript
// Default: API enabled with production endpoint
const chain = await EVMChain.fromUrl(rpcUrl);

// Custom API endpoint
const api = CCIPAPIClient.fromUrl("https://staging.example.com");
const chain = await EVMChain.fromUrl(rpcUrl, { apiClient: api });

// Decentralized mode: no external API calls (100% on-chain)
const chain = await EVMChain.fromUrl(rpcUrl, { apiClient: null });
```

### TSDoc Guidelines

| Element              | Documentation Level                         |
| -------------------- | ------------------------------------------- |
| Public types/classes | Full description + `@example`               |
| Type properties      | Inline `/** comment */`                     |
| Public methods       | `@param`, `@returns`, `@throws`, `@example` |
| Private/internal     | Minimal or `@internal` tag                  |

````typescript
/**
 * Fetches estimated lane latency to a destination chain.
 *
 * @param destChainSelector - Destination CCIP chain selector
 * @returns Promise resolving to {@link LaneLatencyResponse}
 * @throws {@link CCIPApiClientNotAvailableError} if apiClient was disabled
 * @throws {@link CCIPHttpError} if API request fails
 *
 * @example
 * ```typescript
 * const latency = await chain.getLaneLatency(4949039107694359620n)
 * console.log(`ETA: ${Math.round(latency.totalMs / 60000)} min`)
 * ```
 */
async getLaneLatency(destChainSelector: bigint): Promise<LaneLatencyResponse>
````

### Type Definition Patterns

**Const objects + type extraction** (preferred over enums):

```typescript
// ✅ Good: Runtime values + type safety, tree-shakeable, no enum overhead
export const ChainFamily = {
  EVM: "EVM",
  Solana: "SVM",
  Aptos: "APTOS",
  Sui: "SUI",
  TON: "TON",
  Unknown: "UNKNOWN",
} as const;
export type ChainFamily = (typeof ChainFamily)[keyof typeof ChainFamily];

// Runtime: ChainFamily.EVM → 'EVM'
// Type: ChainFamily is 'EVM' | 'SVM' | 'APTOS' | 'SUI' | 'TON' | 'UNKNOWN'
```

**Discriminated unions with `_tag`** for runtime type narrowing:

```typescript
// Return type includes _tag for type narrowing at runtime
function decodeExtraArgs(
  data: BytesLike
):
  | (EVMExtraArgsV1 & { _tag: "EVMExtraArgsV1" })
  | (EVMExtraArgsV2 & { _tag: "EVMExtraArgsV2" })
  | undefined;

// Usage: narrow type based on _tag
const args = decodeExtraArgs(data);
if (args?._tag === "EVMExtraArgsV2") {
  console.log(args.allowOutOfOrderExecution); // TypeScript knows this exists
}
```

### Naming Conventions

| Element          | Convention                        | Example                                   |
| ---------------- | --------------------------------- | ----------------------------------------- |
| Files (modules)  | `kebab-case.ts` for multi-word    | `extra-args.ts`, `http-status.ts`         |
| Files (simple)   | `lowercase.ts`                    | `chain.ts`, `types.ts`, `index.ts`        |
| Classes          | `PascalCase`                      | `EVMChain`, `CCIPAPIClient`               |
| Types/Interfaces | `PascalCase` with semantic suffix | `SendMessageOpts`, `LogFilter`            |
| Functions        | `camelCase` starting with verb    | `encodeExtraArgs`, `getLogs`              |
| Constants        | `PascalCase` or `SCREAMING_CASE`  | `ChainFamily`, `DEFAULT_API_BASE_URL`     |
| Private methods  | `_underscore` prefix              | `_getProvider`, `_fetch`                  |
| Error classes    | `CCIP` prefix + `Error` suffix    | `CCIPHttpError`, `CCIPBlockNotFoundError` |

### Export Patterns

```typescript
// Named exports only, no default exports
export type { ChainContext, LogFilter } from "./chain.ts";
export { EVMChain } from "./evm/index.ts";
export { encodeExtraArgs } from "./extra-args.ts";
export * from "./errors/index.ts"; // Star export acceptable for errors
```

### Async Patterns

**AsyncIterableIterator** for paginated or streaming results:

```typescript
abstract getLogs(opts: LogFilter): AsyncIterableIterator<ChainLog>

// Consumer uses for-await-of
for await (const log of chain.getLogs({ startBlock: 1000 })) {
  console.log(log.transactionHash)
}
```

**Watch mode with cancellation** via the `watch` option:

```typescript
export type LogFilter = {
  // false/undefined: fetch once and return
  // true: poll continuously for new logs
  // Promise: poll until the promise resolves (cancellation)
  watch?: boolean | Promise<unknown>;
};

// Continuous polling until cancelled
const controller = new AbortController();
const cancel$ = new Promise((resolve) =>
  controller.signal.addEventListener("abort", resolve)
);

for await (const log of chain.getLogs({ watch: cancel$ })) {
  if (shouldStop) controller.abort(); // Stops iteration
}
```

### Factory Methods

Use `static async` factory methods instead of async constructors (which TypeScript doesn't support):

```typescript
export class EVMChain extends Chain<typeof ChainFamily.EVM> {
  // Private constructor - use factory methods
  constructor(
    provider: JsonRpcApiProvider,
    network: NetworkInfo,
    ctx?: ChainContext
  ) {
    super(network, ctx);
    this.provider = provider;
  }

  // Primary factory: from RPC URL
  static async fromUrl(url: string, ctx?: ChainContext): Promise<EVMChain> {
    return this.fromProvider(await this._getProvider(url), ctx);
  }

  // Secondary factory: from existing provider
  static async fromProvider(
    provider: JsonRpcApiProvider,
    ctx?: ChainContext
  ): Promise<EVMChain> {
    return new EVMChain(
      provider,
      networkInfo(Number((await provider.getNetwork()).chainId)),
      ctx
    );
  }
}
```

### Memoization

Cache expensive RPC calls using `micro-memoize` to avoid repeated network requests:

```typescript
import memoize from 'micro-memoize'

constructor(provider: JsonRpcApiProvider, network: NetworkInfo, ctx?: ChainContext) {
  super(network, ctx)

  // Memoize methods that make RPC calls
  this.typeAndVersion = memoize(this.typeAndVersion.bind(this))
  this.getTokenInfo = memoize(this.getTokenInfo.bind(this))

  // With options for fine-grained control
  this.getTransaction = memoize(this.getTransaction.bind(this), {
    maxSize: 100,        // Cache up to 100 entries
    maxArgs: 1,          // Only use first arg as cache key
  })

  this.getBlockTimestamp = memoize(this.getBlockTimestamp.bind(this), {
    async: true,
    maxSize: 100,
    forceUpdate: ([block]) => typeof block !== 'number' || block <= 0,  // Don't cache special blocks
  })
}
```

### Chain Registration

New chain classes must self-register using a static initialization block:

```typescript
import { Chain } from "../chain.ts";
import { ChainFamily } from "../networks.ts";
import { supportedChains } from "../supported-chains.ts";

export class MyChain extends Chain<typeof ChainFamily.MyChain> {
  // Auto-register when the module is evaluated; `??=` keeps a class registered before
  static {
    supportedChains[ChainFamily.MyChain] ??= MyChain;
  }

  static readonly family = ChainFamily.MyChain;
  static readonly decimals = 18; // Native token decimals

  // ... implementation
}
```

This enables dynamic chain discovery via `supportedChains[family]` and is required for CLI auto-detection. `supportedChains` is also the extension point for users: assigning a derived or custom class (`supportedChains[ChainFamily.EVM] = MyEVMChain`) makes every family-generic helper use it, so SDK code must dispatch through it too, never call another family's functions directly. Inside instance methods, call statics as `(this.constructor as typeof MyChain).method()`, and have static factories (`fromUrl`, `fromProvider`, ...) construct `new this(...)`, so subclass overrides apply. SDK code must also never use Anchor's `new Program`/`new BorshCoder` (the `ccip/restricted-syntax` lint rule enforces `newProgram`/`sizedCoder`).

## CLI Output Architecture

The CLI separates data from diagnostics following established CLI conventions (stdout for data, stderr for everything else):

- **`ctx.output`** writes to **stdout** — data only (JSON, tables, log-format results)
- **`ctx.logger`** writes to **stderr** — status, progress, warnings, errors, debug

This is unconditional. No format-dependent behavior. The type system enforces it — `ctx.logger` cannot write to stdout, `ctx.output` cannot write to stderr.

### Channel Reference

| Method                  | Destination                      | Use for                                                         |
| ----------------------- | -------------------------------- | --------------------------------------------------------------- |
| `ctx.output.write(...)` | always stdout                    | Data: JSON envelopes, log-format output, pretty section headers |
| `ctx.output.table(...)` | always stdout                    | Pretty-printed key-value tables                                 |
| `ctx.logger.info(...)`  | always stderr                    | Status/progress ("Waiting for...", "Fee:", "Sending...")        |
| `ctx.logger.warn(...)`  | always stderr                    | Warnings                                                        |
| `ctx.logger.error(...)` | always stderr                    | Errors                                                          |
| `ctx.logger.debug(...)` | always stderr (when `--verbose`) | Debug diagnostics                                               |

### Output Rules

1. **Never use `console.*` in command or provider code.** Use `ctx.output` for data, `ctx.logger` for diagnostics. The only exceptions are `index.ts` top-level error and debug handlers (no ctx available). Oxlint `no-console` rule enforces this.

2. **Data output uses `ctx.output.write()`**, not `ctx.logger.info()`. This includes JSON envelopes, log-format assignments (`'result =', data`), and pretty-mode section headers (`'Lane:'`, `'Fee Tokens:'`).

3. **Status/progress messages use `ctx.logger.info()`**. These are messages like `[Sent] Waiting for source chain finalization...` or `Fee: 0.001 ETH` (when continuing to send). They go to stderr so they never pollute piped output.

4. **Provider functions receive a `logger` parameter with `console` as default.** Use `logger: Logger = console` in the function signature, then call `logger.info(...)` directly.

### JSON Envelope Rule

`--format json` must emit exactly one JSON object to stdout via `ctx.output.write(JSON.stringify(...))`. `JSON.parse(stdout)` must work.

| Command                                  | Envelope shape                                           |
| ---------------------------------------- | -------------------------------------------------------- |
| `show`                                   | `{ request, attestations?, verifications?, receipts? }`  |
| `manual-exec`                            | `{ request, receipt }`                                   |
| `get-supported-tokens` (list)            | `{ feeTokens?, tokens }`                                 |
| `get-supported-tokens` (detail)          | `{ feeTokens?, ...tokenInfo, tokenPool, ...poolConfig }` |
| `get-supported-tokens --only-fee-tokens` | `{ feeTokens }`                                          |
| `parse`, `token`, `lane-latency`         | Single object (no envelope needed)                       |
| `search messages`                        | JSON array of results                                    |

All JSONs should be stringified with `jsonStringify`, to handle bigints and circular references.

### Format Switch Pattern

```typescript
const { output, logger } = ctx;

switch (argv.format) {
  case Format.log:
    output.write("result =", data); // stdout
    break;
  case Format.pretty:
    prettyTable.call(ctx, data); // stdout (via output.table)
    break;
  case Format.json:
    output.write(jsonStringify(data, 2)); // stdout
    break;
}

logger.info("Status message"); // stderr (all formats)
```

### Provider Logger Threading

Provider functions use the SDK `Logger` type (debug/info/warn/error — all stderr):

```typescript
export async function loadEvmWallet(
  provider: JsonRpcApiProvider,
  { wallet: walletOpt }: { wallet?: unknown },
  logger: Logger = console,
): Promise<Signer> {
  logger.info('Ledger connected:', ...)  // stderr
}
```

Command handlers pass `ctx.logger` when calling `loadChainWallet`:

```typescript
const [walletAddr, wallet] = await loadChainWallet(dest, argv, logger);
```

## CLI Argument Guidelines

The CLI follows established patterns from industry-standard CLIs (AWS, GCP, kubectl, docker) for argument design. These guidelines ensure consistency, usability, and maintainability.

### Positional vs Named Arguments

Use this decision rule when adding or modifying CLI commands:

| Condition                                     | Argument Type      | Rationale                                    |
| --------------------------------------------- | ------------------ | -------------------------------------------- |
| **>2 arguments**                              | Named (`--option`) | Too many positionals are hard to remember    |
| **Same data type** (two addresses, two paths) | Named (`--option`) | Prevents accidental swapping                 |
| **Single obvious identifier**                 | Positional         | Natural and concise (e.g., `show <tx-hash>`) |
| **Different types, ≤2 args**                  | Positional         | Visually distinct, intuitive order           |

**The "Swap Test":** If swapping two adjacent positional arguments produces valid syntax but incorrect behavior, use named arguments instead.

#### Examples

```bash
# ✅ Good: Single positional - obvious what it is
ccip-cli show <tx-hash>
ccip-cli parse <data>

# ✅ Good: Named args - two addresses could be swapped
ccip-cli send -s ethereum-sepolia -d arbitrum-sepolia -r 0x123...

# ❌ Bad: Two addresses as positionals - easy to swap by mistake
ccip-cli token <network> <holder> <token-address>

# ✅ Good: Named args prevent confusion
ccip-cli token --chain ethereum-sepolia --holder 0xAAA... --token 0xBBB...
```

### Required Named Arguments

yargs supports required named arguments via `demandOption: true`. This is standard practice in AWS, GCP, and Azure CLIs:

```typescript
.option('source', {
  alias: 's',
  type: 'string',
  demandOption: true,  // Makes --source required
  describe: 'Source chain: chainId, selector, or name',
})
```

### Alias Conventions

| Pattern         | Rule                                        | Example                                           |
| --------------- | ------------------------------------------- | ------------------------------------------------- |
| Short aliases   | Single lowercase letter for common options  | `-s` for `--source`, `-r` for `--router`          |
| Word aliases    | Intuitive words for frequently-used options | `--to` for `--receiver`                           |
| No alias        | For rarely-typed options (addresses, paths) | `--fee-token` with no short form                  |
| Avoid conflicts | Check global options before adding aliases  | Global `--rpc` exists, so don't use `-r` globally |

**Important:** Always check global options before adding aliases to command-specific options.

### Help Text Guidelines

1. **Start with the noun** - describe what the option represents, not what the user should do
2. **Include format hints** - mention expected format (chainId, selector, name)
3. **Note defaults** - if there's a default, mention it
4. **Disambiguate aliases** - when using case-sensitive aliases, note which is which

```typescript
// ✅ Good
describe: "Source chain: chainId, selector, or name";
describe: "Gas limit for receiver callback; defaults to ramp config";
describe: "Router contract address on source";

// ❌ Avoid
describe: "Specify the source chain"; // Starts with verb, less scannable
describe: "Gas limit"; // Too terse, no context
```

### Adding Examples

Use yargs `.example()` to show common usage patterns:

```typescript
.example([
  [
    'ccip-cli send -s ethereum-sepolia -d arbitrum-sepolia -r 0x0BF3... --only-get-fee',
    'Get fee estimate',
  ],
  [
    'ccip-cli send -s ethereum-sepolia -d arbitrum-sepolia -r 0x0BF3... --to 0xABC...',
    'Send message to specific receiver',
  ],
])
```

### Command Structure Template

```typescript
export const command = "mycommand"; // No positionals for >2 args or same-type args
export const describe = "Brief description of what the command does";

export const builder = (yargs: Argv) =>
  yargs
    // Required options first
    .option("required-option", {
      alias: "x",
      type: "string",
      demandOption: true,
      describe: "What this option represents",
    })
    // Optional options grouped by category
    .options({
      "optional-option": {
        alias: "o",
        type: "string",
        describe: "What this option represents (default: xyz)",
      },
    })
    // Validation
    .check((argv) => {
      // Custom validation logic
      return true;
    })
    // Examples
    .example([["ccip-cli mycommand -x value", "Description of example"]]);
```

### Validation

Use `.check()` for custom validation with helpful error messages:

```typescript
.check((argv) => {
  if (!argv.source) {
    throw new Error(
      'Missing required option: --source\n' +
      'Example: ccip-cli send --source ethereum-sepolia --dest arbitrum-sepolia --router 0x...'
    )
  }
  return true
})
```

### Reference: Current Command Patterns

| Command                                  | Pattern           | Rationale                                                  |
| ---------------------------------------- | ----------------- | ---------------------------------------------------------- |
| `show <tx-hash>`                         | Single positional | One obvious identifier                                     |
| `parse <data>`                           | Single positional | One obvious identifier                                     |
| `manualExec <tx-hash>`                   | Single positional | One obvious identifier                                     |
| `send -s <source> -d <dest> -r <router>` | All named         | >2 args, source/dest are same type                         |
| `laneLatency <source> <dest>`            | Two positionals   | Both are network names (human-readable, distinct from hex) |

## Pull Requests

1. Run quality gates locally
1. Write tests for new functionality
1. Update `CHANGELOG.md` when the change needs it (see [Changelog entries](#changelog-entries))
1. Keep commits focused and atomic

### Changelog entries

Add a `CHANGELOG.md` entry only for important features and API changes that affect the main use cases of users. Do not add an entry for smaller methods or functions, even when the package exports them.

Add an entry for:

- A new feature or a new chain family.
- A change to the behavior, signature, or output of an existing public API.
- A breaking change or a deprecation that users must act on.
- A user-visible bug fix.

Skip the entry for:

- New helper methods, functions, or types that support an existing feature.
- Internal refactors with no behavior change.
- Changes to tests, docs, comments, or build tooling.

Put the entry under `[Unreleased]` at the top of the file. Follow the format of the existing entries.

## Signed commits

Commits pushed to remote branches must be signed (the pre-push hook enforces it).
Sign with your SSH key as usual (`git commit -S`), or re-sign existing commits
with `git rebase --exec 'git commit --amend --no-edit -S' <base>`.

The hook lives at [`scripts/git-hooks/pre-push`](scripts/git-hooks/pre-push) and
refuses a push when any commit in `<remote-tip>..<pushed>` — or `main..<pushed>`
for a brand-new branch — carries no valid signature (force-push rewrites are
checked across the whole rewritten range). Install it locally with either:

```bash
# Option A — symlink into this clone's hooks dir (tracks the file, no drift;
# the hooks dir is shared, so one symlink guards every worktree):
ln -s ../../scripts/git-hooks/pre-push "$(git rev-parse --git-path hooks)/pre-push"

# Option B — point core.hooksPath at the tracked directory:
git config core.hooksPath scripts/git-hooks
```

## Signed commits

Commits pushed to remote branches must be signed (the pre-push hook enforces it).
Sign with your SSH key as usual (`git commit -S`), or re-sign existing commits
with `git rebase --exec 'git commit --amend --no-edit -S' <base>`.

The hook lives at [`scripts/git-hooks/pre-push`](scripts/git-hooks/pre-push) and
refuses a push when any commit in `<remote-tip>..<pushed>` — or `main..<pushed>`
for a brand-new branch — carries no valid signature (force-push rewrites are
checked across the whole rewritten range). Install it locally with either:

```bash
# Option A — symlink into this clone's hooks dir (tracks the file, no drift;
# the hooks dir is shared, so one symlink guards every worktree):
ln -s ../../scripts/git-hooks/pre-push "$(git rev-parse --git-path hooks)/pre-push"

# Option B — point core.hooksPath at the tracked directory:
git config core.hooksPath scripts/git-hooks
```

## Adding New Chain Support

See **[docs/adding-new-chain.md](docs/adding-new-chain.md)** for the complete guide.

## Project Structure

```
ccip-tools-ts/
├── ccip-sdk/     # Chain-agnostic SDK
│   └── src/
│       ├── chain.ts    # Base Chain class
│       ├── types.ts    # Core types
│       └── {chainFamily}/    # Chain family implementations
└── ccip-cli/     # CLI wrapper
    └── src/
        └── providers/  # Wallet loaders
```
