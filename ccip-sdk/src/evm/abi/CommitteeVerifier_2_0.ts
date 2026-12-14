// Only the finality getter is shared by the lane contracts that this ABI probes.
export default [
  // generate:
  // (() => {
  //   const artifact = require('@chainlink/contracts-ccip/abi/v2_0_0/committee_verifier.json')
  //   const abi = Array.isArray(artifact) ? artifact : artifact.abi
  //   const getter = abi.filter((entry) => entry.type === 'function' && entry.name === 'getAllowedFinalityConfig')
  //   return require('util').inspect(getter, { depth: 99 }).split('\n').slice(1, -1)
  // })()
  {
    type: 'function',
    name: 'getAllowedFinalityConfig',
    inputs: [],
    outputs: [
      {
        name: 'allowedFinality',
        type: 'bytes4',
        internalType: 'bytes4',
      },
    ],
    stateMutability: 'view',
  },
  // generate:end
] as const
