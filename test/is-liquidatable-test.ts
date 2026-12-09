import { CometExt__factory, CometHarnessInterfaceExtendedAssetList__factory, Configurator__factory, CometExtAssetList__factory, CometFactoryWithExtendedAssetList__factory, PriceFeedWithRevert__factory } from '../build/types';
import type { CometExt, CometHarnessInterfaceExtendedAssetList, CometProxyAdmin, Configurator, FaucetToken, NonStandardFaucetFeeToken, PriceFeedWithRevert, SimplePriceFeed } from '../build/types';
import { expect, exp, ethers, MAX_ASSETS, presentValue, mulPrice, mulFactor, factorScale, takeSnapshot, makeConfigurator, makeProtocol, updateAssetBorrowCollateralFactor, getLiquidityWithLiquidateCF, updateAssetLiquidateCollateralFactor } from './helpers';
import type { SnapshotRestorer, SignerWithAddress } from './helpers';
import { encodeBytes32String } from 'ethers';

describe('isLiquidatable', function () {
  // Constants
  const ONE_HOUR = 60 * 60;
  const baseTokenDecimals = 6;
  const collateralTokenDecimals = 18;
  // Configurator and protocol
  let comet: CometHarnessInterfaceExtendedAssetList;
  let configurator: Configurator;
  let configuratorProxyAddress: string;
  let proxyAdmin: CometProxyAdmin;
  // Tokens
  let baseSymbol: string;
  let baseToken: FaucetToken | NonStandardFaucetFeeToken;
  let collateralToken: FaucetToken | NonStandardFaucetFeeToken;
  let tokens: Record<string, FaucetToken | NonStandardFaucetFeeToken>;
  // Price feeds
  let priceFeeds: Record<string, SimplePriceFeed>;
  // Users
  let alice: SignerWithAddress;
  let bob: SignerWithAddress;
  before(async () => {
    const collaterals = Object.fromEntries(Array.from({ length: MAX_ASSETS }, (_, j) => [
      `ASSET${j}`,
      {
        decimals: collateralTokenDecimals,
        initialPrice: 200,
        borrowCF: exp(0.75, 18),
        liquidateCF: exp(0.8, 18),
      },
    ]));
    const protocol = await makeConfigurator({
      assets: {
        USDC: { decimals: baseTokenDecimals, initialPrice: 1 },
        ...collaterals
      },
      baseTrackingBorrowSpeed: exp(1 / 86400, 15, 18), // 1 comp per day
      baseTrackingSupplySpeed: exp(1 / 86400, 15, 18), // 1 comp per day
    });
    const cometProxyAddress = await protocol.cometProxyWithExtendedAssetList.getAddress();
    comet = CometHarnessInterfaceExtendedAssetList__factory.connect(cometProxyAddress, protocol.cometWithExtendedAssetList.runner);
    configurator = protocol.configurator;
    configuratorProxyAddress = await protocol.configuratorProxy.getAddress();
    proxyAdmin = protocol.proxyAdmin;
    [alice, bob] = protocol.users;
    baseSymbol = protocol.base;
    baseToken = protocol.tokens[baseSymbol];
    collateralToken = protocol.tokens['ASSET0'];
    tokens = protocol.tokens;
    priceFeeds = protocol.priceFeeds;
    // Upgrade proxy to extended asset list implementation to support many assets
    const assetListFactory = protocol.assetListFactory;
    configurator = Configurator__factory.connect(configuratorProxyAddress, configurator.runner);
    const CometExtAssetList = await (new CometExtAssetList__factory((await ethers.getSigners())[0])).deploy({
      name32: encodeBytes32String('Test Comet'),
      symbol32: encodeBytes32String('Test Comet'),
    }, await assetListFactory.getAddress());
    await CometExtAssetList.waitForDeployment();
    await configurator.setExtensionDelegate(cometProxyAddress, await CometExtAssetList.getAddress());
    const CometFactoryWithExtendedAssetList = await (new CometFactoryWithExtendedAssetList__factory((await ethers.getSigners())[0])).deploy();
    await CometFactoryWithExtendedAssetList.waitForDeployment();
    await configurator.setFactory(cometProxyAddress, await CometFactoryWithExtendedAssetList.getAddress());
  });
  describe('empty market (no position)', function () {
    it('user principal should be >= 0', async () => {
      expect((await comet.userBasic(alice.address)).principal).to.eq(0);
    });
    it('positive principal returns always false', async () => {
      expect(await comet.isLiquidatable(alice.address)).to.be.false;
    });
    it('wait and accrue state', async () => {
      // wait with empty comet for a while
      await ethers.provider.send('evm_increaseTime', [ONE_HOUR]); // 1 hr
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(alice.address);
    });
    it('time is not affecting on user with no position', async () => {
      expect(await comet.isLiquidatable(alice.address)).to.be.false;
    });
  });
  // Base token supply affects on user's principal, in case of supply
  // principal should be increased and should have no impact on liquidatable status (including accrue
  // and principal already >= 0 and time passed)
  describe('base token supply increases principal, user remains not liquidatable', function () {
    const SUPPLY_AMOUNT = exp(1000, baseTokenDecimals);
    before(async () => {
      // Allocate tokens to alice
      await baseToken.allocateTo(alice.address, SUPPLY_AMOUNT);
    });
    it('sanity check: user principal should be zero', async () => {
      expect((await comet.userBasic(alice.address)).principal).to.eq(0);
    });
    it('user perform supply operation', async () => {
      await baseToken.connect(alice).approve(await comet.getAddress(), SUPPLY_AMOUNT);
      await comet.connect(alice).supply(await baseToken.getAddress(), SUPPLY_AMOUNT);
    });
    it('user principal increased by supply amount', async () => {
      expect((await comet.userBasic(alice.address)).principal).to.eq(SUPPLY_AMOUNT);
    });
    it('wait and accrue state', async () => {
      // wait with empty comet for a while
      await ethers.provider.send('evm_increaseTime', [ONE_HOUR]); // 1 hr
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(alice.address);
    });
    it('user should not be liquidatable', async () => {
      expect(await comet.isLiquidatable(alice.address)).to.be.false;
    });
  });
  // Collateral token supply does not affect user's principal, it only increases
  // collateral balance and should have no impact on liquidatable status
  describe('collateral supply does not affect principal, user remains not liquidatable', function () {
    const SUPPLY_COLLATERAL_AMOUNT = exp(1, collateralTokenDecimals);
    let principalBefore: bigint;
    before(async () => {
      await collateralToken.allocateTo(bob.address, SUPPLY_COLLATERAL_AMOUNT);
      principalBefore = (await comet.userBasic(bob.address)).principal;
    });
    it('sanity check: user principal should be zero', async () => {
      expect((await comet.userBasic(bob.address)).principal).to.eq(0);
    });
    it('collateral balance before should be zero', async () => {
      expect((await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance).to.eq(0);
    });
    it('comet collateral token balance should be zero', async () => {
      expect(await collateralToken.balanceOf(await comet.getAddress())).to.eq(0);
    });
    it('user perform supply collateral operation', async () => {
      await collateralToken.connect(bob).approve(await comet.getAddress(), SUPPLY_COLLATERAL_AMOUNT);
      await comet.connect(bob).supply(await collateralToken.getAddress(), SUPPLY_COLLATERAL_AMOUNT);
    });
    it('wait and accrue state', async () => {
      // wait with empty comet for a while
      await ethers.provider.send('evm_increaseTime', [ONE_HOUR]); // 1 hr
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(bob.address);
    });
    it('user principal should not change after collateral supply', async () => {
      expect((await comet.userBasic(bob.address)).principal).to.eq(principalBefore);
    });
    it('collateral balance after equals supply amount', async () => {
      expect((await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance).to.eq(SUPPLY_COLLATERAL_AMOUNT);
    });
    it('comet collateral token balance equals supply amount', async () => {
      expect(await collateralToken.balanceOf(await comet.getAddress())).to.eq(SUPPLY_COLLATERAL_AMOUNT);
    });
    it('users borrow balance should be zero', async () => {
      expect(await comet.borrowBalanceOf(bob.address)).to.eq(0);
    });
    it('user should not be liquidatable', async () => {
      expect(await comet.isLiquidatable(bob.address)).to.be.false;
    });
  });
  // Borrowing base token makes principal negative (borrower). With 1 ASSET0 ($200)
  // as collateral and liquidateCF = 0.8, the weighted collateral value is $160.
  // A $100 borrow keeps liquidity positive ($160 - $100 = $60), so user is not liquidatable.
  describe('returns false when weighted collateral value exceeds debt value', function () {
    const BORROW_AMOUNT = exp(100, baseTokenDecimals);
    let principalBefore: bigint;
    let bobBaseBalanceBefore: bigint;
    let collateralBalanceBefore: bigint;
    before(async () => {
      principalBefore = (await comet.userBasic(bob.address)).principal;
      bobBaseBalanceBefore = await baseToken.balanceOf(bob.address);
      collateralBalanceBefore = (await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance;
    });
    it('principal before should be zero', async () => {
      expect(principalBefore).to.eq(0);
    });
    it('bob base token balance before should be zero', async () => {
      expect(bobBaseBalanceBefore).to.eq(0);
    });
    it('bob performs withdraw (borrow) of base token', async () => {
      await comet.connect(bob).withdraw(await baseToken.getAddress(), BORROW_AMOUNT);
    });
    it('principal after is negative (bob is now a borrower)', async () => {
      expect((await comet.userBasic(bob.address)).principal).to.be.lt(0);
    });
    it('borrow balance equals borrow amount', async () => {
      expect(await comet.borrowBalanceOf(bob.address)).to.eq(BORROW_AMOUNT);
    });
    it('bob received borrowed base tokens', async () => {
      expect(await baseToken.balanceOf(bob.address)).to.eq(BORROW_AMOUNT);
    });
    it('collateral balance unchanged after borrow', async () => {
      expect((await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance).to.eq(collateralBalanceBefore);
    });
    it('collateral value weighted by liquidateCF exceeds debt value', async () => {
      // Get present value of principal
      const principal = (await comet.userBasic(bob.address)).principal;
      const presentValuePrincipal = presentValue(principal, (await comet.totalsBasic()).baseSupplyIndex, (await comet.totalsBasic()).baseBorrowIndex);
      // Get base token price and scale
      const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
      const baseScale = await comet.baseScale();
      // Get debt value in USD: presentValue keeps the sign, so a borrower's debt value is negative
      const debtUSDSigned = mulPrice(presentValuePrincipal, basePrice, baseScale);
      expect(debtUSDSigned).to.be.lessThan(0n);
      const debtUSD = -debtUSDSigned; // positive magnitude
      // Get collateral data
      const collateralPrice = await comet.getPrice((await comet.getAssetInfo(0)).priceFeed);
      const assetScale = (await comet.getAssetInfo(0)).scale;
      // Calculate collateral value in USD
      const collateralUSD = mulPrice(collateralBalanceBefore, collateralPrice, assetScale);
      // Calculate weighted collateral value
      const weightedCollateral = mulFactor(collateralUSD, (await comet.getAssetInfo(0)).liquidateCollateralFactor);
      // Check if weighted collateral value exceeds the debt magnitude
      expect(weightedCollateral).to.be.greaterThan(debtUSD);
    });
    it('user should not be liquidatable', async () => {
      expect(await comet.isLiquidatable(bob.address)).to.be.false;
    });
  });
  // Bob borrows 40 more base tokens (total ~$140 debt). After a 15% collateral price drop
  // ($200 → $170), the weighted collateral = $170 * 0.8 = $136, which is less than ~$140 debt.
  // Liquidity becomes negative, so the user is now liquidatable.
  // Note: max additional borrow is ~$50 (borrowCF=0.75 → capacity=$150, already borrowed $100)
  describe('returns true when price drop makes weighted collateral insufficient to cover debt', function () {
    const ADDITIONAL_BORROW_AMOUNT = exp(40, baseTokenDecimals);
    let principalBefore: bigint;
    let borrowBalanceBefore: bigint;
    let collateralBalanceBefore: bigint;
    before(async () => {
      principalBefore = (await comet.userBasic(bob.address)).principal;
      borrowBalanceBefore = await comet.borrowBalanceOf(bob.address);
      collateralBalanceBefore = (await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance;
    });
    // Restore collateral price back to the original feed value (200)
    after(async () => {
      await priceFeeds['ASSET0'].setRoundData(1, exp(200, 8), 0, 0, 1);
    });
    it('principal before is negative (bob is already a borrower)', async () => {
      expect(principalBefore).to.be.lt(0);
    });
    it('bob performs additional borrow', async () => {
      await comet.connect(bob).withdraw(await baseToken.getAddress(), ADDITIONAL_BORROW_AMOUNT);
    });
    it('borrow balance increased after additional borrow', async () => {
      expect(await comet.borrowBalanceOf(bob.address)).to.be.gt(borrowBalanceBefore);
    });
    it('user is not liquidatable before price drop', async () => {
      expect(await comet.isLiquidatable(bob.address)).to.be.false;
    });
    it('collateral price drops by 15%', async () => {
      const currentPrice = (await priceFeeds['ASSET0'].latestRoundData())[1];
      await priceFeeds['ASSET0'].setRoundData(1, ((currentPrice * 85n) / 100n), 0, 0, 1);
    });
    it('user becomes liquidatable after price drop', async () => {
      expect(await comet.isLiquidatable(bob.address)).to.be.true;
    });
    it('debt value exceeds weighted collateral value (liquidity < 0)', async () => {
      const principal = (await comet.userBasic(bob.address)).principal;
      const presentValuePrincipal = presentValue(principal, (await comet.totalsBasic()).baseSupplyIndex, (await comet.totalsBasic()).baseBorrowIndex);
      const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
      const baseScale = await comet.baseScale();
      // debtUSD is negative (signed debt value in USD)
      const debtUSD = mulPrice(presentValuePrincipal, basePrice, baseScale);
      const collateralPrice = await comet.getPrice((await comet.getAssetInfo(0)).priceFeed);
      const assetScale = (await comet.getAssetInfo(0)).scale;
      const collateralUSD = mulPrice(collateralBalanceBefore, collateralPrice, assetScale);
      const weightedCollateral = mulFactor(collateralUSD, (await comet.getAssetInfo(0)).liquidateCollateralFactor);
      // liquidity = debtUSD (negative) + weightedCollateral (positive)
      // liquidatable when liquidity < 0, meaning weighted collateral cannot cover the debt
      const liquidity = debtUSD + weightedCollateral;
      expect(liquidity).to.be.lessThan(0n);
    });
  });
  // Time in borrow position: with fixed prices, interest accrual on Bob's borrow
  // position eventually makes him liquidatable. We compute the approximate time
  // when liquidity becomes zero using the same index/interest model as the contract.
  describe('becomes liquidatable over time due to interest on borrow position', function () {
    const FACTOR_SCALE = factorScale;
    const SAFETY_NUMERATOR = 11n; // 10% extra time beyond theoretical boundary
    const SAFETY_DENOMINATOR = 10n;
    let expectedTimeElapsed: bigint;
    let principalBefore: bigint;
    let collateralBalanceBefore: bigint;
    before(async () => {
      principalBefore = (await comet.userBasic(bob.address)).principal;
      collateralBalanceBefore = (await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance;
    });
    it('sanity check: user is a borrower and not liquidatable at start', async () => {
      expect(principalBefore).to.be.lt(0);
      expect(await comet.isLiquidatable(bob.address)).to.be.false;
    });
    it('computes time until liquidity turns negative from interest accrual', async () => {
      const principal = (await comet.userBasic(bob.address)).principal;
      const totalsBasic = await comet.totalsBasic();
      const presentValuePrincipal = presentValue(principal, totalsBasic.baseSupplyIndex, totalsBasic.baseBorrowIndex);
      const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
      const baseScale = await comet.baseScale();
      // debtUSD0 is negative (signed debt value in USD)
      const debtUSD0Signed = mulPrice(presentValuePrincipal, basePrice, baseScale);
      const debtUSD0 = -debtUSD0Signed; // positive magnitude
      const assetInfo = await comet.getAssetInfo(0);
      const collateralPrice = await comet.getPrice(assetInfo.priceFeed);
      const assetScale = assetInfo.scale;
      const collateralUSD = mulPrice(collateralBalanceBefore, collateralPrice, assetScale);
      const weightedCollateral = mulFactor(collateralUSD, assetInfo.liquidateCollateralFactor);
      // At t0 we know weightedCollateral > debtUSD0 (not liquidatable)
      expect(weightedCollateral).to.be.greaterThan(debtUSD0);
      const utilization = await comet.getUtilization();
      const borrowRate = (await comet.getBorrowRate(utilization)); // per second, scaled by FACTOR_SCALE
      // Model: D(t) = D0 * (1 + r * t), where r = borrowRate / FACTOR_SCALE
      // Liquidity(t) = weightedCollateral - D(t)
      // Solve for Liquidity(t) = 0:
      //   weightedCollateral = D0 * (1 + r * t)
      //   => t = ((weightedCollateral / D0) - 1) / r
      //
      // Rearranged in integer arithmetic:
      //   t = (weightedCollateral - D0) * FACTOR_SCALE / (D0 * borrowRate)
      const numerator = (weightedCollateral - debtUSD0) * FACTOR_SCALE;
      const denominator = debtUSD0 * borrowRate;
      // Ceil division gives the smallest t where:
      //   weightedCollateral <= D0 * (1 + r * t)
      expectedTimeElapsed = (numerator + denominator - 1n) / denominator;
      // Step a bit further (≈10%) to safely move into the region where
      //   weightedCollateral < D0 * (1 + r * t)
      // despite integer rounding in the protocol math.
      expectedTimeElapsed = (expectedTimeElapsed * SAFETY_NUMERATOR) / SAFETY_DENOMINATOR + 1n;
    });
    it('accrues market state after the expected time elapsed', async () => {
      await ethers.provider.send('evm_increaseTime', [Number(expectedTimeElapsed)]);
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(bob.address);
    });
    it('user becomes liquidatable after enough time has passed', async () => {
      expect(await comet.isLiquidatable(bob.address)).to.be.true;
    });
    it('debt growth from interest makes weighted collateral insufficient (liquidity < 0)', async () => {
      // Get present value of principal
      const principal = (await comet.userBasic(bob.address)).principal;
      const presentValuePrincipal = presentValue(principal, (await comet.totalsBasic()).baseSupplyIndex, (await comet.totalsBasic()).baseBorrowIndex);
      // Get base token price and scale
      const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
      const baseScale = await comet.baseScale();
      // Get debt value in USD
      const debtUSD = mulPrice(presentValuePrincipal, basePrice, baseScale);
      // Get collateral data
      const collateralPrice = await comet.getPrice((await comet.getAssetInfo(0)).priceFeed);
      const assetScale = (await comet.getAssetInfo(0)).scale;
      // Calculate collateral value in USD
      const collateralUSD = mulPrice(collateralBalanceBefore, collateralPrice, assetScale);
      // Calculate weighted collateral value
      const weightedCollateral = mulFactor(collateralUSD, (await comet.getAssetInfo(0)).liquidateCollateralFactor);
      // Calculate liquidity
      const liquidity = debtUSD + weightedCollateral;
      // Check if liquidity is less than zero
      expect(liquidity).to.be.lessThan(0n);
    });
  });
  // Starting from a liquidatable borrow position, the user can partially
  // repay their debt (remain a borrower) and become non-liquidatable again.
  describe('recovers from liquidatable position via partial repayment', function () {
    let principalBefore: bigint;
    let borrowBalanceBefore: bigint;
    let collateralBalanceBefore: bigint;
    let partialRepayAmount: bigint;
    let snapshot: SnapshotRestorer;
    before(async () => {
      principalBefore = (await comet.userBasic(bob.address)).principal;
      borrowBalanceBefore = await comet.borrowBalanceOf(bob.address);
      collateralBalanceBefore = (await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance;
      partialRepayAmount = (borrowBalanceBefore / 2n);
      await baseToken.allocateTo(bob.address, partialRepayAmount);
      snapshot = await takeSnapshot();
    });
    it('sanity check: user is a liquidatable borrower at start', async () => {
      expect(principalBefore).to.be.lt(0);
      expect(await comet.isLiquidatable(bob.address)).to.be.true;
    });
    it('partial repay amount is less than total debt', async () => {
      expect(partialRepayAmount).to.be.gt(0);
      expect(partialRepayAmount).to.be.lt(borrowBalanceBefore);
    });
    it('bob performs partial repayment by supplying base tokens', async () => {
      await baseToken.connect(bob).approve(await comet.getAddress(), partialRepayAmount);
      await comet.connect(bob).supply(await baseToken.getAddress(), partialRepayAmount);
    });
    it('user remains a borrower after partial repayment (principal stays negative)', async () => {
      expect((await comet.userBasic(bob.address)).principal).to.be.lt(0);
    });
    it('borrow balance decreases after partial repayment', async () => {
      expect(await comet.borrowBalanceOf(bob.address)).to.be.lt(borrowBalanceBefore);
    });
    it('collateral balance remains unchanged after repayment', async () => {
      expect((await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance).to.eq(collateralBalanceBefore);
    });
    it('liquidity becomes non-negative after partial repayment (user recovered but still a borrower)', async () => {
      const principal = (await comet.userBasic(bob.address)).principal;
      const totalsBasic = await comet.totalsBasic();
      const presentValuePrincipal = presentValue(principal, totalsBasic.baseSupplyIndex, totalsBasic.baseBorrowIndex);
      const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
      const baseScale = await comet.baseScale();
      const debtUSD = mulPrice(presentValuePrincipal, basePrice, baseScale);
      const assetInfo = await comet.getAssetInfo(0);
      const collateralPrice = await comet.getPrice(assetInfo.priceFeed);
      const assetScale = assetInfo.scale;
      const collateralUSD = mulPrice(collateralBalanceBefore, collateralPrice, assetScale);
      const weightedCollateral = mulFactor(collateralUSD, assetInfo.liquidateCollateralFactor);
      const liquidity = debtUSD + weightedCollateral;
      // User is still a borrower (principal < 0) but liquidity is now >= 0,
      // so the position is no longer liquidatable.
      expect(principal).to.be.lt(0);
      expect(liquidity).to.be.gte(0n);
    });
    it('user is no longer liquidatable after partial repayment', async () => {
      expect(await comet.isLiquidatable(bob.address)).to.be.false;
      await snapshot.restore();
    });
  });
  // From the same liquidatable state, full repayment recovers from liquidation
  // and repays all debt so the user is no longer a borrower (principal >= 0).
  describe('recovers from liquidatable position via full repayment, user is no longer a borrower', function () {
    let principalBefore: bigint;
    let borrowBalanceBefore: bigint;
    let collateralBalanceBefore: bigint;
    let fullRepayAmount: bigint;
    let snapshot: SnapshotRestorer;
    before(async () => {
      principalBefore = (await comet.userBasic(bob.address)).principal;
      borrowBalanceBefore = await comet.borrowBalanceOf(bob.address);
      collateralBalanceBefore = (await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance;
      const bobBaseBalance = await baseToken.balanceOf(bob.address);
      const needToAllocate = (borrowBalanceBefore > BigInt(bobBaseBalance)) ? (borrowBalanceBefore - BigInt(bobBaseBalance)) : BigInt(0);
      if ((needToAllocate > 0n)) {
        await baseToken.allocateTo(bob.address, needToAllocate);
      }
      fullRepayAmount = await comet.borrowBalanceOf(bob.address);
      snapshot = await takeSnapshot();
    });
    it('sanity check: user is a liquidatable borrower at start', async () => {
      expect(principalBefore).to.be.lt(0);
      expect(await comet.isLiquidatable(bob.address)).to.be.true;
    });
    it('full repay amount equals current borrow balance', async () => {
      expect(fullRepayAmount).to.eq(borrowBalanceBefore);
    });
    it('liquidity is negative before full repayment (user is liquidatable)', async () => {
      // Get present value of principal
      const totalsBasic = await comet.totalsBasic();
      const presentValuePrincipal = presentValue(principalBefore, totalsBasic.baseSupplyIndex, totalsBasic.baseBorrowIndex);
      // Get base token price and scale
      const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
      const baseScale = await comet.baseScale();
      const debtUSD = mulPrice(presentValuePrincipal, basePrice, baseScale);
      // Get collateral data
      const assetInfo = await comet.getAssetInfo(0);
      const collateralPrice = await comet.getPrice(assetInfo.priceFeed);
      const assetScale = assetInfo.scale;
      const collateralUSD = mulPrice(collateralBalanceBefore, collateralPrice, assetScale);
      const weightedCollateral = mulFactor(collateralUSD, assetInfo.liquidateCollateralFactor);
      const liquidity = debtUSD + weightedCollateral;
      expect(liquidity).to.be.lessThan(0n);
    });
    it('bob performs full repayment by supplying base tokens', async () => {
      // Add 1 to the borrow balance to ensure that the user is no longer a borrower
      fullRepayAmount = ((await comet.borrowBalanceOf(bob.address)) + 1n);
      await baseToken.connect(bob).approve(await comet.getAddress(), fullRepayAmount);
      await comet.connect(bob).supply(await baseToken.getAddress(), fullRepayAmount);
    });
    it('user is no longer a borrower after full repayment (principal >= 0)', async () => {
      expect((await comet.userBasic(bob.address)).principal).to.be.greaterThanOrEqual(0);
    });
    it('borrow balance is zero after full repayment', async () => {
      expect(await comet.borrowBalanceOf(bob.address)).to.be.equal(0);
    });
    it('collateral balance remains unchanged after repayment', async () => {
      expect((await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance).to.eq(collateralBalanceBefore);
    });
    it('after full repayment principal >= 0 so user is not liquidatable', async () => {
      const principal = (await comet.userBasic(bob.address)).principal;
      expect(principal).to.be.greaterThanOrEqual(0);
    });
    it('user is no longer liquidatable after full repayment', async () => {
      expect(await comet.isLiquidatable(bob.address)).to.be.false;
      // Restore snapshot
      await snapshot.restore();
    });
  });
  // From the liquidatable state (debt grew past weighted collateral due to interest),
  // increasing the collateral asset price on the price feed raises the weighted
  // collateral value above the accrued debt, so the user recovers from liquidation
  // without any repayment or collateral deposit — only the oracle price changes.
  describe('recovers from liquidatable position via collateral price increase on price feed', function () {
    const NEW_COLLATERAL_PRICE: bigint = exp(220, 8);
    let principalBefore: bigint;
    let collateralBalanceBefore: bigint;
    before(async () => {
      principalBefore = (await comet.userBasic(bob.address)).principal;
      collateralBalanceBefore = (await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance;
    });
    it('sanity check: user is a liquidatable borrower at start', async () => {
      expect(principalBefore).to.be.lessThan(0);
      expect(await comet.isLiquidatable(bob.address)).to.be.true;
    });
    it('sanity check: new price is greater than current price', async () => {
      expect(NEW_COLLATERAL_PRICE).to.be.greaterThan((await priceFeeds['ASSET0'].latestRoundData())[1]);
    });
    it('liquidity is negative at current collateral price', async () => {
      // Get present value of principal
      const totalsBasic = await comet.totalsBasic();
      const presentValuePrincipal = presentValue(principalBefore, totalsBasic.baseSupplyIndex, totalsBasic.baseBorrowIndex);
      // Get base token price and scale
      const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
      const baseScale = await comet.baseScale();
      const debtUSD = mulPrice(presentValuePrincipal, basePrice, baseScale);
      // Get collateral data
      const assetInfo = await comet.getAssetInfo(0);
      const collateralPrice = await comet.getPrice(assetInfo.priceFeed);
      // Calculate collateral value in USD
      const collateralUSD = mulPrice(collateralBalanceBefore, collateralPrice, assetInfo.scale);
      // Calculate weighted collateral value
      const weightedCollateral = mulFactor(collateralUSD, assetInfo.liquidateCollateralFactor);
      // Calculate liquidity
      const liquidity = debtUSD + weightedCollateral;
      // Check if liquidity is less than zero
      expect(liquidity).to.be.lessThan(0n);
    });
    it('collateral price is updated on the price feed', async () => {
      await priceFeeds['ASSET0'].setRoundData(1, NEW_COLLATERAL_PRICE, 0, 0, 1);
    });
    it('price feed reflects the new collateral price', async () => {
      const newPrice = (await priceFeeds['ASSET0'].latestRoundData())[1];
      expect(newPrice).to.eq(NEW_COLLATERAL_PRICE);
    });
    it('principal unchanged after price feed update', async () => {
      expect((await comet.userBasic(bob.address)).principal).to.eq(principalBefore);
    });
    it('collateral balance unchanged after price feed update', async () => {
      expect((await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance).to.eq(collateralBalanceBefore);
    });
    it('user is no longer liquidatable after price increase', async () => {
      expect(await comet.isLiquidatable(bob.address)).to.be.false;
    });
    it('weighted collateral value exceeds debt value at new price (liquidity >= 0)', async () => {
      const principal = (await comet.userBasic(bob.address)).principal;
      const totalsBasic = await comet.totalsBasic();
      const presentValuePrincipal = presentValue(principal, totalsBasic.baseSupplyIndex, totalsBasic.baseBorrowIndex);
      const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
      const baseScale = await comet.baseScale();
      const debtUSD = mulPrice(presentValuePrincipal, basePrice, baseScale);
      const assetInfo = await comet.getAssetInfo(0);
      const collateralPrice = await comet.getPrice(assetInfo.priceFeed);
      const collateralUSD = mulPrice(collateralBalanceBefore, collateralPrice, assetInfo.scale);
      const weightedCollateral = mulFactor(collateralUSD, assetInfo.liquidateCollateralFactor);
      const liquidity = debtUSD + weightedCollateral;
      expect(liquidity).to.be.greaterThanOrEqual(0n);
    });
  });
  describe('edge cases', function () {
    // Simulates a scenario where the base token price feed becomes broken (reverts
    // on latestRoundData) for an unknown reason. Governance upgrades comet with
    // the broken feed via configurator + proxyAdmin, making isLiquidatable
    // unreachable (reverts). Once governance restores the original working price
    // feed and upgrades again, isLiquidatable resumes normal operation.
    describe('isLiquidatable reverts when base price feed is broken and recovers after restore', function () {
      let originalBasePriceFeed: string;
      let brokenPriceFeed: PriceFeedWithRevert;
      before(async () => {
        originalBasePriceFeed = await comet.baseTokenPriceFeed();
      });
      it('sanity check: bob is a borrower so isLiquidatable exercises the price feed', async () => {
        expect((await comet.userBasic(bob.address)).principal).to.be.lt(0);
        expect(await comet.isLiquidatable(bob.address)).to.be.false;
      });
      it('deploy broken price feed that reverts on latestRoundData', async () => {
        const factory = new PriceFeedWithRevert__factory((await ethers.getSigners())[0]);
        brokenPriceFeed = await factory.deploy(exp(1, 8), 8) as PriceFeedWithRevert;
        await brokenPriceFeed.waitForDeployment();
      });
      it('set broken price feed as base token price feed via configurator', async () => {
        await configurator.setBaseTokenPriceFeed(await comet.getAddress(), await brokenPriceFeed.getAddress());
      });
      it('deploy and upgrade comet with broken price feed', async () => {
        await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, await comet.getAddress());
      });
      it('comet base price feed is now the broken feed', async () => {
        expect(await comet.baseTokenPriceFeed()).to.eq(await brokenPriceFeed.getAddress());
      });
      it('isLiquidatable reverts due to broken base price feed', async () => {
        await expect(comet.isLiquidatable(bob.address)).to.be.revertedWithCustomError(brokenPriceFeed, 'Reverted');
      });
      it('restore original base price feed via configurator', async () => {
        await configurator.setBaseTokenPriceFeed(await comet.getAddress(), originalBasePriceFeed);
      });
      it('deploy and upgrade comet to restore original price feed', async () => {
        await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, await comet.getAddress());
      });
      it('comet base price feed is restored to original', async () => {
        expect(await comet.baseTokenPriceFeed()).to.eq(originalBasePriceFeed);
      });
      it('isLiquidatable works again after restoring price feed', async () => {
        expect(await comet.isLiquidatable(bob.address)).to.be.false;
      });
    });
    // Same scenario but with a collateral token (ASSET0) price feed. When the
    // collateral price feed becomes broken, isLiquidatable cannot compute the
    // collateral value for the borrower's position and reverts. After governance
    // restores the working feed and upgrades, isLiquidatable resumes normal operation.
    describe('isLiquidatable reverts when collateral price feed is broken and recovers after restore', function () {
      let originalCollateralPriceFeed: string;
      let brokenPriceFeed: PriceFeedWithRevert;
      before(async () => {
        originalCollateralPriceFeed = (await comet.getAssetInfo(0)).priceFeed;
      });
      it('sanity check: bob is a borrower with collateral so isLiquidatable exercises the collateral price feed', async () => {
        expect((await comet.userBasic(bob.address)).principal).to.be.lessThan(0);
        expect((await comet.userCollateral(bob.address, await collateralToken.getAddress())).balance).to.be.greaterThan(0);
        expect(await comet.isLiquidatable(bob.address)).to.be.false;
      });
      it('deploy broken price feed that reverts on latestRoundData', async () => {
        const factory = new PriceFeedWithRevert__factory((await ethers.getSigners())[0]);
        brokenPriceFeed = await factory.deploy(exp(1, 8), 8) as PriceFeedWithRevert;
        await brokenPriceFeed.waitForDeployment();
      });
      it('broken price feed has correct decimals for comet compatibility', async () => {
        expect(await brokenPriceFeed.decimals()).to.be.equal(8);
      });
      it('set broken price feed for collateral asset via configurator', async () => {
        await configurator.updateAssetPriceFeed(await comet.getAddress(), await collateralToken.getAddress(), await brokenPriceFeed.getAddress());
      });
      it('deploy and upgrade comet with broken collateral price feed', async () => {
        await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, await comet.getAddress());
      });
      it('comet collateral price feed is now the broken feed', async () => {
        expect((await comet.getAssetInfo(0)).priceFeed).to.be.equal(await brokenPriceFeed.getAddress());
      });
      it('isLiquidatable reverts due to broken collateral price feed', async () => {
        await expect(comet.isLiquidatable(bob.address)).to.be.revertedWithCustomError(brokenPriceFeed, 'Reverted');
      });
      it('restore original collateral price feed via configurator', async () => {
        await configurator.updateAssetPriceFeed(await comet.getAddress(), await collateralToken.getAddress(), originalCollateralPriceFeed);
      });
      it('deploy and upgrade comet to restore original collateral price feed', async () => {
        await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, await comet.getAddress());
      });
      it('comet collateral price feed is restored to original', async () => {
        expect((await comet.getAssetInfo(0)).priceFeed).to.be.equal(originalCollateralPriceFeed);
      });
      it('isLiquidatable works again after restoring collateral price feed', async () => {
        expect(await comet.isLiquidatable(bob.address)).to.be.false;
      });
    });
    // Verifies that isLiquidatable correctly handles non-contiguous collateral
    // positions spanning both assetsIn (bits 0-15) and _reserved (bits 16-23).
    // Only 3 assets at indices 7, 15, 21 are supplied, proving the liquidity
    // loop correctly processes sparse asset bitmaps.
    describe('sparse collateral indices (assets 7, 15, 21) across assetsIn and _reserved', function () {
      const ASSET_INDICES = [7, 15, 21];
      const SUPPLY_COLLATERAL_AMOUNT = exp(1, collateralTokenDecimals);
      // Max borrow = 3 * ($200 * borrowCF 0.75) = 3 * $150 = $450
      // Borrow $5 below max to pass collateralization check
      const BORROW_AMOUNT = exp(ASSET_INDICES.length * 200 * 0.75 - 5, baseTokenDecimals);
      let dave: SignerWithAddress;
      before(async () => {
        dave = (await ethers.getSigners())[6];
        await baseToken.allocateTo(await comet.getAddress(), BORROW_AMOUNT);
        for (const idx of ASSET_INDICES) {
          const asset = tokens[`ASSET${idx}`];
          await asset.allocateTo(dave.address, SUPPLY_COLLATERAL_AMOUNT);
          await asset.connect(dave).approve(await comet.getAddress(), SUPPLY_COLLATERAL_AMOUNT);
          await comet.connect(dave).supply(await asset.getAddress(), SUPPLY_COLLATERAL_AMOUNT);
        }
      });
      it('dave principal is zero before borrow', async () => {
        expect((await comet.userBasic(dave.address)).principal).to.eq(0);
      });
      it('only selected collateral balances are non-zero', async () => {
        for (let i = 0; i < MAX_ASSETS; i++) {
          const balance = (await comet.userCollateral(dave.address, await tokens[`ASSET${i}`].getAddress())).balance;
          ASSET_INDICES.includes(i) ?
            expect(balance).to.equal(SUPPLY_COLLATERAL_AMOUNT) :
            expect(balance).to.equal(0);
        }
      });
      it('dave performs borrow near max capacity', async () => {
        await comet.connect(dave).withdraw(await baseToken.getAddress(), BORROW_AMOUNT);
      });
      it('principal is negative after borrow', async () => {
        expect((await comet.userBasic(dave.address)).principal).to.be.lt(0);
      });
      it('borrow balance equals expected amount (with possible minor interest accrual)', async () => {
        const borrowBalance = await comet.borrowBalanceOf(dave.address);
        expect(borrowBalance).to.be.approximately(BORROW_AMOUNT, 1);
      });
      it('user is not liquidatable with sparse collateral positions', async () => {
        expect(await comet.isLiquidatable(dave.address)).to.be.false;
      });
      it('only 3 supplied collaterals contribute to liquidity and total exceeds debt', async () => {
        const principal = (await comet.userBasic(dave.address)).principal;
        const totalsBasic = await comet.totalsBasic();
        const presentValuePrincipal = presentValue(principal, totalsBasic.baseSupplyIndex, totalsBasic.baseBorrowIndex);
        const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
        const baseScale = await comet.baseScale();
        let liquidity = mulPrice(presentValuePrincipal, basePrice, baseScale);
        let totalWeightedCollateral = 0n;
        for (let i = 0; i < MAX_ASSETS; i++) {
          const assetInfo = await comet.getAssetInfo(i);
          const balance = (await comet.userCollateral(dave.address, assetInfo.asset)).balance;
          if ((balance === 0n))
            continue;
          const price = await comet.getPrice(assetInfo.priceFeed);
          const collateralUSD = mulPrice(balance, price, assetInfo.scale);
          const weighted = mulFactor(collateralUSD, assetInfo.liquidateCollateralFactor);
          totalWeightedCollateral += weighted;
          liquidity += weighted;
        }
        // Each asset: 1 token * $200 * liquidateCF 0.8 = $160
        // Total from 3 assets: 3 * $160 = $480
        const perAssetExpected = mulFactor(mulPrice(SUPPLY_COLLATERAL_AMOUNT, exp(200, 8), exp(1, collateralTokenDecimals)), exp(0.8, 18));
        expect(totalWeightedCollateral).to.eq(perAssetExpected * BigInt(ASSET_INDICES.length));
        expect(totalWeightedCollateral).to.be.greaterThan(-mulPrice(presentValuePrincipal, basePrice, baseScale));
        expect(liquidity).to.be.greaterThanOrEqual(0n);
      });
    });
  });
  // With all 24 collateral assets supplied and a near-max borrow, this verifies
  // that isLiquidatable correctly iterates over all 24 assets in the liquidity
  // computation. Each asset contributes equally (same price, same CF) and the
  // off-chain calculation mirrors the contract's loop to prove every asset is counted.
  describe('24 assets computation support', function () {
    const SUPPLY_COLLATERAL_AMOUNT = exp(1, collateralTokenDecimals);
    // Max borrow = MAX_ASSETS * ($200 * borrowCF 0.75) = 24 * $150 = $3600
    // Borrow $5 below max to pass collateralization check
    const BORROW_AMOUNT = exp(MAX_ASSETS * 200 * 0.75 - 5, baseTokenDecimals);
    let charlie: SignerWithAddress;
    before(async () => {
      charlie = (await ethers.getSigners())[5];
      // Ensure all collateral price feeds are at $200 (ASSET0 was left at $220
      // by the "collateral price increase" describe block)
      await priceFeeds['ASSET0'].setRoundData(1, exp(200, 8), 0, 0, 1);
      const cometAddress = await comet.getAddress();
      const baseTokenAddress = await baseToken.getAddress();
      await baseToken.allocateTo(cometAddress, BORROW_AMOUNT);

      // Supply base tokens so the borrow stays below the utilization cap.
      const supplyAmount = BORROW_AMOUNT * 2n;
      await baseToken.allocateTo(alice.address, supplyAmount);
      await baseToken.connect(alice).approve(cometAddress, supplyAmount);
      await comet.connect(alice).supply(baseTokenAddress, supplyAmount);
      for (let i = 0; i < MAX_ASSETS; i++) {
        const asset = tokens[`ASSET${i}`];
        await asset.allocateTo(charlie.address, SUPPLY_COLLATERAL_AMOUNT);
        await asset.connect(charlie).approve(await comet.getAddress(), SUPPLY_COLLATERAL_AMOUNT);
        await comet.connect(charlie).supply(await asset.getAddress(), SUPPLY_COLLATERAL_AMOUNT);
      }
    });
    it('comet supports 24 collateral assets', async () => {
      expect(await comet.numAssets()).to.eq(MAX_ASSETS);
    });
    it('charlie principal is zero before borrow', async () => {
      expect((await comet.userBasic(charlie.address)).principal).to.eq(0);
    });
    it('each of 24 collateral balances equals supply amount', async () => {
      for (let i = 0; i < MAX_ASSETS; i++) {
        expect((await comet.userCollateral(charlie.address, await tokens[`ASSET${i}`].getAddress())).balance).to.be.equal(SUPPLY_COLLATERAL_AMOUNT);
      }
    });
    it('charlie performs borrow near max capacity', async () => {
      await comet.connect(charlie).withdraw(await baseToken.getAddress(), BORROW_AMOUNT);
    });
    it('principal is negative after borrow', async () => {
      expect((await comet.userBasic(charlie.address)).principal).to.be.lessThan(0);
    });
    it('borrow balance equals expected amount (with possible minor interest accrual)', async () => {
      const borrowBalance = await comet.borrowBalanceOf(charlie.address);
      expect(borrowBalance).to.be.approximately(BORROW_AMOUNT, 1); // 1 wei of possible rounding
    });
    it('user is not liquidatable with all 24 collaterals supporting the borrow', async () => {
      expect(await comet.isLiquidatable(charlie.address)).to.be.false;
    });
    it('all 24 collaterals are involved in liquidity calculation and total exceeds debt', async () => {
      const principal = (await comet.userBasic(charlie.address)).principal;
      const totalsBasic = await comet.totalsBasic();
      const presentValuePrincipal = presentValue(principal, totalsBasic.baseSupplyIndex, totalsBasic.baseBorrowIndex);
      const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
      const baseScale = await comet.baseScale();
      let liquidity = mulPrice(presentValuePrincipal, basePrice, baseScale);
      for (let i = 0; i < MAX_ASSETS; i++) {
        const assetInfo = await comet.getAssetInfo(i);
        const balance = (await comet.userCollateral(charlie.address, assetInfo.asset)).balance;
        const price = await comet.getPrice(assetInfo.priceFeed);
        const collateralUSD = mulPrice(balance, price, assetInfo.scale);
        const weighted = mulFactor(collateralUSD, assetInfo.liquidateCollateralFactor);
        liquidity += weighted;
      }
      expect(liquidity).to.be.greaterThanOrEqual(0n);
    });
  });

  /**
   * This test suite was written after the USDM incident, when a token price feed was removed from Chainlink.
   * The incident revealed that when a price feed becomes unavailable, the protocol cannot calculate the USD value
   * of collateral (e.g., during absorption when trying to getPrice() for a delisted asset).
   *
   * Flow tested:
   * The `isLiquidatable` function iterates through a user's collateral assets to calculate their total liquidity.
   * When an asset's `liquidateCollateralFactor` is set to 0, the contract skips that asset in the liquidity calculation
   * effectively excluding it from contributing to the user's
   * collateralization. This prevents the protocol from calling `getPrice()` on unavailable price feeds.
   *
   * Test scenarios:
   * 1. Positions with positive liquidateCF are properly collateralized and not liquidatable
   * 2. When liquidateCF is set to 0 (simulating a price feed becoming unavailable), the collateral is excluded
   *    from liquidity calculations, causing positions to become liquidatable
   * 3. Mixed scenarios where some assets have liquidateCF=0 and others have positive values - only assets with
   *    positive liquidateCF contribute to liquidity
   * 4. All assets individually tested to ensure each can be excluded when liquidateCF=0
   *
   * This mitigation allows governance to set liquidateCF to 0 for assets with unavailable price feeds, preventing
   * protocol paralysis while ensuring undercollateralized positions can still be liquidated.
   */
  describe('isLiquidatable semantics across liquidateCollateralFactor values', function () {
    let snapshot: SnapshotRestorer;

    // Configurator and protocol
    let comet: CometHarnessInterfaceExtendedAssetList;
    let configurator: Configurator;
    let configuratorProxyAddress: string;
    let proxyAdmin: CometProxyAdmin;
    let cometProxyAddress: string;
    let priceFeedWithRevert: PriceFeedWithRevert;

    // Tokens
    let baseSymbol: string;
    let baseToken: FaucetToken | NonStandardFaucetFeeToken;
    let collateralToken: FaucetToken | NonStandardFaucetFeeToken;
    let tokens: Record<string, FaucetToken | NonStandardFaucetFeeToken>;

    // Users
    let alice: SignerWithAddress;
    let governor: SignerWithAddress;
    let pauseGuardian: SignerWithAddress;

    // Values
    let supplyAmount: bigint;
    let borrowAmount: bigint;

    let liquidateCF: bigint;

    before(async () => {
      const collaterals = Object.fromEntries(
        Array.from({ length: MAX_ASSETS }, (_, j) => [
          `ASSET${j}`,
          {
            decimals: 18,
            initialPrice: 200,
            borrowCF: exp(0.75, 18),
            liquidateCF: exp(0.8, 18),
          },
        ])
      );
      const protocol = await makeConfigurator({ assets: { USDC: { decimals: 6, initialPrice: 1 }, ...collaterals } });

      configurator = protocol.configurator;
      configuratorProxyAddress = await protocol.configuratorProxy.getAddress();
      proxyAdmin = protocol.proxyAdmin;
      cometProxyAddress = await protocol.cometProxyWithExtendedAssetList.getAddress();
      comet = CometHarnessInterfaceExtendedAssetList__factory.connect(cometProxyAddress, protocol.cometWithExtendedAssetList.runner);

      baseSymbol = protocol.base;
      baseToken = protocol.tokens[baseSymbol];
      collateralToken = protocol.tokens['ASSET0'];
      tokens = protocol.tokens;
      alice = protocol.users[0];
      governor = protocol.governor;
      pauseGuardian = protocol.pauseGuardian;

      // Upgrade proxy to extended asset list implementation to support many assets
      const assetListFactory = protocol.assetListFactory;
      configurator = Configurator__factory.connect(configuratorProxyAddress, governor);
      const CometExtAssetList = await new CometExtAssetList__factory(governor).deploy(
        {
          name32: encodeBytes32String('Compound Comet'),
          symbol32: encodeBytes32String('BASE'),
        },
        await assetListFactory.getAddress()
      );
      await CometExtAssetList.waitForDeployment();
      await configurator.setExtensionDelegate(cometProxyAddress, await CometExtAssetList.getAddress());
      const CometFactoryWithExtendedAssetList = await new CometFactoryWithExtendedAssetList__factory(governor).deploy();
      await CometFactoryWithExtendedAssetList.waitForDeployment();
      await configurator.setFactory(cometProxyAddress, await CometFactoryWithExtendedAssetList.getAddress());
      await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, cometProxyAddress);

      liquidateCF = (await comet.getAssetInfoByAddress(await collateralToken.getAddress())).liquidateCollateralFactor;

      // Deploy a price feed that always reverts on latestRoundData
      priceFeedWithRevert = await new PriceFeedWithRevert__factory(governor).deploy(100, 8);

      snapshot = await takeSnapshot();

      // Supply collateral and borrow base
      supplyAmount = exp(10, 18);
      borrowAmount = exp(5, 6);

      await collateralToken.allocateTo(alice.address, supplyAmount);
      await collateralToken.connect(alice).approve(cometProxyAddress, supplyAmount);
      await comet.connect(alice).supply(await collateralToken.getAddress(), supplyAmount);

      await baseToken.allocateTo(cometProxyAddress, borrowAmount);
      await comet.connect(alice).withdraw(await baseToken.getAddress(), borrowAmount);

      // With positive liquidateCF and ample collateral, not liquidatable
      expect(await comet.isLiquidatable(alice.address)).to.be.false;

      await updateAssetBorrowCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await collateralToken.getAddress(), 0n, governor);
    });

    it('liquidity calculation includes collateral with positive liquidateCF', async () => {
      const liquidity = await getLiquidityWithLiquidateCF(comet, collateralToken, supplyAmount);
      expect(liquidity).to.be.greaterThan(0);
    });

    it('liquidateCF can be updated to 0', async () => {
      await updateAssetLiquidateCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await collateralToken.getAddress(), 0n, governor);
    });

    it('liquidateCF becomes 0 after upgrade', async () => {
      expect((await comet.getAssetInfoByAddress(await collateralToken.getAddress())).liquidateCollateralFactor).to.equal(0);
    });

    it('liquidity calculation excludes collateral with zero liquidateCF', async () => {
      const liquidity = await getLiquidityWithLiquidateCF(comet, collateralToken, supplyAmount);
      expect(liquidity).to.equal(0);
    });

    it('position becomes liquidatable when liquidateCF is set to 0', async () => {
      expect(await comet.isLiquidatable(alice.address)).to.be.true;
    });

    it('liquidateCF can be restored back', async function () {
      await updateAssetLiquidateCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await collateralToken.getAddress(), liquidateCF, governor);
    });

    it('liquidateCF is restored back after upgrade', async function () {
      expect((await comet.getAssetInfoByAddress(await collateralToken.getAddress())).liquidateCollateralFactor).to.equal(liquidateCF);
    });

    it('position is not liquidatable when liquidateCF is restored back', async function () {
      // the same position is still open: alice holds the collateral and the debt
      expect((await comet.userCollateral(alice.address, await collateralToken.getAddress())).balance).to.equal(supplyAmount);
      expect((await comet.userBasic(alice.address)).principal).to.be.lessThan(0);

      expect(await comet.isLiquidatable(alice.address)).to.be.false;
    });

    it('liquidity calculation includes collateral with positive liquidateCF after restore', async function () {
      const liquidity = await getLiquidityWithLiquidateCF(comet, collateralToken, supplyAmount);
      expect(liquidity).to.be.greaterThan(0);
    });

    it('isLiquidatable with mixed liquidate factors counts only positive CF assets', async () => {
      // start from an empty account (the position above is still open)
      await snapshot.restore();

      // Supply equal collateral in all 5 assets
      const supplyAmount = exp(1, 18);
      const symbols = ['ASSET0', 'ASSET1', 'ASSET2', 'ASSET3', 'ASSET4'];
      for (const sym of symbols) {
        const token = tokens[sym];
        await token.allocateTo(alice.address, supplyAmount);
        await token.connect(alice).approve(cometProxyAddress, supplyAmount);
        await comet.connect(alice).supply(await token.getAddress(), supplyAmount);
      }

      // Borrow base against the collateral
      // With 5 assets at price 200, liquidateCF 0.8: each asset contributes ~160 USDC liquidation value
      // Total liquidation value: 5 * 160 = 800 USDC. Borrow 400 so not liquidatable initially.
      // After zeroing 3 assets, only 2 contribute (320 total) < 400 borrowed, so liquidatable.
      const borrowAmount = exp(400, 6);
      await baseToken.allocateTo(cometProxyAddress, borrowAmount);
      await comet.connect(alice).withdraw(await baseToken.getAddress(), borrowAmount);

      // Verify NOT liquidatable initially
      expect(await comet.isLiquidatable(alice.address)).to.be.false;

      // Zero liquidateCF for three assets: ASSET1, ASSET3, ASSET4
      const zeroLcfSymbols = ['ASSET1', 'ASSET3', 'ASSET4'];
      for (const sym of zeroLcfSymbols) {
        await updateAssetBorrowCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await tokens[sym].getAddress(), 0n, governor);
        await updateAssetLiquidateCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await tokens[sym].getAddress(), 0n, governor);
      }

      // Verify liquidateCF=0 excludes those assets from liquidity
      const liquidityByAsset: Record<string, bigint> = {};
      for (const sym of symbols) {
        liquidityByAsset[sym] = await getLiquidityWithLiquidateCF(comet, tokens[sym], supplyAmount);
      }

      for (const sym of zeroLcfSymbols) {
        expect(liquidityByAsset[sym]).to.equal(0n);
      }
      for (const sym of ['ASSET0', 'ASSET2']) {
        expect(liquidityByAsset[sym]).to.be.greaterThan(0n);
      }

      // With only two assets contributing (price 200, liquidateCF 0.8),
      // each contributes ~160 USDC, total ~320 USDC vs 400 borrowed
      // Position should become liquidatable
      expect(await comet.isLiquidatable(alice.address)).to.be.true;

      await snapshot.restore();
    });

    for (let i = 1; i <= MAX_ASSETS; i++) {
      it(`skips liquidation value of asset ${i - 1} with liquidateCF=0`, async () => {
        const supplyAmount = exp(1, 18);
        const targetSymbol = `ASSET${i - 1}`;
        const targetToken = tokens[targetSymbol];
        await targetToken.allocateTo(alice.address, supplyAmount);
        await targetToken.connect(alice).approve(cometProxyAddress, supplyAmount);
        await comet.connect(alice).supply(await targetToken.getAddress(), supplyAmount);

        // Borrow amount collateralized by the single supplied asset under liquidation value (1 × $200 × 0.8 liquidateCF = 160 USDC)
        const borrowAmount = exp(150, 6);
        await baseToken.allocateTo(cometProxyAddress, borrowAmount);
        await comet.connect(alice).withdraw(await baseToken.getAddress(), borrowAmount);

        // Initially not liquidatable with positive liquidateCF
        expect(await comet.isLiquidatable(alice.address)).to.be.false;

        await updateAssetBorrowCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await targetToken.getAddress(), 0n, governor);

        // Zero liquidateCF for the target asset (the only supplied asset)
        await updateAssetLiquidateCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await targetToken.getAddress(), 0n, governor);

        expect((await comet.getAssetInfoByAddress(await targetToken.getAddress())).liquidateCollateralFactor).to.equal(0);

        // After zeroing the only supplied asset's liquidateCF, position should be liquidatable
        expect(await comet.isLiquidatable(alice.address)).to.equal(true);

        await snapshot.restore();
      });
    }

    describe('edge cases', function () {
      /*
       * Tests two resolution paths for price-feed paralysis in isLiquidatable: restoring the
       * original feed, and setting liquidateCF to 0. Either path removes the Reverted error from a
       * broken feed: restoring the feed, or zeroing liquidateCF so the broken feed is never read.
       */
      describe('revert on price feed side', function () {
        let originalPriceFeed: string;

        before(async () => {
          // Restore to the common baseline for this semantics suite
          await snapshot.restore();

          // Make Alice's position (collateral supply and base borrow)
          supplyAmount = exp(10, 18);
          borrowAmount = exp(5, 6);
          await collateralToken.allocateTo(alice.address, supplyAmount);
          await collateralToken.connect(alice).approve(cometProxyAddress, supplyAmount);
          await comet.connect(alice).supply(await collateralToken.getAddress(), supplyAmount);
          await baseToken.allocateTo(cometProxyAddress, borrowAmount);
          await comet.connect(alice).withdraw(await baseToken.getAddress(), borrowAmount);

          // With positive liquidateCF and ample collateral, not liquidatable
          expect(await comet.isLiquidatable(alice.address)).to.be.false;

          // Capture the current (normal) price feed for the collateral token
          originalPriceFeed = (await comet.getAssetInfoByAddress(await collateralToken.getAddress())).priceFeed;
        });

        it('sanity check: isLiquidatable works with the normal price feed', async () => {
          expect(await comet.isLiquidatable(alice.address)).to.be.false;
        });

        it('governance updates collateral price feed to a reverting implementation', async () => {
          await configurator.updateAssetPriceFeed(cometProxyAddress, await collateralToken.getAddress(), await priceFeedWithRevert.getAddress());
          await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, cometProxyAddress);
        });

        it('price feed for collateral asset is now the reverting implementation', async () => {
          expect((await comet.getAssetInfoByAddress(await collateralToken.getAddress())).priceFeed).to.equal(await priceFeedWithRevert.getAddress());
        });

        it('isLiquidatable reverts when collateral price feed reverts', async () => {
          await expect(comet.isLiquidatable(alice.address)).to.be.revertedWithCustomError(priceFeedWithRevert, 'Reverted');
        });

        it('governance restores the normal collateral price feed', async () => {
          await configurator.updateAssetPriceFeed(cometProxyAddress, await collateralToken.getAddress(), originalPriceFeed);
          await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, cometProxyAddress);
        });

        it('price feed for collateral asset is restored to the normal implementation', async () => {
          expect((await comet.getAssetInfoByAddress(await collateralToken.getAddress())).priceFeed).to.equal(originalPriceFeed);
        });

        it('isLiquidatable works again after restoring the normal price feed', async () => {
          expect(await comet.isLiquidatable(alice.address)).to.be.false;
        });
      });

      /*
       * Demonstrates that setting liquidateCollateralFactor to 0 resolves price-feed paralysis:
       * once governance zeros a reverting asset's liquidateCF, isLiquidatable skips that asset's
       * getPrice() call entirely and returns normally instead of reverting.
       */
      describe('zero liquidateCF resolves price feed paralysis in isLiquidatable', function () {
        before(async () => {
          await snapshot.restore();

          supplyAmount = exp(10, 18);
          borrowAmount = exp(5, 6);
          await collateralToken.allocateTo(alice.address, supplyAmount);
          await collateralToken.connect(alice).approve(cometProxyAddress, supplyAmount);
          await comet.connect(alice).supply(await collateralToken.getAddress(), supplyAmount);
          await baseToken.allocateTo(cometProxyAddress, borrowAmount);
          await comet.connect(alice).withdraw(await baseToken.getAddress(), borrowAmount);
        });

        it('isLiquidatable works with the normal price feed', async () => {
          expect(await comet.isLiquidatable(alice.address)).to.be.false;
        });

        it('governance updates collateral price feed to a reverting implementation', async () => {
          await configurator.updateAssetPriceFeed(cometProxyAddress, await collateralToken.getAddress(), await priceFeedWithRevert.getAddress());
          await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, cometProxyAddress);
        });

        it('price feed for collateral asset is now the reverting implementation', async () => {
          expect((await comet.getAssetInfoByAddress(await collateralToken.getAddress())).priceFeed).to.equal(await priceFeedWithRevert.getAddress());
        });

        it('isLiquidatable reverts when collateral price feed reverts', async () => {
          await expect(comet.isLiquidatable(alice.address)).to.be.revertedWithCustomError(priceFeedWithRevert, 'Reverted');
        });

        it('governance sets liquidateCollateralFactor to 0 for the affected asset', async () => {
          // set borrowCF to 0 first, as we have check in AssetList BCF < LCF
          await updateAssetBorrowCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await collateralToken.getAddress(), 0n, governor);
          await updateAssetLiquidateCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await collateralToken.getAddress(), 0n, governor);
        });

        it('liquidateCollateralFactor is 0 after upgrade', async () => {
          expect((await comet.getAssetInfoByAddress(await collateralToken.getAddress())).liquidateCollateralFactor).to.equal(0);
        });

        it('isLiquidatable succeeds and position is liquidatable after liquidateCF is set to 0', async () => {
          expect(await comet.isLiquidatable(alice.address)).to.be.true;
        });
      });

      /*
       * Demonstrates that token deactivation does NOT resolve price-feed paralysis in isLiquidatable,
       * unlike isBorrowCollateralized where the deactivation check runs before getPrice().
       * In isLiquidatable, a positive liquidateCF asset still triggers a price fetch even when
       * deactivated, so the external Reverted error from the broken feed continues to propagate.
       */
      describe('token deactivation does not resolve price feed paralysis in isLiquidatable', function () {
        let cometExt: CometExt;
        let collateralAssetIndex: bigint;

        before(async () => {
          await snapshot.restore();

          supplyAmount = exp(10, 18);
          borrowAmount = exp(5, 6);
          await collateralToken.allocateTo(alice.address, supplyAmount);
          await collateralToken.connect(alice).approve(cometProxyAddress, supplyAmount);
          await comet.connect(alice).supply(await collateralToken.getAddress(), supplyAmount);
          await baseToken.allocateTo(cometProxyAddress, borrowAmount);
          await comet.connect(alice).withdraw(await baseToken.getAddress(), borrowAmount);

          collateralAssetIndex = (await comet.getAssetInfoByAddress(await collateralToken.getAddress())).offset;
          cometExt = CometExt__factory.connect(cometProxyAddress, comet.runner);
        });

        it('isLiquidatable works with the normal price feed', async () => {
          expect(await comet.isLiquidatable(alice.address)).to.be.false;
        });

        it('governance updates collateral price feed to a reverting implementation', async () => {
          await configurator.updateAssetPriceFeed(cometProxyAddress, await collateralToken.getAddress(), await priceFeedWithRevert.getAddress());
          await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, cometProxyAddress);
        });

        it('price feed for collateral asset is now the reverting implementation', async () => {
          expect((await comet.getAssetInfoByAddress(await collateralToken.getAddress())).priceFeed).to.equal(await priceFeedWithRevert.getAddress());
        });

        it('isLiquidatable reverts when collateral price feed reverts', async () => {
          await expect(comet.isLiquidatable(alice.address)).to.be.revertedWithCustomError(priceFeedWithRevert, 'Reverted');
        });

        it('pause guardian deactivates the affected collateral', async () => {
          await expect(cometExt.connect(pauseGuardian).deactivateCollateral(collateralAssetIndex)).to.not.revert(ethers);
        });

        it('collateral is marked as deactivated', async () => {
          expect(await comet.isCollateralDeactivated(collateralAssetIndex)).to.be.true;
        });

        it('isLiquidatable still reverts with Reverted after deactivation', async () => {
          await expect(comet.isLiquidatable(alice.address)).to.be.revertedWithCustomError(priceFeedWithRevert, 'Reverted');
        });
      });

      /*
       * Demonstrates the full mitigation sequence when token deactivation alone is insufficient:
       * after deactivation fails to stop the external Reverted error from the broken price feed,
       * zeroing liquidateCF skips the price fetch entirely and resolves the paralysis.
       */
      describe('zeroing liquidateCF resolves price feed paralysis where token deactivation fails', function () {
        let cometExt: CometExt;
        let collateralAssetIndex: bigint;

        before(async () => {
          await snapshot.restore();

          supplyAmount = exp(10, 18);
          borrowAmount = exp(5, 6);
          await collateralToken.allocateTo(alice.address, supplyAmount);
          await collateralToken.connect(alice).approve(cometProxyAddress, supplyAmount);
          await comet.connect(alice).supply(await collateralToken.getAddress(), supplyAmount);
          await baseToken.allocateTo(cometProxyAddress, borrowAmount);
          await comet.connect(alice).withdraw(await baseToken.getAddress(), borrowAmount);

          collateralAssetIndex = (await comet.getAssetInfoByAddress(await collateralToken.getAddress())).offset;
          cometExt = CometExt__factory.connect(cometProxyAddress, comet.runner);
        });

        it('isLiquidatable works with the normal price feed', async () => {
          expect(await comet.isLiquidatable(alice.address)).to.be.false;
        });

        it('governance updates collateral price feed to a reverting implementation', async () => {
          await configurator.updateAssetPriceFeed(cometProxyAddress, await collateralToken.getAddress(), await priceFeedWithRevert.getAddress());
          await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, cometProxyAddress);
        });

        it('price feed for collateral asset is now the reverting implementation', async () => {
          expect((await comet.getAssetInfoByAddress(await collateralToken.getAddress())).priceFeed).to.equal(await priceFeedWithRevert.getAddress());
        });

        it('isLiquidatable reverts when collateral price feed reverts', async () => {
          await expect(comet.isLiquidatable(alice.address)).to.be.revertedWithCustomError(priceFeedWithRevert, 'Reverted');
        });

        it('pause guardian deactivates the affected collateral', async () => {
          await expect(cometExt.connect(pauseGuardian).deactivateCollateral(collateralAssetIndex)).to.not.revert(ethers);
        });

        it('collateral is marked as deactivated', async () => {
          expect(await comet.isCollateralDeactivated(collateralAssetIndex)).to.be.true;
        });

        it('isLiquidatable still reverts with Reverted after deactivation', async () => {
          await expect(comet.isLiquidatable(alice.address)).to.be.revertedWithCustomError(priceFeedWithRevert, 'Reverted');
        });

        it('governance sets liquidateCollateralFactor to 0 for the affected asset', async () => {
          // zero borrowCF first — AssetList validates borrowCF < liquidateCF
          await updateAssetBorrowCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await collateralToken.getAddress(), 0n, governor);
          await updateAssetLiquidateCollateralFactor(configurator, proxyAdmin, cometProxyAddress, await collateralToken.getAddress(), 0n, governor);
        });

        it('liquidateCollateralFactor is 0 after upgrade', async () => {
          expect((await comet.getAssetInfoByAddress(await collateralToken.getAddress())).liquidateCollateralFactor).to.equal(0);
        });

        it('isLiquidatable no longer reverts after liquidateCF is zeroed', async () => {
          expect(await comet.isLiquidatable(alice.address)).to.be.true;
        });
      });
    });
  });
});

