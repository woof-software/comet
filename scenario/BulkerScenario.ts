import { CometContext, scenario } from './context/CometContext';
import { utils } from 'ethers';
import { expect } from 'chai';
import { expectBase, isBulkerSupported, getBulkerCollateralIndex, getExpectedBaseBalance, matchesDeployment, servicePatch2 } from './utils';
import { exp } from '../test/helpers';
import { getBulkerCollateralAmount, getConfigForScenario } from './utils/scenarioHelper';

async function hasNativeAsCollateral(ctx: CometContext): Promise<boolean> {
  const comet = await ctx.getComet();
  const bulker = await ctx.getBulker();
  const wrappedNativeToken = await bulker.wrappedNativeToken();
  const numAssets = await comet.numAssets();
  for (let i = 0; i < numAssets; i++) {
    const { asset } = await comet.getAssetInfo(i);
    if (asset.toLowerCase() === wrappedNativeToken.toLowerCase()) {
      return true;
    }
  }
}

async function hasNativeAsBase(ctx: CometContext): Promise<boolean> {
  const comet = await ctx.getComet();
  const bulker = await ctx.getBulker();
  const wrappedNativeToken = await bulker.wrappedNativeToken();
  if ((await comet.baseToken()).toLowerCase() === wrappedNativeToken.toLowerCase()) return true;
}

type CollateralAmount = (ctx: CometContext, index: number) => number;

// Supply cap room needed for the collateral asset the scenario supplies (see getBulkerCollateralIndex)
async function getCollateralSupplyCaps(ctx: CometContext, getAmount: CollateralAmount = getBulkerCollateralAmount) {
  const index = await getBulkerCollateralIndex(ctx);
  if (index === -1) return {};
  return { [`$asset${index}`]: getAmount(ctx, index) };
}

// Tokens Albert needs to hold, on top of `base`, to supply the collateral asset the scenario uses
async function getCollateralTokenBalances(ctx: CometContext, base: string, getAmount: CollateralAmount = getBulkerCollateralAmount) {
  const index = await getBulkerCollateralIndex(ctx);
  const comet = { $base: getConfigForScenario(ctx).bulkerComet };
  if (index === -1) return { albert: { $base: base }, $comet: comet };
  return { albert: { $base: base, [`$asset${index}`]: getAmount(ctx, index) }, $comet: comet };
}

