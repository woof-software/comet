import { DEFAULT_MAX_SUPPORTED_UTILIZATION, DEFAULT_PRICEFEED_DECIMALS, SignerWithAddress, SnapshotRestorer, ZERO_ADDRESS, ethers, exp, expect, factorScale, getBlock, prepareAssets, takeSnapshot } from './helpers';
import { CometExt__factory, CometInterface, CometWithExtendedAssetList, CometWithExtendedAssetList__factory } from 'build/types';
import { ConfigurationStruct } from 'build/types/CometWithExtendedAssetList';

const SECONDS_PER_YEAR = 31_536_000n;
const BASE_INDEX_SCALE = exp(1, 15);
const MAX_UINT64 = 2n ** 64n - 1n;
const BASE_DECIMALS = 6;
const MAX_BASE_DECIMALS = 18;
const MIN_BASE_DECIMALS = 6;
// 0%, 5%, 75%, 100%, 200%, 250%, 1000% and the uint64 maximum
const MAX_SUPPORTED_UTILIZATIONS = [0n, exp(0.05, 18), exp(0.75, 18), exp(1, 18), exp(2, 18), exp(2.5, 18), exp(10, 18), MAX_UINT64];

describe('comet deployment', function () {
  let CometContractFactory: CometWithExtendedAssetList__factory;
  let comet: CometWithExtendedAssetList;
  let config: ConfigurationStruct;
  // The constructor only stores these, so only their addresses matter
  let governor: SignerWithAddress;
  let pauseGuardian: SignerWithAddress;
  let extensionDelegate: SignerWithAddress;
  let assetList: SignerWithAddress;

  before(async () => {
    [governor, pauseGuardian, extensionDelegate, assetList] = await ethers.getSigners();
    // The constructor reads the decimals of the base token and its price feed, so both are real contracts
    const { tokens: { USDC: baseToken }, priceFeeds: { USDC: baseTokenPriceFeed } } = await prepareAssets({
      base: 'USDC',
      assets: { USDC: { decimals: BASE_DECIMALS } },
    });
    CometContractFactory = (await ethers.getContractFactory('CometWithExtendedAssetList')) as CometWithExtendedAssetList__factory;

    config = {
      governor: governor.address,
      pauseGuardian: pauseGuardian.address,
      baseToken: baseToken.address,
      baseTokenPriceFeed: baseTokenPriceFeed.address,
      extensionDelegate: extensionDelegate.address,
      supplyKink: exp(0.8, 18),
      supplyPerYearInterestRateSlopeLow: exp(0.05, 18),
      supplyPerYearInterestRateSlopeHigh: exp(2, 18),
      supplyPerYearInterestRateBase: exp(0.01, 18),
      borrowKink: exp(0.85, 18),
      borrowPerYearInterestRateSlopeLow: exp(0.1, 18),
      borrowPerYearInterestRateSlopeHigh: exp(3, 18),
      borrowPerYearInterestRateBase: exp(0.02, 18),
      storeFrontPriceFactor: exp(0.5, 18),
      trackingIndexScale: exp(1, 15),
      baseTrackingSupplySpeed: exp(1, 15),
      baseTrackingBorrowSpeed: exp(2, 15),
      baseMinForRewards: exp(1, BASE_DECIMALS),
      baseBorrowMin: exp(100, BASE_DECIMALS),
      targetReserves: exp(5000, BASE_DECIMALS),
      maxSupportedUtilization: DEFAULT_MAX_SUPPORTED_UTILIZATION,
      assetList: assetList.address,
    };
  });

  context('comet can be deployed successfully', function () {
    it('deploys with the valid configuration', async () => {
      comet = await CometContractFactory.deploy(config);
      await expect(comet.deployTransaction).to.not.be.reverted;
    });

    it('sets the governor', async () => {
      expect(await comet.governor()).to.equal(config.governor);
    });

    it('sets the pause guardian', async () => {
      expect(await comet.pauseGuardian()).to.equal(config.pauseGuardian);
    });

    it('sets the base token', async () => {
      expect(await comet.baseToken()).to.equal(config.baseToken);
    });

    it('sets the base token price feed', async () => {
      expect(await comet.baseTokenPriceFeed()).to.equal(config.baseTokenPriceFeed);
    });

    it('sets the extension delegate', async () => {
      expect(await comet.extensionDelegate()).to.equal(config.extensionDelegate);
    });

    it('sets the store front price factor', async () => {
      expect(await comet.storeFrontPriceFactor()).to.equal(config.storeFrontPriceFactor);
    });

    it('sets decimals to the decimals of the base token', async () => {
      expect(await comet.decimals()).to.equal(BASE_DECIMALS);
    });

    it('sets the base scale to 10 to the power of the base token decimals', async () => {
      expect(await comet.baseScale()).to.equal(exp(1, BASE_DECIMALS));
    });

    it('sets the tracking index scale', async () => {
      expect(await comet.trackingIndexScale()).to.equal(config.trackingIndexScale);
    });
    
    it('sets the base min for rewards', async () => {
      expect(await comet.baseMinForRewards()).to.equal(config.baseMinForRewards);
    });
    
    it('sets the base tracking supply speed', async () => {
      expect(await comet.baseTrackingSupplySpeed()).to.equal(config.baseTrackingSupplySpeed);
    });

    it('sets the base tracking borrow speed', async () => {
      expect(await comet.baseTrackingBorrowSpeed()).to.equal(config.baseTrackingBorrowSpeed);
    });

    it('sets the base borrow min', async () => {
      expect(await comet.baseBorrowMin()).to.equal(config.baseBorrowMin);
    });

    it('sets the target reserves', async () => {
      expect(await comet.targetReserves()).to.equal(config.targetReserves);
    });

    it('sets the max supported utilization', async () => {
      expect(await comet.maxSupportedUtilization()).to.equal(config.maxSupportedUtilization);
    });

    it('sets the supply kink', async () => {
      expect(await comet.supplyKink()).to.equal(config.supplyKink);
    });

    it('sets the supply per second interest rate slope low to the per year one over seconds per year', async () => {
      expect(await comet.supplyPerSecondInterestRateSlopeLow()).to.equal(ethers.BigNumber.from(config.supplyPerYearInterestRateSlopeLow).div(SECONDS_PER_YEAR));
    });

    it('sets the supply per second interest rate slope high to the per year one over seconds per year', async () => {
      expect(await comet.supplyPerSecondInterestRateSlopeHigh()).to.equal(ethers.BigNumber.from(config.supplyPerYearInterestRateSlopeHigh).div(SECONDS_PER_YEAR));
    });

    it('sets the supply per second interest rate base to the per year one over seconds per year', async () => {
      expect(await comet.supplyPerSecondInterestRateBase()).to.equal(ethers.BigNumber.from(config.supplyPerYearInterestRateBase).div(SECONDS_PER_YEAR));
    });

    it('sets the borrow kink', async () => {
      expect(await comet.borrowKink()).to.equal(config.borrowKink);
    });

    it('sets the borrow per second interest rate slope low to the per year one over seconds per year', async () => {
      expect(await comet.borrowPerSecondInterestRateSlopeLow()).to.equal(ethers.BigNumber.from(config.borrowPerYearInterestRateSlopeLow).div(SECONDS_PER_YEAR));
    });

    it('sets the borrow per second interest rate slope high to the per year one over seconds per year', async () => {
      expect(await comet.borrowPerSecondInterestRateSlopeHigh()).to.equal(ethers.BigNumber.from(config.borrowPerYearInterestRateSlopeHigh).div(SECONDS_PER_YEAR));
    });

    it('sets the borrow per second interest rate base to the per year one over seconds per year', async () => {
      expect(await comet.borrowPerSecondInterestRateBase()).to.equal(ethers.BigNumber.from(config.borrowPerYearInterestRateBase).div(SECONDS_PER_YEAR));
    });

    it('sets the asset list', async () => {
      expect(await comet.assetList()).to.equal(config.assetList);
    });
  });

  context('max supported utilization', function () {
    MAX_SUPPORTED_UTILIZATIONS.forEach((maxSupportedUtilization) => {
      context(`with max supported utilization ${maxSupportedUtilization}`, function () {
        it('deploys with the max supported utilization', async () => {
          comet = await CometContractFactory.deploy({ ...config, maxSupportedUtilization });
          await expect(comet.deployTransaction).to.not.be.reverted;
        });

        it('sets the max supported utilization', async () => {
          expect(await comet.maxSupportedUtilization()).to.equal(maxSupportedUtilization);
        });
      });
    });
  });

  // Each case breaks one value of the valid configuration
  context('revert when', function () {
    // The invalid base tokens and price feed, made in one call
    let tooManyDecimalsBaseToken: string;
    let tooFewDecimalsBaseToken: string;
    let badBaseTokenPriceFeed: string;

    before(async () => {
      const { tokens, priceFeeds } = await prepareAssets({
        base: 'TOOMANYDEC',
        assets: {
          TOOMANYDEC: { decimals: MAX_BASE_DECIMALS + 1 },
          TOOFEWDEC: { decimals: MIN_BASE_DECIMALS - 1 },
          BADFEED: { decimals: BASE_DECIMALS, priceFeedDecimals: 18 },
        },
      });
      tooManyDecimalsBaseToken = tokens.TOOMANYDEC.address;
      tooFewDecimalsBaseToken = tokens.TOOFEWDEC.address;
      badBaseTokenPriceFeed = priceFeeds.BADFEED.address;
    });

    it(`the base token has more than ${MAX_BASE_DECIMALS} decimals, with BadDecimals`, async () => {
      await expect(CometContractFactory.deploy({ ...config, baseToken: tooManyDecimalsBaseToken }))
        .to.be.revertedWithCustomError(CometContractFactory, 'BadDecimals');
    });

    it('the store front price factor exceeds the factor scale, 1e18, with BadDiscount', async () => {
      await expect(CometContractFactory.deploy({ ...config, storeFrontPriceFactor: factorScale + 1n }))
        .to.be.revertedWithCustomError(CometContractFactory, 'BadDiscount');
    });

    it('the asset list is the zero address, with ZeroAssetList', async () => {
      await expect(CometContractFactory.deploy({ ...config, assetList: ZERO_ADDRESS }))
        .to.be.revertedWithCustomError(CometContractFactory, 'ZeroAssetList');
    });

    it('the base min for rewards is zero, with BadMinimum', async () => {
      await expect(CometContractFactory.deploy({ ...config, baseMinForRewards: 0n }))
        .to.be.revertedWithCustomError(CometContractFactory, 'BadMinimum');
    });

    it(`the base token price feed does not have ${DEFAULT_PRICEFEED_DECIMALS} decimals, with BadDecimals`, async () => {
      await expect(CometContractFactory.deploy({ ...config, baseTokenPriceFeed: badBaseTokenPriceFeed }))
        .to.be.revertedWithCustomError(CometContractFactory, 'BadDecimals');
    });

    it(`the base scale is below the base accrual scale, 1e${MIN_BASE_DECIMALS}, with BadDecimals`, async () => {
      await expect(CometContractFactory.deploy({ ...config, baseToken: tooFewDecimalsBaseToken }))
        .to.be.revertedWithCustomError(CometContractFactory, 'BadDecimals');
    });
  });
});

