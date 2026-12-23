// Generated from ../../../CCIP/UserV1/Sender/module.daml

/* eslint-disable @typescript-eslint/camelcase */
/* eslint-disable @typescript-eslint/no-namespace */
/* eslint-disable @typescript-eslint/no-use-before-define */
import * as jtv from '@mojotech/json-type-validation';
import * as damlTypes from '@daml/types';

import * as pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4 from '@chainlink/canton-contracts/ccip-extension-api-v2-2.0.0';
import * as pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f from '@chainlink/canton-contracts/splice-api-token-metadata-v1-1.0.0';
import * as pkg55ba4deb0ad4662c4168b39859738a0e91388d252286480c7331b3f71a517281 from '@chainlink/canton-contracts/splice-api-token-transfer-instruction-v1-1.0.0';
import * as pkg718a0f77e505a8de22f188bd4c87fe74101274e9d4cb1bfac7d09aec7158d35b from '@chainlink/canton-contracts/splice-api-token-holding-v1-1.0.0';
import * as pkg7fffaf108129d37413d8edfbd91ffe373051b2cb0621c26e245093c6138daf58 from '@chainlink/canton-contracts/ccip-api-v2-2.0.0';
import * as pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69 from '@chainlink/canton-contracts/ghc-stdlib-DA-Internal-Template-1.0.0';
import * as pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984 from '@chainlink/canton-contracts/ccip-client-api-v2-2.0.0';
import * as pkgb9f630bb75179b06f350030282a2276259016da59ba60677b3a8280d854dc2d8 from '@chainlink/canton-contracts/chainlink-api-2.0.0';

export declare type ICCIPSender = damlTypes.Interface<'#ccip-user-v1:CCIP.UserV1.Sender:ICCIPSender'> & ICCIPSenderView
export declare interface ICCIPSenderInterface {
  Archive:
    damlTypes.Choice<ICCIPSender, pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69.DA.Internal.Template.Archive, {}, undefined> &
    damlTypes.ChoiceFrom<damlTypes.InterfaceCompanion<ICCIPSender, undefined>>;
  ICCIPSender_GetFee:
    damlTypes.Choice<ICCIPSender, ICCIPSender_GetFee, SenderGetFeeResult, undefined> &
    damlTypes.ChoiceFrom<damlTypes.InterfaceCompanion<ICCIPSender, undefined>>;
  ICCIPSender_GetRequiredCCVs:
    damlTypes.Choice<ICCIPSender, ICCIPSender_GetRequiredCCVs, pkgb9f630bb75179b06f350030282a2276259016da59ba60677b3a8280d854dc2d8.Chainlink.InstanceAddress.RawInstanceAddress[], undefined> &
    damlTypes.ChoiceFrom<damlTypes.InterfaceCompanion<ICCIPSender, undefined>>;
  ICCIPSender_Send:
    damlTypes.Choice<ICCIPSender, ICCIPSender_Send, pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.CCIPSendResult, undefined> &
    damlTypes.ChoiceFrom<damlTypes.InterfaceCompanion<ICCIPSender, undefined>>;
}
export declare const ICCIPSender:
  damlTypes.InterfaceCompanion<ICCIPSender, undefined, '#ccip-user-v1:CCIP.UserV1.Sender:ICCIPSender'> &
  damlTypes.FromTemplate<ICCIPSender, unknown> &
  ICCIPSenderInterface

