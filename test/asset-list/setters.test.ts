import { MAX_ASSETS, MAX_UINT128, SignerWithAddress, ethers, exp, expect, factorScale, prepareAssets, takeSnapshot, SnapshotRestorer } from '../helpers';
import { AssetList, AssetList__factory, TransparentUpgradeableProxy, TransparentUpgradeableProxy__factory } from '../../build/types';
import { ImmutableAssetConfigStruct, StorageAssetConfigStruct } from '../../build/types/AssetList';

// The storage setters of the asset list: only the configurator may call them, for an asset the list holds, and only
// the proxy admin may reset every config at once. The asset list is deployed on its own, so a signer stands in for
// the configurator it is built with and another one for the admin of its proxy
describe('asset list setters', function () {
  // The max asset decimals whose scale (10 to the power of the decimals) fits in uint64
  const MAX_ASSET_DECIMALS = 19;

  // The first collaterals of the market, one per decimals worth testing: both ends of the allowed decimals,
  // 0 (scale 1) and MAX_ASSET_DECIMALS, and the common ones in between
  const DIFFERENT_DECIMALS_COLLATERALS: { symbol: string, decimals: number }[] = [
    { symbol: 'WETH', decimals: 18 },
    { symbol: 'WBTC', decimals: 8 },
    { symbol: 'USDT', decimals: 6 },
    { symbol: 'NODEC', decimals: 0 },
    { symbol: 'MAXDEC', decimals: MAX_ASSET_DECIMALS },
  ];
  const DIFFERENT_DECIMALS_COLLATERALS_COUNT = DIFFERENT_DECIMALS_COLLATERALS.length;

  // The market's collateral assets, in the order they are listed, one per slot up to MAX_ASSETS
  const COLLATERALS: { symbol: string, decimals: number }[] = [
    ...DIFFERENT_DECIMALS_COLLATERALS,
    // The rest fill every slot left
    ...Array.from({ length: MAX_ASSETS - DIFFERENT_DECIMALS_COLLATERALS_COUNT }, (_, j) => ({
      symbol: `ASSET${j + DIFFERENT_DECIMALS_COLLATERALS_COUNT}`,
      decimals: 18,
    })),
  ];

  // The market: USDC as the base asset, then the collaterals
  const ASSETS = {
    USDC: { decimals: 6, initialPrice: 1 },
    ...Object.fromEntries(COLLATERALS.map(({ symbol, decimals }) => [symbol, { decimals }])),
  };

  let configurator: SignerWithAddress; // the configurator the asset list is built with
  let user: SignerWithAddress; // holds no role
  let proxyAdmin: SignerWithAddress; // the admin of the asset list proxy
  let immutableConfigs: ImmutableAssetConfigStruct[];
  let storageConfigs: StorageAssetConfigStruct[];
  let implementation: string; // the asset list implementation behind the proxy
  let assetListProxy: TransparentUpgradeableProxy;
  let assetList: AssetList; // proxy
  let snapshot: SnapshotRestorer;

  before(async () => {
    [configurator, user, proxyAdmin] = await ethers.getSigners();
    ({ immutableConfigs, storageConfigs } = await prepareAssets({ base: 'USDC', assets: ASSETS }));

    const AssetListContractFactory = (await ethers.getContractFactory('AssetList')) as AssetList__factory;
    const assetListImplementation = await AssetListContractFactory.deploy(immutableConfigs, configurator.address);
    implementation = assetListImplementation.address;

    const ProxyContractFactory = (await ethers.getContractFactory('TransparentUpgradeableProxy')) as TransparentUpgradeableProxy__factory;
    assetListProxy = await ProxyContractFactory.deploy(
      implementation,
      proxyAdmin.address,
      assetListImplementation.interface.encodeFunctionData('initialize', [storageConfigs])
    );
    assetList = assetListImplementation.attach(assetListProxy.address);

    snapshot = await takeSnapshot();
  });

  /*//////////////////////////////////////////////////////////////
                     BORROW COLLATERAL FACTOR
  //////////////////////////////////////////////////////////////*/

  context('BCF can be updated', function () {
    const NEW_BORROW_CF = exp(0.7, 18);

    after(async () => await snapshot.restore());

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`setBorrowCollateralFactor is successful for asset ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setBorrowCollateralFactor(asset, NEW_BORROW_CF)).to.not.be.reverted;
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`asset ${i} has the new borrow collateral factor`, async () => {
        expect((await assetList.getAssetInfo(i)).borrowCollateralFactor).to.equal(NEW_BORROW_CF);
      });
    }
  });

  context('BCF can be updated to zero', function () {
    const NEW_BORROW_CF = 0n;

    after(async () => await snapshot.restore());

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`setBorrowCollateralFactor is successful for asset ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setBorrowCollateralFactor(asset, NEW_BORROW_CF)).to.not.be.reverted;
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`asset ${i} has the new borrow collateral factor`, async () => {
        expect((await assetList.getAssetInfo(i)).borrowCollateralFactor).to.equal(NEW_BORROW_CF);
      });
    }
  });

  context('setBorrowCollateralFactor reverts when', function () {
    const LIQUIDATE_CF = exp(0.8, 18);

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`BCF is set equal to LCF, with BorrowCFTooLarge for asset ${i}`, async () => {
        const NEW_BORROW_CF = LIQUIDATE_CF;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setBorrowCollateralFactor(asset, NEW_BORROW_CF))
          .to.be.revertedWithCustomError(assetList, 'BorrowCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`BCF is set above LCF, with BorrowCFTooLarge for asset ${i}`, async () => {
        const NEW_BORROW_CF = LIQUIDATE_CF + 1n;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setBorrowCollateralFactor(asset, NEW_BORROW_CF))
          .to.be.revertedWithCustomError(assetList, 'BorrowCFTooLarge');
      });
    }

    it('the caller is not the configurator', async () => {
      const assetInfo = await assetList.getAssetInfo(0);

      await expect(assetList.connect(user).setBorrowCollateralFactor(assetInfo.asset, assetInfo.borrowCollateralFactor))
        .to.be.revertedWithCustomError(assetList, 'OnlyConfigurator');
    });

    it('the asset is not in the asset list, with AssetNotFound', async () => {
      await expect(assetList.connect(configurator).setBorrowCollateralFactor(user.address, exp(0.75, 18)))
        .to.be.revertedWithCustomError(assetList, 'AssetNotFound');
    });
  });

  /*//////////////////////////////////////////////////////////////
                   LIQUIDATE COLLATERAL FACTOR
  //////////////////////////////////////////////////////////////*/

  context('LCF can be updated', function () {
    const NEW_LIQUIDATE_CF = exp(0.85, 18);

    after(async () => await snapshot.restore());

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`setLiquidateCollateralFactor is successful for asset ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidateCollateralFactor(asset, NEW_LIQUIDATE_CF)).to.not.be.reverted;
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`asset ${i} has the new liquidate collateral factor`, async () => {
        expect((await assetList.getAssetInfo(i)).liquidateCollateralFactor).to.equal(NEW_LIQUIDATE_CF);
      });
    }
  });

  context('LCF can be updated to zero when BCF is zero', function () {
    const BORROW_CF = 0n;
    const NEW_LIQUIDATE_CF = 0n;

    before(async () => {
      for (let i = 0; i < COLLATERALS.length; i++) {
        const { asset } = await assetList.getAssetInfo(i);
        await assetList.connect(configurator).setBorrowCollateralFactor(asset, BORROW_CF);
      }
    });

    after(async () => await snapshot.restore());

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`setLiquidateCollateralFactor is successful for asset ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidateCollateralFactor(asset, NEW_LIQUIDATE_CF)).to.not.be.reverted;
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`asset ${i} has the new liquidate collateral factor`, async () => {
        expect((await assetList.getAssetInfo(i)).liquidateCollateralFactor).to.equal(NEW_LIQUIDATE_CF);
      });
    }
  });

  context('setLiquidateCollateralFactor reverts when', function () {
    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LCF is set equal to BCF, with BorrowCFTooLarge for asset ${i}`, async () => {
        const BORROW_CF = exp(0.75, 18);
        const NEW_LIQUIDATE_CF = BORROW_CF;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidateCollateralFactor(asset, NEW_LIQUIDATE_CF))
          .to.be.revertedWithCustomError(assetList, 'BorrowCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LCF is set below BCF, with BorrowCFTooLarge for asset ${i}`, async () => {
        const BORROW_CF = exp(0.75, 18);
        const NEW_LIQUIDATE_CF = BORROW_CF - 1n;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidateCollateralFactor(asset, NEW_LIQUIDATE_CF))
          .to.be.revertedWithCustomError(assetList, 'BorrowCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LCF is set to zero while BCF is non-zero, with BorrowCFTooLarge for asset ${i}`, async () => {
        const NEW_LIQUIDATE_CF = 0n;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidateCollateralFactor(asset, NEW_LIQUIDATE_CF))
          .to.be.revertedWithCustomError(assetList, 'BorrowCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LCF is set equal to LF, with LiquidateCFTooLarge for asset ${i}`, async () => {
        const LIQUIDATION_FACTOR = exp(0.9, 18);
        const NEW_LIQUIDATE_CF = LIQUIDATION_FACTOR;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidateCollateralFactor(asset, NEW_LIQUIDATE_CF))
          .to.be.revertedWithCustomError(assetList, 'LiquidateCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LCF is set above LF, with LiquidateCFTooLarge for asset ${i}`, async () => {
        const LIQUIDATION_FACTOR = exp(0.9, 18);
        const NEW_LIQUIDATE_CF = LIQUIDATION_FACTOR + 1n;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidateCollateralFactor(asset, NEW_LIQUIDATE_CF))
          .to.be.revertedWithCustomError(assetList, 'LiquidateCFTooLarge');
      });
    }

    it('the caller is not the configurator', async () => {
      const assetInfo = await assetList.getAssetInfo(0);

      await expect(assetList.connect(user).setLiquidateCollateralFactor(assetInfo.asset, assetInfo.liquidateCollateralFactor))
        .to.be.revertedWithCustomError(assetList, 'OnlyConfigurator');
    });

    it('the asset is not in the asset list, with AssetNotFound', async () => {
      await expect(assetList.connect(configurator).setLiquidateCollateralFactor(user.address, exp(0.8, 18)))
        .to.be.revertedWithCustomError(assetList, 'AssetNotFound');
    });
  });

  /*//////////////////////////////////////////////////////////////
                        LIQUIDATION FACTOR
  //////////////////////////////////////////////////////////////*/

  context('LF can be updated', function () {
    const NEW_LIQUIDATION_FACTOR = exp(0.95, 18);

    after(async () => await snapshot.restore());

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`setLiquidationFactor is successful for asset ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidationFactor(asset, NEW_LIQUIDATION_FACTOR)).to.not.be.reverted;
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`asset ${i} has the new liquidation factor`, async () => {
        expect((await assetList.getAssetInfo(i)).liquidationFactor).to.equal(NEW_LIQUIDATION_FACTOR);
      });
    }
  });

  context('LF can be updated to the maximum, 1e18', function () {
    const NEW_LIQUIDATION_FACTOR = factorScale;

    after(async () => await snapshot.restore());

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`setLiquidationFactor is successful for asset ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidationFactor(asset, NEW_LIQUIDATION_FACTOR)).to.not.be.reverted;
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`asset ${i} has the new liquidation factor`, async () => {
        expect((await assetList.getAssetInfo(i)).liquidationFactor).to.equal(NEW_LIQUIDATION_FACTOR);
      });
    }
  });

  context('LF can be updated to zero when BCF and LCF are zero', function () {
    const BORROW_CF = 0n;
    const LIQUIDATE_CF = 0n;
    const NEW_LIQUIDATION_FACTOR = 0n;

    before(async () => {
      for (let i = 0; i < COLLATERALS.length; i++) {
        const { asset } = await assetList.getAssetInfo(i);
        await assetList.connect(configurator).setBorrowCollateralFactor(asset, BORROW_CF);
        await assetList.connect(configurator).setLiquidateCollateralFactor(asset, LIQUIDATE_CF);
      }
    });

    after(async () => await snapshot.restore());

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`setLiquidationFactor is successful for asset ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidationFactor(asset, NEW_LIQUIDATION_FACTOR)).to.not.be.reverted;
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`asset ${i} has the new liquidation factor`, async () => {
        expect((await assetList.getAssetInfo(i)).liquidationFactor).to.equal(NEW_LIQUIDATION_FACTOR);
      });
    }
  });

  context('setLiquidationFactor reverts when', function () {
    const LIQUIDATE_CF = exp(0.8, 18);

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LF is set equal to LCF, with LiquidateCFTooLarge for asset ${i}`, async () => {
        const NEW_LIQUIDATION_FACTOR = LIQUIDATE_CF;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidationFactor(asset, NEW_LIQUIDATION_FACTOR))
          .to.be.revertedWithCustomError(assetList, 'LiquidateCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LF is set below LCF, with LiquidateCFTooLarge for asset ${i}`, async () => {
        const NEW_LIQUIDATION_FACTOR = LIQUIDATE_CF - 1n;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidationFactor(asset, NEW_LIQUIDATION_FACTOR))
          .to.be.revertedWithCustomError(assetList, 'LiquidateCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LF is set to zero while LCF is non-zero, with LiquidateCFTooLarge for asset ${i}`, async () => {
        const NEW_LIQUIDATION_FACTOR = 0n;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidationFactor(asset, NEW_LIQUIDATION_FACTOR))
          .to.be.revertedWithCustomError(assetList, 'LiquidateCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LF is set above the maximum, 1e18, with LiqPenaltyTooHigh for asset ${i}`, async () => {
        const NEW_LIQUIDATION_FACTOR = factorScale + 1n;

        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setLiquidationFactor(asset, NEW_LIQUIDATION_FACTOR))
          .to.be.revertedWithCustomError(assetList, 'LiqPenaltyTooHigh');
      });
    }

    it('the caller is not the configurator', async () => {
      const assetInfo = await assetList.getAssetInfo(0);

      await expect(assetList.connect(user).setLiquidationFactor(assetInfo.asset, assetInfo.liquidationFactor))
        .to.be.revertedWithCustomError(assetList, 'OnlyConfigurator');
    });

    it('the asset is not in the asset list, with AssetNotFound', async () => {
      await expect(assetList.connect(configurator).setLiquidationFactor(user.address, exp(0.9, 18)))
        .to.be.revertedWithCustomError(assetList, 'AssetNotFound');
    });
  });

  /*//////////////////////////////////////////////////////////////
                             SUPPLY CAP
  //////////////////////////////////////////////////////////////*/

  // The collaterals with different decimals come first in the list, so asset i of the list is collateral i of them
  context('supply cap can be updated to 1 wei', function () {
    // Every collateral gets the cap in its own token units
    const NEW_SUPPLY_CAP = 1n;

    after(async () => await snapshot.restore());

    for (let i = 0; i < DIFFERENT_DECIMALS_COLLATERALS_COUNT; i++) {
      it(`setSupplyCap is successful for collateral ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setSupplyCap(asset, NEW_SUPPLY_CAP)).to.not.be.reverted;
      });
    }

    for (let i = 0; i < DIFFERENT_DECIMALS_COLLATERALS_COUNT; i++) {
      it(`collateral ${i} has its new supply cap`, async () => {
        expect((await assetList.getAssetInfo(i)).supplyCap).to.equal(NEW_SUPPLY_CAP);
      });
    }
  });

  context('supply cap can be updated to one wei below a whole token', function () {
    // Every collateral gets the cap in its own token units
    const NEW_SUPPLY_CAPS = DIFFERENT_DECIMALS_COLLATERALS.map(({ decimals }) => 10n ** BigInt(decimals) - 1n);

    after(async () => await snapshot.restore());

    for (let i = 0; i < DIFFERENT_DECIMALS_COLLATERALS_COUNT; i++) {
      it(`setSupplyCap is successful for collateral ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setSupplyCap(asset, NEW_SUPPLY_CAPS[i])).to.not.be.reverted;
      });
    }

    for (let i = 0; i < DIFFERENT_DECIMALS_COLLATERALS_COUNT; i++) {
      it(`collateral ${i} has its new supply cap`, async () => {
        expect((await assetList.getAssetInfo(i)).supplyCap).to.equal(NEW_SUPPLY_CAPS[i]);
      });
    }
  });

  context('supply cap can be updated to 10.5 tokens', function () {
    // Every collateral gets the cap in its own token units
    const NEW_SUPPLY_CAPS = DIFFERENT_DECIMALS_COLLATERALS.map(({ decimals }) => 10n ** BigInt(decimals) * 21n / 2n);

    after(async () => await snapshot.restore());

    for (let i = 0; i < DIFFERENT_DECIMALS_COLLATERALS_COUNT; i++) {
      it(`setSupplyCap is successful for collateral ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setSupplyCap(asset, NEW_SUPPLY_CAPS[i])).to.not.be.reverted;
      });
    }

    for (let i = 0; i < DIFFERENT_DECIMALS_COLLATERALS_COUNT; i++) {
      it(`collateral ${i} has its new supply cap`, async () => {
        expect((await assetList.getAssetInfo(i)).supplyCap).to.equal(NEW_SUPPLY_CAPS[i]);
      });
    }
  });

  context('supply cap can be updated to the max uint128', function () {
    // Every collateral gets the cap in its own token units
    const NEW_SUPPLY_CAP = MAX_UINT128;

    after(async () => await snapshot.restore());

    for (let i = 0; i < DIFFERENT_DECIMALS_COLLATERALS_COUNT; i++) {
      it(`setSupplyCap is successful for collateral ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setSupplyCap(asset, NEW_SUPPLY_CAP)).to.not.be.reverted;
      });
    }

    for (let i = 0; i < DIFFERENT_DECIMALS_COLLATERALS_COUNT; i++) {
      it(`collateral ${i} has its new supply cap`, async () => {
        expect((await assetList.getAssetInfo(i)).supplyCap).to.equal(NEW_SUPPLY_CAP);
      });
    }
  });

  context('supply cap can be updated to zero', function () {
    // Every collateral gets the cap in its own token units
    const NEW_SUPPLY_CAP = 0n;

    after(async () => await snapshot.restore());

    for (let i = 0; i < DIFFERENT_DECIMALS_COLLATERALS_COUNT; i++) {
      it(`setSupplyCap is successful for collateral ${i}`, async () => {
        const { asset } = await assetList.getAssetInfo(i);
        await expect(assetList.connect(configurator).setSupplyCap(asset, NEW_SUPPLY_CAP)).to.not.be.reverted;
      });
    }

    for (let i = 0; i < DIFFERENT_DECIMALS_COLLATERALS_COUNT; i++) {
      it(`collateral ${i} has its new supply cap`, async () => {
        expect((await assetList.getAssetInfo(i)).supplyCap).to.equal(NEW_SUPPLY_CAP);
      });
    }
  });

  context('setSupplyCap reverts when', function () {
    it('the caller is not the configurator', async () => {
      const assetInfo = await assetList.getAssetInfo(0);

      await expect(assetList.connect(user).setSupplyCap(assetInfo.asset, assetInfo.supplyCap))
        .to.be.revertedWithCustomError(assetList, 'OnlyConfigurator');
    });

    it('the asset is not in the asset list, with AssetNotFound', async () => {
      await expect(assetList.connect(configurator).setSupplyCap(user.address, exp(1000, 18)))
        .to.be.revertedWithCustomError(assetList, 'AssetNotFound');
    });
  });

  /*//////////////////////////////////////////////////////////////
                          SET ASSET CONFIGS
  //////////////////////////////////////////////////////////////*/

  context('set asset configs can be set by the proxy admin', function () {
    const NEW_STORAGE_CONFIG: StorageAssetConfigStruct = {
      borrowCollateralFactor: exp(0.7, 18),
      liquidateCollateralFactor: exp(0.85, 18),
      liquidationFactor: exp(0.95, 18),
      supplyCap: exp(100, 18),
    };

    let newStorageConfigs: StorageAssetConfigStruct[];

    before(async () => {
      newStorageConfigs = COLLATERALS.map(() => NEW_STORAGE_CONFIG);
    });

    after(async () => await snapshot.restore());

    it('setAssetConfigs is successful with new configs for every asset', async () => {
      await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
        implementation,
        assetList.interface.encodeFunctionData('setAssetConfigs', [newStorageConfigs])
      )).to.not.be.reverted;
    });

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`asset ${i} has the new borrow collateral factor`, async () => {
        expect((await assetList.getAssetInfo(i)).borrowCollateralFactor).to.equal(NEW_STORAGE_CONFIG.borrowCollateralFactor);
      });

      it(`asset ${i} has the new liquidate collateral factor`, async () => {
        expect((await assetList.getAssetInfo(i)).liquidateCollateralFactor).to.equal(NEW_STORAGE_CONFIG.liquidateCollateralFactor);
      });

      it(`asset ${i} has the new liquidation factor`, async () => {
        expect((await assetList.getAssetInfo(i)).liquidationFactor).to.equal(NEW_STORAGE_CONFIG.liquidationFactor);
      });

      it(`asset ${i} has the new supply cap`, async () => {
        expect((await assetList.getAssetInfo(i)).supplyCap).to.equal(NEW_STORAGE_CONFIG.supplyCap);
      });
    }
  });

  context('set asset configs revert when', function () {
    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`BCF is set equal to LCF, with BorrowCFTooLarge for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], borrowCollateralFactor: storageConfigs[i].liquidateCollateralFactor };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'BorrowCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`BCF is set above LCF, with BorrowCFTooLarge for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], borrowCollateralFactor: ethers.BigNumber.from(storageConfigs[i].liquidateCollateralFactor).add(1) };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'BorrowCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LCF is set equal to BCF, with BorrowCFTooLarge for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], liquidateCollateralFactor: storageConfigs[i].borrowCollateralFactor };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'BorrowCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LCF is set below BCF, with BorrowCFTooLarge for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], liquidateCollateralFactor: ethers.BigNumber.from(storageConfigs[i].borrowCollateralFactor).sub(1) };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'BorrowCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LCF is set to zero while BCF is non-zero, with BorrowCFTooLarge for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], liquidateCollateralFactor: 0n };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'BorrowCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LCF is set equal to LF, with LiquidateCFTooLarge for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], liquidateCollateralFactor: storageConfigs[i].liquidationFactor };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'LiquidateCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LCF is set above LF, with LiquidateCFTooLarge for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], liquidateCollateralFactor: ethers.BigNumber.from(storageConfigs[i].liquidationFactor).add(1) };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'LiquidateCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LF is set equal to LCF, with LiquidateCFTooLarge for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], liquidationFactor: storageConfigs[i].liquidateCollateralFactor };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'LiquidateCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LF is set below LCF, with LiquidateCFTooLarge for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], liquidationFactor: ethers.BigNumber.from(storageConfigs[i].liquidateCollateralFactor).sub(1) };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'LiquidateCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LF is set to zero while LCF is non-zero, with LiquidateCFTooLarge for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], liquidationFactor: 0n };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'LiquidateCFTooLarge');
      });
    }

    for (let i = 0; i < COLLATERALS.length; i++) {
      it(`LF is set above the maximum, 1e18, with LiqPenaltyTooHigh for asset ${i}`, async () => {
        const invalidStorageConfigs = [...storageConfigs];
        invalidStorageConfigs[i] = { ...storageConfigs[i], liquidationFactor: factorScale + 1n };

        await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
          implementation,
          assetList.interface.encodeFunctionData('setAssetConfigs', [invalidStorageConfigs])
        )).to.be.revertedWithCustomError(assetList, 'LiqPenaltyTooHigh');
      });
    }

    it('the asset list is upgraded to an implementation that swaps two registered assets, with AssetIndexMismatch at index 0', async () => {
      const AssetListContractFactory = (await ethers.getContractFactory('AssetList')) as AssetList__factory;
      const swappedImplementation = await AssetListContractFactory.deploy(
        [immutableConfigs[1], immutableConfigs[0], ...immutableConfigs.slice(2)],
        configurator.address
      );

      await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
        swappedImplementation.address,
        assetList.interface.encodeFunctionData('setAssetConfigs', [[storageConfigs[1], storageConfigs[0], ...storageConfigs.slice(2)]])
      )).to.be.revertedWithCustomError(assetList, 'AssetIndexMismatch').withArgs(0);
    });

    it('there are fewer storage configs than assets, with StorageConfigsLengthMismatch', async () => {
      await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
        implementation,
        assetList.interface.encodeFunctionData('setAssetConfigs', [storageConfigs.slice(0, -1)])
      )).to.be.revertedWithCustomError(assetList, 'StorageConfigsLengthMismatch');
    });

    it('there are more storage configs than assets, with StorageConfigsLengthMismatch', async () => {
      await expect(assetListProxy.connect(proxyAdmin).upgradeToAndCall(
        implementation,
        assetList.interface.encodeFunctionData('setAssetConfigs', [[...storageConfigs, storageConfigs[0]]])
      )).to.be.revertedWithCustomError(assetList, 'StorageConfigsLengthMismatch');
    });

    it('the caller is the user, not the proxy admin, with OnlyProxyAdmin', async () => {
      await expect(assetList.connect(user).setAssetConfigs(storageConfigs))
        .to.be.revertedWithCustomError(assetList, 'OnlyProxyAdmin');
    });

    it('the caller is the configurator, not the proxy admin, with OnlyProxyAdmin', async () => {
      await expect(assetList.connect(configurator).setAssetConfigs(storageConfigs))
        .to.be.revertedWithCustomError(assetList, 'OnlyProxyAdmin');
    });
  });
});
