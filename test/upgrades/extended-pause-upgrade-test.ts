import { expect } from 'chai';
import { EventLog, ZeroAddress, encodeBytes32String, getAddress, parseEther } from 'ethers';
import type { ContractTransactionResponse } from 'ethers';
import type { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/types';
import {
  CometExtAssetList__factory,
  CometProxyAdmin__factory,
  CometWithExtendedAssetList__factory,
  Configurator__factory,
} from '../../build/types';
import type {
  CometExtAssetList,
  CometProxyAdmin,
  CometWithExtendedAssetList,
  Configurator,
} from '../../build/types';
import { setupFork } from '../helpers/network-helpers';

type Fork = Awaited<ReturnType<typeof setupFork>>;
type TotalsBasic = Awaited<ReturnType<CometExtAssetList['totalsBasic']>>;

describe('extended pause upgrade test', function () {
  // Constants
  const FORK_BLOCK_NUMBER = 23655019;
  const COMET_ADDRESS = '0xc3d688B66703497DAA19211EEdff47f25384cdc3';
  const CONFIGURATOR_ADDRESS = '0x316f9708bB98af7dA9c68C1C3b5e79039cD336E3';
  const GOVERNOR_ADDRESS = '0x6d903f6003cca6255d85cca4d3b5e5146dc33925';
  const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';

  // Contracts
  let comet: CometWithExtendedAssetList;
  let cometExt: CometExtAssetList;
  let configurator: Configurator;
  let proxyAdmin: CometProxyAdmin;
  let newCometExtAddress: string;

  // Signers
  let governor: HardhatEthersSigner;
  let pauseGuardian: HardhatEthersSigner;

  // Variables
  let assetListFactoryAddress: string;
  let name32: string;
  let symbol32: string;
  let originalImpl: string;
  let newImpl: string;

  // Extension delegate immutables and constants snapshot
  let assetListFactoryBefore: string;
  let maxAssetsBefore: bigint;
  let versionBefore: string;
  let nameBefore: string;
  let symbolBefore: string;
  let baseAccrualScaleBefore: bigint;
  let baseIndexScaleBefore: bigint;
  let factorScaleBefore: bigint;
  let priceScaleBefore: bigint;

  // Immutable or constants snapshot
  let governorBefore: string;
  let pauseGuardianBefore: string;
  let baseTokenBefore: string;
  let baseTokenPriceFeedBefore: string;
  let supplyKinkBefore: bigint;

  // Totals basic snapshot
  let totalsBasicBefore: TotalsBasic;
  // Legacy pause() flags, set to a non-trivial pattern before the upgrade
  let legacyPausesBefore: boolean[];

  // Upgrade transaction
  let upgradeTx: ContractTransactionResponse;

  // Snapshot
  let fork: Fork | undefined;
  let snapshot: Awaited<ReturnType<Fork['networkHelpers']['takeSnapshot']>>;

  before(async function () {
    // Needs a mainnet RPC to fork; CI unit tests run without one, so skip the whole suite there
    if (!process.env.MAINNET_QUICKNODE_LINK) this.skip();

    // Setup mainnet fork
    fork = await setupFork(FORK_BLOCK_NUMBER);
    const { ethers, networkHelpers } = fork;

    // Get contracts
    comet = CometWithExtendedAssetList__factory.connect(COMET_ADDRESS, ethers.provider);

    configurator = Configurator__factory.connect(CONFIGURATOR_ADDRESS, ethers.provider);

    // Get proxy admin
    const adminAddress = await ethers.provider.getStorage(
      COMET_ADDRESS,
      ADMIN_SLOT
    );
    const proxyAdminAddress = getAddress(
      '0x' + adminAddress.slice(26)
    );
    proxyAdmin = CometProxyAdmin__factory.connect(proxyAdminAddress, ethers.provider);

    // Impersonate governor
    await networkHelpers.impersonateAccount(GOVERNOR_ADDRESS);
    governor = await ethers.getSigner(GOVERNOR_ADDRESS);
    await networkHelpers.setBalance(GOVERNOR_ADDRESS, parseEther('10000'));

    // Get current extension delegate and its assetListFactory
    const currentExtensionDelegate = await comet.extensionDelegate();
    const CometExtAssetListInterface = await ethers.getContractAt(
      'IAssetListFactoryHolder',
      currentExtensionDelegate
    );
    assetListFactoryAddress =
      await CometExtAssetListInterface.assetListFactory();

    // Get name and symbol from current extension delegate
    const ExtInterface = await ethers.getContractAt(
      'CometExtInterface',
      currentExtensionDelegate
    );
    name32 = encodeBytes32String(await ExtInterface.name());
    symbol32 = encodeBytes32String(await ExtInterface.symbol());

    // Get current implementation
    originalImpl = await proxyAdmin.getProxyImplementation(COMET_ADDRESS);

    // Deploy new version of CometExtAssetList (with extended pause functionality)
    const cometExtFactory = await ethers.getContractFactory('CometExtAssetList');
    const newCometExt = await cometExtFactory.deploy(
      { name32, symbol32 },
      assetListFactoryAddress
    );
    await newCometExt.waitForDeployment();
    newCometExtAddress = await newCometExt.getAddress();

    // Deploy CometFactoryWithExtendedAssetList
    const cometFactory = await ethers.getContractFactory('CometFactoryWithExtendedAssetList');
    const newFactory = await cometFactory.deploy();
    await newFactory.waitForDeployment();

    // Step 1: Set the new extension delegate in configurator
    await configurator
      .connect(governor)
      .setExtensionDelegate(COMET_ADDRESS, newCometExtAddress);

    // Step 2: Set the new factory in the configurator
    await configurator
      .connect(governor)
      .setFactory(COMET_ADDRESS, await newFactory.getAddress());

    // Deploy new implementation using configurator
    const deployTx = await configurator.connect(governor).deploy(COMET_ADDRESS);
    const deployReceipt = await deployTx.wait();
    const deployEvent = deployReceipt?.logs.find(
      (log): log is EventLog => log instanceof EventLog && log.eventName === 'CometDeployed'
    );
    if (!deployEvent) throw new Error('Configurator did not emit CometDeployed');
    newImpl = deployEvent.args.newComet;
    expect(newImpl).to.not.equal(ZeroAddress);
    expect(newImpl).to.not.equal(originalImpl);

    cometExt = CometExtAssetList__factory.connect(COMET_ADDRESS, ethers.provider);

    // Extension delegate immutables and constants snapshot
    assetListFactoryBefore = await cometExt.assetListFactory();
    maxAssetsBefore = await cometExt.maxAssets();
    versionBefore = await cometExt.version();
    nameBefore = await cometExt.name();
    symbolBefore = await cometExt.symbol();
    baseAccrualScaleBefore = await cometExt.baseAccrualScale();
    baseIndexScaleBefore = await cometExt.baseIndexScale();
    factorScaleBefore = await cometExt.factorScale();
    priceScaleBefore = await cometExt.priceScale();

    // Immutable or constants snapshot
    governorBefore = await comet.governor();
    pauseGuardianBefore = await comet.pauseGuardian();
    baseTokenBefore = await comet.baseToken();
    baseTokenPriceFeedBefore = await comet.baseTokenPriceFeed();
    supplyKinkBefore = await comet.supplyKink();

    // Totals basic snapshot
    totalsBasicBefore = await cometExt.totalsBasic();

    // Impersonate pause guardian
    await networkHelpers.impersonateAccount(pauseGuardianBefore);
    pauseGuardian = await ethers.getSigner(pauseGuardianBefore);
    await networkHelpers.setBalance(pauseGuardianBefore, parseEther('10000'));

    // Pause absorb and buy with the legacy pause() so "preserved after upgrade" is not just false == false
    // (the flags live in totalsBasic.pauseFlags, so the snapshot is taken again after this)
    await comet.connect(pauseGuardian).pause(false, false, false, true, true);
    legacyPausesBefore = [
      await comet.isSupplyPaused(), await comet.isTransferPaused(), await comet.isWithdrawPaused(),
      await comet.isAbsorbPaused(), await comet.isBuyPaused(),
    ];
    expect(legacyPausesBefore).to.deep.equal([false, false, false, true, true]);
    totalsBasicBefore = await cometExt.totalsBasic();

    upgradeTx = await proxyAdmin.connect(governor).upgrade(COMET_ADDRESS, newImpl);

    snapshot = await networkHelpers.takeSnapshot();
  });

  after(async function () {
    await fork?.close();
  });

  it('should upgrade proxy to new implementation by governor', async function () {
    await upgradeTx.wait();
  });

  it('should update comet and comet extension delegate implementations', async function () {
    expect(await comet.extensionDelegate()).to.equal(newCometExtAddress);
    expect(await proxyAdmin.getProxyImplementation(COMET_ADDRESS)).to.equal(newImpl);
  });

  it('should keep comet extension immutables and constants after upgrade', async function () {
    expect(await cometExt.assetListFactory()).to.equal(assetListFactoryBefore);
    expect(await cometExt.maxAssets()).to.equal(maxAssetsBefore);
    expect(await cometExt.version()).to.equal(versionBefore);
    expect(await cometExt.name()).to.equal(nameBefore);
    expect(await cometExt.symbol()).to.equal(symbolBefore);
    expect(await cometExt.baseAccrualScale()).to.equal(baseAccrualScaleBefore);
    expect(await cometExt.baseIndexScale()).to.equal(baseIndexScaleBefore);
    expect(await cometExt.factorScale()).to.equal(factorScaleBefore);
    expect(await cometExt.priceScale()).to.equal(priceScaleBefore);
  });

  it('should keep comet immutables and totalsBasic storage after upgrade', async function () {
    expect(await comet.governor()).to.equal(governorBefore);
    expect(await comet.pauseGuardian()).to.equal(pauseGuardianBefore);
    expect(await comet.baseToken()).to.equal(baseTokenBefore);
    expect(await comet.baseTokenPriceFeed()).to.equal(baseTokenPriceFeedBefore);
    expect(await comet.extensionDelegate()).to.equal(newCometExtAddress);
    expect(await comet.supplyKink()).to.equal(supplyKinkBefore);
    expect(await cometExt.totalsBasic()).to.deep.equal(totalsBasicBefore);
  });

  it('should keep the legacy pause() flags after upgrade', async function () {
    expect([
      await comet.isSupplyPaused(), await comet.isTransferPaused(), await comet.isWithdrawPaused(),
      await comet.isAbsorbPaused(), await comet.isBuyPaused(),
    ]).to.deep.equal(legacyPausesBefore);
  });

  it('should read all new storage as zero right after upgrade (no storage collision)', async function () {
    // extendedPauseFlags: every flag is off
    expect(await comet.isLendersWithdrawPaused()).to.be.false;
    expect(await comet.isBorrowersWithdrawPaused()).to.be.false;
    expect(await comet.isCollateralSupplyPaused()).to.be.false;
    expect(await comet.isBaseSupplyPaused()).to.be.false;
    expect(await comet.isLendersTransferPaused()).to.be.false;
    expect(await comet.isBorrowersTransferPaused()).to.be.false;
    expect(await comet.isCollateralTransferPaused()).to.be.false;
    expect(await comet.isCollateralWithdrawPaused()).to.be.false;

    // per-asset bitmaps (supply / transfer / withdraw pauses, deactivation): no bit set for any listed asset
    const numAssets = await comet.numAssets();
    for (let i = 0n; i < numAssets; i++) {
      expect(await comet.isCollateralAssetSupplyPaused(i), `supply pause, asset ${i}`).to.be.false;
      expect(await comet.isCollateralAssetTransferPaused(i), `transfer pause, asset ${i}`).to.be.false;
      expect(await comet.isCollateralAssetWithdrawPaused(i), `withdraw pause, asset ${i}`).to.be.false;
      expect(await comet.isCollateralDeactivated(i), `deactivated, asset ${i}`).to.be.false;
    }
  });

  it('should allow to call extended pause functions after upgrade', async function () {
    // Call extended pause functions
    await cometExt.connect(governor).pauseLendersWithdraw(true);
    await cometExt.connect(governor).pauseBorrowersWithdraw(true);
    await cometExt.connect(governor).pauseCollateralSupply(true);
    await cometExt.connect(governor).pauseBaseSupply(true);
    await cometExt.connect(governor).pauseCollateralAssetSupply(0, true);
    await cometExt.connect(governor).pauseLendersTransfer(true);
    await cometExt.connect(governor).pauseBorrowersTransfer(true);
    await cometExt.connect(governor).pauseCollateralTransfer(true);
    await cometExt.connect(governor).pauseCollateralAssetTransfer(0, true);
    await cometExt.connect(governor).pauseCollateralWithdraw(true);
    await cometExt.connect(governor).pauseCollateralAssetWithdraw(0, true);
  });

  it('should update pause flags in comet storage', async function () {
    expect(await comet.isLendersWithdrawPaused()).to.be.true;
    expect(await comet.isBorrowersWithdrawPaused()).to.be.true;
    expect(await comet.isCollateralSupplyPaused()).to.be.true;
    expect(await comet.isBaseSupplyPaused()).to.be.true;
    expect(await comet.isCollateralAssetSupplyPaused(0)).to.be.true;
    expect(await comet.isLendersTransferPaused()).to.be.true;
    expect(await comet.isBorrowersTransferPaused()).to.be.true;
    expect(await comet.isCollateralTransferPaused()).to.be.true;
    expect(await comet.isCollateralAssetTransferPaused(0)).to.be.true;
    expect(await comet.isCollateralWithdrawPaused()).to.be.true;
    expect(await comet.isCollateralAssetWithdrawPaused(0)).to.be.true;

    await snapshot.restore();
  });

  it('should allow to call deactivateCollateral function by pause guardian', async function () {
    await cometExt.connect(pauseGuardian).deactivateCollateral(0);
  });

  it('should set collateral as deactivated in comet', async function () {
    expect(await comet.isCollateralDeactivated(0)).to.be.true;
  });

  it('should set bit 0 of deactivatedCollaterals bitmap after deactivation', async function () {
    expect(await comet.deactivatedCollaterals()).to.equal(1n);
  });

  it('should update pause flags for deactivated collateral', async function () {
    expect(await comet.isCollateralAssetSupplyPaused(0)).to.be.true;
    expect(await comet.isCollateralAssetTransferPaused(0)).to.be.true;
  });

  it('should allow to call activateCollateral function by governor', async function () {
    await cometExt.connect(governor).activateCollateral(0);
  });

  it('should set collateral as activated in comet', async function () {
    expect(await comet.isCollateralDeactivated(0)).to.be.false;
  });

  it('should clear bit 0 of deactivatedCollaterals bitmap after activation', async function () {
    expect(await comet.deactivatedCollaterals()).to.equal(0n);
  });

  it('should update pause flags for activated collateral', async function () {
    expect(await comet.isCollateralAssetSupplyPaused(0)).to.be.false;
    expect(await comet.isCollateralAssetTransferPaused(0)).to.be.false;
  });
});