scenario(
  'Comet#bulker > WRON base all actions in one txn for single asset',
  {
    filter: async (ctx) => await isBulkerSupported(ctx) && matchesDeployment(ctx, [{ network: 'ronin', deployment: 'wron'}]) && await getBulkerCollateralIndex(ctx) !== -1,
    supplyCaps: async (ctx) => await getCollateralSupplyCaps(ctx),
    tokenBalances: async (ctx) => await getCollateralTokenBalances(ctx, '== 0'),
  },
  async ({ comet, actors, bulker }, context) => {
    const { albert, betty } = actors;
    const wrappedNativeToken = await bulker.wrappedNativeToken();
    const baseAssetAddress = await comet.baseToken();
    const baseAsset = context.getAssetByAddress(baseAssetAddress);
    const baseScale = (await comet.baseScale()).toBigInt();
    // the first asset that is neither the native token nor delisted
    const collateralIndex = await getBulkerCollateralIndex(context);
    const config = getConfigForScenario(context, collateralIndex);
    const { asset: collateralAssetAddress, scale: scaleBN } = await comet.getAssetInfo(collateralIndex);
    const collateralAsset = context.getAssetByAddress(collateralAssetAddress);
    const collateralScale = scaleBN.toBigInt();
    const toSupplyCollateral = BigInt(getBulkerCollateralAmount(context, collateralIndex)) * collateralScale;
    const toBorrowBase = BigInt(config.bulkerBorrowBase) * baseScale;
    const toTransferBase = BigInt(config.bulkerBorrowAsset) * baseScale;
    const toSupplyWron = exp(0.01, 18);
    const toWithdrawWron = exp(0.005, 18);

    // Approvals
    await collateralAsset.approve(albert, comet.address);
    await albert.allow(bulker.address, true);

    // Initial expectations
    expect(await collateralAsset.balanceOf(albert.address)).to.be.equal(toSupplyCollateral);
    expect(await baseAsset.balanceOf(albert.address)).to.be.equal(0n);
    expect(await comet.balanceOf(albert.address)).to.be.equal(0n);

    // Albert's actions:
    // 1. Supplies 3000 units of collateral
    // 2. Borrows 1000 base
    // 3. Transfers 500 base to Betty
    // 4. Supplies 0.01 RON
    // 5. Withdraws 0.005 RON
    const supplyAssetCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, albert.address, collateralAsset.address, toSupplyCollateral]);
    const withdrawAssetCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, albert.address, baseAsset.address, toBorrowBase]);
    const transferAssetCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, betty.address, baseAsset.address, toTransferBase]);
    const supplyEthCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'uint'], [comet.address, albert.address, toSupplyWron]);
    const withdrawEthCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'uint'], [comet.address, albert.address, toWithdrawWron]);
    const calldata = [
      supplyAssetCalldata,
      withdrawAssetCalldata,
      transferAssetCalldata,
    ];
    const actions = [
      await bulker.ACTION_SUPPLY_ASSET(),
      await bulker.ACTION_WITHDRAW_ASSET(),
      await bulker.ACTION_TRANSFER_ASSET(),
    ];

    if (await hasNativeAsCollateral(context) || await hasNativeAsBase(context)) {
      calldata.push(supplyEthCalldata);
      calldata.push(withdrawEthCalldata);
      actions.push(await bulker.ACTION_SUPPLY_NATIVE_TOKEN());
      actions.push(await bulker.ACTION_WITHDRAW_NATIVE_TOKEN());
    }

    const txn = await albert.invoke({ actions, calldata }, { value: toSupplyWron });

    // Final expectations
    const baseIndexScale = (await comet.baseIndexScale()).toBigInt();
    const baseSupplyIndex = (await comet.totalsBasic()).baseSupplyIndex.toBigInt();
    const baseTransferred = getExpectedBaseBalance(toTransferBase, baseIndexScale, baseSupplyIndex);
    expect(await comet.collateralBalanceOf(albert.address, collateralAsset.address)).to.be.equal(toSupplyCollateral);
    if (await hasNativeAsCollateral(context)) expect(await comet.collateralBalanceOf(albert.address, wrappedNativeToken)).to.be.equal(toSupplyWron - toWithdrawWron);
    expect(await baseAsset.balanceOf(albert.address)).to.be.equal(toBorrowBase);
    expectBase((await comet.balanceOf(betty.address)).toBigInt(), baseTransferred);
    expectBase((await comet.borrowBalanceOf(albert.address)).toBigInt(), toBorrowBase + toTransferBase - toWithdrawWron);

    return txn; // return txn to measure gas
  }
);