export declare type ICCIPSenderView = {
  owner: damlTypes.Party,
  instanceId: string,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const ICCIPSenderView:
  damlTypes.Serializable<ICCIPSenderView>

export declare type ICCIPSender_GetFee = {
  caller: damlTypes.Party,
  destinationChainSelector: damlTypes.Numeric,
  message: pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.Canton2AnyMessage,
  routerCid: damlTypes.ContractId<pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.PerPartyRouter>,
  ccvSendInputs: SenderCCVSendInput[],
  tokenTransferInput: damlTypes.Optional<SenderTokenTransferInput>,
  executorInput: damlTypes.Optional<SenderExecutorInput>,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const ICCIPSender_GetFee:
  damlTypes.Serializable<ICCIPSender_GetFee>

export declare type ICCIPSender_GetRequiredCCVs = {
  caller: damlTypes.Party,
  destinationChainSelector: damlTypes.Numeric,
  message: pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.Canton2AnyMessage,
  routerCid: damlTypes.ContractId<pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.PerPartyRouter>,
  tokenPoolCid: damlTypes.Optional<damlTypes.ContractId<pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4.CCIP.InterfacesV2.TokenPool.ITokenPool>>,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const ICCIPSender_GetRequiredCCVs:
  damlTypes.Serializable<ICCIPSender_GetRequiredCCVs>

export declare type ICCIPSender_Send = {
  caller: damlTypes.Party,
  destinationChainSelector: damlTypes.Numeric,
  message: pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.Canton2AnyMessage,
  routerCid: damlTypes.ContractId<pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.PerPartyRouter>,
  feeTokenInput: SenderFeeTokenInput,
  ccvSendInputs: SenderCCVSendInput[],
  tokenTransferInput: damlTypes.Optional<SenderTokenTransferInput>,
  executorInput: damlTypes.Optional<SenderExecutorInput>,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const ICCIPSender_Send:
  damlTypes.Serializable<ICCIPSender_Send>

export declare type SenderCCVSendInput = {
  ccvAddress: pkgb9f630bb75179b06f350030282a2276259016da59ba60677b3a8280d854dc2d8.Chainlink.InstanceAddress.RawInstanceAddress,
  ccvCid: damlTypes.ContractId<pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4.CCIP.InterfacesV2.CrossChainVerifier.ICrossChainVerifier>,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const SenderCCVSendInput:
  damlTypes.Serializable<SenderCCVSendInput>

export declare type SenderExecutorInput = {
  executorCid: damlTypes.ContractId<pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4.CCIP.InterfacesV2.Executor.IExecutor>,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const SenderExecutorInput:
  damlTypes.Serializable<SenderExecutorInput>

export declare type SenderFeeTokenInput = {
  senderInputCids: damlTypes.ContractId<pkg718a0f77e505a8de22f188bd4c87fe74101274e9d4cb1bfac7d09aec7158d35b.Splice.Api.Token.HoldingV1.Holding>[],
  feeTokenConfigCid: damlTypes.ContractId<pkg7fffaf108129d37413d8edfbd91ffe373051b2cb0621c26e245093c6138daf58.CCIP.APIV2.TokenAdminRegistry.ITokenConfig>,
  feeTokenTransferFactory: damlTypes.ContractId<pkg55ba4deb0ad4662c4168b39859738a0e91388d252286480c7331b3f71a517281.Splice.Api.Token.TransferInstructionV1.TransferFactory>,
  feeTokenExtraArgs: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ExtraArgs,
}

export declare const SenderFeeTokenInput:
  damlTypes.Serializable<SenderFeeTokenInput>

export declare type SenderGetFeeResult = {
  feeResult: pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.GetFeeResult,
  poolQuote: damlTypes.Optional<pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4.CCIP.InterfacesV2.TokenPool.TokenPoolFeeQuote>,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const SenderGetFeeResult:
  damlTypes.Serializable<SenderGetFeeResult>

export declare type SenderTokenTransferInput = {
  senderInputCids: damlTypes.ContractId<pkg718a0f77e505a8de22f188bd4c87fe74101274e9d4cb1bfac7d09aec7158d35b.Splice.Api.Token.HoldingV1.Holding>[],
  tokenPoolCid: damlTypes.ContractId<pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4.CCIP.InterfacesV2.TokenPool.ITokenPool>,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const SenderTokenTransferInput:
  damlTypes.Serializable<SenderTokenTransferInput>
