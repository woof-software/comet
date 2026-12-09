import { MaxUint256 } from 'ethers';
import type { ContractTransactionResponse } from 'ethers';
import type { HardhatEthersSigner as SignerWithAddress } from '@nomicfoundation/hardhat-ethers/types';
import { EvilToken__factory, NonStandardFaucetFeeToken__factory, CometHarnessInterfaceExtendedAssetList__factory, Configurator__factory } from '../build/types';
import type { EvilToken, NonStandardFaucetFeeToken, FaucetToken, SimplePriceFeed, Configurator, CometProxyAdmin, CometHarnessInterfaceExtendedAssetList as CometWithExtendedAssetList } from '../build/types';
import { ethers, event, expect, exp, factorScale, makeConfigurator, makeProtocol, portfolio, ReentryAttack, wait, MAX_ASSETS } from './helpers';
import { takeSnapshot } from './helpers/snapshot';
import type { SnapshotRestorer } from './helpers/snapshot';

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

describe('buyCollateral', function () {
  // Protocol: 24 collateral assets (ASSET0..ASSET23) + USDC base.
  // storeFrontPriceFactor=0.5, liquidationFactor(ASSETx)=0.8, price=$1 each.
  //   discountFactor  = 0.5 × (1 − 0.8) = 0.1
  //   assetPriceDisc  = $1 × (1 − 0.1) = $0.90
  //   quote(50 base)  = 1e8 × 50e6 × 1e18 / 0.9e8 / 1e6 = 55.555555555555555555 collateral
  let comet: CometWithExtendedAssetList; // attached to cometProxyWithExtendedAssetList
  let baseToken: FaucetToken; // USDC
  let collateralToken: FaucetToken; // ASSET0
  let collateralTokens: FaucetToken[]; // ASSET0..ASSET23
  let alice: SignerWithAddress;
  let bob: SignerWithAddress;
  let dave: SignerWithAddress;
  let governor: SignerWithAddress;
  let pauseGuardian: SignerWithAddress;
  let priceFeeds: {
        [symbol: string]: SimplePriceFeed;
    };
  let configuratorAsProxy: Configurator;
  let proxyAdmin: CometProxyAdmin;
  let configuratorProxyAddress: string;
  let snapshot: SnapshotRestorer;
  before(async () => {
    const assetsConfig: {
            [symbol: string]: any;
        } = {
          USDC: { initial: 1e6, decimals: 6, initialPrice: 1 },
        };
    for (let i = 0; i < MAX_ASSETS; i++) {
      assetsConfig[`ASSET${i}`] = {
        initial: 1e7,
        decimals: 18,
        initialPrice: 1,
        liquidationFactor: exp(0.8, 18),
        borrowCF: exp(0.75, 18),
        liquidateCF: exp(0.85, 18),
        supplyCap: exp(10000, 18),
      };
    }
    const protocol = await makeConfigurator({
      base: 'USDC',
      storeFrontPriceFactor: exp(0.5, 18),
      targetReserves: exp(100, 6),
      assets: assetsConfig,
    });
    const { cometWithExtendedAssetList, cometProxyWithExtendedAssetList, configurator, configuratorProxy } = protocol;
    comet = CometHarnessInterfaceExtendedAssetList__factory.connect(await cometProxyWithExtendedAssetList.getAddress(), cometWithExtendedAssetList.runner);
    configuratorAsProxy = Configurator__factory.connect(await configuratorProxy.getAddress(), configurator.runner);
    proxyAdmin = protocol.proxyAdmin;
    configuratorProxyAddress = (await configuratorProxy.getAddress());
    baseToken = protocol.tokens.USDC as FaucetToken;
    priceFeeds = protocol.priceFeeds;
    [alice, bob, dave] = protocol.users;
    governor = protocol.governor;
    pauseGuardian = protocol.pauseGuardian;
    collateralTokens = [];
    for (let i = 0; i < MAX_ASSETS; i++) {
      const token = protocol.tokens[`ASSET${i}`] as FaucetToken;
      collateralTokens.push(token);
      await token.allocateTo((await comet.getAddress()), exp(100, 18));
    }
    collateralToken = collateralTokens[0];
    // Give alice approval to spend base token
    await baseToken.connect(alice).approve((await comet.getAddress()), MaxUint256);
    snapshot = await takeSnapshot();
  });
  // ─── Revert cases ───────────────────────────────────────────────────────────
  describe('revert cases', function () {
    describe('Paused', function () {
      it('pause guardian pauses buying', async () => {
        await expect(comet.connect(pauseGuardian).pause(false, false, false, false, true)).to.not.be.revert(ethers);
      });
      it('sanity: isBuyPaused is true', async () => {
        expect(await comet.isBuyPaused()).to.be.true;
      });
      it('reverts with Paused', async () => {
        await expect(comet.connect(alice).buyCollateral((await collateralToken.getAddress()), 0, 1, alice.address)).to.be.revertedWithCustomError(comet, 'Paused');
      });
      it('pause guardian resets buy pause', async () => {
        await expect(comet.connect(pauseGuardian).pause(false, false, false, false, false)).to.not.be.revert(ethers);
      });
    });
    describe('NotForSale — reserves equal targetReserves exactly', function () {
      const BUY_AMOUNT = exp(50, 6);
      let targetReservesValue: bigint;
      before(async () => {
        targetReservesValue = await comet.targetReserves();
        await baseToken.allocateTo((await comet.getAddress()), targetReservesValue);
      });
      after(async () => {
        await snapshot.restore();
      });
      it('sanity: reserves equal targetReserves', async () => {
        expect(await comet.getReserves()).to.be.equal(targetReservesValue);
      });
      it('reverts with NotForSale', async () => {
        await expect(comet.connect(alice).buyCollateral((await collateralToken.getAddress()), 0, BUY_AMOUNT, alice.address)).to.be.revertedWithCustomError(comet, 'NotForSale');
      });
    });
    describe('NotForSale — reserves exceed targetReserves', function () {
      const BUY_AMOUNT = exp(50, 6);
      let targetReservesValue: bigint;
      before(async () => {
        targetReservesValue = await comet.targetReserves();
        await baseToken.allocateTo((await comet.getAddress()), (targetReservesValue + 1n));
      });
      after(async () => {
        await snapshot.restore();
      });
      it('sanity: reserves exceed targetReserves', async () => {
        expect(await comet.getReserves()).to.be.gt(targetReservesValue);
      });
      it('reverts with NotForSale', async () => {
        await expect(comet.connect(alice).buyCollateral((await collateralToken.getAddress()), 0, BUY_AMOUNT, alice.address)).to.be.revertedWithCustomError(comet, 'NotForSale');
      });
    });
    describe('TooMuchSlippage — minAmount exceeds quoted collateral', function () {
      const BUY_AMOUNT = exp(50, 6);
      const MIN_COLLATERAL = exp(60, 18);
      let quoteAmount: bigint;
      before(async () => {
        await baseToken.allocateTo(alice.address, BUY_AMOUNT);
        quoteAmount = await comet.quoteCollateral((await collateralToken.getAddress()), BUY_AMOUNT);
      });
      after(async () => {
        await snapshot.restore();
      });
      it('sanity: quoted collateral is less than requested minAmount', () => {
        // quote(50 baseToken) ≈ 55.555e18 < 60e18 = MIN_COLLATERAL
        expect(quoteAmount).to.be.lt(MIN_COLLATERAL);
      });
      it('reverts with TooMuchSlippage', async () => {
        await expect(comet.connect(alice).buyCollateral((await collateralToken.getAddress()), MIN_COLLATERAL, BUY_AMOUNT, alice.address)).to.be.revertedWithCustomError(comet, 'TooMuchSlippage');
      });
    });
    describe('InsufficientReserves — quoted amount exceeds collateral reserves', function () {
      const BUY_AMOUNT = exp(200, 6);
      let collateralReserves: bigint;
      let quoteAmount: bigint;
      before(async () => {
        await baseToken.allocateTo(alice.address, BUY_AMOUNT);
        collateralReserves = await comet.getCollateralReserves((await collateralToken.getAddress()));
        quoteAmount = await comet.quoteCollateral((await collateralToken.getAddress()), BUY_AMOUNT);
      });
      after(async () => {
        await snapshot.restore();
      });
      it('sanity: quoted collateral exceeds collateral reserves', () => {
        // collateralReserves = 100e18; quote(200 baseToken) ≈ 222e18 > 100e18
        expect(quoteAmount).to.be.gt(collateralReserves);
      });
      it('reverts with InsufficientReserves', async () => {
        await expect(comet.connect(alice).buyCollateral((await collateralToken.getAddress()), 0, BUY_AMOUNT, alice.address)).to.be.revertedWithCustomError(comet, 'InsufficientReserves');
      });
    });
    describe('InsufficientReserves — second buy exceeds remaining reserves', function () {
      const BUY_AMOUNT = exp(50, 6);
      let firstBuyTx: any;
      let quoteAmount: bigint;
      let collateralReservesBefore: bigint;
      before(async () => {
        await baseToken.allocateTo(alice.address, BUY_AMOUNT * 2n);
        collateralReservesBefore = await comet.getCollateralReserves((await collateralToken.getAddress()));
        quoteAmount = await comet.quoteCollateral((await collateralToken.getAddress()), BUY_AMOUNT);
      });
      after(async () => {
        await snapshot.restore();
      });
      it('alice buys collateral — does not revert', async () => {
        firstBuyTx = await comet.connect(alice).buyCollateral((await collateralToken.getAddress()), 0, BUY_AMOUNT, alice.address);
        await expect(firstBuyTx).to.not.be.revert(ethers);
      });
      it('collateral reserves decrease by quoted amount after first buy', async () => {
        expect(await comet.getCollateralReserves((await collateralToken.getAddress()))).to.be.equal((collateralReservesBefore - BigInt(quoteAmount)));
      });
      it('alice base balance decreases by BUY_AMOUNT', async () => {
        await expect(firstBuyTx).to.changeTokenBalance(ethers, baseToken, alice, -BUY_AMOUNT);
      });
      it('alice collateral balance increases by quoted amount', async () => {
        await expect(firstBuyTx).to.changeTokenBalance(ethers, collateralToken, alice, quoteAmount);
      });
      it('sanity: remaining collateral reserves are less than second buy quote', async () => {
        const remaining = await comet.getCollateralReserves((await collateralToken.getAddress()));
        const secondQuote = await comet.quoteCollateral((await collateralToken.getAddress()), BUY_AMOUNT);
        expect(secondQuote).to.be.gt(remaining);
      });
      it('second buyCollateral reverts with InsufficientReserves', async () => {
        await expect(comet.connect(alice).buyCollateral((await collateralToken.getAddress()), 0, BUY_AMOUNT, alice.address)).to.be.revertedWithCustomError(comet, 'InsufficientReserves');
      });
    });
  });
  // ─── Successful purchase — buyer is the recipient ───────────────────────────
  describe('successful purchase — buyer is the recipient', function () {
    // reserves = 0 < targetReserves(100e6) → collateral is for sale
    const BUY_AMOUNT = exp(50, 6);
    let reservesBefore: bigint;
    let collateralReservesBefore: bigint;
    let quoteAmount: bigint;
    let buyTx: ContractTransactionResponse;
    before(async () => {
      await baseToken.allocateTo(alice.address, exp(200, 6));
      reservesBefore = await comet.getReserves();
      collateralReservesBefore = await comet.getCollateralReserves((await collateralToken.getAddress()));
      // Note: we do not verify the quote amount logic, as it is tested in other tests
      quoteAmount = await comet.quoteCollateral((await collateralToken.getAddress()), BUY_AMOUNT);
    });
    it('sanity: reserves are below targetReserves before purchase', async () => {
      expect(reservesBefore).to.be.lt(await comet.targetReserves());
    });
    it('sanity: collateralReserves equals allocated collateral amount', async () => {
      expect(collateralReservesBefore).to.be.equal(exp(100, 18));
    });
    it('alice approves comet to spend base token', async () => {
      await expect(baseToken.connect(alice).approve((await comet.getAddress()), BUY_AMOUNT)).to.not.be.revert(ethers);
    });
    it('alice buys collateral — does not revert', async () => {
      buyTx = await comet.connect(alice).buyCollateral((await collateralToken.getAddress()), 0, BUY_AMOUNT, alice.address);
      await expect(buyTx).to.not.be.revert(ethers);
    });
    it('emits BuyCollateral with correct buyer, asset, baseAmount and collateralAmount', async () => {
      await expect(buyTx)
        .to.emit(comet, 'BuyCollateral')
        .withArgs(alice.address, (await collateralToken.getAddress()), BUY_AMOUNT, quoteAmount);
    });
    it('emits Transfer: base from alice to comet', async () => {
      await expect(buyTx)
        .to.emit(baseToken, 'Transfer')
        .withArgs(alice.address, (await comet.getAddress()), BUY_AMOUNT);
    });
    it('emits Transfer: collateral from comet to alice', async () => {
      await expect(buyTx)
        .to.emit(collateralToken, 'Transfer')
        .withArgs((await comet.getAddress()), alice.address, quoteAmount);
    });
    it('alice base balance decreases by BUY_AMOUNT', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, baseToken, alice, -BUY_AMOUNT);
    });
    it('alice collateral balance increases by quoted collateral amount', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, collateralToken, alice, quoteAmount);
    });
    it('comet base balance increases by BUY_AMOUNT', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, baseToken, comet, BUY_AMOUNT);
    });
    it('comet collateral balance decreases by quoted collateral amount', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, collateralToken, comet, (quoteAmount * BigInt(-1)));
    });
    it('protocol reserves increase by BUY_AMOUNT paid', async () => {
      expect(await comet.getReserves()).to.be.equal((reservesBefore + BigInt(BUY_AMOUNT)));
    });
    it('collateralReserves decreases by quoted collateral amount', async () => {
      expect(await comet.getCollateralReserves((await collateralToken.getAddress()))).to.be.equal((collateralReservesBefore - BigInt(quoteAmount)));
    });
  });
  // ─── Successful purchase — recipient differs from buyer ─────────────────────
  describe('successful purchase — recipient differs from buyer', function () {
    // alice pays base token, bob receives collateral
    const BUY_AMOUNT = exp(50, 6);
    let quoteAmount: bigint;
    let buyTx: ContractTransactionResponse;
    before(async () => {
      await snapshot.restore();
      await baseToken.allocateTo(alice.address, exp(200, 6));
      quoteAmount = await comet.quoteCollateral((await collateralToken.getAddress()), BUY_AMOUNT);
    });
    it('alice approves and calls buyCollateral with bob as recipient — does not revert', async () => {
      await baseToken.connect(alice).approve((await comet.getAddress()), BUY_AMOUNT);
      buyTx = await comet.connect(alice).buyCollateral((await collateralToken.getAddress()), 0, BUY_AMOUNT, bob.address);
      await expect(buyTx).to.not.be.revert(ethers);
    });
    it('emits BuyCollateral with correct buyer, asset, baseAmount and collateralAmount', async () => {
      await expect(buyTx)
        .to.emit(comet, 'BuyCollateral')
        .withArgs(alice.address, (await collateralToken.getAddress()), BUY_AMOUNT, quoteAmount);
    });
    it('emits Transfer: base from alice to comet', async () => {
      await expect(buyTx)
        .to.emit(baseToken, 'Transfer')
        .withArgs(alice.address, (await comet.getAddress()), BUY_AMOUNT);
    });
    it('emits Transfer: collateral from comet to bob', async () => {
      await expect(buyTx)
        .to.emit(collateralToken, 'Transfer')
        .withArgs((await comet.getAddress()), bob.address, quoteAmount);
    });
    it('bob collateral balance increases by quoted collateral amount', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, collateralToken, bob, quoteAmount);
    });
    it('alice collateral balance is unchanged', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, collateralToken, alice, 0);
    });
    it('alice base balance decreases by BUY_AMOUNT', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, baseToken, alice, -BUY_AMOUNT);
    });
  });
  // ─── Collateral for sale when reserves are negative ─────────────────────────
  describe('collateral for sale when reserves are negative', function () {
    // Uses configurator to set targetReserves=0 and deployAndUpgradeTo so that
    // buying is allowed when reserves are negative (reserves < 0 = targetReserves).
    //
    // Path to negative reserves using ASSET1 (borrowCF=0.75, liquidateCF=0.85, liqFactor=0.8):
    //   1. alice supplies 1000 baseToken (totalSupplyBase ≈ 1000e6)
    //   2. bob supplies 1000 ASSET1 at $1, borrows 700 baseToken
    //      (borrowCF=0.75 → max = 750; 700 < 750 ✓)
    //   3. ASSET1 price drops to $0.70
    //      collateral value = 1000×$0.70 = $700; 700×0.85(liqCF) = 595 < 700 borrow → liquidatable
    //   4. absorb: deltaBalance = 1000×0.70×0.8(liqFactor) = 560 < 700 → bad debt = 140
    //   5. After absorb (this flow inherits state from the previous flow, where alice paid 50 base
    //      for collateral, so the comet already held 50 base before step 1):
    //      balance(base) ≈ 350, totalSupplyBase ≈ 1000, totalBorrowBase = 0
    //      reserves = 350 − 1000 + 0 ≈ −650 (negative) ✓
    //      collateralReserves(ASSET1) = (100e18 pre-alloc + 1000e18 seized) − 0 = 1100e18
    const BUY_AMOUNT = exp(200, 6);
    let collateralToken1: FaucetToken;
    let reservesAfterAbsorb: bigint;
    let collateralReservesBefore: bigint;
    let quoteAmount: bigint;
    let buyTx: ContractTransactionResponse;
    before(async () => {
      // Set targetReserves to 0 so negative reserves allow buying
      await configuratorAsProxy.connect(governor).setTargetReserves((await comet.getAddress()), 0);
      await proxyAdmin.connect(governor).deployAndUpgradeTo(configuratorProxyAddress, (await comet.getAddress()));
      collateralToken1 = collateralTokens[1]; // ASSET1
      // Step 1: alice supplies 1000 baseToken
      await baseToken.allocateTo(alice.address, exp(1000, 6));
      await baseToken.connect(alice).approve((await comet.getAddress()), exp(1000, 6));
      await comet.connect(alice).supply((await baseToken.getAddress()), exp(1000, 6));
      // Step 2: bob supplies 1000 ASSET1, borrows 700 baseToken
      await collateralToken1.allocateTo(bob.address, exp(1000, 18));
      await collateralToken1.connect(bob).approve((await comet.getAddress()), exp(1000, 18));
      await comet.connect(bob).supply((await collateralToken1.getAddress()), exp(1000, 18));
      await comet.connect(bob).withdraw((await baseToken.getAddress()), exp(700, 6));
      // Step 3: ASSET1 price drops to $0.70 → position becomes liquidatable
      await priceFeeds['ASSET1'].setRoundData(0, exp(0.7, 8), 0, 0, 0);
      // Step 4: absorb creates bad debt (deltaBalance=560 < 700 borrow → deficit=140)
      await comet.connect(governor).absorb(governor.address, [bob.address]);
      reservesAfterAbsorb = await comet.getReserves();
      collateralReservesBefore = await comet.getCollateralReserves((await collateralToken1.getAddress()));
      quoteAmount = await comet.quoteCollateral((await collateralToken1.getAddress()), BUY_AMOUNT);
      await baseToken.allocateTo(dave.address, BUY_AMOUNT);
    });
    it('sanity: reserves are negative after absorb', () => {
      expect(reservesAfterAbsorb).to.be.lt(0);
    });
    it('sanity: ASSET1 collateral reserves include seized amount plus pre-allocated reserves', () => {
      // 100e18 (outer pre-allocation) + 1000e18 (bob's seized collateral, totalsCollateral cleared by absorb)
      expect(collateralReservesBefore).to.be.equal(exp(1100, 18));
    });
    it('dave approves comet to spend base token', async () => {
      await expect(baseToken.connect(dave).approve((await comet.getAddress()), BUY_AMOUNT)).to.not.be.revert(ethers);
    });
    it('dave buys ASSET1 collateral when reserves are negative — does not revert', async () => {
      buyTx = await comet.connect(dave).buyCollateral((await collateralToken1.getAddress()), 0, BUY_AMOUNT, dave.address);
      await expect(buyTx).to.not.be.revert(ethers);
    });
    it('dave base balance decreases by BUY_AMOUNT', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, baseToken, dave, -BUY_AMOUNT);
    });
    it('dave collateral balance increases by quoted collateral amount', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, collateralToken1, dave, quoteAmount);
    });
    it('comet base balance increases by BUY_AMOUNT', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, baseToken, comet, BUY_AMOUNT);
    });
    it('comet collateral balance decreases by quoted collateral amount', async () => {
      await expect(buyTx).to.changeTokenBalance(ethers, collateralToken1, comet, (quoteAmount * BigInt(-1)));
    });
    it('protocol reserves increase by exactly BUY_AMOUNT', async () => {
      // buyCollateral does not call accrueInternal; post-absorb utilization = 0 → no index change
      // reservesAfterBuy = reservesAfterAbsorb + BUY_AMOUNT ≈ −650e6 + 200e6 = −450e6
      expect(await comet.getReserves()).to.be.equal(reservesAfterAbsorb + BUY_AMOUNT);
    });
    it('protocol reserves remain negative after purchase', async () => {
      // BUY_AMOUNT(200e6) < |reservesAfterAbsorb|(≈650e6) → sum still negative
      expect(await comet.getReserves()).to.be.lt(0);
    });
    it('collateral reserves decrease by quoted collateral amount', async () => {
      expect(await comet.getCollateralReserves((await collateralToken1.getAddress()))).to.be.equal((collateralReservesBefore - BigInt(quoteAmount)));
    });
  });
  // ─── Collateral reserves vs user-owned collateral ───────────────────────────
  describe('collateral reserves vs user-owned collateral', function () {
    // collateralToken (ASSET0) has 100e18 pre-allocated to comet as reserves
    // (not tracked in totalsCollateral). When alice supplies 10e18 via protocol,
    // balance = 110e18 and totalsCollateral = 10e18.
    // getCollateralReserves = 110e18 − 10e18 = 100e18 — only the excess is buyable.
    const ALICE_COLLATERAL_AMOUNT = exp(10, 18);
    let aliceCollateralPosition: bigint;
    before(async () => {
      await snapshot.restore();
      await collateralToken.allocateTo(alice.address, ALICE_COLLATERAL_AMOUNT);
      await collateralToken.connect(alice).approve((await comet.getAddress()), ALICE_COLLATERAL_AMOUNT);
      await comet.connect(alice).supply((await collateralToken.getAddress()), ALICE_COLLATERAL_AMOUNT);
      aliceCollateralPosition = (await comet.userCollateral(alice.address, (await collateralToken.getAddress()))).balance;
    });
    it('collateralReserves equals 100e18 — only directly allocated excess is available', async () => {
      const reserves = await comet.getCollateralReserves((await collateralToken.getAddress()));
      // balance = 100e18 (pre-allocated) + 10e18 (alice supply) = 110e18
      // totalsCollateral = 10e18 → reserves = 100e18
      expect(reserves).to.be.equal(exp(100, 18));
    });
    it('bob buys from collateral reserves — does not revert', async () => {
      await baseToken.allocateTo(bob.address, exp(50, 6));
      await baseToken.connect(bob).approve((await comet.getAddress()), exp(50, 6));
      await expect(comet.connect(bob).buyCollateral((await collateralToken.getAddress()), 0, exp(50, 6), bob.address)).to.not.be.revert(ethers);
    });
    it("alice's on-protocol collateral position is unchanged after buy from reserves", async () => {
      const alicePositionAfter = (await comet.userCollateral(alice.address, (await collateralToken.getAddress()))).balance;
      expect(alicePositionAfter).to.be.equal(aliceCollateralPosition);
    });
  });
  // ─── All 24 collateral assets — extended asset list coverage ────────────────
  describe('all 24 collateral assets are purchasable — extended asset list coverage', function () {
    // Validates all 24 packed slots in AssetList are correctly readable by
    // getAssetInfoByAddress inside quoteCollateral and buyCollateral.
    // A mis-packed slot would cause BadAsset revert or a wrong price.
    // Uses the outer comet (already configured with 24 assets, 100e18 reserves each).
    //
    // All 24 buys happen sequentially (no per-test snapshots); accumulated state
    // is verified at the end for reserves and per-asset collateral reserves.
    // BUY_AMOUNT must satisfy 24 × BUY_AMOUNT < targetReserves(100e6) to avoid NotForSale.
    const BUY_AMOUNT = exp(4, 6);
    let quoteAmounts: bigint[] = [];
    let minAmounts: bigint[] = [];
    let buyTxs: ContractTransactionResponse[] = [];
    let reservesBefore: bigint;
    let collateralReservesBefore: bigint[] = [];
    before(async () => {
      await snapshot.restore();
      await baseToken.allocateTo(alice.address, BUY_AMOUNT * BigInt(MAX_ASSETS));
      await baseToken.connect(alice).approve((await comet.getAddress()), MaxUint256);
      reservesBefore = await comet.getReserves();
      for (let i = 0; i < MAX_ASSETS; i++) {
        const quote = await comet.quoteCollateral((await collateralTokens[i].getAddress()), BUY_AMOUNT);
        quoteAmounts.push(quote);
        // minAmount = quoteAmount × 99/100 (1% slippage tolerance)
        minAmounts.push(((quote * 99n) / 100n));
        collateralReservesBefore.push(await comet.getCollateralReserves((await collateralTokens[i].getAddress())));
      }
    });
    it('quote amounts are positive for each of 24 collaterals', () => {
      for (let i = 0; i < MAX_ASSETS; i++) {
        expect(quoteAmounts[i]).to.be.gt(0, `ASSET${i} quote is zero`);
      }
    });
    it('ASSET0 through ASSET23: each buyCollateral with minAmount does not revert', async () => {
      for (let i = 0; i < MAX_ASSETS; i++) {
        const tx = await comet.connect(alice).buyCollateral((await collateralTokens[i].getAddress()), minAmounts[i], BUY_AMOUNT, alice.address);
        await expect(tx).to.not.be.revert(ethers);
        buyTxs[i] = tx;
      }
    });
    it('each tx emits BuyCollateral with correct buyer, asset, baseAmount and collateralAmount', async () => {
      for (let i = 0; i < MAX_ASSETS; i++) {
        await expect(buyTxs[i])
          .to.emit(comet, 'BuyCollateral')
          .withArgs(alice.address, (await collateralTokens[i].getAddress()), BUY_AMOUNT, quoteAmounts[i]);
      }
    });
    it('each tx: comet base balance increases by BUY_AMOUNT', async () => {
      for (let i = 0; i < MAX_ASSETS; i++) {
        await expect(buyTxs[i]).to.changeTokenBalance(ethers, baseToken, comet, BUY_AMOUNT);
      }
    });
    it('each tx: comet collateral balance decreases by quoted amount', async () => {
      for (let i = 0; i < MAX_ASSETS; i++) {
        await expect(buyTxs[i]).to.changeTokenBalance(ethers, collateralTokens[i], comet, (quoteAmounts[i] * BigInt(-1)));
      }
    });
    it('each tx: alice collateral balance increases by quoted amount', async () => {
      for (let i = 0; i < MAX_ASSETS; i++) {
        await expect(buyTxs[i]).to.changeTokenBalance(ethers, collateralTokens[i], alice, quoteAmounts[i]);
      }
    });
    it('each collateral amount received exceeds minAmount — slippage protection verified', () => {
      for (let i = 0; i < MAX_ASSETS; i++) {
        // quoteAmounts[i] is actual received; minAmounts[i] = quoteAmount × 99/100
        expect(quoteAmounts[i]).to.be.gt(minAmounts[i], `ASSET${i}: received ≤ minAmount`);
      }
    });
    it('protocol reserves increase by total base amount paid across all 24 buys', async () => {
      // buyCollateral does not call accrueInternal; utilization = 0 → no index change
      // totalPaid = BUY_AMOUNT × MAX_ASSETS = 10e6 × 24 = 240e6
      const totalBasePaid = BUY_AMOUNT * BigInt(MAX_ASSETS);
      expect(await comet.getReserves()).to.be.equal((reservesBefore + BigInt(totalBasePaid)));
    });
    it('collateral reserves decrease by quoted amount for each asset', async () => {
      for (let i = 0; i < MAX_ASSETS; i++) {
        expect(await comet.getCollateralReserves((await collateralTokens[i].getAddress()))).to.be.equal((collateralReservesBefore[i] - BigInt(quoteAmounts[i])), `ASSET${i} collateral reserves mismatch`);
      }
    });
  });
  // ─── Fee-on-transfer tokens ─────────────────────────────────────────────────
  describe('fee-on-transfer tokens', function () {
    describe('fee-on-transfer base token — 1% fee', function () {
      // Non-standard fee token as base; collateral has no fee.
      // doTransferIn records net received = gross − fee as baseAmount.
      // collateralAmount and BuyCollateral event are based on net base.
      //
      // alice sends 50e6 feeBaseToken (gross), fee=1%
      //   net received by comet = 50e6 × 0.99 = 49.5e6
      //   quote(49.5e6) = 1×49.5e6×1e18 / 0.9e8 / 1e6 = 55e18 collateralToken
      let feeComet: CometWithExtendedAssetList;
      let baseToken: NonStandardFaucetFeeToken; // shadows outer; scoped to this describe
      let collateralToken: FaucetToken; // shadows outer; scoped to this describe
      let aliceFee: SignerWithAddress;
      let buyTx: ContractTransactionResponse;
      let aliceBaseTokenBefore: bigint;
      let aliceCollateralTokenBefore: bigint;
      let reservesBefore: bigint;
      const GROSS_AMOUNT = exp(50, 6);
      const NET_AMOUNT = exp(49.5, 6); // 50e6 × 0.99
      const EXPECTED_COLLATERAL = exp(55, 18); // 49.5 / 0.9
      before(async () => {
        const protocol = await makeProtocol({
          base: 'FEEBASE',
          storeFrontPriceFactor: exp(0.5, 18),
          targetReserves: exp(100, 6),
          assets: {
            FEEBASE: {
              initial: 1e6,
              decimals: 6,
              initialPrice: 1,
              factory: new NonStandardFaucetFeeToken__factory((await ethers.getSigners())[0]),
            },
            ASSET0: {
              initial: 1e7,
              decimals: 18,
              initialPrice: 1,
              liquidationFactor: exp(0.8, 18),
              supplyCap: exp(10000, 18),
            },
          },
        });
        feeComet = protocol.cometWithExtendedAssetList;
        baseToken = protocol.tokens.FEEBASE as unknown as NonStandardFaucetFeeToken;
        collateralToken = protocol.tokens.ASSET0 as FaucetToken;
        [aliceFee] = protocol.users;
        await baseToken.setParams(100, 10000); // 1% fee on base token transfers
        await collateralToken.allocateTo((await feeComet.getAddress()), exp(100, 18));
        await baseToken.allocateTo(aliceFee.address, exp(100, 6));
        aliceBaseTokenBefore = await baseToken.balanceOf(aliceFee.address);
        aliceCollateralTokenBefore = await collateralToken.balanceOf(aliceFee.address);
        reservesBefore = await feeComet.getReserves();
      });
      it('alice approves and buys — does not revert', async () => {
        await baseToken.connect(aliceFee).approve((await feeComet.getAddress()), GROSS_AMOUNT);
        buyTx = await feeComet.connect(aliceFee).buyCollateral((await collateralToken.getAddress()), 0, GROSS_AMOUNT, aliceFee.address);
        await expect(buyTx).to.not.be.revert(ethers);
      });
      it('BuyCollateral event records net baseAmount (after fee), not gross', async () => {
        await expect(buyTx)
          .to.emit(feeComet, 'BuyCollateral')
          .withArgs(aliceFee.address, (await collateralToken.getAddress()), NET_AMOUNT, EXPECTED_COLLATERAL);
      });
      it('alice receives collateral based on net base — collateral token has no fee', async () => {
        const after = await collateralToken.balanceOf(aliceFee.address);
        expect((after - BigInt(aliceCollateralTokenBefore))).to.be.equal(EXPECTED_COLLATERAL);
      });
      it('comet reserves increase by net base amount, not gross', async () => {
        const after = await feeComet.getReserves();
        expect(after).to.be.equal((reservesBefore + BigInt(NET_AMOUNT)));
      });
      it('alice base balance decreases by the gross amount sent', async () => {
        const after = await baseToken.balanceOf(aliceFee.address);
        expect(after).to.be.equal((aliceBaseTokenBefore - BigInt(GROSS_AMOUNT)));
      });
    });
    describe('fee-on-transfer collateral token — 1% fee', function () {
      // No-fee base; collateral has 1% fee on transfer out.
      // comet quotes and sends gross collateralAmount; buyer receives net after fee.
      // BuyCollateral event records gross (what comet sent, not what buyer received).
      //
      // alice sends 50e6 baseToken (no fee)
      //   net base = 50e6
      //   quote = 50/0.9 = 55_555_555_555_555_555_555 collateralToken (gross)
      //   fee = floor(55555555555555555555 / 100) = 555555555555555555
      //   alice receives 55555555555555555555 − 555555555555555555 = 55000000000000000000 (net)
      let feeComet: CometWithExtendedAssetList;
      let baseToken: FaucetToken; // shadows outer; scoped to this describe
      let collateralToken: NonStandardFaucetFeeToken; // shadows outer; scoped to this describe
      let aliceFee: SignerWithAddress;
      let buyTx: ContractTransactionResponse;
      let aliceCollateralTokenBefore: bigint;
      const BUY_AMOUNT = exp(50, 6);
      const EXPECTED_COLLATERAL_GROSS = 55555555555555555555n;
      // net = gross − floor(gross / 100) = 55555555555555555555 − 555555555555555555 = 55000000000000000000
      const EXPECTED_COLLATERAL_NET = 55000000000000000000n;
      before(async () => {
        const protocol = await makeProtocol({
          base: 'BASE',
          storeFrontPriceFactor: exp(0.5, 18),
          targetReserves: exp(100, 6),
          assets: {
            BASE: { initial: 1e6, decimals: 6, initialPrice: 1 },
            FEECOLL: {
              initial: 1e7,
              decimals: 18,
              initialPrice: 1,
              liquidationFactor: exp(0.8, 18),
              supplyCap: exp(10000, 18),
              factory: new NonStandardFaucetFeeToken__factory((await ethers.getSigners())[0]),
            },
          },
        });
        feeComet = protocol.cometWithExtendedAssetList;
        baseToken = protocol.tokens.BASE as FaucetToken;
        collateralToken = protocol.tokens.FEECOLL as unknown as NonStandardFaucetFeeToken;
        [aliceFee] = protocol.users;
        await collateralToken.setParams(100, 10000); // 1% fee on collateral transfers
        await collateralToken.allocateTo((await feeComet.getAddress()), exp(100, 18));
        await baseToken.allocateTo(aliceFee.address, exp(100, 6));
        aliceCollateralTokenBefore = await collateralToken.balanceOf(aliceFee.address);
      });
      it('alice approves and buys — does not revert', async () => {
        await baseToken.connect(aliceFee).approve((await feeComet.getAddress()), BUY_AMOUNT);
        buyTx = await feeComet.connect(aliceFee).buyCollateral((await collateralToken.getAddress()), 0, BUY_AMOUNT, aliceFee.address);
        await expect(buyTx).to.not.be.revert(ethers);
      });
      it('BuyCollateral event records gross collateral amount (pre-fee, what comet sent)', async () => {
        await expect(buyTx)
          .to.emit(feeComet, 'BuyCollateral')
          .withArgs(aliceFee.address, (await collateralToken.getAddress()), BUY_AMOUNT, EXPECTED_COLLATERAL_GROSS);
      });
      it('alice receives collateral net of transfer fee — less than the quoted gross', async () => {
        const after = await collateralToken.balanceOf(aliceFee.address);
        expect((after - BigInt(aliceCollateralTokenBefore))).to.be.equal(EXPECTED_COLLATERAL_NET);
      });
    });
  });
  // ─── Reentrancy ─────────────────────────────────────────────────────────────
  describe('reentrancy', function () {
    describe('reentrant buyCollateral via EvilToken base — is blocked', function () {
      // EVIL token re-enters buyCollateral on transferFrom.
      // Expected: the outer buyCollateral call reverts with ReentrantCallBlocked.
      let evilComet: CometWithExtendedAssetList;
      let evilBaseToken: EvilToken;
      let evilCollateralToken: FaucetToken;
      let evilAlice: SignerWithAddress;
      let evilBob: SignerWithAddress;
      before(async () => {
        const protocol = await makeProtocol({
          base: 'EVIL',
          assets: {
            EVIL: {
              decimals: 6,
              initial: 1e6,
              initialPrice: 1,
              factory: new EvilToken__factory((await ethers.getSigners())[0]),
            },
            ASSET0: { initial: 1e4, decimals: 18, initialPrice: 3000 },
          },
          targetReserves: 1,
        });
        evilComet = protocol.cometWithExtendedAssetList;
        evilCollateralToken = protocol.tokens.ASSET0 as FaucetToken;
        evilBaseToken = protocol.tokens.EVIL as unknown as EvilToken;
        [evilAlice, evilBob] = protocol.users;
        const attack = {
          attackType: ReentryAttack.BuyCollateral,
          source: evilAlice.address,
          destination: evilBob.address,
          asset: (await evilCollateralToken.getAddress()),
          amount: exp(3000, 6),
          maxCalls: 1,
        };
        await evilBaseToken.setAttack(attack);
        await evilCollateralToken.allocateTo((await evilComet.getAddress()), exp(100, 18));
        await evilBaseToken.allocateTo(evilAlice.address, exp(5000, 6));
        await evilBaseToken.connect(evilAlice).approve((await evilBaseToken.getAddress()), exp(5000, 6));
        await evilBaseToken.connect(evilAlice).approve((await evilComet.getAddress()), exp(5000, 6));
        await evilComet.connect(evilAlice).allow((await evilBaseToken.getAddress()), true);
      });
      it('reverts with ReentrantCallBlocked on second buyCollateral from callback', async () => {
        await expect(evilComet.connect(evilAlice).buyCollateral((await evilCollateralToken.getAddress()), 0, exp(3000, 6), evilAlice.address)).to.be.revertedWithCustomError(evilComet, 'ReentrantCallBlocked');
      });
    });
    describe('reentrant supply during buyCollateral is blocked — state comparison proof', function () {
      // normalProtocol vs evilProtocol: both run in the same block (automine off).
      // EVIL triggers SupplyFrom callback during buyCollateral's doTransferIn.
      //
      // Expected after mining:
      //   normal: supply went through → totalSupplyBase = 1e6, normalBob credited
      //   evil:   supply blocked      → totalSupplyBase = 0,   evilBob receives nothing
      //   collateral totals equal in both (buyCollateral executed correctly in both)
      let normalComet: CometWithExtendedAssetList;
      let evilComet: CometWithExtendedAssetList;
      let normalCollateralToken: FaucetToken;
      let evilCollateralToken: FaucetToken;
      let normalBaseToken: FaucetToken;
      let evilBaseToken: EvilToken;
      let normalAlice: SignerWithAddress;
      let normalBob: SignerWithAddress;
      let evilAlice: SignerWithAddress;
      let evilBob: SignerWithAddress;
      before(async () => {
        const collateralArgs = { initial: 1e4, decimals: 18, initialPrice: 3000 };
        const baseArgs = { decimals: 6, initial: 1e6, initialPrice: 1 };
        const normalProtocol = await makeProtocol({
          base: 'BASE',
          assets: { BASE: baseArgs, ASSET0: collateralArgs },
          targetReserves: 1,
        });
        normalComet = normalProtocol.cometWithExtendedAssetList;
        normalBaseToken = normalProtocol.tokens.BASE as FaucetToken;
        normalCollateralToken = normalProtocol.tokens.ASSET0 as FaucetToken;
        [normalAlice, normalBob, evilAlice, evilBob] = normalProtocol.users;
        const evilProtocol = await makeProtocol({
          base: 'EVIL',
          assets: {
            EVIL: { ...baseArgs, factory: new EvilToken__factory((await ethers.getSigners())[0]) },
            ASSET0: collateralArgs,
          },
          targetReserves: 1,
        });
        evilComet = evilProtocol.cometWithExtendedAssetList;
        evilCollateralToken = evilProtocol.tokens.ASSET0 as FaucetToken;
        evilBaseToken = evilProtocol.tokens.EVIL as unknown as EvilToken;
        const attack = {
          attackType: ReentryAttack.SupplyFrom,
          source: evilAlice.address,
          destination: evilBob.address,
          asset: (await evilBaseToken.getAddress()),
          amount: exp(3000, 6),
          maxCalls: 1,
        };
        await evilBaseToken.setAttack(attack);
        await normalCollateralToken.allocateTo((await normalComet.getAddress()), exp(100, 18));
        await normalBaseToken.allocateTo(normalAlice.address, exp(5000, 6));
        await evilCollateralToken.allocateTo((await evilComet.getAddress()), exp(100, 18));
        await evilBaseToken.allocateTo(evilAlice.address, exp(5000, 6));
        await normalBaseToken.connect(normalAlice).approve((await normalComet.getAddress()), exp(5000, 6));
        await evilBaseToken.connect(evilAlice).approve((await evilBaseToken.getAddress()), exp(5000, 6));
        await evilBaseToken.connect(evilAlice).approve((await evilComet.getAddress()), exp(5000, 6));
        await evilComet.connect(evilAlice).allow((await evilBaseToken.getAddress()), true);
        // Submit all txs in the same block so identical time elapses for both protocols
        await ethers.provider.send('evm_setAutomine', [false]);
        try {
          await normalComet.connect(normalAlice).supplyFrom(normalAlice.address, normalBob.address, (await normalBaseToken.getAddress()), exp(1, 6));
          await normalComet.connect(normalAlice).buyCollateral((await normalCollateralToken.getAddress()), 0, exp(3000, 6), normalAlice.address);
          // Explicit gas skips estimation so the expected revert happens in the mined block.
          await evilComet.connect(evilAlice).buyCollateral((await evilCollateralToken.getAddress()), 0, exp(3000, 6), evilAlice.address, { gasLimit: 1_000_000 });
          await ethers.provider.send('evm_mine', []);
        } finally {
          await ethers.provider.send('evm_setAutomine', [true]);
        }
      });
      it('normal protocol: supply went through — totalSupplyBase equals supplied amount', async () => {
        const totals = await normalComet.totalsBasic();
        expect(totals.totalSupplyBase).to.be.equal(exp(1, 6));
      });
      it('evil protocol: reentrant supply is blocked — totalSupplyBase is zero', async () => {
        const totals = await evilComet.totalsBasic();
        expect(totals.totalSupplyBase).to.be.equal(0);
      });
      it('normalBob received the supplied base token on-protocol', async () => {
        const bobBalance = await normalComet.balanceOf(normalBob.address);
        expect(bobBalance).to.be.equal(exp(1, 6));
      });
      it('evilBob received zero base tokens — reentrant supply was blocked', async () => {
        const evilBobBalance = await evilComet.balanceOf(evilBob.address);
        expect(evilBobBalance).to.be.equal(0);
      });
      it('collateral totals are equal — buyCollateral executed correctly in both protocols', async () => {
        const normalTotals = await normalComet.totalsCollateral((await normalCollateralToken.getAddress()));
        const evilTotals = await evilComet.totalsCollateral((await evilCollateralToken.getAddress()));
        expect(normalTotals.totalSupplyAsset).to.be.equal(evilTotals.totalSupplyAsset);
      });
    });
  });
  // ─── WBTC base / tBTC collateral — cross-decimal market ──────────────────────
  describe('buyCollateral — WBTC base (8 decimals) / tBTC collateral (18 decimals)', function () {
    // Protocol: WBTC base (8 decimals, $60,000), tBTC collateral (18 decimals, $61,000).
    // storeFrontPriceFactor=0.9, liquidationFactor(tBTC)=0.93.
    //   discountFactor       = 0.9 × (1 − 0.93) = 0.063
    //   assetPriceDiscounted  = $61,000 × (1 − 0.063) = $57,157
    //   baseScale            = 1e8 (WBTC 8 decimals)
    //   assetScale           = 1e18 (tBTC 18 decimals)
    // General quote formula:
    //   quote(baseAmount) = basePrice × baseAmount × 1e18 / assetPriceDiscounted / 1e8
    let comet: CometWithExtendedAssetList;
    let wbtc: FaucetToken;
    let tbtc: FaucetToken;
    let alice: SignerWithAddress;
    let priceFeeds: {
            [symbol: string]: SimplePriceFeed;
        };
    let snapshot: SnapshotRestorer;
    let baseScale: bigint;
    before(async () => {
      const protocol = await makeConfigurator({
        base: 'WBTC',
        storeFrontPriceFactor: exp(0.9, 18),
        targetReserves: exp(1, 8), // 1 WBTC
        assets: {
          WBTC: { initial: 1e6, decimals: 8, initialPrice: 60000 },
          TBTC: {
            initial: 1e6,
            decimals: 18,
            initialPrice: 61000,
            liquidationFactor: exp(0.93, 18),
            borrowCF: exp(0.80, 18),
            liquidateCF: exp(0.85, 18),
            supplyCap: exp(1000, 18),
          },
        },
      });
      const { cometWithExtendedAssetList, cometProxyWithExtendedAssetList, configurator, configuratorProxy } = protocol;
      comet = CometHarnessInterfaceExtendedAssetList__factory.connect(await cometProxyWithExtendedAssetList.getAddress(), cometWithExtendedAssetList.runner);
      configuratorAsProxy = Configurator__factory.connect(await configuratorProxy.getAddress(), configurator.runner);
      proxyAdmin = protocol.proxyAdmin;
      configuratorProxyAddress = (await configuratorProxy.getAddress());
      wbtc = protocol.tokens.WBTC as FaucetToken;
      tbtc = protocol.tokens.TBTC as FaucetToken;
      priceFeeds = protocol.priceFeeds;
      [alice, bob] = protocol.users;
      governor = protocol.governor;
      baseScale = await comet.baseScale();
      // Pre-allocate 10 tBTC directly to comet as collateral reserves (not tracked in totalsCollateral)
      await tbtc.allocateTo((await comet.getAddress()), exp(10, 18));
      // Give alice 5 WBTC with a standing MaxUint256 approval
      await wbtc.allocateTo(alice.address, exp(5, 8));
      await wbtc.connect(alice).approve((await comet.getAddress()), MaxUint256);
      snapshot = await takeSnapshot();
    });
    // ─── Standard buy — tBTC at premium to WBTC, buyer is recipient ──────────────
    describe('standard buy — tBTC priced above WBTC, buyer is recipient', function () {
      // tBTC ($61,000) > WBTC ($60,000): discount lowers effective tBTC price below spot
      // → buyer receives MORE tBTC than the raw price ratio would imply
      // quote(0.1 WBTC) = 60000e8 × 0.1e8 × 1e18 / 57157e8 / 1e8
      //                 = 6000 × 1e18 / 57157 ≈ 0.10497 tBTC
      const BUY_AMOUNT = exp(0.1, 8); // 10,000,000 satoshis = 0.1 WBTC
      let reservesBefore: bigint;
      let collateralReservesBefore: bigint;
      let quoteAmount: bigint;
      let buyTx: ContractTransactionResponse;
      before(async () => {
        reservesBefore = await comet.getReserves();
        collateralReservesBefore = await comet.getCollateralReserves((await tbtc.getAddress()));
        quoteAmount = await comet.quoteCollateral((await tbtc.getAddress()), BUY_AMOUNT);
      });
      it('sanity: WBTC reserves are below targetReserves before purchase', async () => {
        expect(reservesBefore).to.be.lt(await comet.targetReserves());
      });
      it('sanity: tBTC collateral reserves equal the 10 tBTC pre-allocated', () => {
        expect(collateralReservesBefore).to.be.equal(exp(10, 18));
      });
      it('sanity: quoted tBTC amount is positive', () => {
        expect(quoteAmount).to.be.gt(0);
      });
      it('sanity: discount lowers effective price — quote exceeds face-value ratio', () => {
        // Face-value (no discount): baseAmount × basePrice / tBTCprice × assetScale / baseScale
        //   = 0.1e8 × 60000e8 × 1e18 / 61000e8 / 1e8 ≈ 0.09836 tBTC
        // With 6.3% discount: effective price = 57157 → quote ≈ 0.10497 tBTC > face-value
        const faceValueQuote = exp(60000, 8) * BUY_AMOUNT * exp(1, 18) / exp(61000, 8) / baseScale;
        expect(quoteAmount).to.be.gt(faceValueQuote);
      });
      it('alice buys tBTC with WBTC — does not revert', async () => {
        buyTx = await comet.connect(alice).buyCollateral((await tbtc.getAddress()), 0, BUY_AMOUNT, alice.address);
        await expect(buyTx).to.not.be.revert(ethers);
      });
      it('emits BuyCollateral with correct buyer, asset, baseAmount and collateralAmount', async () => {
        await expect(buyTx)
          .to.emit(comet, 'BuyCollateral')
          .withArgs(alice.address, (await tbtc.getAddress()), BUY_AMOUNT, quoteAmount);
      });
      it('emits Transfer: WBTC from alice to comet', async () => {
        await expect(buyTx)
          .to.emit(wbtc, 'Transfer')
          .withArgs(alice.address, (await comet.getAddress()), BUY_AMOUNT);
      });
      it('emits Transfer: tBTC from comet to alice', async () => {
        await expect(buyTx)
          .to.emit(tbtc, 'Transfer')
          .withArgs((await comet.getAddress()), alice.address, quoteAmount);
      });
      it('alice WBTC balance decreases by BUY_AMOUNT', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, wbtc, alice, -BUY_AMOUNT);
      });
      it('alice tBTC balance increases by quoted collateral amount', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, tbtc, alice, quoteAmount);
      });
      it('comet WBTC balance increases by BUY_AMOUNT', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, wbtc, comet, BUY_AMOUNT);
      });
      it('comet tBTC balance decreases by quoted collateral amount', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, tbtc, comet, (quoteAmount * BigInt(-1)));
      });
      it('protocol WBTC reserves increase by BUY_AMOUNT', async () => {
        expect(await comet.getReserves()).to.be.equal((reservesBefore + BigInt(BUY_AMOUNT)));
      });
      it('tBTC collateral reserves decrease by quoted collateral amount', async () => {
        expect(await comet.getCollateralReserves((await tbtc.getAddress()))).to.be.equal((collateralReservesBefore - BigInt(quoteAmount)));
      });
    });
    // ─── tBTC price drops below WBTC — more collateral per satoshi ───────────────
    describe('tBTC price drops below WBTC — more collateral per satoshi', function () {
      // tBTC price set to $55,000 < WBTC $60,000.
      //   assetPriceDiscounted = 55000e8 × (1 − 0.063) = 55000e8 × 0.937 = 51535e8
      //   quote(0.1 WBTC) = 60000e8 × 0.1e8 × 1e18 / 51535e8 / 1e8
      //                   = 6000 × 1e18 / 51535 ≈ 0.11642 tBTC
      // Compare to $61,000 quote ≈ 0.10497 tBTC — buyer receives more when tBTC is cheaper.
      const BUY_AMOUNT = exp(0.1, 8);
      let quoteAtHighPrice: bigint; // quote at initial $61,000
      let quoteAtLowPrice: bigint; // quote after price drops to $55,000
      let reservesBefore: bigint;
      let collateralReservesBefore: bigint;
      let buyTx: ContractTransactionResponse;
      before(async () => {
        await snapshot.restore();
        quoteAtHighPrice = await comet.quoteCollateral((await tbtc.getAddress()), BUY_AMOUNT);
        // Drop tBTC price to $55,000
        await priceFeeds['TBTC'].setRoundData(0, exp(55000, 8), 0, 0, 0);
        quoteAtLowPrice = await comet.quoteCollateral((await tbtc.getAddress()), BUY_AMOUNT);
        reservesBefore = await comet.getReserves();
        collateralReservesBefore = await comet.getCollateralReserves((await tbtc.getAddress()));
      });
      after(async () => {
        await snapshot.restore();
      });
      it('sanity: quote increases when tBTC price drops — cheaper collateral means more received', () => {
        expect(quoteAtLowPrice).to.be.gt(quoteAtHighPrice);
      });
      it('alice buys tBTC at lower price — does not revert', async () => {
        buyTx = await comet.connect(alice).buyCollateral((await tbtc.getAddress()), 0, BUY_AMOUNT, alice.address);
        await expect(buyTx).to.not.be.revert(ethers);
      });
      it('emits BuyCollateral with collateralAmount equal to low-price quote', async () => {
        await expect(buyTx)
          .to.emit(comet, 'BuyCollateral')
          .withArgs(alice.address, (await tbtc.getAddress()), BUY_AMOUNT, quoteAtLowPrice);
      });
      it('emits Transfer: WBTC from alice to comet', async () => {
        await expect(buyTx)
          .to.emit(wbtc, 'Transfer')
          .withArgs(alice.address, (await comet.getAddress()), BUY_AMOUNT);
      });
      it('emits Transfer: tBTC from comet to alice', async () => {
        await expect(buyTx)
          .to.emit(tbtc, 'Transfer')
          .withArgs((await comet.getAddress()), alice.address, quoteAtLowPrice);
      });
      it('alice receives more tBTC than at the original $61,000 price', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, tbtc, alice, quoteAtLowPrice);
      });
      it('alice WBTC balance decreases by BUY_AMOUNT', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, wbtc, alice, -BUY_AMOUNT);
      });
      it('comet WBTC balance increases by BUY_AMOUNT', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, wbtc, comet, BUY_AMOUNT);
      });
      it('protocol reserves increase by BUY_AMOUNT', async () => {
        expect(await comet.getReserves()).to.be.equal((reservesBefore + BigInt(BUY_AMOUNT)));
      });
      it('tBTC collateral reserves decrease by low-price quote amount', async () => {
        expect(await comet.getCollateralReserves((await tbtc.getAddress()))).to.be.equal((collateralReservesBefore - BigInt(quoteAtLowPrice)));
      });
    });
    // ─── tBTC price rises above WBTC — fewer collateral per satoshi ──────────────
    describe('tBTC price rises above WBTC — fewer collateral per satoshi', function () {
      // tBTC price set to $70,000 > WBTC $60,000.
      //   assetPriceDiscounted = 70000e8 × (1 − 0.063) = 70000e8 × 0.937 = 65590e8
      //   quote(0.1 WBTC) = 60000e8 × 0.1e8 × 1e18 / 65590e8 / 1e8
      //                   = 6000 × 1e18 / 65590 ≈ 0.09150 tBTC
      // Compare to $61,000 quote ≈ 0.10497 tBTC — buyer receives fewer when tBTC is costlier.
      const BUY_AMOUNT = exp(0.1, 8);
      let quoteAtLowPrice: bigint; // quote at initial $61,000
      let quoteAtHighPrice: bigint; // quote after price rises to $70,000
      let reservesBefore: bigint;
      let collateralReservesBefore: bigint;
      let buyTx: ContractTransactionResponse;
      before(async () => {
        await snapshot.restore();
        quoteAtLowPrice = await comet.quoteCollateral((await tbtc.getAddress()), BUY_AMOUNT);
        // Raise tBTC price to $70,000
        await priceFeeds['TBTC'].setRoundData(0, exp(70000, 8), 0, 0, 0);
        quoteAtHighPrice = await comet.quoteCollateral((await tbtc.getAddress()), BUY_AMOUNT);
        reservesBefore = await comet.getReserves();
        collateralReservesBefore = await comet.getCollateralReserves((await tbtc.getAddress()));
      });
      after(async () => {
        await snapshot.restore();
      });
      it('sanity: quote decreases when tBTC price rises — costlier collateral means fewer received', () => {
        expect(quoteAtHighPrice).to.be.lt(quoteAtLowPrice);
      });
      it('alice buys tBTC at higher price — does not revert', async () => {
        buyTx = await comet.connect(alice).buyCollateral((await tbtc.getAddress()), 0, BUY_AMOUNT, alice.address);
        await expect(buyTx).to.not.be.revert(ethers);
      });
      it('emits BuyCollateral with collateralAmount equal to high-price quote', async () => {
        await expect(buyTx)
          .to.emit(comet, 'BuyCollateral')
          .withArgs(alice.address, (await tbtc.getAddress()), BUY_AMOUNT, quoteAtHighPrice);
      });
      it('emits Transfer: WBTC from alice to comet', async () => {
        await expect(buyTx)
          .to.emit(wbtc, 'Transfer')
          .withArgs(alice.address, (await comet.getAddress()), BUY_AMOUNT);
      });
      it('emits Transfer: tBTC from comet to alice', async () => {
        await expect(buyTx)
          .to.emit(tbtc, 'Transfer')
          .withArgs((await comet.getAddress()), alice.address, quoteAtHighPrice);
      });
      it('alice receives fewer tBTC than at the original $61,000 price', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, tbtc, alice, quoteAtHighPrice);
      });
      it('alice WBTC balance decreases by BUY_AMOUNT', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, wbtc, alice, -BUY_AMOUNT);
      });
      it('comet WBTC balance increases by BUY_AMOUNT', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, wbtc, comet, BUY_AMOUNT);
      });
      it('protocol reserves increase by BUY_AMOUNT', async () => {
        expect(await comet.getReserves()).to.be.equal((reservesBefore + BigInt(BUY_AMOUNT)));
      });
      it('tBTC collateral reserves decrease by high-price quote amount', async () => {
        expect(await comet.getCollateralReserves((await tbtc.getAddress()))).to.be.equal((collateralReservesBefore - BigInt(quoteAtHighPrice)));
      });
    });
    // ─── Dust base amount: 0.001 WBTC (100,000 satoshis) ─────────────────────────
    describe('dust base amount — 0.001 WBTC (100,000 satoshis)', function () {
      // Validates that the 8-decimal baseScale correctly handles sub-cent amounts
      // without rounding to zero or losing precision in the 18-decimal collateral output.
      // quote(0.001 WBTC) = 60000e8 × 0.001e8 × 1e18 / 57157e8 / 1e8
      //                   = 60 × 1e18 / 57157 ≈ 0.001049... tBTC (still non-zero)
      const BUY_AMOUNT = exp(0.001, 8); // 100,000 satoshis
      let quoteAmount: bigint;
      let reservesBefore: bigint;
      let collateralReservesBefore: bigint;
      let buyTx: ContractTransactionResponse;
      before(async () => {
        await snapshot.restore();
        quoteAmount = await comet.quoteCollateral((await tbtc.getAddress()), BUY_AMOUNT);
        reservesBefore = await comet.getReserves();
        collateralReservesBefore = await comet.getCollateralReserves((await tbtc.getAddress()));
      });
      it('sanity: dust buy yields a positive tBTC quote despite small satoshi input', () => {
        expect(quoteAmount).to.be.gt(0);
      });
      it('alice buys with dust WBTC amount — does not revert', async () => {
        buyTx = await comet.connect(alice).buyCollateral((await tbtc.getAddress()), 0, BUY_AMOUNT, alice.address);
        await expect(buyTx).to.not.be.revert(ethers);
      });
      it('emits BuyCollateral with correct dust baseAmount and positive collateralAmount', async () => {
        await expect(buyTx)
          .to.emit(comet, 'BuyCollateral')
          .withArgs(alice.address, (await tbtc.getAddress()), BUY_AMOUNT, quoteAmount);
      });
      it('emits Transfer: dust WBTC from alice to comet', async () => {
        await expect(buyTx)
          .to.emit(wbtc, 'Transfer')
          .withArgs(alice.address, (await comet.getAddress()), BUY_AMOUNT);
      });
      it('emits Transfer: tBTC from comet to alice', async () => {
        await expect(buyTx)
          .to.emit(tbtc, 'Transfer')
          .withArgs((await comet.getAddress()), alice.address, quoteAmount);
      });
      it('alice receives positive tBTC — 18-decimal collateral preserves precision for dust input', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, tbtc, alice, quoteAmount);
      });
      it('alice WBTC balance decreases by exactly the dust BUY_AMOUNT', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, wbtc, alice, -BUY_AMOUNT);
      });
      it('comet WBTC balance increases by dust BUY_AMOUNT', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, wbtc, comet, BUY_AMOUNT);
      });
      it('protocol reserves increase by dust BUY_AMOUNT', async () => {
        expect(await comet.getReserves()).to.be.equal((reservesBefore + BigInt(BUY_AMOUNT)));
      });
      it('tBTC collateral reserves decrease by quoted amount', async () => {
        expect(await comet.getCollateralReserves((await tbtc.getAddress()))).to.be.equal((collateralReservesBefore - BigInt(quoteAmount)));
      });
    });
    // ─── Large base amount: 1 full WBTC ──────────────────────────────────────────
    describe('large base amount — 1 full WBTC', function () {
      // 1 WBTC = 1e8 satoshis; quote scales linearly with baseAmount.
      // quote(1 WBTC) = 60000e8 × 1e8 × 1e18 / 57157e8 / 1e8
      //              = 60000 × 1e18 / 57157 ≈ 1.04974 tBTC
      // Covered by the 10 tBTC pre-allocated as reserves.
      const BUY_AMOUNT = exp(1, 8); // 1 WBTC = 100,000,000 satoshis
      let quoteAmount: bigint;
      let reservesBefore: bigint;
      let collateralReservesBefore: bigint;
      let buyTx: ContractTransactionResponse;
      before(async () => {
        await snapshot.restore();
        quoteAmount = await comet.quoteCollateral((await tbtc.getAddress()), BUY_AMOUNT);
        reservesBefore = await comet.getReserves();
        collateralReservesBefore = await comet.getCollateralReserves((await tbtc.getAddress()));
      });
      it('sanity: 10 tBTC reserves cover the 1 WBTC purchase quote', () => {
        // quote ≈ 1.04974 tBTC < 10 tBTC available
        expect(collateralReservesBefore).to.be.gte(quoteAmount);
      });
      it('sanity: quote for 1 WBTC is within 1 wei of 10× the quote for 0.1 WBTC — linear scaling', async () => {
        // quoteCollateral is linear in baseAmount; integer division may introduce ±1 wei rounding
        // when the numerator is not perfectly divisible at different scales
        const smallQuote = await comet.quoteCollateral((await tbtc.getAddress()), exp(0.1, 8));
        const diff = abs((quoteAmount - BigInt((smallQuote * 10n))));
        expect(diff).to.be.lte(1);
      });
      it('alice buys tBTC with 1 full WBTC — does not revert', async () => {
        buyTx = await comet.connect(alice).buyCollateral((await tbtc.getAddress()), 0, BUY_AMOUNT, alice.address);
        await expect(buyTx).to.not.be.revert(ethers);
      });
      it('emits BuyCollateral with correct buyer, asset, baseAmount and collateralAmount', async () => {
        await expect(buyTx)
          .to.emit(comet, 'BuyCollateral')
          .withArgs(alice.address, (await tbtc.getAddress()), BUY_AMOUNT, quoteAmount);
      });
      it('emits Transfer: 1 WBTC from alice to comet', async () => {
        await expect(buyTx)
          .to.emit(wbtc, 'Transfer')
          .withArgs(alice.address, (await comet.getAddress()), BUY_AMOUNT);
      });
      it('emits Transfer: tBTC from comet to alice', async () => {
        await expect(buyTx)
          .to.emit(tbtc, 'Transfer')
          .withArgs((await comet.getAddress()), alice.address, quoteAmount);
      });
      it('alice WBTC balance decreases by 1 full WBTC', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, wbtc, alice, -BUY_AMOUNT);
      });
      it('alice tBTC balance increases by quoted amount', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, tbtc, alice, quoteAmount);
      });
      it('comet WBTC balance increases by 1 full WBTC', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, wbtc, comet, BUY_AMOUNT);
      });
      it('comet tBTC balance decreases by quoted amount', async () => {
        await expect(buyTx).to.changeTokenBalance(ethers, tbtc, comet, (quoteAmount * BigInt(-1)));
      });
      it('protocol WBTC reserves increase by 1 WBTC', async () => {
        expect(await comet.getReserves()).to.be.equal((reservesBefore + BigInt(BUY_AMOUNT)));
      });
      it('tBTC collateral reserves decrease by quoted collateral amount', async () => {
        expect(await comet.getCollateralReserves((await tbtc.getAddress()))).to.be.equal((collateralReservesBefore - BigInt(quoteAmount)));
      });
    });
  });

  /**
   * @title buyCollateral at the liquidationFactor edges
   * @notice quoteCollateral applies the store front discount storeFrontPriceFactor × (1 − liquidationFactor), and skips
   *  it when liquidationFactor == 0. So both edges sell at the oracle price: LF = 1e18 because the discount is 0,
   *  LF = 0 because it is skipped. quote-collateral-test checks the view; these flows buy through buyCollateral and
   *  check the buyer gets exactly the quote, with a normal-LF asset as the control that does get a discount.
   *
   *  Setup: storeFrontPriceFactor 0.5, targetReserves high enough that collateral is always for sale,
   *  and 10 units of each collateral held by Comet as collateral reserves.
   */
  describe('buyCollateral at liquidationFactor = 0 and 1e18', function () {
    const USDC_SCALE = exp(1, 6);
    const BASE_AMOUNT = 1_000n * USDC_SCALE;
    const STORE_FRONT_PRICE_FACTOR = exp(0.5, 18);

    let comet: CometWithExtendedAssetList;
    let usdc: FaucetToken;
    let tokens: Record<string, FaucetToken>;
    let alice: SignerWithAddress;
    let fixture: SnapshotRestorer;

    const cases = [
      { symbol: 'WETH', liquidationFactor: exp(1, 18), discount: false, why: 'LF = 1e18: the discount is 0' },
      { symbol: 'WBTC', liquidationFactor: 0n, discount: false, why: 'LF = 0: the discount is skipped' },
      { symbol: 'COMP', liquidationFactor: exp(0.8, 18), discount: true, why: 'LF = 0.8 (control): 0.5 × 0.2 = 10% discount' },
    ];

    before(async function () {
      const protocol = await makeProtocol({
        base: 'USDC',
        storeFrontPriceFactor: STORE_FRONT_PRICE_FACTOR,
        targetReserves: exp(1_000_000, 6),
        assets: {
          USDC: { decimals: 6 },
          WETH: { decimals: 18, initialPrice: 3000, borrowCF: exp(0.8, 18), liquidateCF: exp(0.85, 18), liquidationFactor: exp(1, 18) },
          WBTC: { decimals: 8, initialPrice: 41000, borrowCF: exp(0.7, 18), liquidateCF: exp(0.75, 18), liquidationFactor: 0n },
          COMP: { decimals: 18, initialPrice: 175, borrowCF: exp(0.6, 18), liquidateCF: exp(0.7, 18), liquidationFactor: exp(0.8, 18) },
        },
      });
      comet = protocol.cometWithExtendedAssetList;
      tokens = protocol.tokens as Record<string, FaucetToken>;
      usdc = tokens.USDC;
      [alice] = protocol.users;

      const cometAddress = await comet.getAddress();
      for (const { symbol } of cases) {
        const scale = (await comet.getAssetInfoByAddress(await tokens[symbol].getAddress())).scale;
        await tokens[symbol].allocateTo(cometAddress, 10n * scale);
      }
      await usdc.allocateTo(alice.address, 10n * BASE_AMOUNT);
      await usdc.connect(alice).approve(cometAddress, MaxUint256);

      fixture = await takeSnapshot();
    });

    after(async function () {
      await fixture.restore();
    });

    for (const { symbol, liquidationFactor, discount, why } of cases) {
      describe(`${symbol}, ${why}`, function () {
        let asset: string;
        let quote: bigint;
        let oracleQuote: bigint;

        before(async function () {
          await fixture.restore();
          asset = await tokens[symbol].getAddress();
        });

        it('has the configured liquidationFactor', async function () {
          expect((await comet.getAssetInfoByAddress(asset)).liquidationFactor).to.equal(liquidationFactor);
        });

        it(discount ? 'quotes above the oracle price amount (discounted)' : 'quotes exactly at the oracle price', async function () {
          const info = await comet.getAssetInfoByAddress(asset);
          const assetPrice = await comet.getPrice(info.priceFeed);
          const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
          const baseScale = await comet.baseScale();
          const scale = info.scale;

          oracleQuote = basePrice * BASE_AMOUNT * scale / assetPrice / baseScale;
          quote = await comet.quoteCollateral(asset, BASE_AMOUNT);

          if (discount) {
            const discountFactor = STORE_FRONT_PRICE_FACTOR * (factorScale - liquidationFactor) / factorScale;
            const discountedPrice = assetPrice * (factorScale - discountFactor) / factorScale;
            expect(quote).to.equal(basePrice * BASE_AMOUNT * scale / discountedPrice / baseScale);
            expect(quote).to.be.greaterThan(oracleQuote);
          } else {
            expect(quote).to.equal(oracleQuote);
          }
        });

        it('buyCollateral sends the buyer exactly the quote and takes the base into reserves', async function () {
          const reservesBefore = await comet.getReserves();
          const collateralReservesBefore = await comet.getCollateralReserves(asset);
          const walletBefore = await tokens[symbol].balanceOf(alice.address);

          await expect(comet.connect(alice).buyCollateral(asset, quote, BASE_AMOUNT, alice.address))
            .to.emit(comet, 'BuyCollateral').withArgs(alice.address, asset, BASE_AMOUNT, quote);

          expect(await tokens[symbol].balanceOf(alice.address)).to.equal(walletBefore + quote);
          expect(await comet.getCollateralReserves(asset)).to.equal(collateralReservesBefore - quote);
          expect(await comet.getReserves()).to.equal(reservesBefore + BASE_AMOUNT);
        });

        it('a minAmount one above the quote reverts with TooMuchSlippage', async function () {
          await expect(comet.connect(alice).buyCollateral(asset, quote + 1n, BASE_AMOUNT, alice.address))
            .to.be.revertedWithCustomError(comet, 'TooMuchSlippage');
        });
      });
    }
  });

});