// XXX properly handle cases where asset0 is WETH
scenario(
  'Comet#bulker > (non-WETH base) all actions in one txn',
  {
    filter: async (ctx) => await isBulkerSupported(ctx) && !matchesDeployment(ctx, [{ deployment: 'weth' }, { deployment: 'wsteth' }, { network: 'ronin', deployment: 'wron'}]) && await getBulkerCollateralIndex(ctx) !== -1,
    supplyCaps: async (ctx) => await getCollateralSupplyCaps(ctx),
    tokenBalances: async (ctx) => await getCollateralTokenBalances(ctx, '== 0'),
  },
  async ({ comet, actors, bulker }, context) => {
    const { albert, betty } = actors;
    const wrappedNativeToken = await bulker.wrappedNativeToken();
    const baseAssetAddress = await comet.baseToken();
    const baseAsset = context.getAssetByAddress(baseAssetAddress);
    const baseScale = (await comet.baseScale()).toBigInt();
    // the first asset that is neither the native token nor delisted
    const collateralIndex = await getBulkerCollateralIndex(context);
    const config = getConfigForScenario(context, collateralIndex);
    const { asset: collateralAssetAddress, scale: scaleBN } = await comet.getAssetInfo(collateralIndex);
    const collateralAsset = context.getAssetByAddress(collateralAssetAddress);
    const collateralScale = scaleBN.toBigInt();
    const toSupplyCollateral = BigInt(getBulkerCollateralAmount(context, collateralIndex)) * collateralScale;
    const toBorrowBase = BigInt(config.bulkerBorrowBase) * baseScale;
    const toTransferBase = BigInt(config.bulkerBorrowAsset) * baseScale;
    const toSupplyEth = exp(0.01, 18);
    const toWithdrawEth = exp(0.005, 18);

    // Approvals
    await collateralAsset.approve(albert, comet.address);
    await albert.allow(bulker.address, true);

    // Initial expectations
    expect(await collateralAsset.balanceOf(albert.address)).to.be.equal(toSupplyCollateral);
    expect(await baseAsset.balanceOf(albert.address)).to.be.equal(0n);
    expect(await comet.balanceOf(albert.address)).to.be.equal(0n);

    // Albert's actions:
    // 1. Supplies 3000 units of collateral
    // 2. Borrows 1000 base
    // 3. Transfers 500 base to Betty
    // 4. Supplies 0.01 ETH
    // 5. Withdraws 0.005 ETH
    const supplyAssetCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, albert.address, collateralAsset.address, toSupplyCollateral]);
    const withdrawAssetCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, albert.address, baseAsset.address, toBorrowBase]);
    const transferAssetCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, betty.address, baseAsset.address, toTransferBase]);
    const supplyEthCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'uint'], [comet.address, albert.address, toSupplyEth]);
    const withdrawEthCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'uint'], [comet.address, albert.address, toWithdrawEth]);
    const calldata = [
      supplyAssetCalldata,
      withdrawAssetCalldata,
      transferAssetCalldata
    ];
    const actions = [
      await bulker.ACTION_SUPPLY_ASSET(),
      await bulker.ACTION_WITHDRAW_ASSET(),
      await bulker.ACTION_TRANSFER_ASSET()
    ];

    if (await hasNativeAsCollateral(context) || await hasNativeAsBase(context)) {
      calldata.push(supplyEthCalldata);
      calldata.push(withdrawEthCalldata);
      actions.push(await bulker.ACTION_SUPPLY_NATIVE_TOKEN());
      actions.push(await bulker.ACTION_WITHDRAW_NATIVE_TOKEN());
    }

    const txn = await albert.invoke({ actions, calldata }, { value: toSupplyEth });

    // Final expectations
    const baseIndexScale = (await comet.baseIndexScale()).toBigInt();
    const baseSupplyIndex = (await comet.totalsBasic()).baseSupplyIndex.toBigInt();
    const baseTransferred = getExpectedBaseBalance(toTransferBase, baseIndexScale, baseSupplyIndex);
    expect(await comet.collateralBalanceOf(albert.address, collateralAsset.address)).to.be.equal(toSupplyCollateral);
    if (await hasNativeAsCollateral(context)) expect(await comet.collateralBalanceOf(albert.address, wrappedNativeToken)).to.be.equal(toSupplyEth - toWithdrawEth);
    expect(await baseAsset.balanceOf(albert.address)).to.be.equal(toBorrowBase);
    expectBase((await comet.balanceOf(betty.address)).toBigInt(), baseTransferred);
    expectBase((await comet.borrowBalanceOf(albert.address)).toBigInt(), toBorrowBase + toTransferBase);

    return txn; // return txn to measure gas
  }
);

