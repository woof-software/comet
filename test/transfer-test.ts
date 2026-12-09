import { NonStandardFaucetFeeToken__factory } from '../build/types';
import type { CometHarnessInterfaceExtendedAssetList, FaucetToken, NonStandardFaucetFeeToken } from '../build/types';
import { ethers, expect, exp, makeProtocol, presentValue, presentValueSupply, mulPrice, mulFactor, defaultAssets, baseBalanceOf, event, portfolio, setTotalsBasic, wait, fastForward, MAX_ASSETS, gasLimit } from './helpers';
import type { SignerWithAddress } from './helpers';
import { MaxUint256, ZeroAddress } from 'ethers';
import type { ContractTransactionResponse, ContractTransactionReceipt, BaseContract } from 'ethers';
import { takeSnapshot } from './helpers/snapshot';
import type { SnapshotRestorer } from './helpers/snapshot';

function decodedEvents(receipt: ContractTransactionReceipt | null, contract: BaseContract) {
  if (!receipt) throw new Error('Transaction receipt not found');
  return receipt.logs.filter(log => log.address === contract.target)
    .map(log => contract.interface.parseLog(log)).filter(log => log !== null);
}import type { UserBasic, UserCollateral } from './helpers';

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

describe('transfer', function () {
  // Constants
  const baseTokenDecimals = 6;
  // Contracts
  let comet: CometHarnessInterfaceExtendedAssetList;
  let baseToken: FaucetToken;
  let collaterals: { [symbol: string]: FaucetToken } = {};
  let unsupportedToken: FaucetToken;
  // Accounts
  let users: SignerWithAddress[];
  let alice: SignerWithAddress;
  let bob: SignerWithAddress;
  let dave: SignerWithAddress;
  let pauseGuardian: SignerWithAddress;
  let governor: SignerWithAddress;
  // Comet parameters
  let baseBorrowMin: bigint;

  /*//////////////////////////////////////////////////////////////
                       24 COLLATERALS COMET SETUP
  //////////////////////////////////////////////////////////////*/
  // Contracts
  let cometWith24Collaterals: CometHarnessInterfaceExtendedAssetList;
  let tokensWith24Collaterals: { [symbol: string]: FaucetToken } = {};
  // Constants
  const baseTokenSupplyAmount = exp(100, 6);
  const collateralTokenSupplyAmount = exp(1, 18);
  const collateralTokenTransferAmount = collateralTokenSupplyAmount / 4n;
  // Storage
  let deactivatedCollateralIndex: bigint;
  let aliceCollateralBefore: UserCollateral;
  let aliceBasicBefore: UserBasic;
  let daveCollateralBefore: UserCollateral;
  let daveBasicBefore: UserBasic;

  let collateralToken: FaucetToken;

  // Snapshot
  let snapshot: SnapshotRestorer;

  before(async () => {
    const protocol = await makeProtocol({ base: 'USDC'});
    comet = protocol.cometWithExtendedAssetList;
    baseToken = protocol.tokens.USDC as FaucetToken;
    for (const asset in protocol.tokens) {
      if (asset === 'USDC') continue;
      collaterals[asset] = protocol.tokens[asset] as FaucetToken;
    }
    pauseGuardian = protocol.pauseGuardian;
    unsupportedToken = protocol.unsupportedToken;
    governor = protocol.governor;
    users = protocol.users;
    [alice, bob, dave] = protocol.users;

    baseBorrowMin = (await comet.baseBorrowMin());

    /*//////////////////////////////////////////////////////////////
                       24 COLLATERALS COMET SETUP
    //////////////////////////////////////////////////////////////*/

    const collaterals24Assets = Object.fromEntries(
      Array.from({ length: MAX_ASSETS }, (_, j) => [`ASSET${j}`, {
        initialPrice: 100,
        decimals: 18,
      }])
    );
    const protocolWith24Collaterals = await makeProtocol({
      assets: { USDC: {initialPrice: 1, decimals: 6 }, ...collaterals24Assets, },
    });
    cometWith24Collaterals = protocolWith24Collaterals.cometWithExtendedAssetList;
    for (const asset in protocolWith24Collaterals.tokens) {
      if (asset === 'USDC') continue;
      tokensWith24Collaterals[asset] = protocolWith24Collaterals.tokens[asset] as FaucetToken;
    }

    collateralToken = collaterals['COMP'] as FaucetToken;

    const collateralAssetInfo = await comet.getAssetInfoByAddress(await collateralToken.getAddress());
    deactivatedCollateralIndex = collateralAssetInfo.offset;

    snapshot = await takeSnapshot();
  });

  describe('base token', function () {
    const SUPPLY_AMOUNT:bigint = exp(100, baseTokenDecimals);
    const TRANSFER_AMOUNT:bigint = SUPPLY_AMOUNT / 2n;

    before(async () => {
      // Allocate base tokens to Alice
      await baseToken.allocateTo(alice.address, SUPPLY_AMOUNT);
      // Supply base tokens to Comet from Alice
      await baseToken.connect(alice).approve(await comet.getAddress(), SUPPLY_AMOUNT);
      await comet.connect(alice).supply(await baseToken.getAddress(), SUPPLY_AMOUNT);
    });

    describe('revert on', function () {
      let principal: bigint;
      let baseSupplyIndex: bigint;
      let baseBorrowIndex: bigint;

      before(async () => {
        principal = (await comet.userBasic(alice.address)).principal;
        const totalsBasic = await comet.totalsBasic();
        baseSupplyIndex = totalsBasic.baseSupplyIndex;
        baseBorrowIndex = totalsBasic.baseBorrowIndex;
      });

      it('self-transfer', async () => {
        await expect(comet.connect(alice).transfer(alice.address, SUPPLY_AMOUNT)).to.be.revertedWithCustomError(comet, 'NoSelfTransfer');
      });

      it('transfer is paused', async () => {
        // Pause transfer
        await comet.connect(pauseGuardian).pause(false, true, false, false, false);

        await expect(comet.connect(alice).transfer(alice.address, SUPPLY_AMOUNT)).to.be.revertedWithCustomError(comet, 'Paused');

        // Unpause transfer
        await comet.connect(pauseGuardian).pause(false, false, false, false, false);
      });

      it('lenders transfer is paused', async () => {
        // Pause lenders transfer
        await comet.connect(pauseGuardian).pauseLendersTransfer(true);

        await expect(comet.connect(alice).transfer(bob.address, SUPPLY_AMOUNT)).to.be.revertedWithCustomError(comet, 'LendersTransferPaused');

        // Unpause lenders transfer
        await comet.connect(pauseGuardian).pauseLendersTransfer(false);
      });

      // In case when user has no collateral supplied and lend position
      // transferring will revert with BorrowTooSmall, as amount to transfer is greater than
      // user's balance, he'll become a borrower and his balance will be negative on 1 wei
      // which is less than baseBorrowMin
      it('exceeds balance (no collateral supplied & newSrcBalance < baseBorrowMin)', async () => {
        const amountToTransfer = SUPPLY_AMOUNT + 1n;
        const srcBalance = presentValue(principal, baseSupplyIndex, baseBorrowIndex) - amountToTransfer;

        // Ensure -srcBalance < baseBorrowMin
        expect(baseBorrowMin).to.be.greaterThan(-srcBalance);

        await expect(comet.connect(alice).transfer(bob.address, SUPPLY_AMOUNT + 1n)).to.be.revertedWithCustomError(comet, 'BorrowTooSmall');
      });

      // In case when user has no collateral supplied and lend position
      // transferring will revert with NotCollateralized, as amount to transfer is greater than
      // user's balance, he'll become a borrower and his amount to borrow will be >= to baseBorrowMin
      // which will trigger NotCollateralized
      it('exceeds balance (no collateral supplied & newSrcBalance >= baseBorrowMin)', async () => {
        const amountToTransfer = SUPPLY_AMOUNT + baseBorrowMin;
        const srcBalance = presentValue(principal, baseSupplyIndex, baseBorrowIndex) - amountToTransfer;

        // Ensure -srcBalance >= baseBorrowMin
        expect(baseBorrowMin).to.lessThanOrEqual(-srcBalance);

        await expect(comet.connect(alice).transfer(bob.address, amountToTransfer)).to.be.revertedWithCustomError(comet, 'NotCollateralized');
      });

      it('borrowers transfer is paused', async () => {
        // Pause borrowers transfer
        await comet.connect(pauseGuardian).pauseBorrowersTransfer(true);

        const baseBorrowMin = (await comet.baseBorrowMin());
        // Transfer will make Alice a borrower, so amount to transfer is greater than her balance
        const transferAmount = SUPPLY_AMOUNT + baseBorrowMin;
        await expect(comet.connect(alice).transfer(bob.address, transferAmount)).to.be.revertedWithCustomError(comet, 'BorrowersTransferPaused');

        // Unpause borrowers transfer
        await comet.connect(pauseGuardian).pauseBorrowersTransfer(false);
      });
    });

    describe('happy path (without interest)', function () {
      let alicePrincipalBefore: bigint;
      let bobPrincipalBefore: bigint;

      let transferTx: ContractTransactionResponse;

      let totalSupplyBaseBefore: bigint;
      let totalBorrowBaseBefore: bigint;
      let baseSupplyIndex: bigint;

      before(async () => {
        alicePrincipalBefore = (await comet.userBasic(alice.address)).principal;
        bobPrincipalBefore = (await comet.userBasic(bob.address)).principal;
        const totalsBasic = await comet.totalsBasic();
        totalSupplyBaseBefore = totalsBasic.totalSupplyBase;
        totalBorrowBaseBefore = totalsBasic.totalBorrowBase;
        baseSupplyIndex = totalsBasic.baseSupplyIndex;
      });

      it('alice has principal equal to supplied amount', async () => {
        expect(alicePrincipalBefore).to.equal(SUPPLY_AMOUNT);
      });

      it('bob has 0 principal', async () => {
        expect(bobPrincipalBefore).to.equal(0n);
      });

      it('alice has 0 borrow balance', async () => {
        expect(await comet.borrowBalanceOf(alice.address)).to.equal(0n);
      });

      it('bob has 0 borrow balance', async () => {
        expect(await comet.borrowBalanceOf(bob.address)).to.equal(0n);
      });

      it('alice balanceOf equals to supplied amount', async () => {
        expect(await comet.balanceOf(alice.address)).to.equal(SUPPLY_AMOUNT);
      });

      it('bob balanceOf equals to 0', async () => {
        expect(await comet.balanceOf(bob.address)).to.equal(0n);
      });

      it('total supply base equals to supplied amount', async () => {
        expect(totalSupplyBaseBefore).to.equal(SUPPLY_AMOUNT);
      });

      it('total borrow base equals to 0', async () => {
        expect(totalBorrowBaseBefore).to.equal(0n);
      });

      it('transfer is successful', async () => {
        transferTx = await comet.connect(alice).transfer(bob.address, TRANSFER_AMOUNT);
        await expect(transferTx).to.not.revert(ethers);
      });

      it('accrue interest', async () => {
        expect((await comet.totalsBasic()).lastAccrualTime).to.equal(BigInt((await ethers.provider.getBlock('latest')).timestamp));
      });

      it('alice principal decreased by transfer amount', async () => {
        const alicePrincipalAfter = (await comet.userBasic(alice.address)).principal;
        expect(alicePrincipalAfter).to.equal(alicePrincipalBefore - TRANSFER_AMOUNT);
      });

      it('bob principal increased by transfer amount', async () => {
        const bobPrincipalAfter = (await comet.userBasic(bob.address)).principal;
        expect(bobPrincipalAfter).to.equal(bobPrincipalBefore + TRANSFER_AMOUNT);
      });

      it('alice balanceOf becomes transferred amount', async () => {
        expect(await comet.balanceOf(alice.address)).to.equal(TRANSFER_AMOUNT);
      });

      it('bob balanceOf becomes transferred amount', async () => {
        expect(await comet.balanceOf(bob.address)).to.equal(TRANSFER_AMOUNT);
      });

      it('alice borrow balance is not changed', async () => {
        expect(await comet.borrowBalanceOf(alice.address)).to.equal(0n);
      });

      it('bob borrow balance is not changed', async () => {
        expect(await comet.borrowBalanceOf(bob.address)).to.equal(0n);
      });

      it('total supply base is not changed', async () => {
        expect((await comet.totalsBasic()).totalSupplyBase).to.equal(totalSupplyBaseBefore);
      });

      it('total borrow base is not changed', async () => {
        expect((await comet.totalsBasic()).totalBorrowBase).to.equal(totalBorrowBaseBefore);
      });

      it('emits Transfer event for alice', async () => {
        await expect(transferTx)
          .to.emit(comet, 'Transfer')
          .withArgs(alice.address, ZeroAddress, presentValueSupply(baseSupplyIndex, TRANSFER_AMOUNT));
      });

      it('emits Transfer event for bob', async () => {
        await expect(transferTx)
          .to.emit(comet, 'Transfer')
          .withArgs(ZeroAddress, bob.address, presentValueSupply(baseSupplyIndex, TRANSFER_AMOUNT));
      });
    });

    describe('max balance variations', function () {
      describe('without interest', function () {
        let alicePrincipalBefore: bigint;
        let bobPrincipalBefore: bigint;

        let transferTx: ContractTransactionResponse;

        let totalSupplyBaseBefore: bigint;
        let totalBorrowBaseBefore: bigint;
        let baseSupplyIndex: bigint;

        before(async () => {
          alicePrincipalBefore = (await comet.userBasic(alice.address)).principal;
          bobPrincipalBefore = (await comet.userBasic(bob.address)).principal;
          const totalsBasic = await comet.totalsBasic();
          totalSupplyBaseBefore = totalsBasic.totalSupplyBase;
          totalBorrowBaseBefore = totalsBasic.totalBorrowBase;
          baseSupplyIndex = totalsBasic.baseSupplyIndex;
        });

        it('alice has principal equal to the amount left after the first transfer', async () => {
          expect(alicePrincipalBefore).to.equal(TRANSFER_AMOUNT);
        });

        it('bob has principal equal to the first transfer amount', async () => {
          expect(bobPrincipalBefore).to.equal(TRANSFER_AMOUNT);
        });

        it('alice has 0 borrow balance', async () => {
          expect(await comet.borrowBalanceOf(alice.address)).to.equal(0n);
        });

        it('bob has 0 borrow balance', async () => {
          expect(await comet.borrowBalanceOf(bob.address)).to.equal(0n);
        });

        it('alice balanceOf equals to transferred amount', async () => {
          expect(await comet.balanceOf(alice.address)).to.equal(TRANSFER_AMOUNT);
        });

        it('bob balanceOf equals to transferred amount', async () => {
          expect(await comet.balanceOf(bob.address)).to.equal(TRANSFER_AMOUNT);
        });

        it('total supply base equals to supplied amount', async () => {
          expect(totalSupplyBaseBefore).to.equal(SUPPLY_AMOUNT);
        });

        it('total borrow base equals to 0', async () => {
          expect(totalBorrowBaseBefore).to.equal(0n);
        });

        it('transfer is successful', async () => {
          transferTx = await comet.connect(alice).transfer(bob.address, MaxUint256);
          await expect(transferTx).to.not.revert(ethers);
        });

        it('alice principal becomes 0', async () => {
          expect((await comet.userBasic(alice.address)).principal).to.equal(0n);
        });

        it('bob principal increased by transfer amount', async () => {
          const bobPrincipalAfter = (await comet.userBasic(bob.address)).principal;
          expect(bobPrincipalAfter).to.equal(bobPrincipalBefore + TRANSFER_AMOUNT);
        });

        it('alice balanceOf becomes 0', async () => {
          expect(await comet.balanceOf(alice.address)).to.equal(0n);
        });

        it('bob balanceOf becomes alice supplied amount', async () => {
          expect(await comet.balanceOf(bob.address)).to.equal(SUPPLY_AMOUNT);
        });

        it('alice borrow balance is not changed', async () => {
          expect(await comet.borrowBalanceOf(alice.address)).to.equal(0n);
        });

        it('bob borrow balance is not changed', async () => {
          expect(await comet.borrowBalanceOf(bob.address)).to.equal(0n);
        });

        it('total supply base is not changed', async () => {
          expect((await comet.totalsBasic()).totalSupplyBase).to.equal(totalSupplyBaseBefore);
        });

        it('total borrow base is not changed', async () => {
          expect((await comet.totalsBasic()).totalBorrowBase).to.equal(totalBorrowBaseBefore);
        });

        it('emits Transfer event for alice', async () => {
          await expect(transferTx)
            .to.emit(comet, 'Transfer')
            .withArgs(alice.address, ZeroAddress, presentValueSupply(baseSupplyIndex, TRANSFER_AMOUNT));
        });

        it('emits Transfer event for bob', async () => {
          await expect(transferTx)
            .to.emit(comet, 'Transfer')
            .withArgs(ZeroAddress, bob.address, presentValueSupply(baseSupplyIndex, TRANSFER_AMOUNT));
        });
      });

      describe('with accrued interest', function () {
        const interestRateParams = {
          supplyKink: exp(0.8, 18),
          supplyInterestRateBase: exp(0.01, 18),
          supplyInterestRateSlopeLow: exp(0.04, 18),
          supplyInterestRateSlopeHigh: exp(0.4, 18),
          borrowKink: exp(0.8, 18),
          borrowInterestRateBase: exp(0.01, 18),
          borrowInterestRateSlopeLow: exp(0.05, 18),
          borrowInterestRateSlopeHigh: exp(0.3, 18),
        };
        const SUPPLY_AMOUNT:bigint = exp(100, baseTokenDecimals);
        // Seed reserves keep lenders' value below the comet balance, so the supply-rate cut-off
        // (0 utilization, lenders' value >= balance) is not reached and alice earns the base rate.
        const SEED_RESERVES: bigint = exp(1_000, baseTokenDecimals);
        const WAIT_TIME = 60 * 3600;

        let testComet: CometHarnessInterfaceExtendedAssetList;
        let testBaseToken: FaucetToken;

        let alice: SignerWithAddress;
        let bob: SignerWithAddress;

        let newAlicePrincipal: bigint;
        let newAliceBalanceOf: bigint;
        let bobPrincipalBefore: bigint;

        let earnedInterest: bigint;
        let supplyIndexBefore: bigint;
        let supplyRateBefore: bigint;
        let lastAccrualTimeBefore: bigint;

        let transferTx: ContractTransactionResponse;

        before(async () => {
          const protocol = await makeProtocol({ ...interestRateParams, base: 'USDC', baseTokenBalance: SEED_RESERVES });
          testComet = protocol.cometWithExtendedAssetList;
          testBaseToken = protocol.tokens.USDC as FaucetToken;

          [alice, bob] = protocol.users;

          // Allocate tokens to Alice
          await testBaseToken.allocateTo(alice.address, SUPPLY_AMOUNT);

          // Supply base tokens to Comet from Alice
          await testBaseToken.connect(alice).approve(await testComet.getAddress(), SUPPLY_AMOUNT);
          await testComet.connect(alice).supply(await testBaseToken.getAddress(), SUPPLY_AMOUNT);
        });

        it('alice has principal equal to supplied amount', async () => {
          newAlicePrincipal = (await testComet.userBasic(alice.address)).principal;
          expect(newAlicePrincipal).to.be.approximately(SUPPLY_AMOUNT, 1n); // 1 wei precision
        });

        it('bob has 0 principal', async () => {
          bobPrincipalBefore = (await testComet.userBasic(bob.address)).principal;
          expect(bobPrincipalBefore).to.equal(0n);
        });

        it('alice balanceOf equal to supplied amount', async () => {
          newAliceBalanceOf = await testComet.balanceOf(alice.address);
          expect(newAliceBalanceOf).to.be.approximately(SUPPLY_AMOUNT, 1n); // 1 wei precision
        });

        it('bob balanceOf equal to 0', async () => {
          expect(await testComet.balanceOf(bob.address)).to.equal(0n);
        });

        it('alice borrow balance is 0', async () => {
          expect(await testComet.borrowBalanceOf(alice.address)).to.equal(0n);
        });

        it('bob borrow balance is 0', async () => {
          expect(await testComet.borrowBalanceOf(bob.address)).to.equal(0n);
        });

        it('total supply base is equal to supplied amount', async () => {
          expect((await testComet.totalsBasic()).totalSupplyBase).to.be.approximately(SUPPLY_AMOUNT, 1n); // 1 wei precision
        });

        it('total borrow base is equal to 0', async () => {
          expect((await testComet.totalsBasic()).totalBorrowBase).to.equal(0n);
        });

        it("supply rate is the base rate: no borrows, lenders' value below the comet balance", async () => {
          expect(await testComet.getUtilization()).to.equal(0);
          expect(await testComet.totalSupply()).to.be.lessThan(await testBaseToken.balanceOf(await testComet.getAddress()));
          supplyRateBefore = await testComet.getSupplyRate(0);
          expect(supplyRateBefore).to.be.greaterThan(0);
          expect(supplyRateBefore).to.equal(await testComet.supplyPerSecondInterestRateBase());
        });

        it('wait some time to accrue interest', async () => {
          ({ baseSupplyIndex: supplyIndexBefore, lastAccrualTime: lastAccrualTimeBefore } = await testComet.totalsBasic());

          await ethers.provider.send('evm_increaseTime', [WAIT_TIME]);
          await ethers.provider.send('evm_mine', []);

          await testComet.accrueAccount(ZeroAddress);
        });

        it('supply index accrued at the base rate over the waiting time', async () => {
          const { baseSupplyIndex, lastAccrualTime } = await testComet.totalsBasic();
          const expectedIndex = (supplyIndexBefore + (((supplyIndexBefore * supplyRateBefore) * (lastAccrualTime - lastAccrualTimeBefore)) / exp(1, 18)));
          expect(baseSupplyIndex).to.be.greaterThan(supplyIndexBefore);
          expect(baseSupplyIndex).to.equal(expectedIndex);
        });

        it('alice principal is not changed', async () => {
          expect((await testComet.userBasic(alice.address)).principal).to.equal(newAlicePrincipal);
        });

        it('alice earned interest', async () => {
          const baseSupplyIndex = (await testComet.totalsBasic()).baseSupplyIndex;
          earnedInterest = presentValueSupply(baseSupplyIndex, newAlicePrincipal) - SUPPLY_AMOUNT;
          expect(earnedInterest).to.be.greaterThan(0n);
        });

        it('alice balanceOf is increased by the earned interest', async () => {
          const updatedAliceBalanceOf = await testComet.balanceOf(alice.address);
          expect(updatedAliceBalanceOf).to.be.greaterThan(newAliceBalanceOf);
          expect(updatedAliceBalanceOf).to.be.approximately((newAliceBalanceOf + earnedInterest), 1n); // 1 wei precision
          newAliceBalanceOf = updatedAliceBalanceOf;
        });

        it('bob principal and balances are not changed after some time', async () => {
          expect((await testComet.userBasic(bob.address)).principal).to.equal(bobPrincipalBefore);
          expect(await testComet.balanceOf(bob.address)).to.equal(0n);
          expect(await testComet.borrowBalanceOf(bob.address)).to.equal(0n);
        });

        it('transfer is successful', async () => {
          transferTx = await testComet.connect(alice).transfer(bob.address, MaxUint256);
          await expect(transferTx).to.not.revert(ethers);
        });

        it('alice principal becomes 0', async () => {
          expect((await testComet.userBasic(alice.address)).principal).to.equal(0n);
        });

        it('bob principal becomes alice principal after transfer', async () => {
          expect((await testComet.userBasic(bob.address)).principal).to.be.approximately(newAlicePrincipal, 1n); // 1 wei precision
        });

        it('alice balanceOf becomes 0', async () => {
          expect(await testComet.balanceOf(alice.address)).to.equal(0n);
        });

        it('bob balanceOf becomes supplied amount + earned interest', async () => {
          expect(await testComet.balanceOf(bob.address)).to.be.greaterThan(SUPPLY_AMOUNT);
          expect(await testComet.balanceOf(bob.address)).to.be.approximately(SUPPLY_AMOUNT + earnedInterest, 1n); // 1 wei precision
        });
      });
    });

    describe('edge cases', function () {
      describe('becomes borrower by transferring amount greater than base balance', function () {
        const BORROW_AMOUNT = exp(10, baseTokenDecimals);
        const TRANSFER_AMOUNT = SUPPLY_AMOUNT + BORROW_AMOUNT;
        const COLLATERAL_AMOUNT = exp(1, 18); // 1 WETH

        let bobPrincipalBefore: bigint;
        let alicePrincipalBefore: bigint;
        let transferTx: ContractTransactionResponse;
        let totalSupplyBaseBefore: bigint;
        let totalBorrowBaseBefore: bigint;
        let baseSupplyIndex: bigint;
        let weth: FaucetToken;

        let snapshot: SnapshotRestorer;

        before(async () => {
          // Bob already has base balance (SUPPLY_AMOUNT) from previous "transfer max base balance" describe.
          // Supply collateral to bob so he can become a borrower when transferring more than his balance.
          weth = collaterals['WETH'] as FaucetToken;
          await weth.allocateTo(bob.address, COLLATERAL_AMOUNT);
          await weth.connect(bob).approve(await comet.getAddress(), COLLATERAL_AMOUNT);
          await comet.connect(bob).supply(await weth.getAddress(), COLLATERAL_AMOUNT);

          bobPrincipalBefore = (await comet.userBasic(bob.address)).principal;
          alicePrincipalBefore = (await comet.userBasic(alice.address)).principal;
          const totalsBasic = await comet.totalsBasic();
          totalSupplyBaseBefore = totalsBasic.totalSupplyBase;
          totalBorrowBaseBefore = totalsBasic.totalBorrowBase;
          baseSupplyIndex = totalsBasic.baseSupplyIndex;

          snapshot = await takeSnapshot();
        });

        it('bob has base balance equal to supplied amount', async () => {
          expect(bobPrincipalBefore).to.equal(SUPPLY_AMOUNT);
        });

        it('alice has 0 principal', async () => {
          expect(alicePrincipalBefore).to.equal(0n);
        });

        it('bob has collateral supplied', async () => {
          expect(await comet.collateralBalanceOf(bob.address, await weth.getAddress())).to.equal(COLLATERAL_AMOUNT);
        });

        it('transfer is successful (bob transfers more than base balance, becomes borrower)', async () => {
          transferTx = await comet.connect(bob).transfer(alice.address, TRANSFER_AMOUNT);
          await expect(transferTx).to.not.revert(ethers);
        });

        it('bob principal is negative (borrow position)', async () => {
          expect((await comet.userBasic(bob.address)).principal).to.be.lessThan(0n);
        });

        it('bob borrow balance equals borrow amount', async () => {
          expect(await comet.borrowBalanceOf(bob.address)).to.equal(BORROW_AMOUNT);
        });

        it('alice principal increased by transfer amount', async () => {
          expect((await comet.userBasic(alice.address)).principal).to.equal(alicePrincipalBefore + TRANSFER_AMOUNT);
        });

        it('alice balanceOf equals transfer amount', async () => {
          expect(await comet.balanceOf(alice.address)).to.equal(TRANSFER_AMOUNT);
        });

        it('bob balanceOf is 0', async () => {
          expect(await comet.balanceOf(bob.address)).to.equal(0n);
        });

        it('total supply base increased by borrow amount (alice receives supply, bob withdraws)', async () => {
          // Net change: + (SUPPLY_AMOUNT + BORROW_AMOUNT) to alice, - SUPPLY_AMOUNT from bob = + BORROW_AMOUNT
          expect((await comet.totalsBasic()).totalSupplyBase).to.equal(totalSupplyBaseBefore + BORROW_AMOUNT);
        });

        it('total borrow base increased by bob borrow amount', async () => {
          expect((await comet.totalsBasic()).totalBorrowBase).to.be.approximately(totalBorrowBaseBefore + BORROW_AMOUNT, 400n);
        });

        it('emits Transfer event for bob (withdraw)', async () => {
          await expect(transferTx)
            .to.emit(comet, 'Transfer')
            .withArgs(bob.address, ZeroAddress, presentValueSupply(baseSupplyIndex, SUPPLY_AMOUNT));
        });

        it('emits Transfer event for alice (supply)', async () => {
          await expect(transferTx)
            .to.emit(comet, 'Transfer')
            .withArgs(ZeroAddress, alice.address, presentValueSupply(baseSupplyIndex, SUPPLY_AMOUNT + BORROW_AMOUNT));

          await snapshot.restore();
        });
      });
    });
  });

  describe('collateral', function () {
    const TRANSFER_AMOUNT:bigint = exp(1, 18);
    const SKIP_TIME: number = 60 * 60; // 1 hr
    let collateral: FaucetToken;

    before(async () => {
      collateral = collaterals['COMP'] as FaucetToken;
      await collateral.allocateTo(alice.address, TRANSFER_AMOUNT);
      await collateral.connect(alice).approve(await comet.getAddress(), TRANSFER_AMOUNT);
      await comet.connect(alice).supply(await collateral.getAddress(), TRANSFER_AMOUNT);
    });

    describe('revert on', function () {
      it('self-transfer', async () => {
        await expect(comet.connect(alice).transferAsset(
          alice.address,
          await collateral.getAddress(),
          TRANSFER_AMOUNT
        )).to.be.revertedWithCustomError(comet, 'NoSelfTransfer');
      });

      it('global transfer pause', async () => {
        await comet.connect(pauseGuardian).pause(false, true, false, false, false);

        await expect(comet.connect(alice).transferAsset(
          bob.address,
          await collateral.getAddress(),
          TRANSFER_AMOUNT
        )).to.be.revertedWithCustomError(comet, 'Paused');

        await comet.connect(pauseGuardian).pause(false, false, false, false, false);
      });

      it('collaterals transfers pause', async () => {
        await comet.connect(pauseGuardian).pauseCollateralTransfer(true);

        await expect(comet.connect(alice).transferAsset(
          bob.address,
          await collateral.getAddress(),
          TRANSFER_AMOUNT
        )).to.be.revertedWithCustomError(comet, 'CollateralTransferPaused');

        await comet.connect(pauseGuardian).pauseCollateralTransfer(false);
      });

      it('specific collateral asset transfer pause', async () => {
        await comet.connect(pauseGuardian).pauseCollateralAssetTransfer(0, true);

        await expect(comet.connect(alice).transferAsset(
          bob.address,
          await collateral.getAddress(),
          TRANSFER_AMOUNT
        )).to.be.revertedWithCustomError(comet, 'CollateralAssetTransferPaused');

        await comet.connect(pauseGuardian).pauseCollateralAssetTransfer(0, false);
      });

      it('unsupported asset & amount > 0', async () => {
        // Overflow/underflow panic error
        // This happens because user can not have unsupported token balance > 0
        await expect(comet.connect(alice).transferAsset(bob.address, await unsupportedToken.getAddress(), TRANSFER_AMOUNT)).to.be.revertedWithPanic('0x11');
      });

      it('unsupported asset & amount = 0', async () => {
        await expect(comet.connect(alice).transferAsset(bob.address, await unsupportedToken.getAddress(), 0n)).to.be.revertedWithCustomError(comet, 'BadAsset');
      });

      it('amount > balance', async () => {
        const balance = await comet.collateralBalanceOf(alice.address, await collateral.getAddress());

        // 0x11: Arithmetic operation overflowed outside of an unchecked block
        await expect(comet.connect(alice).transferAsset(bob.address, await collateral.getAddress(), (balance + 1n))).to.be.revertedWithPanic('0x11');
      });

      describe('not collateralized', function () {
        const BORROW_AMOUNT:bigint = exp(50, baseTokenDecimals);
        const TRANSFER_AMOUNT:bigint = exp(0.8, 18);
        let snapshot: SnapshotRestorer;

        before(async () => snapshot = await takeSnapshot());

        it('alice withdraw base asset to become borrower', async () => {
          await comet.connect(alice).withdraw(await baseToken.getAddress(), BORROW_AMOUNT);
        });

        it('alice principal is negative (borrow position)', async () => {
          expect((await comet.userBasic(alice.address)).principal).to.be.lessThan(0n);
        });

        // Reproduce calculation performed in isLiquidatable function
        // to check that alice is not collateralized to transfer such amount
        it('final liquidity is negative', async () => {
          const principal = (await comet.userBasic(alice.address)).principal;
          const totalsBasic = await comet.totalsBasic();
          const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
          const baseScale = await comet.baseScale();
          const baseLiquidity = mulPrice(
            presentValue(principal, totalsBasic.baseSupplyIndex, totalsBasic.baseBorrowIndex),
            basePrice,
            baseScale
          );

          // Calculate liquidity for collateral
          const assetInfo = await comet.getAssetInfoByAddress(await collateral.getAddress());
          const collateralAmount = ((await comet.collateralBalanceOf(alice.address, await collateral.getAddress())) - TRANSFER_AMOUNT);
          const collateralPrice = await comet.getPrice(assetInfo.priceFeed);
          const collateralLiquidity = mulPrice(collateralAmount, collateralPrice, exp(1, 18));
          const finalLiquidity = baseLiquidity + mulFactor(collateralLiquidity, assetInfo.borrowCollateralFactor);

          expect(finalLiquidity).to.be.lessThan(0n);
        });

        it('transfer is reverted with NotCollateralized error', async () => {
          await expect(comet.connect(alice).transferAsset(
            bob.address,
            await collateral.getAddress(),
            TRANSFER_AMOUNT
          )).to.be.revertedWithCustomError(comet, 'NotCollateralized');
          await snapshot.restore();
        });
      });
    });

    describe('transfer asset: happy path & no borrow', function () {
      let transferTx: ContractTransactionResponse;
      let totalsCollateralBefore: bigint;
      let aliceCollateralBalanceBefore: bigint;
      let transferTimestamp: bigint;
      let cometBorrowIndexBefore: bigint;
      let trackingSupplyIndexBefore: bigint;
      let trackingBorrowIndexBefore: bigint;
      let aliceBaseTrackingIndexBefore: bigint;
      let aliceBaseTrackingAccruedBefore: bigint;
      let baseTrackingSupplySpeedVal: bigint;
      let trackingIndexScaleVal: bigint;
      let borrowRateBefore: bigint;
      let utilizationBefore: bigint;
      let totalSupplyBefore: bigint;
      let cometSupplyIndexBefore: bigint;
      let cometSupplyRateBefore: bigint;
      let alicePrincipalBefore: bigint;
      let aliceDisplayBalanceBefore: bigint;

      let cometUpdatedTimeBefore: bigint;
      let daveBaseTrackingAccruedBefore: bigint;

      before(async () => {
        // Accrue state before transfer
        await comet.accrueAccount(ZeroAddress);

        const totals = await comet.totalsBasic();
        totalSupplyBefore = totals.totalSupplyBase;
        cometBorrowIndexBefore = totals.baseBorrowIndex;
        trackingSupplyIndexBefore = totals.trackingSupplyIndex;
        trackingBorrowIndexBefore = totals.trackingBorrowIndex;
        cometUpdatedTimeBefore = totals.lastAccrualTime;
        cometSupplyIndexBefore = totals.baseSupplyIndex;
        aliceBaseTrackingIndexBefore = (await comet.userBasic(alice.address)).baseTrackingIndex;
        aliceBaseTrackingAccruedBefore = (await comet.userBasic(alice.address)).baseTrackingAccrued;
        alicePrincipalBefore = (await comet.userBasic(alice.address)).principal;
        aliceDisplayBalanceBefore = await comet.balanceOf(alice.address);
        baseTrackingSupplySpeedVal = await comet.baseTrackingSupplySpeed();
        trackingIndexScaleVal = await comet.trackingIndexScale();
        utilizationBefore = await comet.getUtilization();
        borrowRateBefore = await comet.getBorrowRate(utilizationBefore);
        cometSupplyRateBefore = await comet.getSupplyRate(utilizationBefore);
        const aliceBasic = await comet.userBasic(alice.address);
        aliceBaseTrackingIndexBefore = aliceBasic.baseTrackingIndex;
        aliceBaseTrackingAccruedBefore = aliceBasic.baseTrackingAccrued;
        const daveBasic = await comet.userBasic(dave.address);
        daveBaseTrackingAccruedBefore = daveBasic.baseTrackingAccrued;

        // wait for a while to have impact from accrual
        await ethers.provider.send('evm_increaseTime', [SKIP_TIME]); // 1 hr
        await ethers.provider.send('evm_mine', []);
      });

      it('total collateral amount equals alice balance', async () => {
        totalsCollateralBefore = (await comet.totalsCollateral(await collateral.getAddress())).totalSupplyAsset;
        expect(totalsCollateralBefore).to.equal(TRANSFER_AMOUNT);
      });

      it('alice collateral balance equals transfer amount', async () => {
        aliceCollateralBalanceBefore = await comet.collateralBalanceOf(alice.address, await collateral.getAddress());
        expect(aliceCollateralBalanceBefore).to.equal(TRANSFER_AMOUNT);
      });

      it('dave collateral balance = 0', async () => {
        expect(await comet.collateralBalanceOf(dave.address, await collateral.getAddress())).to.equal(0n);
      });

      it('alice assetsIn has only one asset and collateral is the only asset', async () => {
        const assetsInList = await comet.getAssetList(alice.address);
        expect(assetsInList).to.include(await collateral.getAddress());
        expect((await comet.userBasic(alice.address)).assetsIn).to.equal(1);
      });

      it('dave assetsIn = 0', async () => {
        const assetsInList = await comet.getAssetList(dave.address);
        expect(assetsInList).to.be.empty;
        expect((await comet.userBasic(dave.address)).assetsIn).to.equal(0);
      });

      it('alice is not a borrower', async () => {
        // We should check that alice is not a borrower
        // In case when alice is a borrower, she need to make additional check for collateralization
        expect((await comet.userBasic(alice.address)).principal).to.equal(0n);
      });

      it('transfer is successful', async () => {
        transferTx = await comet.connect(alice).transferAsset(dave.address, await collateral.getAddress(), TRANSFER_AMOUNT);
        await expect(transferTx).to.not.revert(ethers);
        transferTimestamp = BigInt((await ethers.provider.getBlock((await transferTx.wait()).blockNumber)).timestamp);
      });

      it('should accrue state during collateral transfer', async () => {
        const lastUpdated = (await comet.totalsBasic()).lastAccrualTime;

        expect(lastUpdated - cometUpdatedTimeBefore).to.be.approximately(SKIP_TIME, 2); // 2 seconds tolerance
        expect(lastUpdated).to.equal(transferTimestamp);
      });

      it('TransferCollateral event is emitted', async () => {
        await expect(transferTx)
          .to.emit(comet, 'TransferCollateral')
          .withArgs(alice.address, dave.address, await collateral.getAddress(), TRANSFER_AMOUNT);
      });

      it('alice collateral balance decreased by transfer amount', async () => {
        expect(await comet.collateralBalanceOf(alice.address, await collateral.getAddress())).to.equal((aliceCollateralBalanceBefore - TRANSFER_AMOUNT));
      });

      it('dave collateral balance increased by transfer amount', async () => {
        expect(await comet.collateralBalanceOf(dave.address, await collateral.getAddress())).to.equal(TRANSFER_AMOUNT);
      });

      it('alice assetsIn becomes zero and asset is removed from the list', async () => {
        // We expect that transfer amount is the whole alice balance
        // So alice assetsIn is updated
        const assetsInList = await comet.getAssetList(alice.address);
        expect(assetsInList).to.be.empty;
        expect((await comet.userBasic(alice.address)).assetsIn).to.equal(0);
      });

      it('dave assetsIn increases and collateral is the only asset', async () => {
        const assetsInList = await comet.getAssetList(dave.address);
        expect(assetsInList).to.include(await collateral.getAddress());
        expect((await comet.userBasic(dave.address)).assetsIn).to.equal(1);
      });

      it('total collateral amount is not changed', async () => {
        expect((await comet.totalsCollateral(await collateral.getAddress())).totalSupplyAsset).to.equal(totalsCollateralBefore);
      });

      it('should have correct display of alice principal', async () => {
        const timeElapsed = (transferTimestamp - cometUpdatedTimeBefore);
        const accruedIndex = (cometSupplyIndexBefore + (((cometSupplyIndexBefore * cometSupplyRateBefore) * timeElapsed) / exp(1, 18)));

        // healthcheck than current index is re-calculated correctly
        const index = (await comet.totalsBasic()).baseSupplyIndex;
        expect(index).to.equal(accruedIndex);

        const newBalanceFromPrincipal = ((alicePrincipalBefore * accruedIndex) / exp(1, 15));

        // current balance
        const newBalance = await comet.balanceOf(alice.address);

        expect(newBalance).to.equal(newBalanceFromPrincipal);
        // check the invariant that lender's balance can only grow
        expect(newBalance).to.be.eq(aliceDisplayBalanceBefore);
      });

      it("should change comet's total supply correctly after accrual (no collateral effect on supply)", async () => {
        expect((await comet.totalsBasic()).totalSupplyBase).to.equal(totalSupplyBefore);
      });

      it('should have correct display of total supply', async () => {
        // current displayed supply
        const newSupply = await comet.totalSupply();

        // check the invariant that lender's balance can only grow
        expect(newSupply).to.be.equal(totalSupplyBefore);
      });

      it('trackingSupplyIndex grows correctly during collateral transfer accrual', async () => {
        // accrueInternal() updates trackingSupplyIndex when totalSupplyBase >= baseMinForRewards:
        //   trackingSupplyIndex += divBaseWei(baseTrackingSupplySpeed * timeElapsed, totalSupplyBase)
        //                        = baseTrackingSupplySpeed * timeElapsed * baseScale / totalSupplyBase
        // baseScale = 1e6 for USDC; trackingSupplyIndex is independent of the interest rate
        // Example: speed=1e15, elapsed~3600, totalSupplyBase=1e8 (100 USDC principal)
        // → delta = 1e15 * 3600 * 1e6 / 1e8 = 3.6e16
        const timeElapsed = (transferTimestamp - cometUpdatedTimeBefore);
        const baseScale = exp(1, 6);
        const expectedTrackingSupplyIndex = (trackingSupplyIndexBefore + (((baseTrackingSupplySpeedVal * timeElapsed) * baseScale) / totalSupplyBefore));
        expect((await comet.totalsBasic()).trackingSupplyIndex).to.equal(expectedTrackingSupplyIndex);
      });

      it('trackingBorrowIndex is unchanged when totalBorrowBase is zero', async () => {
        // sanity check that totalBorrowBase < baseMinForRewards
        expect((await comet.totalsBasic()).totalBorrowBase).to.be.lessThan(await comet.baseMinForRewards());

        // accrueInternal() only updates trackingBorrowIndex if totalBorrowBase >= baseMinForRewards
        // With no active borrows, totalBorrowBase = 0 and the condition is not satisfied
        expect((await comet.totalsBasic()).trackingBorrowIndex).to.equal(trackingBorrowIndexBefore);
      });

      it('baseSupplyIndex accrues correctly during collateral transfer', async () => {
        // baseSupplyIndex += mulFactor(baseSupplyIndex, supplyRate * timeElapsed)
        //                  = baseSupplyIndex + baseSupplyIndex * supplyRate * timeElapsed / 1e18
        // With utilization = 0 (no borrows), supplyRate = 0 and the index is unchanged
        const timeElapsed = (transferTimestamp - cometUpdatedTimeBefore);
        const expectedBaseSupplyIndex = (cometSupplyIndexBefore + (((cometSupplyIndexBefore * cometSupplyRateBefore) * timeElapsed) / exp(1, 18)));
        expect((await comet.totalsBasic()).baseSupplyIndex).to.equal(expectedBaseSupplyIndex);
      });

      it('baseBorrowIndex accrues correctly during collateral transfer', async () => {
        // baseBorrowIndex += mulFactor(baseBorrowIndex, borrowRate * timeElapsed)
        //                  = baseBorrowIndex + baseBorrowIndex * borrowRate * timeElapsed / 1e18
        // With no borrows (totalBorrowBase == 0), getBorrowRate returns 0 despite the non-zero base rate,
        // so the borrow index is unchanged
        const timeElapsed = (transferTimestamp - cometUpdatedTimeBefore);
        const expectedBaseBorrowIndex = (cometBorrowIndexBefore + (((cometBorrowIndexBefore * borrowRateBefore) * timeElapsed) / exp(1, 18)));
        expect((await comet.totalsBasic()).baseBorrowIndex).to.equal(expectedBaseBorrowIndex);
      });

      it('alice baseTrackingAccrued increases via supply tracking during collateral transfer', async () => {
        // accrueAccountInternal(alice) calls updateBasePrincipal, accumulating rewards since her last sync.
        // alice.principal >= 0 so supply tracking applies:
        //   indexDelta = trackingSupplyIndex_new - alice.baseTrackingIndex_before
        //   baseTrackingAccrued += principal * indexDelta / trackingIndexScale / accrualDescaleFactor
        // accrualDescaleFactor = baseScale / BASE_ACCRUAL_SCALE = 1e6 / 1e6 = 1 for USDC
        // trackingIndexScale = 1e15 (default)
        const timeElapsed = (transferTimestamp - cometUpdatedTimeBefore);
        const baseScale = exp(1, 6);
        const trackingSupplyIndexNew = (trackingSupplyIndexBefore + (((baseTrackingSupplySpeedVal * timeElapsed) * baseScale) / totalSupplyBefore));
        // indexDelta spans from alice's last synced tracking index to the new global index
        const indexDelta = (trackingSupplyIndexNew - aliceBaseTrackingIndexBefore);
        // accrualDescaleFactor = 1 for USDC (baseScale / BASE_ACCRUAL_SCALE = 1e6 / 1e6)
        const expectedAccrued = (aliceBaseTrackingAccruedBefore + ((alicePrincipalBefore * indexDelta) / trackingIndexScaleVal));
        expect((await comet.userBasic(alice.address)).baseTrackingAccrued).to.equal(expectedAccrued);
      });

      it('utilization is zero after collateral transfer when there are no borrows', async () => {
        // Transferring collateral does not change totalSupplyBase or totalBorrowBase (principals unchanged)
        // With totalBorrowBase = 0, getUtilization() returns 0
        expect(await comet.getUtilization()).to.equal(0);
        expect(await comet.getUtilization()).to.equal(utilizationBefore);
      });

      it('dave baseTrackingAccrued is unchanged when dst principal is zero', async () => {
        // accrueAccountInternal(dave) [dst] is called during transferCollateral(alice, dave, ...).
        // dave.principal = 0 → updateBasePrincipal accrues 0 * indexDelta = 0 → no reward for dst
        const daveBasicAfter = await comet.userBasic(dave.address);
        expect(daveBasicAfter.baseTrackingAccrued).to.equal(daveBaseTrackingAccruedBefore);
      });

      it('dave baseTrackingIndex is synced to trackingSupplyIndex after transfer', async () => {
        // After updateBasePrincipal(dave, ...) with dave.principal = 0 >= 0, the supply path runs:
        //   dave.baseTrackingIndex = trackingSupplyIndex_new
        // This confirms that even zero-principal dst accounts have their tracking state synced.
        const timeElapsed = (transferTimestamp - cometUpdatedTimeBefore);
        const baseScale = exp(1, 6);
        const trackingSupplyIndexNew = (trackingSupplyIndexBefore + (((baseTrackingSupplySpeedVal * timeElapsed) * baseScale) / totalSupplyBefore));
        expect((await comet.userBasic(dave.address)).baseTrackingIndex).to.equal(trackingSupplyIndexNew);
      });
    });

    describe('transfer asset: happy path & with borrow', function () {
      const BORROW_AMOUNT:bigint = exp(20, baseTokenDecimals);
      const PARTIAL_TRANSFER_AMOUNT:bigint = exp(0.2, 18);
      let transferTx: ContractTransactionResponse;
      let totalsCollateralBefore: bigint;
      let daveCollateralBalanceBefore: bigint;
      let transferTimestamp: bigint;
      let cometBorrowIndexBefore: bigint;
      let trackingSupplyIndexBefore: bigint;
      let trackingBorrowIndexBefore: bigint;
      let daveBaseTrackingIndexBefore: bigint;
      let daveBaseTrackingAccruedBefore: bigint;
      let trackingIndexScaleVal: bigint;
      let borrowRateBefore: bigint;
      let utilizationBefore: bigint;
      let totalSupplyBefore: bigint;
      let totalBorrowBefore: bigint;
      let cometSupplyIndexBefore: bigint;
      let cometSupplyRateBefore: bigint;
      let davePrincipalBefore: bigint;
      let baseTrackingSupplySpeedVal: bigint;
      let baseTrackingBorrowSpeedVal: bigint;
      let aliceBaseTrackingAccruedBefore: bigint;

      let cometUpdatedTimeBefore: bigint;

      // Dave has no base balance, only the collateral received in the previous describe.
      // Make Dave a borrower (20 USDC) by withdrawing base asset
      before(async () => {
        await comet.connect(dave).withdraw(await baseToken.getAddress(), BORROW_AMOUNT);
        // Accrue state before transfer
        await comet.accrueAccount(ZeroAddress);

        const totals = await comet.totalsBasic();
        totalSupplyBefore = totals.totalSupplyBase;
        totalBorrowBefore = totals.totalBorrowBase;
        cometBorrowIndexBefore = totals.baseBorrowIndex;
        trackingSupplyIndexBefore = totals.trackingSupplyIndex;
        trackingBorrowIndexBefore = totals.trackingBorrowIndex;
        cometUpdatedTimeBefore = totals.lastAccrualTime;
        cometSupplyIndexBefore = totals.baseSupplyIndex;
        daveBaseTrackingIndexBefore = (await comet.userBasic(dave.address)).baseTrackingIndex;
        daveBaseTrackingAccruedBefore = (await comet.userBasic(dave.address)).baseTrackingAccrued;
        davePrincipalBefore = (await comet.userBasic(dave.address)).principal;
        baseTrackingSupplySpeedVal = await comet.baseTrackingSupplySpeed();
        trackingIndexScaleVal = await comet.trackingIndexScale();
        utilizationBefore = await comet.getUtilization();
        borrowRateBefore = await comet.getBorrowRate(utilizationBefore);
        cometSupplyRateBefore = await comet.getSupplyRate(utilizationBefore);
        const daveBasic = await comet.userBasic(dave.address);
        daveBaseTrackingIndexBefore = daveBasic.baseTrackingIndex;
        daveBaseTrackingAccruedBefore = daveBasic.baseTrackingAccrued;
        const aliceBasic = await comet.userBasic(alice.address);
        aliceBaseTrackingAccruedBefore = aliceBasic.baseTrackingAccrued;

        baseTrackingSupplySpeedVal = await comet.baseTrackingSupplySpeed();
        baseTrackingBorrowSpeedVal = await comet.baseTrackingBorrowSpeed();

        // wait for a while to have impact from accrual
        await ethers.provider.send('evm_increaseTime', [SKIP_TIME]); // 1 hr
        await ethers.provider.send('evm_mine', []);
      });

      it('total collateral amount equals dave balance', async () => {
        totalsCollateralBefore = (await comet.totalsCollateral(await collateral.getAddress())).totalSupplyAsset;
        expect(totalsCollateralBefore).to.equal(TRANSFER_AMOUNT);
      });

      it('dave collateral balance equals transfer amount', async () => {
        daveCollateralBalanceBefore = await comet.collateralBalanceOf(dave.address, await collateral.getAddress());
        expect(daveCollateralBalanceBefore).to.equal(TRANSFER_AMOUNT);
      });

      it('dave assetsIn has only one asset and collateral is the only asset', async () => {
        const assetsInList = await comet.getAssetList(dave.address);
        expect(assetsInList).to.include(await collateral.getAddress());
        expect((await comet.userBasic(dave.address)).assetsIn).to.equal(1);
      });

      it('alice starts without collateral', async () => {
        expect(await comet.collateralBalanceOf(alice.address, await collateral.getAddress())).to.equal(0n);
        expect(await comet.getAssetList(alice.address)).to.be.empty;
        expect((await comet.userBasic(alice.address)).assetsIn).to.equal(0n);
      });

      it('dave is a borrower', async () => {
        expect((await comet.userBasic(dave.address)).principal).to.be.lessThan(0n);
      });

      it('dave is collateralized for transfer amount', async () => {
        const principal = (await comet.userBasic(dave.address)).principal;
        const totalsBasic = await comet.totalsBasic();
        const basePrice = await comet.getPrice(await comet.baseTokenPriceFeed());
        const baseScale = await comet.baseScale();
        const baseLiquidity = mulPrice(
          presentValue(principal, totalsBasic.baseSupplyIndex, totalsBasic.baseBorrowIndex),
          basePrice,
          baseScale
        );

        // Calculate liquidity for collateral
        const assetInfo = await comet.getAssetInfoByAddress(await collateral.getAddress());
        const collateralAmount = ((await comet.collateralBalanceOf(dave.address, await collateral.getAddress())) - PARTIAL_TRANSFER_AMOUNT);
        const collateralPrice = await comet.getPrice(assetInfo.priceFeed);
        const collateralLiquidity = mulPrice(collateralAmount, collateralPrice, exp(1, 18));
        const finalLiquidity = baseLiquidity + mulFactor(collateralLiquidity, assetInfo.borrowCollateralFactor);

        expect(finalLiquidity).to.be.greaterThan(0n);
      });

      it('transfer is successful', async () => {
        transferTx = await comet.connect(dave).transferAsset(alice.address, await collateral.getAddress(), PARTIAL_TRANSFER_AMOUNT);
        await expect(transferTx).to.not.revert(ethers);
        transferTimestamp =
          BigInt((await ethers.provider.getBlock((await transferTx.wait()).blockNumber)).timestamp);
      });

      it('TransferCollateral event is emitted', async () => {
        await expect(transferTx)
          .to.emit(comet, 'TransferCollateral')
          .withArgs(dave.address, alice.address, await collateral.getAddress(), PARTIAL_TRANSFER_AMOUNT);
      });

      it('dave collateral balance decreased by transfer amount', async () => {
        expect(await comet.collateralBalanceOf(dave.address, await collateral.getAddress())).to.equal((daveCollateralBalanceBefore - PARTIAL_TRANSFER_AMOUNT));
      });

      it('alice collateral balance increased by transfer amount', async () => {
        expect(await comet.collateralBalanceOf(alice.address, await collateral.getAddress())).to.equal(PARTIAL_TRANSFER_AMOUNT);
      });

      it('dave assetsIn is not changed', async () => {
        const assetsInList = await comet.getAssetList(dave.address);
        expect(assetsInList).to.include(await collateral.getAddress());
        expect((await comet.userBasic(dave.address)).assetsIn).to.equal(1);
      });

      it('alice assetsIn increases and collateral is the only asset', async () => {
        // alice held no collateral before; the transfer must register the collateral for her
        expect(await comet.getAssetList(alice.address)).to.deep.equal([await collateral.getAddress()]);
        const offset = (await comet.getAssetInfoByAddress(await collateral.getAddress())).offset;
        expect((await comet.userBasic(alice.address)).assetsIn).to.equal(1n << offset);
      });

      it('total collateral amount is not changed', async () => {
        expect((await comet.totalsCollateral(await collateral.getAddress())).totalSupplyAsset).to.equal(totalsCollateralBefore);
      });

      it('baseSupplyIndex grows when supply rate is non-zero', async () => {
        // baseSupplyIndex += mulFactor(baseSupplyIndex, supplyRate * timeElapsed)
        //                  = baseSupplyIndex + baseSupplyIndex * supplyRate * timeElapsed / 1e18
        // supplyRate > 0 because utilization > 0 (dave's 20 USDC borrow)
        // Unlike the zero-borrow case above, this index now actually grows
        const timeElapsed = transferTimestamp - cometUpdatedTimeBefore;
        const expectedIndex = (cometSupplyIndexBefore + (((cometSupplyIndexBefore * cometSupplyRateBefore) * timeElapsed) / exp(1, 18)));
        expect((await comet.totalsBasic()).baseSupplyIndex).to.equal(expectedIndex);
      });

      it('baseBorrowIndex grows when borrow rate is non-zero', async () => {
        // baseBorrowIndex += mulFactor(baseBorrowIndex, borrowRate * timeElapsed)
        //                  = baseBorrowIndex + baseBorrowIndex * borrowRate * timeElapsed / 1e18
        // borrowRate > 0 because totalBorrowBase > 0 and utilization > 0
        const timeElapsed = BigInt((transferTimestamp - cometUpdatedTimeBefore));
        const expectedIndex = (cometBorrowIndexBefore + (((cometBorrowIndexBefore * borrowRateBefore) * timeElapsed) / exp(1, 18)));
        expect((await comet.totalsBasic()).baseBorrowIndex).to.equal(expectedIndex);
      });

      it('trackingBorrowIndex grows when totalBorrowBase exceeds baseMinForRewards', async () => {
        // trackingBorrowIndex += divBaseWei(baseTrackingBorrowSpeed * timeElapsed, totalBorrowBase)
        //                      = baseTrackingBorrowSpeed * timeElapsed * baseScale / totalBorrowBase
        const timeElapsed = transferTimestamp - cometUpdatedTimeBefore;
        const baseScale = exp(1, 6);
        const expectedIndex = (trackingBorrowIndexBefore + (((baseTrackingBorrowSpeedVal * timeElapsed) * baseScale) / totalBorrowBefore));
        expect((await comet.totalsBasic()).trackingBorrowIndex).to.equal(expectedIndex);
      });

      it('trackingSupplyIndex also grows when totalSupplyBase exceeds baseMinForRewards', async () => {
        // trackingSupplyIndex += divBaseWei(baseTrackingSupplySpeed * timeElapsed, totalSupplyBase)
        //                      = baseTrackingSupplySpeed * timeElapsed * baseScale / totalSupplyBase
        const timeElapsed = transferTimestamp - cometUpdatedTimeBefore;
        const baseScale = exp(1, 6);
        const expectedIndex = (trackingSupplyIndexBefore + (((baseTrackingSupplySpeedVal * timeElapsed) * baseScale) / totalSupplyBefore));
        expect((await comet.totalsBasic()).trackingSupplyIndex).to.equal(expectedIndex);
      });

      it('dave baseTrackingAccrued accumulates borrow rewards via trackingBorrowIndex', async () => {
        // dave.principal < 0 (net borrower), so updateBasePrincipal uses borrow tracking:
        //   indexDelta = trackingBorrowIndex_new - dave.baseTrackingIndex_before
        //   baseTrackingAccrued += |principal| * indexDelta / trackingIndexScale / accrualDescaleFactor
        // dave.baseTrackingIndex was set to trackingBorrowIndex at withdrawal time (same block as capture),
        // so indexDelta = trackingBorrowIndex_new - trackingBorrowIndexBefore
        // accrualDescaleFactor = baseScale / BASE_ACCRUAL_SCALE = 1e6 / 1e6 = 1 for USDC
        const timeElapsed = transferTimestamp - cometUpdatedTimeBefore;
        const baseScale = exp(1, 6);
        const trackingBorrowIndexNew = (trackingBorrowIndexBefore + (((baseTrackingBorrowSpeedVal * timeElapsed) * baseScale) / totalBorrowBefore));
        // indexDelta spans from dave's last synced borrow tracking index to the new global value
        const indexDelta = (trackingBorrowIndexNew - daveBaseTrackingIndexBefore);
        // accrualDescaleFactor = 1 for USDC (baseScale / BASE_ACCRUAL_SCALE = 1e6 / 1e6)
        const expectedAccrued = (daveBaseTrackingAccruedBefore + ((abs(davePrincipalBefore) * indexDelta) / trackingIndexScaleVal));
        expect((await comet.userBasic(dave.address)).baseTrackingAccrued).to.equal(expectedAccrued);
      });

      it('utilization is greater than zero after collateral transfer accrual', async () => {
        // Active borrow (dave's 20 USDC net position) keeps utilization above zero.
        // Transferring collateral does not change totalSupplyBase or totalBorrowBase principals.
        expect(await comet.getUtilization()).to.be.greaterThan(0);
      });

      it('utilization after collateral transfer matches exact calculation from accrued indices', async () => {
        // getUtilization() = presentValue(borrow) * FACTOR_SCALE / presentValue(supply)
        // = totalBorrowBase * baseBorrowIndex_new / 1e15 * 1e18 / (totalSupplyBase * baseSupplyIndex_new / 1e15)
        const totals = await comet.totalsBasic();
        const totalBorrowPresent = ((totals.totalBorrowBase * totals.baseBorrowIndex) / exp(1, 15));
        const totalSupplyPresent = ((totals.totalSupplyBase * totals.baseSupplyIndex) / exp(1, 15));
        const expectedUtilization = ((totalBorrowPresent * exp(1, 18)) / totalSupplyPresent);
        expect(await comet.getUtilization()).to.equal(expectedUtilization);
      });

      it('alice baseTrackingAccrued is unchanged when dst principal is zero', async () => {
        // accrueAccountInternal(alice) [dst] is called during transferCollateral(dave, alice, ...).
        // alice.principal = 0 → updateBasePrincipal accrues 0 * indexDelta = 0 → no reward for dst
        const aliceBasicAfter = await comet.userBasic(alice.address);
        expect(aliceBasicAfter.baseTrackingAccrued).to.equal(aliceBaseTrackingAccruedBefore);
      });

      it('alice baseTrackingIndex is synced to trackingSupplyIndex after transfer', async () => {
        // After updateBasePrincipal(alice, ...) with alice.principal = 0 >= 0, the supply path runs:
        //   alice.baseTrackingIndex = trackingSupplyIndex_new
        // This confirms dst account tracking state is updated even when no rewards accrue.
        // trackingSupplyIndex += baseTrackingSupplySpeed * timeElapsed * baseScale / totalSupplyBase
        const timeElapsed = BigInt((transferTimestamp - cometUpdatedTimeBefore));
        const baseScale = exp(1, 6);
        const trackingSupplyIndexNew = (trackingSupplyIndexBefore + (((baseTrackingSupplySpeedVal * timeElapsed) * baseScale) / totalSupplyBefore));
        expect((await comet.userBasic(alice.address)).baseTrackingIndex).to.equal(trackingSupplyIndexNew);
      });
    });
  });

  /**
   * Note: tests assume, that transferFrom(), transferAssetFrom() are clones of
   * transfer(), transferAsset(), thus only key cases are checked
   */
  describe('transferFrom variations', function () {
    const BASE_TRANSFER_AMOUNT: bigint = exp(10, baseTokenDecimals);
    const COLLATERAL_TRANSFER_AMOUNT: bigint = exp(1, 18);

    let operator: SignerWithAddress;
    let holder: SignerWithAddress;
    let receiver: SignerWithAddress;

    before(async function () {
      operator = users[10];
      holder = users[11];
      receiver = users[12];
    });

    describe('transferFrom (base asset)', function () {
      before(async function () {
        await baseToken.allocateTo(holder.address, BASE_TRANSFER_AMOUNT);
        await baseToken.connect(holder).approve(await comet.getAddress(), BASE_TRANSFER_AMOUNT);
        await comet.connect(holder).supply(await baseToken.getAddress(), BASE_TRANSFER_AMOUNT);

        await comet.connect(holder).approve(operator.address, MaxUint256);

        // wait for a while to have impact from accrual
        await ethers.provider.send('evm_increaseTime', [60 * 60]); // 1 hr
        await ethers.provider.send('evm_mine', []);
      });

      describe('revert on', function () {
        let principal: bigint;
        let baseSupplyIndex: bigint;
        let baseBorrowIndex: bigint;

        before(async () => {
          principal = (await comet.userBasic(holder.address)).principal;
          const totalsBasic = await comet.totalsBasic();
          baseSupplyIndex = totalsBasic.baseSupplyIndex;
          baseBorrowIndex = totalsBasic.baseBorrowIndex;
        });

        it('pause', async () => {
          await comet.connect(pauseGuardian).pause(false, true, false, false, false);

          await expect(comet.connect(operator).transferFrom(
            holder.address,
            receiver.address,
            BASE_TRANSFER_AMOUNT
          )).to.be.revertedWithCustomError(comet, 'Paused');

          await comet.connect(pauseGuardian).pause(false, false, false, false, false);
        });

        it('operator has no permission from holder', async () => {
          await comet.connect(holder).approve(operator.address, 0);

          await expect(comet.connect(operator).transferFrom(
            holder.address,
            receiver.address,
            BASE_TRANSFER_AMOUNT
          )).to.be.revertedWithCustomError(comet, 'Unauthorized');

          await comet.connect(holder).approve(operator.address, MaxUint256);
        });

        it('src == dst', async () => {
          await expect(comet.connect(operator).transferFrom(
            holder.address,
            holder.address,
            BASE_TRANSFER_AMOUNT
          )).to.be.revertedWithCustomError(comet, 'NoSelfTransfer');
        });

        it('exceeds balance (no collateral supplied & newSrcBalance < baseBorrowMin)', async () => {
          const amountToTransfer = BASE_TRANSFER_AMOUNT + 10n;
          const srcBalance = presentValue(principal, baseSupplyIndex, baseBorrowIndex) - amountToTransfer;

          // Ensure -srcBalance < baseBorrowMin
          expect(baseBorrowMin).to.be.greaterThan(-srcBalance);

          await expect(comet.connect(operator).transferFrom(holder.address,receiver.address, amountToTransfer)).to.be.revertedWithCustomError(comet, 'BorrowTooSmall');
        });

        it('exceeds balance (no collateral supplied & newSrcBalance >= baseBorrowMin)', async () => {
          const amountToTransfer = BASE_TRANSFER_AMOUNT + baseBorrowMin + 10n;
          const srcBalance = presentValue(principal, baseSupplyIndex, baseBorrowIndex) - amountToTransfer;

          // Ensure -srcBalance >= baseBorrowMin
          expect(baseBorrowMin).to.lessThanOrEqual(-srcBalance);

          await expect(comet.connect(operator).transferFrom(holder.address,receiver.address, amountToTransfer)).to.be.revertedWithCustomError(comet, 'NotCollateralized');
        });
      });

      describe('happy cases', function () {
        it('should accrue state (same as transfer())', async () => {
          const snapshot: SnapshotRestorer = await takeSnapshot();

          await comet.connect(operator).transferFrom(holder.address, receiver.address, BASE_TRANSFER_AMOUNT);
          expect((await comet.totalsBasic()).lastAccrualTime).to.equal(BigInt((await ethers.provider.getBlock('latest')).timestamp));

          await snapshot.restore();
        });

        it('should transfer base from holder to receiver', async () => {
          const snapshot: SnapshotRestorer = await takeSnapshot();

          const holderBalanceBeforeTx = await comet.balanceOf(holder.address);
          const receiverBalanceBeforeTx = await comet.balanceOf(receiver.address);

          await comet.connect(operator).transferFrom(holder.address, receiver.address, BASE_TRANSFER_AMOUNT);

          expect((holderBalanceBeforeTx - await comet.balanceOf(holder.address))).to.be.approximately(BASE_TRANSFER_AMOUNT, 1n);
          expect(((await comet.balanceOf(receiver.address)) - receiverBalanceBeforeTx)).to.be.approximately(BASE_TRANSFER_AMOUNT, 1n);

          await snapshot.restore();
        });

        it('should transfer base when receiver == operator', async () => {
          const snapshot: SnapshotRestorer = await takeSnapshot();

          const holderBalanceBeforeTx = await comet.balanceOf(holder.address);
          const operatorBalanceBeforeTx = await comet.balanceOf(operator.address);

          await comet.connect(operator).transferFrom(holder.address, operator.address, BASE_TRANSFER_AMOUNT);

          expect((holderBalanceBeforeTx - await comet.balanceOf(holder.address))).to.be.approximately(BASE_TRANSFER_AMOUNT, 1n);
          expect(((await comet.balanceOf(operator.address)) - operatorBalanceBeforeTx)).to.be.approximately(BASE_TRANSFER_AMOUNT, 1n);

          await snapshot.restore();
        });

        it('should transfer base when operator == holder', async () => {
          const snapshot: SnapshotRestorer = await takeSnapshot();

          const holderBalanceBeforeTx = await comet.balanceOf(holder.address);
          const receiverBalanceBeforeTx = await comet.balanceOf(receiver.address);

          await comet.connect(holder).transferFrom(holder.address, receiver.address, BASE_TRANSFER_AMOUNT);

          expect((holderBalanceBeforeTx - await comet.balanceOf(holder.address))).to.be.approximately(BASE_TRANSFER_AMOUNT, 1n);
          expect(((await comet.balanceOf(receiver.address)) - receiverBalanceBeforeTx)).to.be.approximately(BASE_TRANSFER_AMOUNT, 1n);

          await snapshot.restore();
        });

        it('should emit Transfer events', async () => {
          const snapshot: SnapshotRestorer = await takeSnapshot();
          const baseSupplyIndex = (await comet.totalsBasic()).baseSupplyIndex;

          const tx = await comet.connect(operator).transferFrom(holder.address, receiver.address, BASE_TRANSFER_AMOUNT);

          // Get all Transfer events from the transaction receipt
          const receipt = await tx.wait();
          const transferEvents = decodedEvents(receipt, comet).filter(x => x.name === 'Transfer');

          // From src to zero address
          let transferEvent = transferEvents[0];
          expect(transferEvent).to.not.be.undefined;
          let transferFrom = transferEvent?.args?.from;
          let transferTo = transferEvent?.args?.to;
          let transferAmount = transferEvent?.args?.amount;
          expect(transferFrom).to.be.equal(holder.address);
          expect(transferTo).to.be.equal(ZeroAddress);
          expect(transferAmount).to.be.approximately(presentValueSupply(baseSupplyIndex, BASE_TRANSFER_AMOUNT), 12);

          // From zero address to dst
          transferEvent = transferEvents[1];
          expect(transferEvent).to.not.be.undefined;
          transferFrom = transferEvent?.args?.from;
          transferTo = transferEvent?.args?.to;
          transferAmount = transferEvent?.args?.amount;
          expect(transferFrom).to.be.equal(ZeroAddress);
          expect(transferTo).to.be.equal(receiver.address);
          expect(transferAmount).to.be.approximately(presentValueSupply(baseSupplyIndex, BASE_TRANSFER_AMOUNT), 12);

          await snapshot.restore();
        });
      });
    });

    describe('transferAssetFrom (collateral)', function () {
      const PARTIAL_COLLATERAL_AMOUNT = exp(0.5, 18);

      before(async function () {
        // Withdraw all base balance from holder
        await comet.connect(holder).withdraw(await baseToken.getAddress(), MaxUint256);
        // Holder already has base supplied from transferFrom (base asset) describe
        await collaterals['COMP'].allocateTo(holder.address, COLLATERAL_TRANSFER_AMOUNT);
        await collaterals['COMP'].connect(holder).approve(await comet.getAddress(), COLLATERAL_TRANSFER_AMOUNT);
        await comet.connect(holder).supply(await collaterals['COMP'].getAddress(), COLLATERAL_TRANSFER_AMOUNT);

        await comet.connect(holder).approve(operator.address, MaxUint256);
      });

      describe('revert on', function () {
        it('pause', async () => {
          await comet.connect(pauseGuardian).pause(false, true, false, false, false);

          await expect(comet.connect(operator).transferAssetFrom(
            holder.address,
            receiver.address,
            await collaterals['COMP'].getAddress(),
            PARTIAL_COLLATERAL_AMOUNT
          )).to.be.revertedWithCustomError(comet, 'Paused');

          await comet.connect(pauseGuardian).pause(false, false, false, false, false);
        });

        it('operator has no permission from holder', async () => {
          await comet.connect(holder).approve(operator.address, 0);

          await expect(comet.connect(operator).transferAssetFrom(
            holder.address,
            receiver.address,
            await collaterals['COMP'].getAddress(),
            PARTIAL_COLLATERAL_AMOUNT
          )).to.be.revertedWithCustomError(comet, 'Unauthorized');

          await comet.connect(holder).approve(operator.address, MaxUint256);
        });

        it('src == dst', async () => {
          await expect(comet.connect(operator).transferAssetFrom(
            holder.address,
            holder.address,
            await collaterals['COMP'].getAddress(),
            PARTIAL_COLLATERAL_AMOUNT
          )).to.be.revertedWithCustomError(comet, 'NoSelfTransfer');
        });

        it('unsupported asset & amount = 0', async () => {
          await expect(comet.connect(operator).transferAssetFrom(
            holder.address,
            receiver.address,
            await unsupportedToken.getAddress(),
            0n
          )).to.be.revertedWithCustomError(comet, 'BadAsset');
        });

        it('unsupported asset & amount > 0', async () => {
          await expect(comet.connect(operator).transferAssetFrom(
            holder.address,
            receiver.address,
            await unsupportedToken.getAddress(),
            COLLATERAL_TRANSFER_AMOUNT
          )).to.be.revertedWithPanic('0x11');
        });

        it('amount > balance', async () => {
          const balance = await comet.collateralBalanceOf(holder.address, await collaterals['COMP'].getAddress());

          await expect(comet.connect(operator).transferAssetFrom(
            holder.address,
            receiver.address,
            await collaterals['COMP'].getAddress(),
            (balance + 1n)
          )).to.be.revertedWithPanic('0x11');
        });

        it('not collateralized', async () => {
          const snapshot: SnapshotRestorer = await takeSnapshot();
          const BORROW_AMOUNT = exp(50, baseTokenDecimals);
          await baseToken.allocateTo(await comet.getAddress(), BORROW_AMOUNT);
          await comet.connect(holder).withdraw(await baseToken.getAddress(), BORROW_AMOUNT);

          await expect(comet.connect(operator).transferAssetFrom(
            holder.address,
            receiver.address,
            await collaterals['COMP'].getAddress(),
            COLLATERAL_TRANSFER_AMOUNT
          )).to.be.revertedWithCustomError(comet, 'NotCollateralized');

          await snapshot.restore();
        });
      });

      describe('happy cases', function () {
        it('should transfer collateral from holder to receiver', async () => {
          const snapshot: SnapshotRestorer = await takeSnapshot();

          const holderCollateralBeforeTx = (await comet.collateralBalanceOf(holder.address, await collaterals['COMP'].getAddress()));
          const receiverCollateralBeforeTx = (await comet.collateralBalanceOf(receiver.address, await collaterals['COMP'].getAddress()));
          const totalsCollateralBefore = (await comet.totalsCollateral(await collaterals['COMP'].getAddress())).totalSupplyAsset;

          const tx = await comet.connect(operator).transferAssetFrom(
            holder.address,
            receiver.address,
            await collaterals['COMP'].getAddress(),
            PARTIAL_COLLATERAL_AMOUNT
          );

          // holder's collateral balance decreases
          expect(await comet.collateralBalanceOf(holder.address, await collaterals['COMP'].getAddress())).to.equal((holderCollateralBeforeTx - PARTIAL_COLLATERAL_AMOUNT));
          // receiver's collateral balance grows
          expect(await comet.collateralBalanceOf(receiver.address, await collaterals['COMP'].getAddress())).to.equal((receiverCollateralBeforeTx + PARTIAL_COLLATERAL_AMOUNT));
          // total collateral amount is unchanged (internal transfer)
          expect((await comet.totalsCollateral(await collaterals['COMP'].getAddress())).totalSupplyAsset).to.equal(totalsCollateralBefore);
          await expect(tx)
            .to.emit(comet, 'TransferCollateral')
            .withArgs(holder.address, receiver.address, await collaterals['COMP'].getAddress(), PARTIAL_COLLATERAL_AMOUNT);

          await snapshot.restore();
        });

        it('should transfer collateral when receiver == operator', async () => {
          const snapshot: SnapshotRestorer = await takeSnapshot();

          const holderCollateralBeforeTx = (await comet.collateralBalanceOf(holder.address, await collaterals['COMP'].getAddress()));
          const operatorCollateralBeforeTx = (await comet.collateralBalanceOf(operator.address, await collaterals['COMP'].getAddress()));

          await comet.connect(operator).transferAssetFrom(
            holder.address,
            operator.address,
            await collaterals['COMP'].getAddress(),
            PARTIAL_COLLATERAL_AMOUNT
          );

          // holder's collateral balance decreases
          expect(await comet.collateralBalanceOf(holder.address, await collaterals['COMP'].getAddress())).to.equal((holderCollateralBeforeTx - PARTIAL_COLLATERAL_AMOUNT));
          // operator (as receiver) collateral balance grows
          expect(await comet.collateralBalanceOf(operator.address, await collaterals['COMP'].getAddress())).to.equal((operatorCollateralBeforeTx + PARTIAL_COLLATERAL_AMOUNT));

          await snapshot.restore();
        });

        it('should transfer collateral when operator == holder', async () => {
          const snapshot: SnapshotRestorer = await takeSnapshot();

          const holderCollateralBeforeTx = (await comet.collateralBalanceOf(holder.address, await collaterals['COMP'].getAddress()));
          const receiverCollateralBeforeTx = (await comet.collateralBalanceOf(receiver.address, await collaterals['COMP'].getAddress()));

          await comet.connect(holder).transferAssetFrom(
            holder.address,
            receiver.address,
            await collaterals['COMP'].getAddress(),
            PARTIAL_COLLATERAL_AMOUNT
          );

          // holder's collateral balance decreases
          expect(await comet.collateralBalanceOf(holder.address, await collaterals['COMP'].getAddress())).to.equal((holderCollateralBeforeTx - PARTIAL_COLLATERAL_AMOUNT));
          // receiver's collateral balance grows (same as transferAsset())
          expect(await comet.collateralBalanceOf(receiver.address, await collaterals['COMP'].getAddress())).to.equal((receiverCollateralBeforeTx + PARTIAL_COLLATERAL_AMOUNT));

          await snapshot.restore();
        });
      });
    });
  });

  describe('transfer with 24 collaterals', function () {
    const TRANSFER_AMOUNT: bigint = exp(1, 18);

    let comet: CometHarnessInterfaceExtendedAssetList;
    let collaterals: { [symbol: string]: FaucetToken } = {};

    let transferTxs: ContractTransactionResponse[] = [];

    let alice: SignerWithAddress;
    let bob: SignerWithAddress;
    before(async () => {
      // Setup protocol with MAX_ASSETS collaterals
      const cometCollaterals = Object.fromEntries(
        Array.from({ length: MAX_ASSETS }, (_, j) => [`ASSET${j}`, {
          decimals: 18,
          initialPrice: 1,
        }])
      );
      const protocol = await makeProtocol({
        base: 'USDC',
        assets: {
          USDC: {decimals: baseTokenDecimals, initialPrice: 1},
          ...cometCollaterals
        },
      });

      comet = protocol.cometWithExtendedAssetList;
      for (let asset in protocol.tokens) {
        if (asset === 'USDC') continue;
        collaterals[asset] = protocol.tokens[asset] as FaucetToken;
      }

      [alice, bob] = protocol.users;
    });

    describe('pause can be set for each collateral', function () {
      it('setup: alice supply each of collaterals', async () => {
        for (const asset in collaterals) {
          await collaterals[asset].allocateTo(alice.address, TRANSFER_AMOUNT);
          await collaterals[asset].connect(alice).approve(await comet.getAddress(), TRANSFER_AMOUNT);
          await comet.connect(alice).supply(await collaterals[asset].getAddress(), TRANSFER_AMOUNT);
        }
      });

      it('should allow to pause each collateral transfers', async () => {
        for(let i = 0; i < MAX_ASSETS; i++) {
          await comet.connect(pauseGuardian).pauseCollateralAssetTransfer(i, true);
          expect(await comet.isCollateralAssetTransferPaused(i)).to.be.true;
        }
      });

      it('should revert when transferring collateral asset that is paused', async () => {
        for (const asset in collaterals) {
          await expect(comet.connect(alice).transferAsset(bob.address, await collaterals[asset].getAddress(), TRANSFER_AMOUNT)).to.be.revertedWithCustomError(comet, 'CollateralAssetTransferPaused');
        }
      });

      it('should allow to unpause each collateral transfers', async () => {
        for(let i = 0; i < MAX_ASSETS; i++) {
          await comet.connect(pauseGuardian).pauseCollateralAssetTransfer(i, false);
          expect(await comet.isCollateralAssetTransferPaused(i)).to.be.false;
        }
      });
    });

    describe('transfer collateral works for each collateral', function () {
      it('each collateral balance is equal to supply amount', async () => {
        for (const asset in collaterals) {
          expect(await comet.collateralBalanceOf(alice.address, await collaterals[asset].getAddress())).to.be.equal(TRANSFER_AMOUNT);
        }
      });

      it('each collateral bob balance is equal to 0', async () => {
        for (const asset in collaterals) {
          expect(await comet.collateralBalanceOf(bob.address, await collaterals[asset].getAddress())).to.equal(0);
        }
      });

      it('transfer is successful for each collateral', async () => {
        for (const asset in collaterals) {
          const tx = await comet.connect(alice).transferAsset(bob.address, await collaterals[asset].getAddress(), TRANSFER_AMOUNT);
          await expect(tx).to.not.revert(ethers);
          transferTxs.push(tx);
        }
      });

      it('for each collateral emits TransferCollateral event', async () => {
        for (let i = 0; i < MAX_ASSETS; i++) {
          await expect(transferTxs[i])
            .to.emit(comet, 'TransferCollateral')
            .withArgs(alice.address, bob.address, await collaterals[`ASSET${i}`].getAddress(), TRANSFER_AMOUNT);
        }
      });

      it('each collateral alice balance is equal to 0', async () => {
        for (const asset in collaterals) {
          expect(await comet.collateralBalanceOf(alice.address, await collaterals[asset].getAddress())).to.equal(0);
        }
      });

      it('each collateral bob balance is equal to transfer amount', async () => {
        for (const asset in collaterals) {
          expect(await comet.collateralBalanceOf(bob.address, await collaterals[asset].getAddress())).to.equal(TRANSFER_AMOUNT);
        }
      });
    });
  });

  describe('non-standard tokens', function () {
    describe('USDT-like token', function () {
      let comet: CometHarnessInterfaceExtendedAssetList;
      let alice: SignerWithAddress;
      let bob: SignerWithAddress;
      let usdt: NonStandardFaucetFeeToken;
      let nonStdCollateral: NonStandardFaucetFeeToken;
      const USDT_AMOUNT = exp(1, 6);
      const NON_STD_COLLATERAL_AMOUNT = exp(1, 18);

      before(async function () {
        const assets = defaultAssets();
        assets['USDT'] = {
          initial: 1e6,
          decimals: 6,
          factory: new NonStandardFaucetFeeToken__factory((await ethers.getSigners())[0]),
        };
        assets['NonStdCollateral'] = {
          initial: 1e8,
          decimals: 18,
          factory: new NonStandardFaucetFeeToken__factory((await ethers.getSigners())[0]),
        };

        const protocol = await makeProtocol({ base: 'USDT', assets: assets });
        comet = protocol.cometWithExtendedAssetList;
        const tokens = protocol.tokens;
        [alice, bob] = protocol.users;

        usdt = tokens['USDT'] as NonStandardFaucetFeeToken;
        nonStdCollateral = tokens['NonStdCollateral'] as NonStandardFaucetFeeToken;
      });

      it('can transfer base token - non-standard ERC20 (without return interface) e.g. USDT', async () => {
        await usdt.allocateTo(alice.address, USDT_AMOUNT);

        await usdt.connect(alice).approve(await comet.getAddress(), USDT_AMOUNT);
        await comet.connect(alice).supply(await usdt.getAddress(), USDT_AMOUNT);

        // as per the initial test case, 1st deposit will end with the same principal
        expect((await comet.userBasic(alice.address)).principal).to.equal(USDT_AMOUNT);

        await expect(comet.connect(alice).transfer(bob.address, USDT_AMOUNT)).to.not.revert(ethers);

        // bob's principal should be equal to the transferred amount
        expect((await comet.userBasic(bob.address)).principal).to.equal(USDT_AMOUNT);
      });

      it('can transfer collateral - non-standard ERC20 (without return interface) e.g. USDT', async () => {
        await nonStdCollateral.allocateTo(alice.address, NON_STD_COLLATERAL_AMOUNT);

        await nonStdCollateral.connect(alice).approve(await comet.getAddress(), NON_STD_COLLATERAL_AMOUNT);
        await comet.connect(alice).supply(await nonStdCollateral.getAddress(), NON_STD_COLLATERAL_AMOUNT);

        expect((await comet.userCollateral(alice.address, await nonStdCollateral.getAddress())).balance).to.equal(NON_STD_COLLATERAL_AMOUNT);

        await expect(comet.connect(alice).transferAsset(bob.address, await nonStdCollateral.getAddress(), NON_STD_COLLATERAL_AMOUNT)).to.not.revert(ethers);

        // bob's collateral balance should be equal to the transferred amount
        expect((await comet.userCollateral(bob.address, await nonStdCollateral.getAddress())).balance).to.equal(NON_STD_COLLATERAL_AMOUNT);
      });
    });

    describe('fee-on-transfer token has no impact on transfer', function () {
      const BASE_TOKEN_AMOUNT = exp(1, 6);
      const COLLATERAL_TOKEN_AMOUNT = exp(0.5, 18);
      const NUMERATOR = 10n;
      const DENOMINATOR = 10000n;
      let feeComet: CometHarnessInterfaceExtendedAssetList;
      let feeBaseToken: NonStandardFaucetFeeToken;
      let feeCollateral: NonStandardFaucetFeeToken;
      let alice: SignerWithAddress;
      let bob: SignerWithAddress;
      let transferFeeTx: ContractTransactionResponse;
      let baseAmountWithoutFee: bigint;
      let collateralAmountWithoutFee: bigint;

      before(async function () {
        const assets = defaultAssets();
        assets['USDT'] = {
          initial: 1e6,
          decimals: 6,
          factory: new NonStandardFaucetFeeToken__factory((await ethers.getSigners())[0]),
        };
        assets['FeeCollateral'] = {
          initial: 1e8,
          decimals: 18,
          factory: new NonStandardFaucetFeeToken__factory((await ethers.getSigners())[0]),
        };

        const protocol = await makeProtocol({ base: 'USDT', assets: assets });

        feeComet = protocol.cometWithExtendedAssetList;
        feeBaseToken = protocol.tokens['USDT'] as NonStandardFaucetFeeToken;
        feeCollateral = protocol.tokens['FeeCollateral'] as NonStandardFaucetFeeToken;
        [alice, bob] = protocol.users;

        // Allocate tokens to Alice
        await feeCollateral.allocateTo(alice.address, COLLATERAL_TOKEN_AMOUNT);
        await feeBaseToken.allocateTo(alice.address, BASE_TOKEN_AMOUNT);

        // Set fee to 0.1%
        await feeBaseToken.setParams(10, exp(100, 18));
        await feeCollateral.setParams(10, exp(100, 18));

        // Base token preparation
        // We supply the amount with fee to check that it's work even on supply phase
        const baseAmountDeposited = BigInt(BASE_TOKEN_AMOUNT);
        const baseFee = ((baseAmountDeposited * NUMERATOR) / DENOMINATOR);
        baseAmountWithoutFee = (baseAmountDeposited - baseFee);
        await feeBaseToken.connect(alice).approve(await feeComet.getAddress(), BASE_TOKEN_AMOUNT);
        await feeComet.connect(alice).supply(await feeBaseToken.getAddress(), BASE_TOKEN_AMOUNT);

        // Collateral token preparation
        // We supply the amount with fee to check that it's work even on supply phase
        const collateralAmountDeposited = BigInt(COLLATERAL_TOKEN_AMOUNT);
        const collateralFee = ((collateralAmountDeposited * NUMERATOR) / DENOMINATOR);
        collateralAmountWithoutFee = (collateralAmountDeposited - collateralFee);
        await feeCollateral.connect(alice).approve(await feeComet.getAddress(), COLLATERAL_TOKEN_AMOUNT);
        await feeComet.connect(alice).supply(await feeCollateral.getAddress(), COLLATERAL_TOKEN_AMOUNT);

        // we are checking that the (amount - fee) is considered as deposit
        expect((await feeComet.userBasic(alice.address)).principal).to.equal(baseAmountWithoutFee);
        expect((await feeComet.userCollateral(alice.address, await feeCollateral.getAddress())).balance).to.equal(collateralAmountWithoutFee);
      });

      it('no fee is charged for transfer base token - fee-on-transfer token', async () => {
        const feeBalanceBefore = await feeBaseToken.balanceOf(await feeBaseToken.getAddress());

        transferFeeTx = await feeComet.connect(alice).transfer(bob.address, baseAmountWithoutFee);
        await expect(transferFeeTx).to.not.revert(ethers);

        // bob's principal should be equal to the transferred amount (no fee is charged)
        expect((await feeComet.userBasic(bob.address)).principal).to.equal(baseAmountWithoutFee);

        const feeBalanceAfter = await feeBaseToken.balanceOf(await feeBaseToken.getAddress());

        // no fee is charged
        expect((feeBalanceAfter - feeBalanceBefore)).to.equal(0);
      });

      it('correct amount in the Transfer event (withdraw) - fee-on-transfer token', async () => {
        // event should contain amount without fee
        await expect(transferFeeTx).to.emit(feeComet, 'Transfer').withArgs(alice.address, ZeroAddress, baseAmountWithoutFee);
      });

      it('correct amount in the Transfer event (supply) - fee-on-transfer token', async () => {
        // event should contain amount without fee
        await expect(transferFeeTx).to.emit(feeComet, 'Transfer').withArgs(ZeroAddress, bob.address, baseAmountWithoutFee);
      });

      it('no fee is charged for transfer collateral token - fee-on-transfer token', async () => {
        const feeBalanceBefore = await feeCollateral.balanceOf(await feeCollateral.getAddress());

        transferFeeTx = await feeComet.connect(alice).transferAsset(bob.address, await feeCollateral.getAddress(), collateralAmountWithoutFee);
        await expect(transferFeeTx).to.not.revert(ethers);

        const feeBalanceAfter = await feeCollateral.balanceOf(await feeCollateral.getAddress());

        // no fee is charged
        expect((feeBalanceAfter - feeBalanceBefore)).to.equal(0);

        // bob's collateral balance should be equal to the transferred amount
        expect((await feeComet.userCollateral(bob.address, await feeCollateral.getAddress())).balance).to.equal(collateralAmountWithoutFee);
      });

      it('correct amount in the TransferCollateral event - fee-on-transfer token', async () => {
        // event should contain amount without fee - the actual received on the contract
        await expect(transferFeeTx).to.emit(feeComet, 'TransferCollateral').withArgs(alice.address, bob.address, await feeCollateral.getAddress(), collateralAmountWithoutFee);
      });
    });
  });

  /*//////////////////////////////////////////////////////////////
                     DEACTIVATE COLLATERAL FEATURE
  //////////////////////////////////////////////////////////////*/

  /**
     * @notice Transfer path behavior when collateral is deactivated and reactivated.
     * @dev
     *  While a collateral is deactivated, `transferAsset` of that collateral reverts
     *  with `CollateralAssetTransferPaused(index)`, and a base `transfer` from a
     *  borrower holding that collateral reverts with
     *  `TokenIsDeactivated(collateralToken)`, which `isBorrowCollateralized` throws
     *  when it meets a deactivated asset in `assetsIn`. After reactivation, both `transferAsset` and
     *  borrower base `transfer` work again and update `userCollateral` / `userBasic`
     *  as usual. The MAX_ASSETS loop asserts the same deactivate-revert /
     *  reactivate-succeed behavior for every asset index in a full
     *  `cometWith24Collaterals` configuration.
     *
     *  Context: in the wUSDM / deUSD incident scenario, deactivation must freeze
     *  movement of the affected collateral and any borrow-dependent base transfers
     *  until governance reactivates it.
     */
  describe('deactivated collateral transfer flow', function () {
    before(async function () {
      await snapshot.restore();

      await baseToken.allocateTo(bob.address, baseTokenSupplyAmount);
      await collateralToken.allocateTo(bob.address, collateralTokenSupplyAmount);
      await baseToken.allocateTo(dave.address, baseTokenSupplyAmount);
      await collateralToken.allocateTo(dave.address, collateralTokenSupplyAmount);
      // Allocate some additional base tokens to the comet for borrowing
      await baseToken.allocateTo(await comet.getAddress(), baseTokenSupplyAmount * 5n);

      await collateralToken.connect(bob).approve(await comet.getAddress(), collateralTokenSupplyAmount);
      await comet.connect(bob).supply(await collateralToken.getAddress(), collateralTokenSupplyAmount);

      await baseToken.connect(bob).approve(await comet.getAddress(), baseTokenSupplyAmount);
      await comet.connect(bob).supply(await baseToken.getAddress(), baseTokenSupplyAmount);

      await collateralToken.connect(dave).approve(await comet.getAddress(), collateralTokenSupplyAmount);
      await comet.connect(dave).supply(await collateralToken.getAddress(), collateralTokenSupplyAmount);

      await comet.connect(dave).withdraw(await baseToken.getAddress(), exp(1, 6));

      aliceBasicBefore = await comet.userBasic(alice.address);
      aliceCollateralBefore = await comet.userCollateral(alice.address, await collateralToken.getAddress());
      daveCollateralBefore = await comet.userCollateral(dave.address, await collateralToken.getAddress());
      daveBasicBefore = await comet.userBasic(dave.address);

      // Allow alice to act on behalf of dave (comet) and bob (cometWith24Collaterals) for transferFrom calls
      await comet.connect(dave).allow(alice.address, true);
      await cometWith24Collaterals.connect(bob).allow(alice.address, true);

      snapshot = await takeSnapshot();
    });

    it('allows pause guardian to deactivate a token', async function () {
      await expect(comet.connect(pauseGuardian).deactivateCollateral(deactivatedCollateralIndex)).to.not.revert(ethers);
    });

    it('asset transfer call reverts', async function () {
      await expect(
        comet.connect(dave).transferAsset(alice.address, await collateralToken.getAddress(), collateralTokenSupplyAmount)
      ).to.be.revertedWithCustomError(comet, 'CollateralAssetTransferPaused').withArgs(deactivatedCollateralIndex);
    });

    it('base token transfer reverts when user has deactivated collateral and borrow position', async function () {
      expect((await comet.userBasic(dave.address)).principal).to.be.lessThan(0);

      await expect(
        comet.connect(dave).transfer(alice.address, baseTokenSupplyAmount)
      ).to.be.revertedWithCustomError(comet, 'TokenIsDeactivated').withArgs(await collateralToken.getAddress());
    });

    it('allows governor to activate a token', async function () {
      await expect(comet.connect(governor).activateCollateral(deactivatedCollateralIndex)).to.not.revert(ethers);
    });

    it('allows to transfer activated collateral', async function () {
      await comet.connect(dave).transferAsset(alice.address, await collateralToken.getAddress(), collateralTokenTransferAmount);
    });

    it('updates users collateral balances', async function () {
      const daveCollateralAfter = await comet.userCollateral(dave.address, await collateralToken.getAddress());
      const aliceCollateralAfter = await comet.userCollateral(alice.address, await collateralToken.getAddress());

      expect((daveCollateralBefore.balance - daveCollateralAfter.balance)).to.eq(collateralTokenTransferAmount);
      expect((aliceCollateralAfter.balance - aliceCollateralBefore.balance)).to.eq(collateralTokenTransferAmount);
    });

    it('allows to transfer base token', async function () {
      await comet.connect(dave).transfer(alice.address, baseTokenSupplyAmount);
    });

    it('updates users principals', async function () {
      const aliceBasicAfter = await comet.userBasic(alice.address);
      const daveBasicAfter = await comet.userBasic(dave.address);

      expect((aliceBasicAfter.principal - aliceBasicBefore.principal)).to.be.closeTo(baseTokenSupplyAmount, 1);
      expect((daveBasicAfter.principal - daveBasicBefore.principal)).to.be.closeTo(-baseTokenSupplyAmount, 1);
    });

    for (let i = 1; i <= MAX_ASSETS; i++) {
      const assetIndex = i - 1;

      it(`reverts on deactivated collateral transfer with index ${i}`, async () => {
        const assetToken = tokensWith24Collaterals[`ASSET${assetIndex}`];

        // Supply the asset first
        await assetToken.allocateTo(dave.address, collateralTokenSupplyAmount);
        await assetToken.connect(dave).approve(await cometWith24Collaterals.getAddress(), collateralTokenSupplyAmount);
        await cometWith24Collaterals.connect(dave).supply(await assetToken.getAddress(), collateralTokenSupplyAmount);

        // Deactivate collateral at index assetIndex (this also pauses its transfers)
        await cometWith24Collaterals.connect(pauseGuardian).deactivateCollateral(assetIndex);

        await expect(
          cometWith24Collaterals.connect(dave).transferAsset(alice.address, await assetToken.getAddress(), collateralTokenSupplyAmount)
        ).to.be.revertedWithCustomError(cometWith24Collaterals, 'CollateralAssetTransferPaused').withArgs(assetIndex);
      });

      it(`allows to transfer re-activated collateral with index ${i}`, async () => {
        const assetToken = tokensWith24Collaterals[`ASSET${assetIndex}`];

        await cometWith24Collaterals.connect(governor).activateCollateral(assetIndex);

        await expect(
          cometWith24Collaterals.connect(dave).transferAsset(alice.address, await assetToken.getAddress(), collateralTokenSupplyAmount)
        ).to.not.revert(ethers);

        expect((await cometWith24Collaterals.userCollateral(alice.address, await assetToken.getAddress())).balance).to.be.equal(collateralTokenSupplyAmount);
        expect((await cometWith24Collaterals.userCollateral(dave.address, await assetToken.getAddress())).balance).to.be.equal(0n);
      });
    }
  });

  describe('deactivated collateral transferFrom flow', function () {
    it('allows pause guardian to deactivate a token', async function () {
      await snapshot.restore();

      await expect(comet.connect(pauseGuardian).deactivateCollateral(deactivatedCollateralIndex)).to.not.revert(ethers);
    });

    it('asset transferFrom call reverts', async function () {
      await expect(
        comet.connect(alice).transferAssetFrom(dave.address, alice.address, await collateralToken.getAddress(), collateralTokenSupplyAmount)
      ).to.be.revertedWithCustomError(comet, 'CollateralAssetTransferPaused').withArgs(deactivatedCollateralIndex);
    });

    it('base token transferFrom reverts when user has deactivated collateral and borrow position', async function () {
      expect((await comet.userBasic(dave.address)).principal).to.be.lessThan(0);

      await expect(
        comet.connect(alice).transferFrom(dave.address, alice.address, baseTokenSupplyAmount)
      ).to.be.revertedWithCustomError(comet, 'TokenIsDeactivated').withArgs(await collateralToken.getAddress());
    });

    it('allows governor to activate a token', async function () {
      await expect(comet.connect(governor).activateCollateral(deactivatedCollateralIndex)).to.not.revert(ethers);
    });

    it('allows to transferFrom activated collateral', async function () {
      await comet.connect(alice).transferAssetFrom(dave.address, alice.address, await collateralToken.getAddress(), collateralTokenTransferAmount);
    });

    it('updates users collateral balances', async function () {
      const daveCollateralAfter = await comet.userCollateral(dave.address, await collateralToken.getAddress());
      const aliceCollateralAfter = await comet.userCollateral(alice.address, await collateralToken.getAddress());

      expect((daveCollateralBefore.balance - daveCollateralAfter.balance)).to.eq(collateralTokenTransferAmount);
      expect((aliceCollateralAfter.balance - aliceCollateralBefore.balance)).to.eq(collateralTokenTransferAmount);
    });

    it('allows to transferFrom base token', async function () {
      await comet.connect(alice).transferFrom(dave.address, alice.address, baseTokenSupplyAmount);
    });

    it('updates users principals', async function () {
      const aliceBasicAfter = await comet.userBasic(alice.address);
      const daveBasicAfter = await comet.userBasic(dave.address);

      expect((aliceBasicAfter.principal - aliceBasicBefore.principal)).to.be.closeTo(baseTokenSupplyAmount, 1);
      expect((daveBasicAfter.principal - daveBasicBefore.principal)).to.be.closeTo(-baseTokenSupplyAmount, 1);
    });

    for (let i = 1; i <= MAX_ASSETS; i++) {
      const assetIndex = i - 1;

      it(`reverts on deactivated collateral transferFrom with index ${i}`, async () => {
        const assetToken = tokensWith24Collaterals[`ASSET${assetIndex}`];

        // Supply the asset first
        await assetToken.allocateTo(dave.address, collateralTokenSupplyAmount);
        await assetToken.connect(dave).approve(await cometWith24Collaterals.getAddress(), collateralTokenSupplyAmount);
        await cometWith24Collaterals.connect(dave).supply(await assetToken.getAddress(), collateralTokenSupplyAmount);

        await cometWith24Collaterals.connect(dave).allow(alice.address, true);

        // Deactivate collateral at index assetIndex (this also pauses its transfers)
        await cometWith24Collaterals.connect(pauseGuardian).deactivateCollateral(assetIndex);

        await expect(
          cometWith24Collaterals.connect(alice).transferAssetFrom(dave.address, alice.address, await assetToken.getAddress(), collateralTokenSupplyAmount)
        ).to.be.revertedWithCustomError(cometWith24Collaterals, 'CollateralAssetTransferPaused').withArgs(assetIndex);
      });

      it(`allows to transferFrom re-activated collateral with index ${i}`, async () => {
        const assetToken = tokensWith24Collaterals[`ASSET${assetIndex}`];

        await cometWith24Collaterals.connect(governor).activateCollateral(assetIndex);

        await expect(
          cometWith24Collaterals.connect(alice).transferAssetFrom(dave.address, alice.address, await assetToken.getAddress(), collateralTokenSupplyAmount)
        ).to.not.revert(ethers);

        expect((await cometWith24Collaterals.userCollateral(dave.address, await assetToken.getAddress())).balance).to.be.equal(0n);
        expect((await cometWith24Collaterals.userCollateral(alice.address, await assetToken.getAddress())).balance).to.be.equal(collateralTokenSupplyAmount);
      });
    }
  });
});