describe('comet initialization', function () {
  let CometContractFactory: CometWithExtendedAssetList__factory;
  let config: ConfigurationStruct;
  let comet: CometInterface;
  // The deployed Comet before its storage is initialized; each context starts from it
  let deployedSnapshot: SnapshotRestorer;
  // The constructor only stores these, so only their addresses matter
  let governor: SignerWithAddress;
  let pauseGuardian: SignerWithAddress;
  let assetList: SignerWithAddress;

  before(async () => {
    [governor, pauseGuardian, assetList] = await ethers.getSigners();
    // The constructor reads the decimals of the base token and its price feed, so both are real contracts
    const { tokens: { USDC: baseToken }, priceFeeds: { USDC: baseTokenPriceFeed } } = await prepareAssets({
      base: 'USDC',
      assets: { USDC: { decimals: BASE_DECIMALS } },
    });
    // The storage is read through totalsBasic, which the extension delegate serves through the fallback
    const CometExtContractFactory = (await ethers.getContractFactory('CometExt')) as CometExt__factory;
    const extensionDelegate = await CometExtContractFactory.deploy({
      name32: ethers.utils.formatBytes32String('Compound Comet'),
      symbol32: ethers.utils.formatBytes32String('cUSDCv3'),
    });
    CometContractFactory = (await ethers.getContractFactory('CometWithExtendedAssetList')) as CometWithExtendedAssetList__factory;

    config = {
      governor: governor.address,
      pauseGuardian: pauseGuardian.address,
      baseToken: baseToken.address,
      baseTokenPriceFeed: baseTokenPriceFeed.address,
      extensionDelegate: extensionDelegate.address,
      supplyKink: exp(0.8, 18),
      supplyPerYearInterestRateSlopeLow: exp(0.05, 18),
      supplyPerYearInterestRateSlopeHigh: exp(2, 18),
      supplyPerYearInterestRateBase: exp(0.01, 18),
      borrowKink: exp(0.85, 18),
      borrowPerYearInterestRateSlopeLow: exp(0.1, 18),
      borrowPerYearInterestRateSlopeHigh: exp(3, 18),
      borrowPerYearInterestRateBase: exp(0.02, 18),
      storeFrontPriceFactor: exp(0.5, 18),
      trackingIndexScale: exp(1, 15),
      baseTrackingSupplySpeed: exp(1, 15),
      baseTrackingBorrowSpeed: exp(2, 15),
      baseMinForRewards: exp(1, BASE_DECIMALS),
      baseBorrowMin: exp(100, BASE_DECIMALS),
      targetReserves: exp(5000, BASE_DECIMALS),
      maxSupportedUtilization: DEFAULT_MAX_SUPPORTED_UTILIZATION,
      assetList: assetList.address,
    };

    const deployedComet = await CometContractFactory.deploy(config);
    comet = (await ethers.getContractAt('CometInterface', deployedComet.address)) as CometInterface;
    deployedSnapshot = await takeSnapshot();
  });

  context('storage can be initialized', function () {
    let initializedAt: number;

    after(async () => await deployedSnapshot.restore());

    it('initializes the storage', async () => {
      const initializeTx = await comet.initializeStorage();
      await expect(initializeTx).to.not.be.reverted;
      initializedAt = (await getBlock((await initializeTx.wait()).blockNumber)).timestamp;
    });

    it('sets the last accrual time to the time of the initialization', async () => {
      expect((await comet.totalsBasic()).lastAccrualTime).to.equal(initializedAt);
    });

    it('sets the base supply index to the base index scale, 1e15', async () => {
      expect((await comet.totalsBasic()).baseSupplyIndex).to.equal(BASE_INDEX_SCALE);
    });

    it('sets the base borrow index to the base index scale, 1e15', async () => {
      expect((await comet.totalsBasic()).baseBorrowIndex).to.equal(BASE_INDEX_SCALE);
    });

    it('leaves the tracking supply index at zero', async () => {
      expect((await comet.totalsBasic()).trackingSupplyIndex).to.equal(0);
    });

    it('leaves the tracking borrow index at zero', async () => {
      expect((await comet.totalsBasic()).trackingBorrowIndex).to.equal(0);
    });
  });

  context('revert when the last accrual time is not zero', function () {
    before(async () => await comet.initializeStorage());

    it('call initializeStorage and revert with AlreadyInitialized', async () => {
      await expect(comet.initializeStorage()).to.be.revertedWithCustomError(comet, 'AlreadyInitialized');
    });
  });
});