scenario(
  'Comet#bulker > (WETH base) all actions in one txn',
  {
    filter: async (ctx) => await isBulkerSupported(ctx) &&
      matchesDeployment(ctx, [{ deployment: 'weth' }, { network: 'ronin', deployment: 'wron'}]) &&
      !matchesDeployment(ctx, [{ network: 'ronin', deployment: 'weth' }]) &&
      await getBulkerCollateralIndex(ctx) !== -1,
    supplyCaps: async (ctx) => await getCollateralSupplyCaps(ctx),
    tokenBalances: async (ctx) => await getCollateralTokenBalances(ctx, '== 0'),
  },
  async ({ comet, actors, bulker }, context) => {
    const { albert, betty } = actors;
    const baseAssetAddress = await comet.baseToken();
    const baseAsset = context.getAssetByAddress(baseAssetAddress);
    const baseScale = (await comet.baseScale()).toBigInt();
    // the first asset that is neither the native token nor delisted
    const collateralIndex = await getBulkerCollateralIndex(context);
    const config = getConfigForScenario(context, collateralIndex);
    const { asset: collateralAssetAddress, scale: scaleBN } = await comet.getAssetInfo(collateralIndex);
    const collateralAsset = context.getAssetByAddress(collateralAssetAddress);
    const collateralScale = scaleBN.toBigInt();
    const toSupplyCollateral = BigInt(getBulkerCollateralAmount(context, collateralIndex)) * collateralScale;
    const toBorrowBase = BigInt(config.bulkerBorrowBase) * baseScale;
    const toTransferBase = BigInt(config.bulkerBorrowAsset) * baseScale;
    const toSupplyEth = exp(0.01, 18);
    const toWithdrawEth = exp(0.005, 18);

    // Approvals
    await collateralAsset.approve(albert, comet.address);
    await albert.allow(bulker.address, true);

    // Initial expectations
    expect(await collateralAsset.balanceOf(albert.address)).to.be.equal(toSupplyCollateral);
    expect(await baseAsset.balanceOf(albert.address)).to.be.equal(0n);
    expect(await comet.balanceOf(albert.address)).to.be.equal(0n);

    // Albert's actions:
    // 1. Supplies 3000 units of collateral
    // 2. Borrows 1500 base
    // 3. Transfers 500 base to Betty
    // 4. Supplies 0.01 ETH
    // 5. Withdraws 0.005 ETH
    const supplyAssetCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, albert.address, collateralAsset.address, toSupplyCollateral]);
    const withdrawAssetCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, albert.address, baseAsset.address, toBorrowBase]);
    const transferAssetCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, betty.address, baseAsset.address, toTransferBase]);
    const supplyNativeTokenCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'uint'], [comet.address, albert.address, toSupplyEth]);
    const withdrawNativeTokenCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'uint'], [comet.address, albert.address, toWithdrawEth]);
    const calldata = [
      supplyAssetCalldata,
      withdrawAssetCalldata,
      transferAssetCalldata,
      supplyNativeTokenCalldata,
      withdrawNativeTokenCalldata
    ];
    const actions = [
      await bulker.ACTION_SUPPLY_ASSET(),
      await bulker.ACTION_WITHDRAW_ASSET(),
      await bulker.ACTION_TRANSFER_ASSET(),
      await bulker.ACTION_SUPPLY_NATIVE_TOKEN(),
      await bulker.ACTION_WITHDRAW_NATIVE_TOKEN(),
    ];
    const txn = await albert.invoke({ actions, calldata }, { value: toSupplyEth });

    // Final expectations
    const baseIndexScale = (await comet.baseIndexScale()).toBigInt();
    const baseSupplyIndex = (await comet.totalsBasic()).baseSupplyIndex.toBigInt();
    const baseTransferred = getExpectedBaseBalance(toTransferBase, baseIndexScale, baseSupplyIndex);
    expect(await comet.collateralBalanceOf(albert.address, collateralAsset.address)).to.be.equal(toSupplyCollateral);
    expect(await baseAsset.balanceOf(albert.address)).to.be.equal(toBorrowBase);
    expectBase((await comet.balanceOf(betty.address)).toBigInt(), baseTransferred);
    expectBase((await comet.borrowBalanceOf(albert.address)).toBigInt(), toBorrowBase + toTransferBase - (toSupplyEth - toWithdrawEth));

    return txn; // return txn to measure gas
  }
);

// Whether the market's Bulker comes from the release. The release adds nothing to the Bulker and only removes the
// ACTION_CLAIM_REWARD constant, so the new Bulker is the one whose ACTION_CLAIM_REWARD() getter reverts or returns nothing
async function isBulkerRedeployed(ctx: CometContext): Promise<boolean> {
  const bulker = await ctx.getBulker();
  if (bulker == null) return false;
  const ethers = ctx.world.deploymentManager.hre.ethers;
  const iface = new ethers.utils.Interface(['function ACTION_CLAIM_REWARD() external view returns (bytes32)']);
  try {
    const result = await ethers.provider.call({ to: bulker.address, data: iface.getSighash('ACTION_CLAIM_REWARD') });
    return ethers.utils.hexDataLength(result) === 0;
  } catch (e) {
    return true;
  }
}

