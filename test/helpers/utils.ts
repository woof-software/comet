import { TransactionReceipt } from '@ethersproject/abstract-provider';
import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import { BigNumber } from 'ethers';
import {
  CometHarnessInterfaceExtendedAssetList,
  CometMainInterface,
  CometWithExtendedAssetList,
  FaucetToken,
  NonStandardFaucetFeeToken,
} from '../../build/types';
import { TotalsBasicStructOutput } from '../../build/types/CometHarnessExtendedAssetList';

import { factorScale, mulPrice } from './math';

export async function getLiquidity(comet: CometHarnessInterfaceExtendedAssetList, token: FaucetToken | NonStandardFaucetFeeToken, amount: bigint): Promise<BigNumber> {
  const assetInfo = await comet.getAssetInfoByAddress(token.address);
  const priceUSD = mulPrice(amount, await comet.getPrice(assetInfo.priceFeed), assetInfo.scale);
  return BigNumber.from(priceUSD).mul(assetInfo.borrowCollateralFactor).div(factorScale);
}

export async function getLiquidityWithLiquidateCF(comet: CometMainInterface, token: FaucetToken | NonStandardFaucetFeeToken, amount: bigint): Promise<BigNumber> {
  const assetInfo = await comet.getAssetInfoByAddress(token.address);
  const priceUSD = mulPrice(amount, await comet.getPrice(assetInfo.priceFeed), assetInfo.scale);
  if (assetInfo.liquidateCollateralFactor.eq(0)) {
    return BigNumber.from(0);
  }
  return BigNumber.from(priceUSD).mul(assetInfo.liquidateCollateralFactor).div(factorScale);
}

export async function setTotalsBasic(cometWithExtendedAssetList: CometHarnessInterfaceExtendedAssetList, overrides = {}): Promise<TotalsBasicStructOutput> {
  const t0 = await cometWithExtendedAssetList.totalsBasic();
  const t1 = Object.assign({}, t0, overrides);
  await cometWithExtendedAssetList.setTotalsBasic(t1);
  return t1;
}

// Raises the debt of an account without moving tokens or accruing, to reach states regular operations cannot
export async function bumpBorrow(cometWithExtendedAssetList: CometHarnessInterfaceExtendedAssetList, account: string, amount: bigint) {
  const principal = (await cometWithExtendedAssetList.userBasic(account)).principal.toBigInt();
  await cometWithExtendedAssetList.setBasePrincipal(account, principal - amount);
  await setTotalsBasic(cometWithExtendedAssetList, { totalBorrowBase: (await cometWithExtendedAssetList.totalsBasic()).totalBorrowBase.toBigInt() + amount });
}

export async function allocateAndSupply(
  cometWithExtendedAssetList: CometHarnessInterfaceExtendedAssetList | CometWithExtendedAssetList,
  token: FaucetToken | NonStandardFaucetFeeToken,
  user: SignerWithAddress,
  amount: bigint
) {
  await token.allocateTo(user.address, amount);
  await token.connect(user).approve(cometWithExtendedAssetList.address, amount);
  await cometWithExtendedAssetList.connect(user).supply(token.address, amount);
}

export function getGasUsed(tx: { receipt: TransactionReceipt }): bigint {
  return tx.receipt.gasUsed.mul(tx.receipt.effectiveGasPrice).toBigInt();
}
