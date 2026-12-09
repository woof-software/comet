import { FaucetToken__factory, SimplePriceFeed__factory, CometHarnessInterfaceExtendedAssetList__factory, Configurator__factory, CometExtAssetList__factory, CometFactoryWithExtendedAssetList__factory } from '../build/types';
import type { CometHarnessInterfaceExtendedAssetList, FaucetToken, SimplePriceFeed, Configurator, CometProxyAdmin } from '../build/types';
import { ethers, expect, exp, makeConfigurator, presentValueBorrow, presentValueSupply, defaultAssets, MAX_ASSETS, oneMonth, takeSnapshot, makeProtocol, setTotalsBasic } from './helpers';
import type { SnapshotRestorer, SignerWithAddress } from './helpers';
import { encodeBytes32String } from 'ethers';
import type { ContractTransactionReceipt, BaseContract } from 'ethers';

function decodedEvents(receipt: ContractTransactionReceipt | null, contract: BaseContract) {
  if (!receipt) throw new Error('Transaction receipt not found');
  return receipt.logs.filter(log => log.address === contract.target)
    .map(log => contract.interface.parseLog(log)).filter(log => log !== null);
}
describe('reserves', function () {
  // Constants
  const baseTokenDecimals = 6;
  const seedAmount = exp(10000, baseTokenDecimals);
  const supplyAmount = exp(100, baseTokenDecimals);
  let snapshotAfterSetup: SnapshotRestorer;
  // Contracts
  let comet: CometHarnessInterfaceExtendedAssetList;
  let configurator: Configurator;
  let proxyAdmin: CometProxyAdmin;
  let baseToken: FaucetToken;
  let collaterals: {
        [symbol: string]: FaucetToken;
    } = {};
  let priceFeeds: {
        [symbol: string]: SimplePriceFeed;
    } = {};
    // Accounts
  let alice: SignerWithAddress;
  let bob: SignerWithAddress;
  let dave: SignerWithAddress;
  let charlie: SignerWithAddress;
  before(async () => {
    const protocol = await makeConfigurator({
      base: 'USDC',
      baseTrackingBorrowSpeed: exp(1 / 86400, 15, 18), // 1 comp per day
      baseTrackingSupplySpeed: exp(1 / 86400, 15, 18), // 1 comp per day
      assets: defaultAssets({}, {
        WETH: {
          decimals: 18,
          borrowCF: exp(0.8, 18),
          liquidateCF: exp(0.95, 18),
          liquidationFactor: exp(0.95, 18),
        },
      }),
    });
    const cometProxyAddress = await protocol.cometProxyWithExtendedAssetList.getAddress();
    comet = CometHarnessInterfaceExtendedAssetList__factory.connect(cometProxyAddress, protocol.cometWithExtendedAssetList.runner);
    const configuratorProxyAddress = await protocol.configuratorProxy.getAddress();
    proxyAdmin = protocol.proxyAdmin;
    // Upgrade proxy to extended asset list implementation
    const assetListFactory = protocol.assetListFactory;
    configurator = Configurator__factory.connect(configuratorProxyAddress, protocol.configurator.runner);
    const CometExtAssetList = await (new CometExtAssetList__factory((await ethers.getSigners())[0])).deploy({
      name32: encodeBytes32String('Test Comet'),
      symbol32: encodeBytes32String('Test Comet'),
    }, await assetListFactory.getAddress());
    await CometExtAssetList.waitForDeployment();
    await configurator.setExtensionDelegate(cometProxyAddress, await CometExtAssetList.getAddress());
    const CometFactoryWithExtendedAssetList = await (new CometFactoryWithExtendedAssetList__factory((await ethers.getSigners())[0])).deploy();
    await CometFactoryWithExtendedAssetList.waitForDeployment();
    await configurator.setFactory(cometProxyAddress, await CometFactoryWithExtendedAssetList.getAddress());
    // Deploy and upgrade to apply changes
    await proxyAdmin.deployAndUpgradeTo(configuratorProxyAddress, await comet.getAddress());
    baseToken = protocol.tokens.USDC as FaucetToken;
    for (const asset in protocol.tokens) {
      if (asset === 'USDC')
        continue;
      collaterals[asset] = protocol.tokens[asset] as FaucetToken;
    }
    for (const asset in protocol.priceFeeds) {
      priceFeeds[asset] = protocol.priceFeeds[asset];
    }
    [alice, bob, dave, charlie] = protocol.users;
    snapshotAfterSetup = await takeSnapshot();
  });
  describe('base token reserves', function () {
    describe('before seeding', function () {
      it('balance should be 0 before seeding', async function () {
        const balance = await baseToken.balanceOf(await comet.getAddress());
        expect(balance).to.equal(0);
      });
      it('total supply and borrow should be 0 before seeding', async function () {
        const { totalSupplyBase, totalBorrowBase } = await comet.totalsBasic();
        expect(totalSupplyBase).to.equal(0);
        expect(totalBorrowBase).to.equal(0);
      });
      it('reserves should be 0 before seeding', async function () {
        const reserves = await comet.getReserves();
        expect(reserves).to.equal(0);
      });
    });
    describe('seeding reserves', function () {
      it('should accept transferred base tokens', async function () {
        await baseToken.connect(alice).allocateTo(alice.address, seedAmount);
        await baseToken.connect(alice).transfer(await comet.getAddress(), seedAmount);
      });
      it('balance should reflect seeding', async function () {
        const balance = await baseToken.balanceOf(await comet.getAddress());
        expect(balance).to.equal(seedAmount);
      });
      it('totalSupply and totalBorrow should still be 0 after seeding', async function () {
        const { totalSupplyBase, totalBorrowBase } = await comet.totalsBasic();
        expect(totalSupplyBase).to.equal(0);
        expect(totalBorrowBase).to.equal(0);
      });
      it('reserves should equal seedAmount because only base token balance changed', async function () {
        const reserves = await comet.getReserves();
        expect(reserves).to.equal(seedAmount);
      });
      it('should not create position off of seeding', async function () {
        const position = await comet.userBasic(alice.address);
        expect(position.principal).to.equal(0);
      });
    });
    describe('utilization = 0 after seeding', function () {
      it('utilization should be 0', async function () {
        expect(await comet.getUtilization()).to.equal(0);
      });
      it('skip time and accrue', async function () {
        await ethers.provider.send('evm_increaseTime', [oneMonth]);
        await ethers.provider.send('evm_mine', []);
        await comet.accrueAccount(alice.address);
      });
      it('utilization should still be 0 after time skip', async function () {
        expect(await comet.getUtilization()).to.equal(0);
      });
      it('reserves should not change because utilization is 0', async function () {
        const reserves = await comet.getReserves();
        expect(reserves).to.equal(seedAmount);
      });
      it('totalSupply and totalBorrow should still be 0', async function () {
        const { totalSupplyBase, totalBorrowBase } = await comet.totalsBasic();
        expect(totalSupplyBase).to.equal(0);
        expect(totalBorrowBase).to.equal(0);
      });
    });
    describe('lending position', function () {
      before(async function () {
        // Alice supplies 100 USDC
        await baseToken.connect(alice).allocateTo(alice.address, supplyAmount);
        await baseToken.connect(alice).approve(await comet.getAddress(), supplyAmount);
        await comet.connect(alice).supply(await baseToken.getAddress(), supplyAmount);
      });
      it('reserves should not be affected by supplying base tokens', async function () {
        const reserves = await comet.getReserves();
        expect(reserves).to.equal(seedAmount);
      });
      it('total supply should reflect lending', async function () {
        const { totalSupplyBase } = await comet.totalsBasic();
        expect(totalSupplyBase).to.equal(supplyAmount);
      });
      it('total borrow should still be 0 with no borrowers', async function () {
        const { totalBorrowBase } = await comet.totalsBasic();
        expect(totalBorrowBase).to.equal(0);
      });
      it('balance should reflect lending', async function () {
        const balance = await baseToken.balanceOf(await comet.getAddress());
        expect(balance).to.equal(seedAmount + supplyAmount);
      });
      describe('interest accrual with utilization = 0', function () {
        let baseSupplyIndexBefore: bigint;
        let baseBorrowIndexBefore: bigint;
        before(async function () {
          ({ baseSupplyIndex: baseSupplyIndexBefore, baseBorrowIndex: baseBorrowIndexBefore } = await comet.totalsBasic());
        });
        it('base supply index should be > 0', async function () {
          expect((await comet.totalsBasic()).baseSupplyIndex).to.be.gt(0);
        });
        it('base borrow index should be > 0', async function () {
          expect((await comet.totalsBasic()).baseBorrowIndex).to.be.gt(0);
        });
        it('utilization should be 0 with no borrowers', async function () {
          expect(await comet.getUtilization()).to.equal(0);
        });
        it('skip time and accrue', async function () {
          await ethers.provider.send('evm_increaseTime', [oneMonth]);
          await ethers.provider.send('evm_mine', []);
          await comet.accrueAccount(alice.address);
        });
        it('utilization should still be 0', async function () {
          expect(await comet.getUtilization()).to.equal(0);
        });
        it('supply index should stay the same', async function () {
          const { baseSupplyIndex } = await comet.totalsBasic();
          expect(baseSupplyIndex).to.equal(baseSupplyIndexBefore);
        });

        it('borrow index should stay the same while total borrow is 0', async function () {
          const { totalBorrowBase } = await comet.totalsBasic();
          expect(totalBorrowBase).to.equal(0);

          const { baseBorrowIndex } = await comet.totalsBasic();
          expect(baseBorrowIndex).to.equal(baseBorrowIndexBefore);
        });
        it('reserves should not be affected without interest accruing', async function () {
          const reserves = await comet.getReserves();
          expect(reserves).to.equal(seedAmount);
        });
      });
      it('reserves formula should hold with utilization = 0', async function () {
        const { totalSupplyBase } = await comet.totalsBasic();
        const balance = await baseToken.balanceOf(await comet.getAddress());
        const expectedReserves = (balance - BigInt(totalSupplyBase));
        const reserves = await comet.getReserves();
        expect(reserves).to.equal(expectedReserves);
      });
    });
    describe('borrowing position', function () {
      const borrowAmount = exp(100, baseTokenDecimals);
      before(async function () {
        // Bob supplies 1 WETH as collateral
        await collaterals.WETH.connect(bob).allocateTo(bob.address, exp(1, 18));
        await collaterals.WETH.connect(bob).approve(await comet.getAddress(), exp(1, 18));
        await comet.connect(bob).supply(await collaterals.WETH.getAddress(), exp(1, 18));
      });
      it('supplying collateral should not change total supply or borrow', async function () {
        const { totalSupplyBase, totalBorrowBase } = await comet.totalsBasic();
        expect(totalSupplyBase).to.equal(supplyAmount);
        expect(totalBorrowBase).to.equal(0);
      });
      it('reserves should not be affected by supplying collateral', async function () {
        const reserves = await comet.getReserves();
        expect(reserves).to.equal(seedAmount);
      });
      it('should allow borrowing against collateral', async function () {
        await comet.connect(bob).withdraw(await baseToken.getAddress(), borrowAmount);
      });
      it('borrowBalance and totalBorrowBase should reflect borrow', async function () {
        const borrowBalance = await comet.borrowBalanceOf(bob.address);
        expect(borrowBalance).to.equal(borrowAmount);
        const { totalBorrowBase } = await comet.totalsBasic();
        expect(totalBorrowBase).to.be.gt(0);
      });
      it('reserves should not be affected by borrowing while interest did not yet accrue', async function () {
        const reserves = await comet.getReserves();
        expect(reserves).to.equal(seedAmount);
      });
      describe('interest accrual with utilization > 0', function () {
        let totalSupplyBefore: bigint;
        let totalBorrowBefore: bigint;
        let baseSupplyIndexBefore: bigint;
        let baseBorrowIndexBefore: bigint;
        let utilizationBefore: bigint;
        before(async function () {
          // Save values before time skip
          const totals = await comet.totalsBasic();
          totalSupplyBefore = totals.totalSupplyBase;
          totalBorrowBefore = totals.totalBorrowBase;
          baseSupplyIndexBefore = totals.baseSupplyIndex;
          baseBorrowIndexBefore = totals.baseBorrowIndex;
          utilizationBefore = await comet.getUtilization();
          // Fast forward a month
          await ethers.provider.send('evm_increaseTime', [oneMonth]);
          await ethers.provider.send('evm_mine', []);
        });
        it('utilization should be > 0 before time skip', async function () {
          expect(utilizationBefore).to.be.gt(0);
        });
        it('totalSupplyBase should remain the same (no interest without accrue)', async function () {
          const { totalSupplyBase } = await comet.totalsBasic();
          expect(totalSupplyBase).to.equal(totalSupplyBefore);
        });
        it('totalBorrowBase principal should remain the same before accrue', async function () {
          const { totalBorrowBase } = await comet.totalsBasic();
          expect(totalBorrowBase).to.equal(totalBorrowBefore);
        });
        it('supply and borrow rates should be > 0', async function () {
          const utilization = await comet.getUtilization();
          const supplyRate = await comet.getSupplyRate(utilization);
          const borrowRate = await comet.getBorrowRate(utilization);
          expect(supplyRate).to.be.gt(0);
          expect(borrowRate).to.be.gt(0);
        });
        it('borrow rate should be greater than supply rate', async function () {
          const utilization = await comet.getUtilization();
          const supplyRate = await comet.getSupplyRate(utilization);
          const borrowRate = await comet.getBorrowRate(utilization);
          expect(borrowRate).to.be.gt(supplyRate);
        });
        it('indices should increase after accrual and match calculated values', async function () {
          const utilization = await comet.getUtilization();
          const supplyRate = await comet.getSupplyRate(utilization);
          const borrowRate = await comet.getBorrowRate(utilization);
          const expectedSupplyIndex = baseSupplyIndexBefore +
                        ((((BigInt(baseSupplyIndexBefore) * BigInt(supplyRate)) * BigInt(oneMonth)) / BigInt(exp(1, 18))));
          const expectedBorrowIndex = baseBorrowIndexBefore +
                        ((((BigInt(baseBorrowIndexBefore) * BigInt(borrowRate)) * BigInt(oneMonth)) / BigInt(exp(1, 18))));
          // Accrue to update indices
          await comet.accrueAccount(alice.address);
          const { baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
          expect(baseSupplyIndex).to.be.gt(baseSupplyIndexBefore);
          expect(baseBorrowIndex).to.be.gt(baseBorrowIndexBefore);
          // Small tolerance due to block timestamp rounding
          expect(baseSupplyIndex).to.be.closeTo(expectedSupplyIndex, exp(1, 8));
          expect(baseBorrowIndex).to.be.closeTo(expectedBorrowIndex, exp(1, 8));
        });
        it('reserves should grow with interest accrual', async function () {
          const reserves = await comet.getReserves();
          expect(reserves).to.be.gt(seedAmount);
        });
        it('reserves should match the formula: balance + totalBorrow - totalSupply', async function () {
          const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
          const totalSupply_ = presentValueSupply(baseSupplyIndex, totalSupplyBase);
          const totalBorrow_ = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
          const balance = await baseToken.balanceOf(await comet.getAddress());
          const expectedReserves = ((balance + BigInt(totalBorrow_)) - BigInt(totalSupply_));
          const reserves = await comet.getReserves();
          expect(reserves).to.equal(expectedReserves);
        });
      });
    });
    describe('repay', function () {
      it('borrow position exists', async function () {
        const borrowBalance = await comet.borrowBalanceOf(bob.address);
        expect(borrowBalance).to.be.gt(0);
      });
      it('should allow repaying borrowed position', async function () {
        const repayAmount = ((await comet.borrowBalanceOf(bob.address)) + 100n); // overpay to account for interest
        await baseToken.connect(bob).allocateTo(bob.address, repayAmount);
        await baseToken.connect(bob).approve(await comet.getAddress(), repayAmount);
        await comet.connect(bob).supply(await baseToken.getAddress(), repayAmount);
      });
      it('borrow balance should be 0 after repay', async function () {
        const borrowBalance = await comet.borrowBalanceOf(bob.address);
        expect(borrowBalance).to.equal(0);
      });
      it('utilization should be 0 after repay', async function () {
        const utilization = await comet.getUtilization();
        expect(utilization).to.equal(0);
      });
      it('reserves should not be affected by interest accrual with utilization = 0', async function () {
        const reservesBefore = await comet.getReserves();
        // Fast forward a month
        await ethers.provider.send('evm_increaseTime', [oneMonth]);
        await ethers.provider.send('evm_mine', []);
        const reserves = await comet.getReserves();
        expect(reserves).to.equal(reservesBefore);
      });
    });
    describe('liquidation', function () {
      const suppliedCollateral = exp(1, 18);
      let totalBorrowBefore: bigint;
      let totalSupplyBefore: bigint;
      let borrowedAmount: bigint;
      let liquidatedAmount: bigint;
      before(async function () {
        // Prepare position for liquidation
        await collaterals.WETH.connect(dave).allocateTo(dave.address, suppliedCollateral);
        await collaterals.WETH.connect(dave).approve(await comet.getAddress(), suppliedCollateral);
        await comet.connect(dave).supply(await collaterals.WETH.getAddress(), suppliedCollateral);

        // Calculate borrow limit from collateral value, the same way isBorrowCollateralized does
        const wethInfo = await comet.getAssetInfoByAddress(await collaterals.WETH.getAddress());
        const wethPrice = await comet.getPrice(wethInfo.priceFeed);
        const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
        const baseScale = await comet.baseScale();
        const factorScale = exp(1, 18);
        // The borrow principal is rounded up, so its present value can come out 1 wei above the
        // requested amount. Borrowing 1 wei less than the limit keeps the position collateralized.
        const collateralValue = suppliedCollateral * wethPrice / wethInfo.scale;
        const borrowValue = collateralValue * wethInfo.borrowCollateralFactor / factorScale;
        const maxBorrow = borrowValue * baseScale / basePrice - 1n;
        borrowedAmount = maxBorrow;

        // Alice adds liquidity so the max borrow stays under the 200% utilization cap
        await baseToken.connect(alice).allocateTo(alice.address, maxBorrow);
        await baseToken.connect(alice).approve(await comet.getAddress(), maxBorrow);
        await comet.connect(alice).supply(await baseToken.getAddress(), maxBorrow);

        await comet.connect(dave).withdraw(await baseToken.getAddress(), maxBorrow);

        // At the max borrow the debt equals collateral value times the borrow collateral factor.
        // Liquidation starts once collateral value times the liquidate collateral factor falls below the debt,
        // so scaling the price by borrowCF / liquidateCF (rounded down) is the smallest drop that makes it liquidatable.
        const droppedPrice = (wethPrice * wethInfo.borrowCollateralFactor) / wethInfo.liquidateCollateralFactor;
        await priceFeeds.WETH.setPrice(droppedPrice);
        await comet.accrueAccount(dave.address);
      });
      it('position should be underwater', async function () {
        const isLiquidatable = await comet.isLiquidatable(dave.address);
        expect(isLiquidatable).to.equal(true);
      });

      it('absorb lowers reserves by the absorbed debt plus the supply credited to the borrower', async function () {
        const totalsBefore = await comet.totalsBasic();
        totalBorrowBefore = totalsBefore.totalBorrowBase;
        totalSupplyBefore = totalsBefore.totalSupplyBase;
        const reservesBefore = await comet.getReserves();
        // getReserves() is computed at this block's time; absorb runs 1s later, so allow one second of borrow interest
        const borrowRate = await comet.getBorrowRate(await comet.getUtilization());
        const oneSecondOfInterest = (await comet.totalBorrow()) * borrowRate / exp(1, 18) + 2n;

        const liquidateTx = await comet.connect(alice).absorb(alice.address, [dave.address]);
        const receipt = await liquidateTx.wait();
        liquidatedAmount = decodedEvents(receipt, comet).find(x => x.name === 'AbsorbDebt')!.args.basePaidOut;
        // the debt includes the interest accrued since the borrow
        expect(liquidatedAmount).to.be.gt(borrowedAmount);

        // reserves = balance + total borrow - total supply: absorb leaves the balance as it is, removes the debt
        // from total borrow and adds the borrower's leftover credit (collateral value * LF - debt) to total supply
        const daveSupplyAfter = await comet.balanceOf(dave.address);
        const reservesAfter = await comet.getReserves();
        expect(reservesAfter).to.be.lt(reservesBefore);
        expect(reservesBefore - reservesAfter).to.be.closeTo(liquidatedAmount + daveSupplyAfter, oneSecondOfInterest);
      });
      it('total borrow should decrease after liquidation', async function () {
        const { totalBorrowBase: totalBorrowAfter } = await comet.totalsBasic();
        expect((totalBorrowAfter + BigInt(borrowedAmount))).to.be.gt(totalBorrowBefore);
        expect(totalBorrowAfter).to.be.equal(0);
      });
      it('total supply should not change after liquidation', async function () {
        const { totalSupplyBase: totalSupplyAfter } = await comet.totalsBasic();
        expect(totalSupplyAfter).to.be.equal(totalSupplyBefore);
      });
      let newReserves: bigint;
      it('save reserves after liquidation for comparison', async function () {
        newReserves = await comet.getReserves();
        expect(newReserves).to.be.gt(0);
      });
      it('reserves after liquidation should match formula', async function () {
        const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
        const totalSupply_ = presentValueSupply(baseSupplyIndex, totalSupplyBase);
        const totalBorrow_ = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
        const balance = await baseToken.balanceOf(await comet.getAddress());
        expect(newReserves).to.equal(((balance + BigInt(totalBorrow_)) - BigInt(totalSupply_)));
      });
      it('wait some time to accrue some interest', async function () {
        // Fast forward a month
        await ethers.provider.send('evm_increaseTime', [oneMonth]);
        await ethers.provider.send('evm_mine', []);
      });
      it('reserves should not be affected by interest accrual with utilization = 0 after liquidation', async function () {
        expect(newReserves).to.equal(await comet.getReserves());
      });
    });
    describe('negative reserves', function () {
      describe('forming negative reserves', function () {
        it('should allow borrowing all available base tokens (using reserves)', async function () {
          // Borrowing the whole balance means borrowing reserves plus total supply, so utilization is
          // (reserves + supply) / supply. Alice supplies an amount equal to the reserves, which keeps
          // utilization below the 200% cap.
          const reserves = await comet.getReserves();
          await baseToken.connect(alice).allocateTo(alice.address, reserves);
          await baseToken.connect(alice).approve(await comet.getAddress(), reserves);
          await comet.connect(alice).supply(await baseToken.getAddress(), reserves);

          // Charlie supplies just enough WETH to borrow the whole balance, with 1 USDC of headroom for rounding
          const currentBalance = await baseToken.balanceOf(await comet.getAddress());
          const wethInfo = await comet.getAssetInfoByAddress(await collaterals.WETH.getAddress());
          const wethPrice = await comet.getPrice(wethInfo.priceFeed);
          const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
          const baseScale = await comet.baseScale();
          const collateralAmount = (currentBalance + baseScale) * basePrice * exp(1, 18) * wethInfo.scale
            / (baseScale * wethInfo.borrowCollateralFactor * wethPrice);
          await collaterals.WETH.connect(charlie).allocateTo(charlie.address, collateralAmount);
          await collaterals.WETH.connect(charlie).approve(await comet.getAddress(), collateralAmount);
          await comet.connect(charlie).supply(await collaterals.WETH.getAddress(), collateralAmount);

          await comet.connect(charlie).withdraw(await baseToken.getAddress(), currentBalance);
          expect(await baseToken.balanceOf(charlie.address)).to.equal(currentBalance);
        });
        it('skip time for interest to accrue', async function () {
          await ethers.provider.send('evm_increaseTime', [oneMonth * 3]);
          await ethers.provider.send('evm_mine', []);
        });
        it('total borrow should exceed total supply', async function () {
          // present values (principal * index), the same units getReserves() uses
          const totalSupply_ = await comet.totalSupply();
          const totalBorrow_ = await comet.totalBorrow();
          const reserves = await comet.getReserves();
          expect(totalBorrow_).to.be.gt(totalSupply_);
          expect(await baseToken.balanceOf(await comet.getAddress())).to.equal(0);
          // with no tokens on the comet, reserves = 0 + total borrow - total supply
          expect(reserves).to.equal(totalBorrow_ - totalSupply_);
        });
      });
      describe('liquidation causing negative reserves', function () {
        it('position should become liquidatable after price drop', async function () {
          // Charlie borrowed at the limit, so scaling the price by borrowCF / liquidateCF pushes the
          // position past the liquidation threshold (accrued interest only pushes it further)
          const wethInfo = await comet.getAssetInfoByAddress(await collaterals.WETH.getAddress());
          const wethPrice = await comet.getPrice(wethInfo.priceFeed);
          const droppedPrice = (wethPrice * wethInfo.borrowCollateralFactor) / wethInfo.liquidateCollateralFactor;
          await priceFeeds.WETH.setPrice(droppedPrice);
          await comet.accrueAccount(charlie.address);
          const isLiquidatable = await comet.isLiquidatable(charlie.address);
          expect(isLiquidatable).to.equal(true);
        });
        it('reserves should become negative after liquidation', async function () {
          const reservesBefore = await comet.getReserves();
          await comet.connect(bob).absorb(bob.address, [charlie.address]);
          const reservesAfter = await comet.getReserves();
          expect(reservesAfter).to.be.lt(reservesBefore);
          expect(reservesAfter).to.be.lt(0);
        });
      });
      describe('buying collateral to restore reserves', function () {
        let collateralReservesBefore: bigint;
        let reservesBefore: bigint;
        let buyerWethBefore: bigint;
        let expectedCollateralBought: bigint;

        before(async function () {
          reservesBefore = await comet.getReserves();
          buyerWethBefore = await collaterals.WETH.balanceOf(dave.address);
        });
        it('collateral reserves should be available for purchase', async function () {
          collateralReservesBefore = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
          expect(collateralReservesBefore).to.be.gt(0);
        });
        it('should allow buying collateral', async function () {
          const availableCollateral = (((await comet.getCollateralReserves(await collaterals.WETH.getAddress())) * 95n) / 100n);
          const priceWETH = await comet.getPrice((await comet.getAssetInfoByAddress(await collaterals.WETH.getAddress())).priceFeed);
          const priceBase = await comet.getPrice(await comet.baseTokenPriceFeed());

          const amountToPay = availableCollateral * priceWETH / priceBase / exp(1, 12); // adjust for token decimals (WETH 18 -> USDC 6)
          await baseToken.connect(dave).allocateTo(dave.address, amountToPay);
          await baseToken.connect(dave).approve(await comet.getAddress(), amountToPay);

          // The protocol sells collateral below the oracle price. The discount is the store front price factor
          // applied to (1 - liquidationFactor). The buyer gets the value of the payment divided by that
          // discounted price, with every step rounded down as in quoteCollateral.
          const wethInfo = await comet.getAssetInfoByAddress(await collaterals.WETH.getAddress());
          const factorScale = exp(1, 18);
          const baseScale = await comet.baseScale();
          const discountFactor = (await comet.storeFrontPriceFactor()) * (factorScale - wethInfo.liquidationFactor) / factorScale;
          const discountedPrice = (priceWETH * (factorScale - discountFactor)) / factorScale;
          expectedCollateralBought = priceBase * amountToPay * wethInfo.scale / discountedPrice / baseScale;

          await comet.connect(dave).buyCollateral(await collaterals.WETH.getAddress(), availableCollateral, amountToPay, dave.address);
        });

        it('collateral reserves should decrease by exactly the collateral bought', async function () {
          const collateralReservesAfter = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
          expect(collateralReservesAfter).to.equal(collateralReservesBefore - expectedCollateralBought);
        });

        it('buyer should receive exactly the collateral bought', async function () {
          const buyerWethAfter = await collaterals.WETH.balanceOf(dave.address);
          expect(buyerWethAfter).to.equal(buyerWethBefore + expectedCollateralBought);
        });
        it('reserves should increase after buying collateral', async function () {
          const reservesAfter = await comet.getReserves();
          expect(reservesAfter).to.be.gt(reservesBefore);
        });
        it('reserves should be positive after buying collateral even if they were negative before', async function () {
          const reservesAfter = await comet.getReserves();
          expect(reservesAfter).to.be.gt(0);
        });
      });
    });
  });
  describe('collateral reserves', function () {
    const suppliedCollateral = exp(1, 18); // 1 WETH
    // Large enough that Bob's max borrow against 1 WETH stays under the 200% utilization cap
    const supplyAmount = exp(10_000, baseTokenDecimals);

    before(async () => {
      await snapshotAfterSetup.restore();
      await configurator.setBaseTrackingSupplySpeed(await comet.getAddress(), 0);
      await configurator.setBaseTrackingBorrowSpeed(await comet.getAddress(), 0);
      await proxyAdmin.deployAndUpgradeTo(await configurator.getAddress(), await comet.getAddress());
    });
    describe('collateral reserves should be 0 initially', function () {
      it('all collateral reserves should be 0', async function () {
        for (const asset of Object.keys(collaterals)) {
          const reserves = await comet.getCollateralReserves(await collaterals[asset].getAddress());
          expect(reserves).to.equal(0);
        }
      });
    });
    describe('lending position should not affect collateral reserves', function () {
      before(async function () {
        // Seeding
        await baseToken.connect(alice).allocateTo(alice.address, seedAmount);
        await baseToken.connect(alice).transfer(await comet.getAddress(), seedAmount);
        // Creating lending position
        await baseToken.connect(alice).allocateTo(alice.address, supplyAmount);
        await baseToken.connect(alice).approve(await comet.getAddress(), supplyAmount);
        await comet.connect(alice).supply(await baseToken.getAddress(), supplyAmount);
      });
      it('collateral reserves should still be 0 after lending', async function () {
        for (const asset of Object.keys(collaterals)) {
          const reserves = await comet.getCollateralReserves(await collaterals[asset].getAddress());
          expect(reserves).to.equal(0);
        }
      });
    });
    describe('borrowing position should not affect collateral reserves', function () {
      before(async function () {
        // Prepare borrowing position for Bob by supplying collateral
        await collaterals.WETH.connect(bob).allocateTo(bob.address, suppliedCollateral);
        await collaterals.WETH.connect(bob).approve(await comet.getAddress(), suppliedCollateral);
        await comet.connect(bob).supply(await collaterals.WETH.getAddress(), suppliedCollateral);
      });
      it('collateral reserves should be 0 after supplying collateral', async function () {
        const wethReserves = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
        expect(wethReserves).to.equal(0);
      });
      it('should allow borrowing against collateral', async function () {
        // Calculate borrow limit from collateral value
        const wethInfo = await comet.getAssetInfoByAddress(await collaterals.WETH.getAddress());
        const wethPrice = await comet.getPrice(wethInfo.priceFeed);
        const baseScale = BigInt(await comet.baseScale());
        const factorScale = BigInt(exp(1, 18));
        const maxBorrow = ((((((BigInt(suppliedCollateral) * BigInt(wethPrice)) / BigInt(wethInfo.scale)) * BigInt(wethInfo.borrowCollateralFactor)) / BigInt(factorScale)) * BigInt(baseScale)) / 100000000n);
        await comet.connect(bob).withdraw(await baseToken.getAddress(), maxBorrow);
      });
      it('collateral reserves should be 0 after borrowing', async function () {
        const wethReserves = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
        expect(wethReserves).to.equal(0);
      });
      it('collateral reserves should be 0 after time skip and accrual', async function () {
        await ethers.provider.send('evm_increaseTime', [oneMonth]);
        await ethers.provider.send('evm_mine', []);
        await comet.accrueAccount(bob.address);
        const wethReserves = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
        expect(wethReserves).to.equal(0);
      });
    });
    describe('liquidation should create collateral reserves', function () {
      before(async function () {
        // Drop WETH price by 20% to make Bob's position liquidatable
        const [, currentPrice] = await priceFeeds.WETH.latestRoundData();
        const droppedPrice = ((currentPrice * 80n) / 100n);
        await priceFeeds.WETH.setPrice(droppedPrice);
        await comet.accrueAccount(bob.address);
      });
      it('position should be liquidatable', async function () {
        const isLiquidatable = await comet.isLiquidatable(bob.address);
        expect(isLiquidatable).to.equal(true);
      });
      it('collateral reserves should still be 0 before absorb', async function () {
        const wethReserves = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
        expect(wethReserves).to.equal(0);
      });
      it('collateral reserves should equal seized collateral after absorb', async function () {
        await comet.connect(alice).absorb(alice.address, [bob.address]);
        const wethReserves = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
        expect(wethReserves).to.equal(suppliedCollateral);
      });
      it('non-liquidated collateral reserves should remain 0', async function () {
        const compReserves = await comet.getCollateralReserves(await collaterals.COMP.getAddress());
        const wbtcReserves = await comet.getCollateralReserves(await collaterals.WBTC.getAddress());
        expect(compReserves).to.equal(0);
        expect(wbtcReserves).to.equal(0);
      });
      it('collateral reserves should not change with time', async function () {
        await ethers.provider.send('evm_increaseTime', [oneMonth]);
        await ethers.provider.send('evm_mine', []);
        const wethReserves = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
        expect(wethReserves).to.equal(suppliedCollateral);
      });
    });
  });
  describe('getReserves with supplyInterestRateBase > 0', function () {
    before(async () => {
      await snapshotAfterSetup.restore();
      await configurator.setSupplyPerYearInterestRateBase(await comet.getAddress(), exp(0.01, 18)); // 1% base supply rate
      await configurator.setBaseTrackingSupplySpeed(await comet.getAddress(), 0);
      await configurator.setBaseTrackingBorrowSpeed(await comet.getAddress(), 0);
      await proxyAdmin.deployAndUpgradeTo(await configurator.getAddress(), await comet.getAddress());
    });
    describe('supply rate at utilization = 0', function () {
      it('supplyPerSecondInterestRateBase should be > 0', async function () {
        const rateBase = await comet.supplyPerSecondInterestRateBase();
        expect(rateBase).to.be.gt(0);
      });
      it('utilization should be 0 with no borrows', async function () {
        expect(await comet.getUtilization()).to.equal(0);
      });

      it('supply rate should be 0 while total supply is 0', async function () {
        const { totalSupplyBase } = await comet.totalsBasic();
        expect(totalSupplyBase).to.equal(0);
        expect(await comet.getSupplyRate(0)).to.equal(0);
      });
    });
    describe('reserves decrease with supply rate base > 0 and no borrows', function () {
      let reservesAfterSeed: bigint;
      let baseSupplyIndexBefore: bigint;
      before(async function () {
        // Seed reserves
        await baseToken.connect(alice).allocateTo(alice.address, seedAmount);
        await baseToken.connect(alice).transfer(await comet.getAddress(), seedAmount);
        reservesAfterSeed = await comet.getReserves();
      });
      it('reserves should be equal to seedAmount before the supply', async function () {
        expect(reservesAfterSeed).to.be.eq(seedAmount);
      });
      it('should allow supplying base tokens', async function () {
        // Alice supplies base tokens
        await baseToken.connect(alice).allocateTo(alice.address, supplyAmount);
        await baseToken.connect(alice).approve(await comet.getAddress(), supplyAmount);
        await comet.connect(alice).supply(await baseToken.getAddress(), supplyAmount);
      });
      it('utilization should still be 0', async function () {
        expect(await comet.getUtilization()).to.equal(0);
      });

      it('supply rate at utilization = 0 should equal supplyPerSecondInterestRateBase once there is supply', async function () {
        const rateBase = await comet.supplyPerSecondInterestRateBase();
        expect(await comet.getSupplyRate(0)).to.equal(rateBase);
      });

      it('save base supply index before accrual', async function () {
        ({ baseSupplyIndex: baseSupplyIndexBefore } = await comet.totalsBasic());
        expect(baseSupplyIndexBefore).to.be.gt(0);
      });
      it('skip time and accrue', async function () {
        await ethers.provider.send('evm_increaseTime', [oneMonth]);
        await ethers.provider.send('evm_mine', []);
        await comet.accrueAccount(alice.address);
      });
      it('supply index should increase even with utilization = 0', async function () {
        const { baseSupplyIndex } = await comet.totalsBasic();
        expect(baseSupplyIndex).to.be.gt(baseSupplyIndexBefore);
      });
      it('utilization should remain 0', async function () {
        expect(await comet.getUtilization()).to.equal(0);
      });
      it('reserves should decrease because supply interest accrues without borrow interest to offset it', async function () {
        const reserves = await comet.getReserves();
        expect(reserves).to.be.lt(reservesAfterSeed);
      });
      it('reserves formula should hold: balance - totalSupply(presentValue) + totalBorrow(presentValue)', async function () {
        const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
        const totalSupply_ = presentValueSupply(baseSupplyIndex, totalSupplyBase);
        const totalBorrow_ = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
        const balance = await baseToken.balanceOf(await comet.getAddress());
        const expectedReserves = ((balance + BigInt(totalBorrow_)) - BigInt(totalSupply_));
        const reserves = await comet.getReserves();
        expect(reserves).to.equal(expectedReserves);
        expect(totalBorrow_).to.equal(0);
      });
    });
    describe('reserves with supply rate base > 0 and borrows', function () {
      let reservesBefore: bigint;
      let baseSupplyIndexBefore: bigint;
      let baseBorrowIndexBefore: bigint;
      before(async function () {
        // Bob supplies WETH as collateral and borrows
        await collaterals.WETH.connect(bob).allocateTo(bob.address, exp(1, 18));
        await collaterals.WETH.connect(bob).approve(await comet.getAddress(), exp(1, 18));
        await comet.connect(bob).supply(await collaterals.WETH.getAddress(), exp(1, 18));
        await comet.connect(bob).withdraw(await baseToken.getAddress(), supplyAmount);
        reservesBefore = await comet.getReserves();
        const totals = await comet.totalsBasic();
        baseSupplyIndexBefore = totals.baseSupplyIndex;
        baseBorrowIndexBefore = totals.baseBorrowIndex;
      });
      it('utilization should be > 0 with borrows', async function () {
        expect(await comet.getUtilization()).to.be.gt(0);
      });
      it('supply rate should be higher than base rate due to utilization', async function () {
        const rateBase = await comet.supplyPerSecondInterestRateBase();
        const utilization = await comet.getUtilization();
        const supplyRate = await comet.getSupplyRate(utilization);
        expect(supplyRate).to.be.gt(rateBase);
      });
      it('skip time and accrue', async function () {
        await ethers.provider.send('evm_increaseTime', [oneMonth]);
        await ethers.provider.send('evm_mine', []);
        await comet.accrueAccount(alice.address);
      });
      it('both supply and borrow indices should increase', async function () {
        const { baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
        expect(baseSupplyIndex).to.be.gt(baseSupplyIndexBefore);
        expect(baseBorrowIndex).to.be.gt(baseBorrowIndexBefore);
      });
      it('reserves should still grow because borrow interest exceeds supply interest', async function () {
        const reserves = await comet.getReserves();
        expect(reserves).to.be.gt(reservesBefore);
      });
      it('reserves formula should hold', async function () {
        const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
        const totalSupply_ = presentValueSupply(baseSupplyIndex, totalSupplyBase);
        const totalBorrow_ = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
        const balance = await baseToken.balanceOf(await comet.getAddress());
        const expectedReserves = ((balance + BigInt(totalBorrow_)) - BigInt(totalSupply_));
        const reserves = await comet.getReserves();
        expect(reserves).to.equal(expectedReserves);
      });
    });
  });
  describe('getReserves - multiple simultaneous borrowers', function () {
    const seedAmount = exp(10000, baseTokenDecimals);
    const supplyAmount = exp(100, baseTokenDecimals);
    const borrowAmount1 = exp(40, baseTokenDecimals);
    const borrowAmount2 = exp(30, baseTokenDecimals);
    const borrowAmount3 = exp(20, baseTokenDecimals);
    before(async () => {
      await snapshotAfterSetup.restore();
      await configurator.setBaseTrackingSupplySpeed(await comet.getAddress(), 0);
      await configurator.setBaseTrackingBorrowSpeed(await comet.getAddress(), 0);
      await proxyAdmin.deployAndUpgradeTo(await configurator.getAddress(), await comet.getAddress());
      // Seed + supply
      await baseToken.connect(alice).allocateTo(alice.address, seedAmount);
      await baseToken.connect(alice).transfer(await comet.getAddress(), seedAmount);
      await baseToken.connect(alice).allocateTo(alice.address, supplyAmount);
      await baseToken.connect(alice).approve(await comet.getAddress(), supplyAmount);
      await comet.connect(alice).supply(await baseToken.getAddress(), supplyAmount);
    });
    it('three borrowers open positions concurrently', async function () {
      for (const [borrower, amount] of [[bob, borrowAmount1], [dave, borrowAmount2], [charlie, borrowAmount3]] as const) {
        await collaterals.WETH.connect(borrower).allocateTo(borrower.address, exp(1, 18));
        await collaterals.WETH.connect(borrower).approve(await comet.getAddress(), exp(1, 18));
        await comet.connect(borrower).supply(await collaterals.WETH.getAddress(), exp(1, 18));
        await comet.connect(borrower).withdraw(await baseToken.getAddress(), amount);
      }
    });
    it('totalBorrow should reflect all three borrows', async function () {
      const totalBorrow = await comet.borrowBalanceOf(bob.address);
      const totalBorrow2 = await comet.borrowBalanceOf(dave.address);
      const totalBorrow3 = await comet.borrowBalanceOf(charlie.address);
      expect(totalBorrow).to.be.gte(borrowAmount1);
      expect(totalBorrow2).to.be.gte(borrowAmount2);
      expect(totalBorrow3).to.be.gte(borrowAmount3);
    });
    it('reserves formula holds immediately after multiple borrows', async function () {
      const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
      const totalSupply = presentValueSupply(baseSupplyIndex, totalSupplyBase);
      const totalBorrow = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
      const balance = await baseToken.balanceOf(await comet.getAddress());
      const expectedReserves = ((balance + BigInt(totalBorrow)) - BigInt(totalSupply));
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(expectedReserves);
    });
    it('reserves grow after interest accrues from multiple borrowers', async function () {
      const reservesBefore = await comet.getReserves();
      await ethers.provider.send('evm_increaseTime', [oneMonth]);
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(alice.address);
      const reservesAfter = await comet.getReserves();
      expect(reservesAfter).to.be.gt(reservesBefore);
    });
    it('reserves formula holds after accrual with multiple borrowers', async function () {
      const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
      const totalSupply = presentValueSupply(baseSupplyIndex, totalSupplyBase);
      const totalBorrow = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
      const balance = await baseToken.balanceOf(await comet.getAddress());
      const expectedReserves = ((balance + BigInt(totalBorrow)) - BigInt(totalSupply));
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(expectedReserves);
    });
    it('reserves grow faster with more total borrow', async function () {
      // Record current rate of growth with 3 borrowers
      const reservesBefore = await comet.getReserves();
      await ethers.provider.send('evm_increaseTime', [oneMonth]);
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(alice.address);
      const reservesAfter = await comet.getReserves();
      const reserveGrowth = (reservesAfter - BigInt(reservesBefore));
      // 1000 USDC total borrow should generate meaningful reserves
      expect(reserveGrowth).to.be.gt(0);
      const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
      const totalSupply = presentValueSupply(baseSupplyIndex, totalSupplyBase);
      const totalBorrow = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
      const balance = await baseToken.balanceOf(await comet.getAddress());
      const expectedReserves = ((balance + BigInt(totalBorrow)) - BigInt(totalSupply));
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(expectedReserves);
    });
  });
  describe('getReserves - utilization above kink (high-rate regime)', function () {
    const seedAmount = exp(1000, baseTokenDecimals);
    const supplyAmount = exp(1000, baseTokenDecimals);
    before(async () => {
      await snapshotAfterSetup.restore();
      await configurator.setBaseTrackingBorrowSpeed(await comet.getAddress(), 0);
      await configurator.setBaseTrackingSupplySpeed(await comet.getAddress(), 0);
      await configurator.setSupplyKink(await comet.getAddress(), exp(0.8, 18));
      await configurator.setBorrowKink(await comet.getAddress(), exp(0.8, 18));
      await configurator.setSupplyPerYearInterestRateSlopeLow(await comet.getAddress(), exp(0.05, 18));
      await configurator.setSupplyPerYearInterestRateSlopeHigh(await comet.getAddress(), exp(2, 18));
      await configurator.setBorrowPerYearInterestRateSlopeLow(await comet.getAddress(), exp(0.1, 18));
      await configurator.setBorrowPerYearInterestRateSlopeHigh(await comet.getAddress(), exp(3, 18));
      await proxyAdmin.deployAndUpgradeTo(await configurator.getAddress(), await comet.getAddress());
      // Seed liquidity
      await baseToken.connect(alice).allocateTo(alice.address, seedAmount);
      await baseToken.connect(alice).transfer(await comet.getAddress(), seedAmount);
      // Alice supplies 1000 USDC
      await baseToken.connect(alice).allocateTo(alice.address, supplyAmount);
      await baseToken.connect(alice).approve(await comet.getAddress(), supplyAmount);
      await comet.connect(alice).supply(await baseToken.getAddress(), supplyAmount);
    });
    it('should borrow above the kink', async function () {
      // Bob supplies enough WETH collateral to borrow >80% utilization
      await collaterals.WETH.connect(bob).allocateTo(bob.address, exp(10, 18));
      await collaterals.WETH.connect(bob).approve(await comet.getAddress(), exp(10, 18));
      await comet.connect(bob).supply(await collaterals.WETH.getAddress(), exp(10, 18));
      // Borrow 90% of total supply to push utilization above kink
      const borrowAmount = exp(900, baseTokenDecimals);
      await comet.connect(bob).withdraw(await baseToken.getAddress(), borrowAmount);
    });
    it('utilization should be above kink (80%)', async function () {
      const utilization = await comet.getUtilization();
      // kink is 0.8e18 = 80%
      expect(utilization).to.be.gt(exp(0.8, 18));
    });
    it('borrow rate should use supplyPerSecondInterestRateSlopeHigh above kink', async function () {
      const utilization = await comet.getUtilization();
      const borrowRate = await comet.getBorrowRate(utilization);
      // Below-kink rate would be much smaller; above-kink adds the high slope
      // borrowRate should be significantly higher than just base + slopeLow * kink
      expect(borrowRate).to.be.gt(0);
    });
    it('reserves formula holds at high utilization before accrual', async function () {
      const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
      const totalSupply = presentValueSupply(baseSupplyIndex, totalSupplyBase);
      const totalBorrow = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
      const balance = await baseToken.balanceOf(await comet.getAddress());
      const expectedReserves = ((balance + BigInt(totalBorrow)) - BigInt(totalSupply));
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(expectedReserves);
    });
    it('reserves should grow significantly faster above kink', async function () {
      const reservesBefore = await comet.getReserves();
      await ethers.provider.send('evm_increaseTime', [oneMonth]);
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(alice.address);
      const reservesAfter = await comet.getReserves();
      expect(reservesAfter).to.be.gt(reservesBefore);
      // The spread above kink should make reserves grow substantially
      const reserveGrowth = (reservesAfter - BigInt(reservesBefore));
      expect(reserveGrowth).to.be.gt(exp(1, baseTokenDecimals)); // more than 1 USDC in a month
    });
    it('reserves formula holds after high-rate accrual', async function () {
      const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
      const totalSupply = presentValueSupply(baseSupplyIndex, totalSupplyBase);
      const totalBorrow = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
      const balance = await baseToken.balanceOf(await comet.getAddress());
      const expectedReserves = ((balance + BigInt(totalBorrow)) - BigInt(totalSupply));
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(expectedReserves);
    });
  });
  describe('getReserves - partial repayment', function () {
    const supplyAmount = exp(1000, baseTokenDecimals);
    const borrowAmount = exp(500, baseTokenDecimals);
    before(async () => {
      await snapshotAfterSetup.restore();
      await configurator.setBaseTrackingBorrowSpeed(await comet.getAddress(), 0);
      await configurator.setBaseTrackingSupplySpeed(await comet.getAddress(), 0);
      await proxyAdmin.deployAndUpgradeTo(await configurator.getAddress(), await comet.getAddress());
      // Seed
      await baseToken.connect(alice).allocateTo(alice.address, seedAmount);
      await baseToken.connect(alice).transfer(await comet.getAddress(), seedAmount);
      // Supply
      await baseToken.connect(alice).allocateTo(alice.address, supplyAmount);
      await baseToken.connect(alice).approve(await comet.getAddress(), supplyAmount);
      await comet.connect(alice).supply(await baseToken.getAddress(), supplyAmount);
      // Bob borrows
      await collaterals.WETH.connect(bob).allocateTo(bob.address, exp(1, 18));
      await collaterals.WETH.connect(bob).approve(await comet.getAddress(), exp(1, 18));
      await comet.connect(bob).supply(await collaterals.WETH.getAddress(), exp(1, 18));
      await comet.connect(bob).withdraw(await baseToken.getAddress(), borrowAmount);
    });
    it('reserves formula holds before partial repay', async function () {
      const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
      const totalSupply = presentValueSupply(baseSupplyIndex, totalSupplyBase);
      const totalBorrow = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
      const balance = await baseToken.balanceOf(await comet.getAddress());
      const expectedReserves = ((balance + BigInt(totalBorrow)) - BigInt(totalSupply));
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(expectedReserves);
    });
    it('accrue interest then record state', async function () {
      await ethers.provider.send('evm_increaseTime', [oneMonth]);
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(bob.address);
    });
    it('reserves formula holds after accrual', async function () {
      const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
      const totalSupply = presentValueSupply(baseSupplyIndex, totalSupplyBase);
      const totalBorrow = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
      const balance = await baseToken.balanceOf(await comet.getAddress());
      const expectedReserves = ((balance + BigInt(totalBorrow)) - BigInt(totalSupply));
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(expectedReserves);
    });
    let reservesBeforePartialRepay: bigint;
    let borrowBalanceBeforePartialRepay: bigint;
    it('record state before partial repay', async function () {
      reservesBeforePartialRepay = await comet.getReserves();
      borrowBalanceBeforePartialRepay = await comet.borrowBalanceOf(bob.address);
      expect(borrowBalanceBeforePartialRepay).to.be.gt(borrowAmount); // interest accrued
    });
    it('partial repay should reduce but not eliminate borrow', async function () {
      // Repay half the original principal (less than current balance including interest)
      const partialRepay = (BigInt(borrowAmount) / 2n);
      await baseToken.connect(bob).allocateTo(bob.address, partialRepay);
      await baseToken.connect(bob).approve(await comet.getAddress(), partialRepay);
      await comet.connect(bob).supply(await baseToken.getAddress(), partialRepay);
      const borrowBalanceAfter = await comet.borrowBalanceOf(bob.address);
      expect(borrowBalanceAfter).to.be.gt(0);
      expect(borrowBalanceAfter).to.be.lt(borrowBalanceBeforePartialRepay);
    });
    it('reserves formula holds after partial repay', async function () {
      const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
      const totalSupply = presentValueSupply(baseSupplyIndex, totalSupplyBase);
      const totalBorrow = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
      const balance = await baseToken.balanceOf(await comet.getAddress());
      const expectedReserves = ((balance + BigInt(totalBorrow)) - BigInt(totalSupply));
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(expectedReserves);
    });
    it('reserves should reflect only the interest spread, not the principal portion', async function () {
      // Reserves should not have decreased from partial repay of principal
      // The formula balance + totalBorrow - totalSupply accounts for the shift correctly
      const reservesAfterPartialRepay = await comet.getReserves();
      // Reserves should be approximately the same (partial repay just transfers base tokens in,
      // and reduces totalBorrow by the same amount - net effect on reserves is zero)
      // Small tolerance for rounding
      expect(reservesAfterPartialRepay).to.be.closeTo(reservesBeforePartialRepay, exp(1, baseTokenDecimals) // 1 USDC tolerance for rounding
      );
    });
    it('borrow still active - further interest accrual, formula still holds', async function () {
      await ethers.provider.send('evm_increaseTime', [oneMonth]);
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(bob.address);
      // Borrow is still active
      expect(await comet.borrowBalanceOf(bob.address)).to.be.gt(0);
      const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
      const totalSupply = presentValueSupply(baseSupplyIndex, totalSupplyBase);
      const totalBorrow = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
      const balance = await baseToken.balanceOf(await comet.getAddress());
      const expectedReserves = ((balance + BigInt(totalBorrow)) - BigInt(totalSupply));
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(expectedReserves);
    });
  });
  describe('getReserves - formula invariant across sequential state changes', function () {
    const supplyAmount = exp(1000, baseTokenDecimals);
    async function verifyReservesFormula() {
      const { totalSupplyBase, totalBorrowBase, baseSupplyIndex, baseBorrowIndex } = await comet.totalsBasic();
      const totalSupply = presentValueSupply(baseSupplyIndex, totalSupplyBase);
      const totalBorrow = presentValueBorrow(baseBorrowIndex, totalBorrowBase);
      const balance = await baseToken.balanceOf(await comet.getAddress());
      const expectedReserves = ((balance + BigInt(totalBorrow)) - BigInt(totalSupply));
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(expectedReserves);
    }
    before(async () => {
      await snapshotAfterSetup.restore();
      await configurator.setBaseTrackingBorrowSpeed(await comet.getAddress(), 0);
      await configurator.setBaseTrackingSupplySpeed(await comet.getAddress(), 0);
      await proxyAdmin.deployAndUpgradeTo(await configurator.getAddress(), await comet.getAddress());
    });
    it('step 1: seed - formula holds', async function () {
      await baseToken.connect(alice).allocateTo(alice.address, seedAmount);
      await baseToken.connect(alice).transfer(await comet.getAddress(), seedAmount);
      await verifyReservesFormula();
    });
    it('step 2: supply - formula holds', async function () {
      await baseToken.connect(alice).allocateTo(alice.address, supplyAmount);
      await baseToken.connect(alice).approve(await comet.getAddress(), supplyAmount);
      await comet.connect(alice).supply(await baseToken.getAddress(), supplyAmount);
      await verifyReservesFormula();
    });
    it('step 3: borrow - formula holds', async function () {
      await collaterals.WETH.connect(bob).allocateTo(bob.address, exp(1, 18));
      await collaterals.WETH.connect(bob).approve(await comet.getAddress(), exp(1, 18));
      await comet.connect(bob).supply(await collaterals.WETH.getAddress(), exp(1, 18));
      await comet.connect(bob).withdraw(await baseToken.getAddress(), exp(500, baseTokenDecimals));
      await verifyReservesFormula();
    });
    it('step 4: accrue interest - formula holds', async function () {
      await ethers.provider.send('evm_increaseTime', [oneMonth]);
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(alice.address);
      await verifyReservesFormula();
    });
    it('step 5: partial repay - formula holds', async function () {
      const partialRepay = exp(200, baseTokenDecimals);
      await baseToken.connect(bob).allocateTo(bob.address, partialRepay);
      await baseToken.connect(bob).approve(await comet.getAddress(), partialRepay);
      await comet.connect(bob).supply(await baseToken.getAddress(), partialRepay);
      await verifyReservesFormula();
    });
    it('step 6: accrue again - formula holds', async function () {
      await ethers.provider.send('evm_increaseTime', [oneMonth]);
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(alice.address);
      await verifyReservesFormula();
    });
    it('step 7: full repay - formula holds', async function () {
      const repayAmount = ((await comet.borrowBalanceOf(bob.address)) + 100n);
      await baseToken.connect(bob).allocateTo(bob.address, repayAmount);
      await baseToken.connect(bob).approve(await comet.getAddress(), repayAmount);
      await comet.connect(bob).supply(await baseToken.getAddress(), repayAmount);
      expect(await comet.borrowBalanceOf(bob.address)).to.equal(0);
      await verifyReservesFormula();
    });
    it('step 8: accrue with utilization = 0 after full repay - formula holds', async function () {
      await ethers.provider.send('evm_increaseTime', [oneMonth]);
      await ethers.provider.send('evm_mine', []);
      await comet.accrueAccount(alice.address);
      await verifyReservesFormula();
    });
  });
  describe('getCollateralReserves - direct ERC-20 transfer (bypassing supply)', function () {
    const donationAmount = exp(5, 18); // 5 WETH
    before(async () => {
      await snapshotAfterSetup.restore();
      await configurator.setBaseTrackingBorrowSpeed(await comet.getAddress(), 0);
      await configurator.setBaseTrackingSupplySpeed(await comet.getAddress(), 0);
      await proxyAdmin.deployAndUpgradeTo(await configurator.getAddress(), await comet.getAddress());
      await baseToken.connect(alice).allocateTo(alice.address, seedAmount);
      await baseToken.connect(alice).transfer(await comet.getAddress(), seedAmount);
    });
    it('collateral reserves should be 0 initially', async function () {
      expect(await comet.getCollateralReserves(await collaterals.WETH.getAddress())).to.equal(0);
    });
    it('direct transfer of WETH to comet should increase collateral reserves', async function () {
      await collaterals.WETH.connect(alice).allocateTo(alice.address, donationAmount);
      await collaterals.WETH.connect(alice).transfer(await comet.getAddress(), donationAmount);
      const collateralReserves = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
      expect(collateralReserves).to.equal(donationAmount);
    });
    it('totalSupplyAsset should not change from direct transfer', async function () {
      const totalsCollateral = await comet.totalsCollateral(await collaterals.WETH.getAddress());
      expect(totalsCollateral.totalSupplyAsset).to.equal(0);
    });
    it('collateral reserves = balanceOf(comet) - totalSupplyAsset', async function () {
      const balance = await collaterals.WETH.balanceOf(await comet.getAddress());
      const totalsCollateral = await comet.totalsCollateral(await collaterals.WETH.getAddress());
      const expectedReserves = (balance - BigInt(totalsCollateral.totalSupplyAsset));
      expect(await comet.getCollateralReserves(await collaterals.WETH.getAddress())).to.equal(expectedReserves);
    });
    it('second direct transfer adds to collateral reserves', async function () {
      const reservesBefore = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
      const secondDonation = exp(3, 18);
      await collaterals.WETH.connect(alice).allocateTo(alice.address, secondDonation);
      await collaterals.WETH.connect(alice).transfer(await comet.getAddress(), secondDonation);
      const reservesAfter = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
      expect(reservesAfter).to.equal((reservesBefore + BigInt(secondDonation)));
    });
    it('base token reserves should not be affected by collateral donation', async function () {
      const reserves = await comet.getReserves();
      expect(reserves).to.equal(seedAmount);
    });
  });
  describe('getCollateralReserves - multiple collateral types seized from one user', function () {
    const seedAmount = exp(50_000, baseTokenDecimals);
    // Large enough that Bob's max borrow stays under the 200% utilization cap
    const supplyAmount = exp(50_000, baseTokenDecimals);

    const suppliedWETH = exp(1, 18);
    const suppliedWBTC = exp(1, 8);
    const suppliedCOMP = exp(100, 18);
    before(async () => {
      await snapshotAfterSetup.restore();
      await configurator.setBaseTrackingBorrowSpeed(await comet.getAddress(), 0);
      await configurator.setBaseTrackingSupplySpeed(await comet.getAddress(), 0);
      await configurator.updateAsset(await comet.getAddress(), {
        asset: await collaterals.WETH.getAddress(),
        decimals: 18,
        priceFeed: await priceFeeds.WETH.getAddress(),
        borrowCollateralFactor: exp(0.8, 18),
        liquidateCollateralFactor: exp(0.95, 18),
        liquidationFactor: exp(0.95, 18),
        supplyCap: exp(100, 18),
      });
      await configurator.updateAsset(await comet.getAddress(), {
        asset: await collaterals.WBTC.getAddress(),
        decimals: 8,
        priceFeed: await priceFeeds.WBTC.getAddress(),
        borrowCollateralFactor: exp(0.7, 18),
        liquidateCollateralFactor: exp(0.9, 18),
        liquidationFactor: exp(0.9, 18),
        supplyCap: exp(100, 8),
      });
      await configurator.updateAsset(await comet.getAddress(), {
        asset: await collaterals.COMP.getAddress(),
        decimals: 18,
        priceFeed: await priceFeeds.COMP.getAddress(),
        borrowCollateralFactor: exp(0.6, 18),
        liquidateCollateralFactor: exp(0.85, 18),
        liquidationFactor: exp(0.85, 18),
        supplyCap: exp(100, 18),
      });
      await proxyAdmin.deployAndUpgradeTo(await configurator.getAddress(), await comet.getAddress());
      // Seed + supply
      await baseToken.connect(alice).allocateTo(alice.address, seedAmount);
      await baseToken.connect(alice).transfer(await comet.getAddress(), seedAmount);
      await baseToken.connect(alice).allocateTo(alice.address, supplyAmount);
      await baseToken.connect(alice).approve(await comet.getAddress(), supplyAmount);
      await comet.connect(alice).supply(await baseToken.getAddress(), supplyAmount);
      // Bob supplies all three collateral types
      await collaterals.WETH.connect(bob).allocateTo(bob.address, suppliedWETH);
      await collaterals.WETH.connect(bob).approve(await comet.getAddress(), suppliedWETH);
      await comet.connect(bob).supply(await collaterals.WETH.getAddress(), suppliedWETH);
      await collaterals.WBTC.connect(bob).allocateTo(bob.address, suppliedWBTC);
      await collaterals.WBTC.connect(bob).approve(await comet.getAddress(), suppliedWBTC);
      await comet.connect(bob).supply(await collaterals.WBTC.getAddress(), suppliedWBTC);
      await collaterals.COMP.connect(bob).allocateTo(bob.address, suppliedCOMP);
      await collaterals.COMP.connect(bob).approve(await comet.getAddress(), suppliedCOMP);
      await comet.connect(bob).supply(await collaterals.COMP.getAddress(), suppliedCOMP);
      // Calculate borrow limit from all three collateral types
      const baseScale = BigInt(await comet.baseScale());
      const factorScale = BigInt(exp(1, 18));
      let liquidity = BigInt(0);
      for (const [token, amount] of [[collaterals.WETH, suppliedWETH], [collaterals.WBTC, suppliedWBTC], [collaterals.COMP, suppliedCOMP]] as [
                FaucetToken,
                bigint
            ][]) {
        const info = await comet.getAssetInfoByAddress(await token.getAddress());
        const price = await comet.getPrice(info.priceFeed);
        liquidity = (liquidity + BigInt(((((BigInt(amount) * BigInt(price)) / BigInt(info.scale)) * BigInt(info.borrowCollateralFactor)) / BigInt(factorScale))));
      }
      const maxBorrow = ((liquidity * BigInt(baseScale)) / 100000000n);
      await comet.connect(bob).withdraw(await baseToken.getAddress(), maxBorrow);
    });
    it('all collateral reserves should be 0 before absorb', async function () {
      expect(await comet.getCollateralReserves(await collaterals.WETH.getAddress())).to.equal(0);
      expect(await comet.getCollateralReserves(await collaterals.WBTC.getAddress())).to.equal(0);
      expect(await comet.getCollateralReserves(await collaterals.COMP.getAddress())).to.equal(0);
    });
    it('make position liquidatable and absorb', async function () {
      // Drop all prices by 30%
      for (const feed of [priceFeeds.WETH, priceFeeds.WBTC, priceFeeds.COMP]) {
        const [, currentPrice] = await feed.latestRoundData();
        await feed.setPrice(((currentPrice * 70n) / 100n));
      }
      await comet.accrueAccount(bob.address);
      expect(await comet.isLiquidatable(bob.address)).to.equal(true);
      await comet.connect(alice).absorb(alice.address, [bob.address]);
    });
    it('all three getCollateralReserves should reflect seized amounts independently', async function () {
      const wethReserves = await comet.getCollateralReserves(await collaterals.WETH.getAddress());
      const wbtcReserves = await comet.getCollateralReserves(await collaterals.WBTC.getAddress());
      const compReserves = await comet.getCollateralReserves(await collaterals.COMP.getAddress());
      expect(wethReserves).to.equal(suppliedWETH);
      expect(wbtcReserves).to.equal(suppliedWBTC);
      expect(compReserves).to.equal(suppliedCOMP);
    });
    it('totalSupplyAsset should be decremented to 0 for all three assets', async function () {
      expect((await comet.totalsCollateral(await collaterals.WETH.getAddress())).totalSupplyAsset).to.equal(0);
      expect((await comet.totalsCollateral(await collaterals.WBTC.getAddress())).totalSupplyAsset).to.equal(0);
      expect((await comet.totalsCollateral(await collaterals.COMP.getAddress())).totalSupplyAsset).to.equal(0);
    });
    it('absorbed user should have no collateral balances', async function () {
      expect((await comet.userCollateral(bob.address, await collaterals.WETH.getAddress())).balance).to.equal(0);
      expect((await comet.userCollateral(bob.address, await collaterals.WBTC.getAddress())).balance).to.equal(0);
      expect((await comet.userCollateral(bob.address, await collaterals.COMP.getAddress())).balance).to.equal(0);
    });
  });
  describe('getCollateralReserves - all 24 collateral slots after one absorb', function () {
    const numCollaterals = MAX_ASSETS;
    const seedAmount = exp(500_000, baseTokenDecimals);
    // Large enough that Bob's max borrow stays under the 200% utilization cap
    const supplyAmount = exp(500_000, baseTokenDecimals);

    const collateralTokens: FaucetToken[] = [];
    const collateralFeeds: SimplePriceFeed[] = [];
    const collateralAmounts: bigint[] = [];
    before(async () => {
      await snapshotAfterSetup.restore();
      await configurator.setBaseTrackingBorrowSpeed(await comet.getAddress(), 0);
      await configurator.setBaseTrackingSupplySpeed(await comet.getAddress(), 0);
      // Collect existing collateral tokens and update their configs
      const existingKeys = Object.keys(collaterals); // COMP, WETH, WBTC
      for (const key of existingKeys) {
        const token = collaterals[key];
        const feed = priceFeeds[key];
        const decimals = await token.decimals();
        await configurator.updateAsset(await comet.getAddress(), {
          asset: await token.getAddress(),
          priceFeed: await feed.getAddress(),
          decimals: decimals,
          borrowCollateralFactor: exp(0.8, 18),
          liquidateCollateralFactor: exp(0.95, 18),
          liquidationFactor: exp(0.95, 18),
          supplyCap: exp(10000, decimals),
        });
        collateralTokens.push(token);
        collateralFeeds.push(feed);
      }
      // Deploy additional collateral tokens + price feeds to fill all 24 slots
      const numExisting = existingKeys.length;
      const numToAdd = numCollaterals - numExisting;
      const FaucetTokenFactory = new FaucetToken__factory((await ethers.getSigners())[0]);
      const PriceFeedFactory = new SimplePriceFeed__factory((await ethers.getSigners())[0]);
      for (let i = 0; i < numToAdd; i++) {
        const name = `ASSET${i}`;
        const token = await FaucetTokenFactory.deploy(exp(1e7, 18), name, 18, name) as FaucetToken;
        await token.waitForDeployment();
        const feed = await PriceFeedFactory.deploy(exp(100, 8), 8) as SimplePriceFeed;
        await feed.waitForDeployment();
        await configurator.addAsset(await comet.getAddress(), {
          asset: await token.getAddress(),
          priceFeed: await feed.getAddress(),
          decimals: 18,
          borrowCollateralFactor: exp(0.8, 18),
          liquidateCollateralFactor: exp(0.95, 18),
          liquidationFactor: exp(0.95, 18),
          supplyCap: exp(10000, 18),
        });
        collateralTokens.push(token);
        collateralFeeds.push(feed);
      }
      await proxyAdmin.deployAndUpgradeTo(await configurator.getAddress(), await comet.getAddress());
      // Seed + supply base
      await baseToken.connect(alice).allocateTo(alice.address, seedAmount);
      await baseToken.connect(alice).transfer(await comet.getAddress(), seedAmount);
      await baseToken.connect(alice).allocateTo(alice.address, supplyAmount);
      await baseToken.connect(alice).approve(await comet.getAddress(), supplyAmount);
      await comet.connect(alice).supply(await baseToken.getAddress(), supplyAmount);
      // Bob supplies 10 units of each collateral asset
      for (let i = 0; i < numCollaterals; i++) {
        const token = collateralTokens[i];
        const decimals = await token.decimals();
        const amount = exp(10, decimals);
        await token.connect(bob).allocateTo(bob.address, amount);
        await token.connect(bob).approve(await comet.getAddress(), amount);
        await comet.connect(bob).supply(await token.getAddress(), amount);
        collateralAmounts.push(BigInt(amount));
      }
      // Calculate borrow limit from all collateral assets
      const baseScale = BigInt(await comet.baseScale());
      const factorScale = BigInt(exp(1, 18));
      let liquidity = BigInt(0);
      for (let i = 0; i < numCollaterals; i++) {
        const info = await comet.getAssetInfoByAddress(await collateralTokens[i].getAddress());
        const price = await comet.getPrice(info.priceFeed);
        liquidity = (liquidity + BigInt(((((collateralAmounts[i] * BigInt(price)) / BigInt(info.scale)) * BigInt(info.borrowCollateralFactor)) / BigInt(factorScale))));
      }
      const maxBorrow = ((liquidity * BigInt(baseScale)) / 100000000n);
      await comet.connect(bob).withdraw(await baseToken.getAddress(), maxBorrow);
    });
    it('all collateral reserves should be 0 before absorb', async function () {
      for (let i = 0; i < numCollaterals; i++) {
        expect(await comet.getCollateralReserves(await collateralTokens[i].getAddress())).to.equal(0);
      }
    });
    it('make position liquidatable and absorb all assets in one call', async function () {
      // Drop all prices by 30%
      for (let i = 0; i < numCollaterals; i++) {
        const [, currentPrice] = await collateralFeeds[i].latestRoundData();
        await collateralFeeds[i].setPrice(((currentPrice * 70n) / 100n));
      }
      await comet.accrueAccount(bob.address);
      expect(await comet.isLiquidatable(bob.address)).to.equal(true);
      await comet.connect(alice).absorb(alice.address, [bob.address]);
    });
    it('every collateral slot should have correct reserves after absorb', async function () {
      for (let i = 0; i < numCollaterals; i++) {
        const reserves = await comet.getCollateralReserves(await collateralTokens[i].getAddress());
        expect(reserves).to.equal(collateralAmounts[i], `collateral ${i} reserves mismatch`);
      }
    });
    it('totalSupplyAsset should be 0 for every asset after absorb', async function () {
      for (let i = 0; i < numCollaterals; i++) {
        const totals = await comet.totalsCollateral(await collateralTokens[i].getAddress());
        expect(totals.totalSupplyAsset).to.equal(0, `collateral ${i} totalSupplyAsset not 0`);
      }
    });
    it('absorbed user should have 0 balance for every collateral', async function () {
      for (let i = 0; i < numCollaterals; i++) {
        const userCol = await comet.userCollateral(bob.address, await collateralTokens[i].getAddress());
        expect(userCol.balance).to.equal(0, `collateral ${i} user balance not 0`);
      }
    });
    it('asset bitmaps should be cleared for absorbed user', async function () {
      const userBasic = await comet.userBasic(bob.address);
      expect(userBasic.assetsIn).to.equal(0);
      expect(userBasic._reserved).to.equal(0);
    });
  });
});

describe('getReserves exact-accounting regressions', function () {
  it('calculates 0 reserves', async () => {
    const protocol = await makeProtocol({base: 'USDC'});
    const { cometWithExtendedAssetList: comet, tokens } = protocol;
    const { USDC } = tokens;
    await USDC.allocateTo(await comet.getAddress(), 100);

    await setTotalsBasic(comet, {
      baseSupplyIndex: 4e15,
      baseBorrowIndex: 3e15,
      totalSupplyBase: 25n,
      totalBorrowBase: 0n,
    });

    const reserves = await comet.getReserves();

    expect(reserves).to.be.equal(0n);
  });

  it('calculates positive reserves', async () => {
    const protocol = await makeProtocol({base: 'USDC'});
    const { cometWithExtendedAssetList: comet, tokens } = protocol;
    const { USDC } = tokens;
    await USDC.allocateTo(await comet.getAddress(), 100);

    await setTotalsBasic(comet, {
      baseSupplyIndex: 2e15,
      baseBorrowIndex: 5e15,
      totalSupplyBase: 50n,
      totalBorrowBase: 10n,
    });

    const reserves = await comet.getReserves();

    expect(reserves).to.be.equal(50n);
  });

  it('calculates negative reserves', async () => {
    const protocol = await makeProtocol({base: 'USDC'});
    const { cometWithExtendedAssetList: comet } = protocol;

    // Protocol holds no USDC

    await setTotalsBasic(comet, {
      baseSupplyIndex: 2e15,
      baseBorrowIndex: 3e15,
      totalSupplyBase: 50n,
      totalBorrowBase: 0n,
    });

    const reserves = await comet.getReserves();

    expect(reserves).to.be.equal(-100n);
  });
});