scenario(
  'Comet#bulker > new Bulker runs every action on an upgraded market and rejects the claim reward action',
  {
    filter: async (ctx) => await isBulkerRedeployed(ctx) && await servicePatch2(ctx) && await getBulkerCollateralIndex(ctx) !== -1,
    supplyCaps: async (ctx) => await getCollateralSupplyCaps(ctx),
    tokenBalances: async (ctx) => await getCollateralTokenBalances(ctx, '== 0'),
  },
  async ({ comet, actors, bulker }, context) => {
    const { albert, betty } = actors;
    const wrappedNativeToken = (await bulker.wrappedNativeToken()).toLowerCase();
    const baseAssetAddress = await comet.baseToken();
    const baseAsset = context.getAssetByAddress(baseAssetAddress);
    const baseScale = (await comet.baseScale()).toBigInt();
    const collateralIndex = await getBulkerCollateralIndex(context);
    const config = getConfigForScenario(context, collateralIndex);
    const { asset: collateralAssetAddress, scale: scaleBN } = await comet.getAssetInfo(collateralIndex);
    const collateralAsset = context.getAssetByAddress(collateralAssetAddress);
    const toSupplyCollateral = BigInt(getBulkerCollateralAmount(context, collateralIndex)) * scaleBN.toBigInt();
    const toBorrowBase = BigInt(config.bulkerBorrowBase) * baseScale;
    const toTransferBase = BigInt(config.bulkerBorrowAsset) * baseScale;
    const toSupplyNative = exp(0.01, 18);
    const toWithdrawNative = exp(0.005, 18);
    const nativeIsBase = baseAssetAddress.toLowerCase() === wrappedNativeToken;
    let nativeIsCollateral = false;
    for (let i = 0; i < await comet.numAssets(); i++) {
      if ((await comet.getAssetInfo(i)).asset.toLowerCase() === wrappedNativeToken) nativeIsCollateral = true;
    }

    await collateralAsset.approve(albert, comet.address);
    await albert.allow(bulker.address, true);

    // Albert supplies collateral, borrows base, transfers base to Betty, and supplies and withdraws the native token
    // when it is the base or a collateral of the market
    const calldata = [
      utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, albert.address, collateralAsset.address, toSupplyCollateral]),
      utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, albert.address, baseAsset.address, toBorrowBase]),
      utils.defaultAbiCoder.encode(['address', 'address', 'address', 'uint'], [comet.address, betty.address, baseAsset.address, toTransferBase]),
    ];
    const actions = [await bulker.ACTION_SUPPLY_ASSET(), await bulker.ACTION_WITHDRAW_ASSET(), await bulker.ACTION_TRANSFER_ASSET()];
    const withNative = nativeIsBase || nativeIsCollateral;
    if (withNative) {
      calldata.push(utils.defaultAbiCoder.encode(['address', 'address', 'uint'], [comet.address, albert.address, toSupplyNative]));
      calldata.push(utils.defaultAbiCoder.encode(['address', 'address', 'uint'], [comet.address, albert.address, toWithdrawNative]));
      actions.push(await bulker.ACTION_SUPPLY_NATIVE_TOKEN(), await bulker.ACTION_WITHDRAW_NATIVE_TOKEN());
    }
    const txn = await albert.invoke({ actions, calldata }, { value: withNative ? toSupplyNative : 0 });

    const baseIndexScale = (await comet.baseIndexScale()).toBigInt();
    const baseSupplyIndex = (await comet.totalsBasic()).baseSupplyIndex.toBigInt();
    const nativeRepaid = nativeIsBase ? toSupplyNative - toWithdrawNative : 0n;
    expect(await comet.collateralBalanceOf(albert.address, collateralAsset.address)).to.be.equal(toSupplyCollateral);
    if (nativeIsCollateral) expect(await comet.collateralBalanceOf(albert.address, wrappedNativeToken)).to.be.equal(toSupplyNative - toWithdrawNative);
    expect(await baseAsset.balanceOf(albert.address)).to.be.equal(toBorrowBase);
    expectBase((await comet.balanceOf(betty.address)).toBigInt(), getExpectedBaseBalance(toTransferBase, baseIndexScale, baseSupplyIndex));
    expectBase((await comet.borrowBalanceOf(albert.address)).toBigInt(), toBorrowBase + toTransferBase - nativeRepaid);

    // The action the old Bulker had for CometRewards is gone
    const claimRewardCalldata = utils.defaultAbiCoder.encode(['address', 'address', 'address', 'bool'], [comet.address, albert.address, albert.address, true]);
    await expect(bulker.connect(albert.signer).invoke([utils.formatBytes32String('ACTION_CLAIM_REWARD')], [claimRewardCalldata]))
      .to.be.revertedWithCustomError(bulker, 'UnhandledAction');

    return txn; // return txn to measure gas
  }
);