describe('isLiquidatable exact-accounting regressions', function () {
  it('defaults to false', async () => {
    const protocol = await makeProtocol();
    const {
      cometWithExtendedAssetList: comet,
      users: [alice],
    } = protocol;

    expect(await comet.isLiquidatable(alice.address)).to.be.false;
  });

  it('is false when user is owed principal', async () => {
    const {
      cometWithExtendedAssetList: comet,
      users: [alice],
    } = await makeProtocol();
    await comet.setBasePrincipal(alice.address, 1_000_000);

    expect(await comet.isLiquidatable(alice.address)).to.be.false;
  });

  it('is true when user owes principal', async () => {
    const {
      cometWithExtendedAssetList: comet,
      users: [alice],
    } = await makeProtocol();
    await comet.setBasePrincipal(alice.address, -1_000_000);

    expect(await comet.isLiquidatable(alice.address)).to.be.true;
  });

  it('is false when collateral can cover the borrowed principal', async () => {
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice],
    } = await makeProtocol({
      assets: {
        USDC: { decimals: 6 },
        COMP: {
          initial: 1e7,
          decimals: 18,
          initialPrice: 1, // 1 COMP = 1 USDC
        },
      },
    });
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    // user owes $100,000
    await comet.setBasePrincipal(alice.address, -100_000_000_000);
    // but has $100,000 in COMP to cover
    await comet.setCollateralBalance(alice.address, compAddress, exp(100_000, 18));

    expect(await comet.isLiquidatable(alice.address)).to.be.false;
  });

  it('is true when the collateral cannot cover the borrowed principal', async () => {
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice],
    } = await makeProtocol({
      assets: {
        USDC: { decimals: 6 },
        COMP: {
          initial: 1e7,
          decimals: 18,
          initialPrice: 1, // 1 COMP = 1 USDC
        },
      },
    });
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    // user owes $100,000 is
    await comet.setBasePrincipal(alice.address, -100_000_000_000);
    // and only has $95,000 in COMP
    await comet.setCollateralBalance(alice.address, compAddress, exp(95_000, 18));

    expect(await comet.isLiquidatable(alice.address)).to.be.true;
  });

  it('takes liquidateCollateralFactor into account when comparing principal to collateral', async () => {
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice],
    } = await makeProtocol({
      assets: {
        USDC: { decimals: 6 },
        COMP: {
          initial: 1e7,
          decimals: 18,
          initialPrice: 1, // 1 COMP = 1 USDC
          borrowCF: exp(0.75, 18),
          liquidateCF: exp(0.8, 18),
        },
      },
    });
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    // user owes $100,000
    await comet.setBasePrincipal(alice.address, -100_000_000_000);
    // has $100,000 in COMP to cover, but at a .8 liquidateCollateralFactor
    await comet.setCollateralBalance(alice.address, compAddress, exp(100_000, 18));

    expect(await comet.isLiquidatable(alice.address)).to.be.true;
  });

  it('changes when the underlying asset price changes', async () => {
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice],
      priceFeeds,
    } = await makeProtocol({
      assets: {
        USDC: { decimals: 6 },
        COMP: {
          initial: 1e7,
          decimals: 18,
          initialPrice: 1, // 1 COMP = 1 USDC
        },
      },
    });
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    // user owes $100,000
    await comet.setBasePrincipal(alice.address, -100_000_000_000);
    // has $100,000 in COMP to cover
    await comet.setCollateralBalance(alice.address, compAddress, exp(100_000, 18));

    expect(await comet.isLiquidatable(alice.address)).to.be.false;

    // price drops
    await priceFeeds.COMP.setRoundData(
      0,           // roundId
      exp(0.5, 8), // answer
      0,           // startedAt
      0,           // updatedAt
      0            // answeredInRound
    );

    expect(await comet.isLiquidatable(alice.address)).to.be.true;
  });
});