// Keep exact purchase accounting and simultaneous fees on both token transfers.
describe('buyCollateral exact-accounting regressions', function () {
  it('allows buying collateral when reserves < target reserves', async () => {
    const protocol = await makeProtocol({
      base: 'USDC',
      storeFrontPriceFactor: exp(0.5, 18),
      targetReserves: 100,
      assets: {
        USDC: {
          initial: 1e6,
          decimals: 6,
          initialPrice: 1,
        },
        COMP: {
          initial: 1e7,
          decimals: 18,
          initialPrice: 1,
          liquidationFactor: exp(0.8, 18),
        },
      }
    });
    const { cometWithExtendedAssetList : comet, tokens, users: [alice] } = protocol;
    const { USDC, COMP } = tokens;
    const cometAsA = comet.connect(alice);
    const baseAsA = USDC.connect(alice);
    const cometAddress = await comet.getAddress();
    const compAddress = await COMP.getAddress();

    // Reserves are at 0 wei

    // Set up token balances and accounting
    await USDC.allocateTo(alice.address, 100e6);
    await COMP.allocateTo(cometAddress, exp(60, 18));

    const r0 = await comet.getReserves();
    const p0 = await portfolio(protocol, alice.address);
    await wait(baseAsA.approve(cometAddress, exp(50, 6)));
    // Alice buys 50e6 wei USDC worth of COMP
    const txn = await wait(cometAsA.buyCollateral(compAddress, exp(50, 18), 50e6, alice.address));
    const p1 = await portfolio(protocol, alice.address);
    const r1 = await comet.getReserves();

    expect(r0).to.be.equal(0n);
    expect(r0).to.be.lt(await comet.targetReserves());
    expect(p0.internal).to.be.deep.equal({USDC: 0n, COMP: 0n});
    expect(p0.external).to.be.deep.equal({USDC: exp(100, 6), COMP: 0n});
    expect(p1.internal).to.be.deep.equal({USDC: 0n, COMP: 0n});
    expect(p1.external).to.be.deep.equal({USDC: exp(50, 6), COMP: 55555555555555555555n});
    expect(r1).to.be.equal(exp(50, 6));
    expect(event(txn, 0)).to.be.deep.equal({
      Transfer: {
        from: alice.address,
        to: cometAddress,
        amount: exp(50, 6),
      }
    });
    expect(event(txn, 1)).to.be.deep.equal({
      Transfer: {
        from: cometAddress,
        to: alice.address,
        amount: 55555555555555555555n,
      }
    });
    expect(event(txn, 2)).to.be.deep.equal({
      BuyCollateral: {
        buyer: alice.address,
        asset: compAddress,
        baseAmount: exp(50, 6),
        collateralAmount: 55555555555555555555n,
      }
    });
  });
  it('buys the correct amount in a fee-like situation', async () => {
    const [deployer] = await ethers.getSigners();
    const feeTokenFactory = new NonStandardFaucetFeeToken__factory(deployer);
    const protocol = await makeProtocol({
      base: 'USDT',
      storeFrontPriceFactor: exp(0.5, 18),
      targetReserves: 100,
      assets: {
        USDT: {
          initial: 1e6,
          decimals: 6,
          initialPrice: 1,
          factory: feeTokenFactory,
        },
        COMP: {
          initial: 1e7,
          decimals: 18,
          initialPrice: 1,
          liquidationFactor: exp(0.8, 18),
          factory: feeTokenFactory,
        },
      }
    });

    const { cometWithExtendedAssetList : comet, tokens, users: [alice] } = protocol;
    const { USDT, COMP } = tokens;
    const cometAddress = await comet.getAddress();
    const compAddress = await COMP.getAddress();

    // Set both COMP and USDT with 1% fees
    // So we can test internal accounting works correctly in both ways: 1. correctly deducting fees from payment during buyCollateral 2. correctly deducting fees from collateral token to buyer
    await (COMP as NonStandardFaucetFeeToken).setParams(100, 10000);
    await (USDT as NonStandardFaucetFeeToken).setParams(100, 10000);

    const cometAsA = comet.connect(alice);
    const baseAsA = USDT.connect(alice);

    // Reserves are at 0 wei

    // Set up token balances and accounting
    await USDT.allocateTo(alice.address, 100e6);
    await COMP.allocateTo(cometAddress, exp(60, 18));

    const r0 = await comet.getReserves();
    const p0 = await portfolio(protocol, alice.address);
    await wait(baseAsA.approve(cometAddress, exp(50, 6)));
    // Alice buys 50e6 wei USDT worth of COMP

    // Some math writeup for better understanding in each expects number:
    // assetPriceDiscount = 1 - (storeFrontPriceFactor * (1 - liquidationFactor)) * assetPrice
    // assetPriceDiscount = 1 - (0.5 * (1 - 0.8)) * 1 = 0.9
    // collateralAmount = basePrice * baseAmount / assetPriceDiscount
    // collateralAmount = 1 * 50 * (1 - Token Fee) / 0.9 = 1 * 50 * 0.99 / 0.9 = 55
    // actualReceiveCollateral = 55 * (1 - Token Fee) = 55 * 0.99 = 54.45
    const txn = await wait(cometAsA.buyCollateral(compAddress, exp(50, 18), 50e6, alice.address));
    const p1 = await portfolio(protocol, alice.address);
    const r1 = await comet.getReserves();

    expect(r0).to.be.equal(0n);
    expect(r0).to.be.lt(await comet.targetReserves());
    expect(p0.internal).to.be.deep.equal({ USDT: 0n, COMP: 0n });
    expect(p0.external).to.be.deep.equal({ USDT: exp(100, 6), COMP: 0n });
    expect(p1.internal).to.be.deep.equal({ USDT: 0n, COMP: 0n });
    expect(p1.external).to.be.deep.equal({ USDT: exp(50, 6), COMP: exp(54.45, 18) });
    expect(r1).to.be.equal(exp(49.5, 6)); // 50 * 0.99 = 49.5
    expect(event(txn, 0)).to.be.deep.equal({
      Transfer: {
        from: alice.address,
        to: cometAddress,
        amount: exp(49.5, 6),
      }
    });
    expect(event(txn, 1)).to.be.deep.equal({
      Transfer: {
        from: cometAddress,
        to: alice.address,
        amount: exp(54.45, 18),
      }
    });
    expect(event(txn, 2)).to.be.deep.equal({
      BuyCollateral: {
        buyer: alice.address,
        asset: compAddress,
        baseAmount: exp(49.5, 6),
        collateralAmount: exp(55, 18),
      }
    });
  });

});
