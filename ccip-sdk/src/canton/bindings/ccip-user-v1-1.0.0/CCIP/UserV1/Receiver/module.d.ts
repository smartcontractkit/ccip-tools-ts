// Generated from ../../../CCIP/UserV1/Receiver/module.daml

/* eslint-disable @typescript-eslint/camelcase */
/* eslint-disable @typescript-eslint/no-namespace */
/* eslint-disable @typescript-eslint/no-use-before-define */
import * as jtv from '@mojotech/json-type-validation';
import * as damlTypes from '@daml/types';

import * as pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4 from '@chainlink/canton-contracts/ccip-extension-api-v2-2.0.0';
import * as pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f from '@chainlink/canton-contracts/splice-api-token-metadata-v1-1.0.0';
import * as pkg6feabd6c3535eaaa23c820efbdaed64e15d733bdbfc292b88225888162774cfb from '@chainlink/canton-contracts/ccip-codec-v2-2.0.0';
import * as pkg7fffaf108129d37413d8edfbd91ffe373051b2cb0621c26e245093c6138daf58 from '@chainlink/canton-contracts/ccip-api-v2-2.0.0';
import * as pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69 from '@chainlink/canton-contracts/ghc-stdlib-DA-Internal-Template-1.0.0';
import * as pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984 from '@chainlink/canton-contracts/ccip-client-api-v2-2.0.0';
import * as pkgb9f630bb75179b06f350030282a2276259016da59ba60677b3a8280d854dc2d8 from '@chainlink/canton-contracts/chainlink-api-2.0.0';

export declare type ICCIPReceiver = damlTypes.Interface<'#ccip-user-v1:CCIP.UserV1.Receiver:ICCIPReceiver'> & ICCIPReceiverView
export declare interface ICCIPReceiverInterface {
  Archive:
    damlTypes.Choice<ICCIPReceiver, pkg9e70a8b3510d617f8a136213f33d6a903a10ca0eeec76bb06ba55d1ed9680f69.DA.Internal.Template.Archive, {}, undefined> &
    damlTypes.ChoiceFrom<damlTypes.InterfaceCompanion<ICCIPReceiver, undefined>>;
  ICCIPReceiver_Execute:
    damlTypes.Choice<ICCIPReceiver, ICCIPReceiver_Execute, ReceiverExecuteResult, undefined> &
    damlTypes.ChoiceFrom<damlTypes.InterfaceCompanion<ICCIPReceiver, undefined>>;
  ICCIPReceiver_GetRequiredCCVs:
    damlTypes.Choice<ICCIPReceiver, ICCIPReceiver_GetRequiredCCVs, pkgb9f630bb75179b06f350030282a2276259016da59ba60677b3a8280d854dc2d8.Chainlink.InstanceAddress.RawInstanceAddress[], undefined> &
    damlTypes.ChoiceFrom<damlTypes.InterfaceCompanion<ICCIPReceiver, undefined>>;
}
export declare const ICCIPReceiver:
  damlTypes.InterfaceCompanion<ICCIPReceiver, undefined, '#ccip-user-v1:CCIP.UserV1.Receiver:ICCIPReceiver'> &
  damlTypes.FromTemplate<ICCIPReceiver, unknown> &
  ICCIPReceiverInterface

export declare type ICCIPReceiverView = {
  owner: damlTypes.Party,
  instanceId: string,
  requiredCCVs: pkgb9f630bb75179b06f350030282a2276259016da59ba60677b3a8280d854dc2d8.Chainlink.InstanceAddress.RawInstanceAddress[],
  receiverFinalityConfig: pkg6feabd6c3535eaaa23c820efbdaed64e15d733bdbfc292b88225888162774cfb.CCIP.CodecV2.FinalityConfig.FinalityConfig,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const ICCIPReceiverView:
  damlTypes.Serializable<ICCIPReceiverView>

export declare type ICCIPReceiver_Execute = {
  caller: damlTypes.Party,
  routerCid: damlTypes.ContractId<pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.PerPartyRouter>,
  encodedMessage: string,
  tokenTransfer: damlTypes.Optional<ReceiverTokenTransferInput>,
  ccvInputs: ReceiverCCVInput[],
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const ICCIPReceiver_Execute:
  damlTypes.Serializable<ICCIPReceiver_Execute>

export declare type ICCIPReceiver_GetRequiredCCVs = {
  caller: damlTypes.Party,
  routerCid: damlTypes.ContractId<pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.PerPartyRouter>,
  encodedMessage: string,
  tokenPoolCid: damlTypes.Optional<damlTypes.ContractId<pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4.CCIP.InterfacesV2.TokenPool.ITokenPool>>,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const ICCIPReceiver_GetRequiredCCVs:
  damlTypes.Serializable<ICCIPReceiver_GetRequiredCCVs>

export declare type ReceiverCCVInput = {
  ccvCid: damlTypes.ContractId<pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4.CCIP.InterfacesV2.CrossChainVerifier.ICrossChainVerifier>,
  verifierResults: string,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const ReceiverCCVInput:
  damlTypes.Serializable<ReceiverCCVInput>

export declare type ReceiverExecuteResult = {
  router: damlTypes.ContractId<pkgb8e4dfb8d64853c7f9aee4e93385462587745bdc703fceb750993f2723ebd984.CCIP.ClientV2.PerPartyRouter>,
  messageId: string,
  message: pkg6feabd6c3535eaaa23c820efbdaed64e15d733bdbfc292b88225888162774cfb.CCIP.CodecV2.MessageCodecV1.MessageV1,
  state: pkg7fffaf108129d37413d8edfbd91ffe373051b2cb0621c26e245093c6138daf58.CCIP.APIV2.ExecutingMessage.MessageExecutionState,
  tokenReleaseResult: damlTypes.Optional<pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4.CCIP.InterfacesV2.TokenPool.ReleaseOrMintResult>,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const ReceiverExecuteResult:
  damlTypes.Serializable<ReceiverExecuteResult>

export declare type ReceiverTokenTransferInput = {
  tokenPoolCid: damlTypes.ContractId<pkg289011bdbefe42c7dbea0a4f101127095e8b5f5281d45c84f6eca06de11689a4.CCIP.InterfacesV2.TokenPool.ITokenPool>,
  tokenReceiverParty: damlTypes.Party,
  context: pkg4ded6b668cb3b64f7a88a30874cd41c75829f5e064b3fbbadf41ec7e8363354f.Splice.Api.Token.MetadataV1.ChoiceContext,
}

export declare const ReceiverTokenTransferInput:
  damlTypes.Serializable<ReceiverTokenTransferInput>