describe('transfer exact-accounting regressions', function () {
  it('transfers base from sender if the asset is base', async () => {
    const protocol = await makeProtocol({ base: 'USDC' });
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice, bob],
    } = protocol;
    const { USDC } = tokens;
    const usdcAddress = await USDC.getAddress();

    const _i0 = await comet.setBasePrincipal(bob.address, 100e6);
    const cometAsB = comet.connect(bob);

    const t0 = await comet.totalsBasic();
    const p0 = await portfolio(protocol, alice.address);
    const q0 = await portfolio(protocol, bob.address);
    const s0 = await wait(cometAsB.transferAsset(alice.address, usdcAddress, 100e6));
    const t1 = await comet.totalsBasic();
    const p1 = await portfolio(protocol, alice.address);
    const q1 = await portfolio(protocol, bob.address);

    expect(event(s0, 0)).to.be.deep.equal({
      Transfer: {
        from: bob.address,
        to: ZeroAddress,
        amount: BigInt(100e6),
      }
    });
    expect(event(s0, 1)).to.be.deep.equal({
      Transfer: {
        from: ZeroAddress,
        to: alice.address,
        amount: BigInt(100e6),
      }
    });

    expect(p0.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(q0.internal).to.be.deep.equal({ USDC: exp(100, 6), COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(p1.internal).to.be.deep.equal({ USDC: exp(100, 6), COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(q1.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(t1.totalSupplyBase).to.be.equal(t0.totalSupplyBase);
    expect(t1.totalBorrowBase).to.be.equal(t0.totalBorrowBase);
    expect(Number(s0.receipt.gasUsed)).to.be.lessThan(gasLimit(90000));
  });

  it('does not emit Transfer if 0 mint/burn', async () => {
    const protocol = await makeProtocol({ base: 'USDC' });
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice, bob],
    } = protocol;
    const { USDC, WETH } = tokens;
    const usdcAddress = await USDC.getAddress();
    const wethAddress = await WETH.getAddress();

    await comet.setCollateralBalance(bob.address, wethAddress, exp(1, 18));
    await comet.setBasePrincipal(alice.address, -100e6);
    await setTotalsBasic(comet, {
      totalSupplyBase: 100e6,
      totalBorrowBase: 100e6,
    });

    const cometAsB = comet.connect(bob);

    const s0 = await wait(cometAsB.transferAsset(alice.address, usdcAddress, 100e6));

    expect(s0.receipt.logs.length).to.be.equal(0);
  });

  it('transfers max base balance (including accrued) from sender if the asset is base', async () => {
    const protocol = await makeProtocol({ base: 'USDC' });
    const { cometWithExtendedAssetList: comet, tokens, users: [alice, bob] } = protocol;
    const { USDC } = tokens;
    const cometAddress = await comet.getAddress();
    const usdcAddress = await USDC.getAddress();

    await USDC.allocateTo(cometAddress, 100e6);
    await setTotalsBasic(comet, {
      totalSupplyBase: 100e6,
      totalBorrowBase: 50e6, // non-zero borrow to accrue interest
    });
    await comet.setBasePrincipal(bob.address, 100e6);
    const cometAsB = comet.connect(bob);

    // Fast forward to accrue some interest
    await fastForward(86400);
    await ethers.provider.send('evm_mine', []);

    const t0 = await comet.totalsBasic();
    const a0 = await portfolio(protocol, alice.address);
    const b0 = await portfolio(protocol, bob.address);
    const bobAccruedBalance = await comet.balanceOf.staticCall(bob.address);
    const s0 = await wait(cometAsB.transferAsset(alice.address, usdcAddress, MaxUint256));
    const t1 = await comet.totalsBasic();
    const a1 = await portfolio(protocol, alice.address);
    const b1 = await portfolio(protocol, bob.address);

    // additional 1 wei burned, amount to clear bob gets alice to same balance - 1
    expect(event(s0, 0)).to.be.deep.equal({
      Transfer: {
        from: bob.address,
        to: ZeroAddress,
        amount: bobAccruedBalance,
      }
    });
    expect(event(s0, 1)).to.be.deep.equal({
      Transfer: {
        from: ZeroAddress,
        to: alice.address,
        amount: bobAccruedBalance - 1n,
      }
    });

    // Hitting the rounding down behavior in this specific case (which is favorable to the protocol)
    expect(a0.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(b0.internal).to.be.deep.equal({ USDC: bobAccruedBalance, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(a1.internal).to.be.deep.equal({ USDC: bobAccruedBalance - 1n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(b1.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(t1.totalSupplyBase).to.be.equal(t0.totalSupplyBase - 1n);
    expect(t1.totalBorrowBase).to.be.equal(t0.totalBorrowBase);
    expect(Number(s0.receipt.gasUsed)).to.be.lessThan(gasLimit(105000));
  });

  it('transfer max base should transfer 0 if user has a borrow position', async () => {
    const protocol = await makeProtocol({ base: 'USDC' });
    const { cometWithExtendedAssetList: comet, tokens, users: [alice, bob] } = protocol;
    const { USDC, WETH } = tokens;
    const usdcAddress = await USDC.getAddress();
    const wethAddress = await WETH.getAddress();

    await comet.setBasePrincipal(bob.address, -100e6);
    await comet.setCollateralBalance(bob.address, wethAddress, exp(1, 18));
    const cometAsB = comet.connect(bob);

    const t0 = await comet.totalsBasic();
    const a0 = await portfolio(protocol, alice.address);
    const b0 = await portfolio(protocol, bob.address);
    const s0 = await wait(cometAsB.transferAsset(alice.address, usdcAddress, MaxUint256));
    const t1 = await comet.totalsBasic();
    const a1 = await portfolio(protocol, alice.address);
    const b1 = await portfolio(protocol, bob.address);

    expect(s0.receipt.logs.length).to.be.equal(0);
    expect(a0.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(b0.internal).to.be.deep.equal({ USDC: exp(-100, 6), COMP: 0n, WETH: exp(1, 18), WBTC: 0n });
    expect(a1.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(b1.internal).to.be.deep.equal({ USDC: exp(-100, 6), COMP: 0n, WETH: exp(1, 18), WBTC: 0n });
    expect(t1.totalSupplyBase).to.be.equal(t0.totalSupplyBase);
    expect(t1.totalBorrowBase).to.be.equal(t0.totalBorrowBase);
    expect(Number(s0.receipt.gasUsed)).to.be.lessThan(gasLimit(105000));
  });

  it('transfers collateral from sender if the asset is collateral', async () => {
    const protocol = await makeProtocol();
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice, bob],
    } = protocol;
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    const _i0 = await comet.setCollateralBalance(bob.address, compAddress, 8e8);
    const cometAsB = comet.connect(bob);

    const t0 = await comet.totalsCollateral(compAddress);
    const p0 = await portfolio(protocol, alice.address);
    const q0 = await portfolio(protocol, bob.address);
    const s0 = await wait(cometAsB.transferAsset(alice.address, compAddress, 8e8));
    const t1 = await comet.totalsCollateral(compAddress);
    const p1 = await portfolio(protocol, alice.address);
    const q1 = await portfolio(protocol, bob.address);

    expect(event(s0, 0)).to.be.deep.equal({
      TransferCollateral: {
        from: bob.address,
        to: alice.address,
        asset: compAddress,
        amount: BigInt(8e8),
      }
    });

    expect(p0.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(q0.internal).to.be.deep.equal({ USDC: 0n, COMP: exp(8, 8), WETH: 0n, WBTC: 0n });
    expect(p1.internal).to.be.deep.equal({ USDC: 0n, COMP: exp(8, 8), WETH: 0n, WBTC: 0n });
    expect(q1.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(t1.totalSupplyAsset).to.be.equal(t0.totalSupplyAsset);
    expect(Number(s0.receipt.gasUsed)).to.be.lessThan(gasLimit(115_000));
  });

  it('calculates base principal correctly', async () => {
    const protocol = await makeProtocol({ base: 'USDC' });
    const { cometWithExtendedAssetList: comet, tokens, users: [alice, bob] } = protocol;
    const { USDC } = tokens;
    const usdcAddress = await USDC.getAddress();

    await comet.setBasePrincipal(bob.address, 50e6); // 100e6 in present value
    const cometAsB = comet.connect(bob);

    const totals0 = await setTotalsBasic(comet, {
      baseSupplyIndex: 2e15,
    });

    const alice0 = await portfolio(protocol, alice.address);
    const bob0 = await portfolio(protocol, bob.address);

    await wait(cometAsB.transferAsset(alice.address, usdcAddress, 100e6));
    const totals1 = await comet.totalsBasic();
    const alice1 = await portfolio(protocol, alice.address);
    const bob1 = await portfolio(protocol, bob.address);

    expect(alice0.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(bob0.internal).to.be.deep.equal({ USDC: exp(100, 6), COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(alice1.internal).to.be.deep.equal({ USDC: exp(100, 6), COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(bob1.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(totals1.totalSupplyBase).to.be.equal(totals0.totalSupplyBase);
    expect(totals1.totalBorrowBase).to.be.equal(totals0.totalBorrowBase);
  });

  it('reverts if the asset is neither collateral nor base', async () => {
    const protocol = await makeProtocol();
    const {
      cometWithExtendedAssetList: comet,
      users: [alice, bob],
      unsupportedToken: USUP,
    } = protocol;

    const cometAsB = comet.connect(bob);
    const unsupportedTokenAddress = await USUP.getAddress();

    await expect(cometAsB.transferAsset(alice.address, unsupportedTokenAddress, 1)).to.revert(ethers);
  });

  it('reverts if transfer is paused', async () => {
    const protocol = await makeProtocol({ base: 'USDC' });
    const { cometWithExtendedAssetList: comet, tokens, pauseGuardian, users: [alice, bob] } = protocol;
    const { USDC } = tokens;
    const usdcAddress = await USDC.getAddress();

    const cometAsB = comet.connect(bob);

    // Pause transfer
    await wait(comet.connect(pauseGuardian).pause(false, true, false, false, false));
    expect(await comet.isTransferPaused()).to.be.true;

    await expect(cometAsB.transferAsset(alice.address, usdcAddress, 1))
      .to.be.revertedWithCustomError(comet, 'Paused');
  });

  it('reverts if transfer max for a collateral asset', async () => {
    const protocol = await makeProtocol({ base: 'USDC' });
    const { cometWithExtendedAssetList: comet, tokens, users: [alice, bob] } = protocol;
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    await COMP.allocateTo(bob.address, 100e6);
    const cometAsB = comet.connect(bob);

    await expect(cometAsB.transferAsset(alice.address, compAddress, MaxUint256))
      .to.be.revertedWithCustomError(comet, 'InvalidUInt128');
  });

  it('borrows base if collateralized', async () => {
    const { cometWithExtendedAssetList: comet, tokens, users: [alice, bob] } = await makeProtocol();
    const { WETH, USDC } = tokens;
    const usdcAddress = await USDC.getAddress();
    const wethAddress = await WETH.getAddress();

    await comet.setCollateralBalance(alice.address, wethAddress, exp(1, 18));

    let t0 = await comet.totalsBasic();
    await setTotalsBasic(comet, {
      baseBorrowIndex: t0.baseBorrowIndex * 2n,
    });

    await comet.connect(alice).transferAsset(bob.address, usdcAddress, 100e6);

    expect(await baseBalanceOf(comet, alice.address)).to.eq(BigInt(-100e6));
  });

  it('cant borrow less than the minimum', async () => {
    const protocol = await makeProtocol();
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice, bob],
    } = protocol;
    const { USDC } = tokens;
    const usdcAddress = await USDC.getAddress();

    const cometAsB = comet.connect(bob);

    const amount = (await comet.baseBorrowMin()) - 1n;
    await expect(cometAsB.transferAsset(alice.address, usdcAddress, amount))
      .to.be.revertedWithCustomError(comet, 'BorrowTooSmall');
  });

  it('reverts on self-transfer of base token', async () => {
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice],
    } = await makeProtocol({ base: 'USDC' });
    const { USDC } = tokens;
    const usdcAddress = await USDC.getAddress();

    await expect(
      comet.connect(alice).transferAsset(alice.address, usdcAddress, 100)
    ).to.be.revertedWithCustomError(comet, 'NoSelfTransfer');
  });

  it('reverts on self-transfer of collateral', async () => {
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice],
    } = await makeProtocol();
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    await expect(
      comet.connect(alice).transferAsset(alice.address, compAddress, 100)
    ).to.be.revertedWithCustomError(comet, 'NoSelfTransfer');
  });

  it('reverts if transferring base results in an under collateralized borrow', async () => {
    const { cometWithExtendedAssetList: comet, tokens, users: [alice, bob] } = await makeProtocol();
    const { USDC } = tokens;
    const usdcAddress = await USDC.getAddress();

    await expect(
      comet.connect(alice).transferAsset(bob.address, usdcAddress, 100e6)
    ).to.be.revertedWithCustomError(comet, 'NotCollateralized');
  });

  it('reverts if transferring collateral results in an under collateralized borrow', async () => {
    const { cometWithExtendedAssetList: comet, tokens, users: [alice, bob] } = await makeProtocol();
    const { WETH } = tokens;
    const wethAddress = await WETH.getAddress();

    // user has a borrow, but with collateral to cover
    await comet.setBasePrincipal(alice.address, -100e6);
    await comet.setCollateralBalance(alice.address, wethAddress, exp(1, 18));

    // reverts if transfer would leave the borrow uncollateralized
    await expect(
      comet.connect(alice).transferAsset(bob.address, wethAddress, exp(1, 18))
    ).to.be.revertedWithCustomError(comet, 'NotCollateralized');
  });
});

describe('transferFrom', function () {
  it('transfers from src if specified and sender has permission', async () => {
    const protocol = await makeProtocol();
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice, bob, charlie],
    } = protocol;
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    const _i0 = await comet.setCollateralBalance(bob.address, compAddress, 7);
    const cometAsB = comet.connect(bob);
    const cometAsC = comet.connect(charlie);

    const _a1 = await wait(cometAsB.allow(charlie.address, true));
    const p0 = await portfolio(protocol, alice.address);
    const q0 = await portfolio(protocol, bob.address);
    const _s0 = await wait(cometAsC.transferAssetFrom(bob.address, alice.address, compAddress, 7));
    const p1 = await portfolio(protocol, alice.address);
    const q1 = await portfolio(protocol, bob.address);

    expect(p0.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
    expect(q0.internal).to.be.deep.equal({ USDC: 0n, COMP: 7n, WETH: 0n, WBTC: 0n });
    expect(p1.internal).to.be.deep.equal({ USDC: 0n, COMP: 7n, WETH: 0n, WBTC: 0n });
    expect(q1.internal).to.be.deep.equal({ USDC: 0n, COMP: 0n, WETH: 0n, WBTC: 0n });
  });

  it('reverts if src is specified and sender does not have permission', async () => {
    const protocol = await makeProtocol();
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice, bob, charlie],
    } = protocol;
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    const _i0 = await comet.setCollateralBalance(bob.address, compAddress, 7);
    const cometAsC = comet.connect(charlie);

    await expect(
      cometAsC.transferAssetFrom(bob.address, alice.address, compAddress, 7)
    ).to.be.revertedWithCustomError(comet, 'Unauthorized');
  });

  it('reverts on transfer of base token from address to itself', async () => {
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice, bob],
    } = await makeProtocol({ base: 'USDC' });
    const { USDC } = tokens;
    const usdcAddress = await USDC.getAddress();

    await comet.connect(bob).allow(alice.address, true);

    await expect(
      comet.connect(alice).transferAssetFrom(bob.address, bob.address, usdcAddress, 100)
    ).to.be.revertedWithCustomError(comet, 'NoSelfTransfer');
  });

  it('reverts on transfer of collateral from address to itself', async () => {
    const {
      cometWithExtendedAssetList: comet,
      tokens,
      users: [alice, bob],
    } = await makeProtocol();
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    await comet.connect(bob).allow(alice.address, true);

    await expect(
      comet.connect(alice).transferAssetFrom(bob.address, bob.address, compAddress, 100)
    ).to.be.revertedWithCustomError(comet, 'NoSelfTransfer');
  });

  it('reverts if transfer is paused', async () => {
    const protocol = await makeProtocol();
    const { cometWithExtendedAssetList: comet, tokens, pauseGuardian, users: [alice, bob, charlie] } = protocol;
    const { COMP } = tokens;
    const compAddress = await COMP.getAddress();

    await comet.setCollateralBalance(bob.address, compAddress, 7);
    const cometAsB = comet.connect(bob);
    const cometAsC = comet.connect(charlie);

    // Pause transfer
    await wait(comet.connect(pauseGuardian).pause(false, true, false, false, false));
    expect(await comet.isTransferPaused()).to.be.true;

    await wait(cometAsB.allow(charlie.address, true));
    await expect(cometAsC.transferAssetFrom(bob.address, alice.address, compAddress, 7))
      .to.be.revertedWithCustomError(comet, 'Paused');
  });
});
