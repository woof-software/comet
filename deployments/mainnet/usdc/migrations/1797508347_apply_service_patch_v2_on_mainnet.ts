import { expect } from 'chai';
import { DeploymentManager } from '../../../../plugins/deployment_manager/DeploymentManager';
import { migration } from '../../../../plugins/deployment_manager/Migration';
import { proposal, ProposalAction } from '../../../../src/deploy';
import { BigNumber, constants, Contract, utils } from 'ethers';

// EIP-1967 admin slot
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
// EIP-1967 implementation slot
const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca82e3d76c22fc4de0f6eef8c4c1d5e5';

// V1 has no max supported utilization, so it would read as 0 and block every borrow.
// 200% keeps the limit the service patch Comets have as a constant
const MAX_SUPPORTED_UTILIZATION = utils.parseUnits('2', 18);

// Deployed on Mainnet ahead of the proposal
const CONFIGURATOR_INTERMEDIATE = '0x6fb4D4872aF841eE9e220cB616E4e59951546C49';
const CONFIGURATOR_IMPLEMENTATION = '0x342C72E043aFB92E2425b6FDdB847eC1F4087097';
const ASSET_LIST_FACTORY = '0x854155AdF086D49Bc3ED5cdd3845E08BC48d3ebd';
const COMET_FACTORY = '0x53f65B6F9c02beE75d674A007ED51Ea6230a59E1';
const COMET_PROXY_ADMIN = '0x6eAB7C2e26333037754C5EB53230CC15F2Fa6ff0';

const USDC_COMET = '0xc3d688B66703497DAA19211EEdff47f25384cdc3';
const USDS_COMET = '0x5D409e56D886231aDAf00c8775665AD0f9897b56';
const USDT_COMET = '0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840';
const WBTC_COMET = '0xe85Dc543813B8c2CFEaAc371517b925a166a9293';
const WETH_COMET = '0xA17581A9E3356d9A858b789D68B4d866e593aE94';
const WSTETH_COMET = '0x3D0bb1ccaB520A66e607822fC55BC921738fAFE3';

// The USDC market lives in this deployment, so it keeps the default aliases
const MARKETS = [
  {
    comet: USDC_COMET,
    assetList: '0xB30Fe8b38ffF9576Bd4a2d6dc790F71158f598C7',
    cometExt: '0x7B70C0E9d2A06Df7fa79B4FF6650349b8add6013',
    name: 'Compound USDC',
    symbol: 'cUSDCv3',
    assetListAlias: 'assetList',
    cometExtAlias: 'comet:implementation:implementation',
  },
  {
    comet: USDS_COMET,
    assetList: '0xF6Be9b283aa5fc00dbC6beF56842C7e7AE0C761d',
    cometExt: '0x218C02cDBcb1F5dcF3945D58Ffc4565190fa5274',
    name: 'Compound USDS',
    symbol: 'cUSDSv3',
    assetListAlias: 'usdsAssetList',
    cometExtAlias: 'usdsCometExt',
  },
  {
    comet: USDT_COMET,
    assetList: '0xE2A14EDdeA86A3763a8B6e503C511f521A82a5Db',
    cometExt: '0x45d297b74B78d5Ea4951824F3C536256A827D3CD',
    name: 'Compound USDT',
    symbol: 'cUSDTv3',
    assetListAlias: 'usdtAssetList',
    cometExtAlias: 'usdtCometExt',
  },
  {
    comet: WBTC_COMET,
    assetList: '0xD1BAb300A0ee5Df7f3eDd274955fCC461Cb0d8A3',
    cometExt: '0x7903344fB8fe6dAdeE36bdb8d3A2bBa6cfb342f6',
    name: 'Compound WBTC',
    symbol: 'cWBTCv3',
    assetListAlias: 'wbtcAssetList',
    cometExtAlias: 'wbtcCometExt',
  },
  {
    comet: WETH_COMET,
    assetList: '0x07C1810921cB823aB4bd2835E7Ab98eeef64adc6',
    cometExt: '0xD2dF6CeC6E010ADA7a3CAd88aeb70627A092be9c',
    name: 'Compound WETH',
    symbol: 'cWETHv3',
    assetListAlias: 'wethAssetList',
    cometExtAlias: 'wethCometExt',
  },
  {
    comet: WSTETH_COMET,
    assetList: '0xeDf40d91fEDF221bCC812E520c2695bc0764569b',
    cometExt: '0x594e15283111708bC367778e14831b7Ae42B9911',
    name: 'Compound wstETH',
    symbol: 'cWstETHv3',
    assetListAlias: 'wstethAssetList',
    cometExtAlias: 'wstethCometExt',
  },
];

export default migration('1797508347_apply_service_patch_v2_on_mainnet', {
  async prepare() {
    return {};
  },

  async enact(deploymentManager: DeploymentManager) {
    const trace = deploymentManager.tracer();
    const ethers = deploymentManager.hre.ethers;
    const { governor, configurator } = await deploymentManager.getContracts();

    // Contracts are already deployed, so they are only registered under their aliases for verify and scenarios
    const register = async (alias: string, artifact: string, address: string) => {
      await deploymentManager.putAlias(alias, await ethers.getContractAt(artifact, address));
    };
    await register('configuratorIntermediate', 'ConfiguratorIntermediate', CONFIGURATOR_INTERMEDIATE);
    await register('configurator:implementation', 'Configurator', CONFIGURATOR_IMPLEMENTATION);
    await register('assetListFactory', 'AssetListFactory', ASSET_LIST_FACTORY);
    await register('cometFactory', 'CometFactoryWithExtendedAssetList', COMET_FACTORY);
    await register('cometAdmin', 'CometProxyAdmin', COMET_PROXY_ADMIN);
    for (const market of MARKETS) {
      await register(market.assetListAlias, 'AssetList', market.assetList);
      await register(market.cometExtAlias, 'CometExt', market.cometExt);
    }
    // The new Configurator ABI
    await register('configurator', 'Configurator', configurator.address);

    // The cometAdmin alias already points to the new admin, so the current one is read from the proxy
    const oldCometAdmin = await ethers.getContractAt(
      'CometProxyAdmin',
      utils.getAddress(utils.hexDataSlice(await ethers.provider.getStorageAt(configurator.address, ADMIN_SLOT), 12))
    );
    const newCometAdmin = await ethers.getContractAt('CometProxyAdmin', COMET_PROXY_ADMIN);
    const configuratorIntermediate = await ethers.getContractAt('ConfiguratorIntermediate', configurator.address);
    const newConfigurator = await ethers.getContractAt('Configurator', configurator.address);
    const oldConfigurator = await ethers.getContractAt('ConfiguratorV1', configurator.address);

    // The V2 Configuration is the V1 one without the asset configs, with the new extension delegate and asset list.
    // setConfiguration is the only way to set the first asset list, so it is built from the current V1 values
    const configurationFields = newConfigurator.interface.getFunction('setConfiguration').inputs[1].components
      .map(({ name }) => name);
    const configurations: Record<string, Record<string, unknown>> = {};
    for (const { comet, assetList, cometExt } of MARKETS) {
      const configurationV1 = await oldConfigurator.getConfiguration(comet);
      configurations[comet] = {
        ...Object.fromEntries(configurationFields.map((field) => [field, configurationV1[field]])),
        extensionDelegate: cometExt,
        maxSupportedUtilization: MAX_SUPPORTED_UTILIZATION,
        assetList,
      };
    }

    const mainnetActions: ProposalAction[] = [
      // 1. Upgrade the Configurator to the intermediate implementation
      {
        contract: oldCometAdmin,
        signature: 'upgrade(address,address)',
        args: [configurator.address, CONFIGURATOR_INTERMEDIATE],
      },
      // 2. Move the asset configs of every Comet on this Configurator to the new storage
      {
        contract: configuratorIntermediate,
        signature: 'migrateAssetConfig(address[])',
        args: [MARKETS.map(({ comet }) => comet)],
      },
      // 3. Upgrade the Configurator to the new implementation
      {
        contract: oldCometAdmin,
        signature: 'upgrade(address,address)',
        args: [configurator.address, CONFIGURATOR_IMPLEMENTATION],
      },
      // 4. Move the Configurator to the new CometProxyAdmin
      {
        contract: oldCometAdmin,
        signature: 'changeProxyAdmin(address,address)',
        args: [configurator.address, COMET_PROXY_ADMIN],
      },
      // 5-10. Move every Comet to the new CometProxyAdmin
      ...MARKETS.map(({ comet }) => ({
        contract: oldCometAdmin,
        signature: 'changeProxyAdmin(address,address)',
        args: [comet, COMET_PROXY_ADMIN],
      })),
      // 11-16. Set the asset list factory of every Comet
      ...MARKETS.map(({ comet }) => ({
        contract: newConfigurator,
        signature: 'setAssetListFactory(address,address)',
        args: [comet, ASSET_LIST_FACTORY],
      })),
      // 17-22. Set the configuration of every Comet with its new asset list and CometExt
      ...MARKETS.map(({ comet }) => ({
        contract: newConfigurator,
        signature: 'setConfiguration(address,(address,address,address,address,address,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint104,uint104,uint104,uint64,address))',
        args: [comet, configurations[comet]],
      })),
      // 23-28. Set the Comet factory of every Comet
      ...MARKETS.map(({ comet }) => ({
        contract: newConfigurator,
        signature: 'setFactory(address,address)',
        args: [comet, COMET_FACTORY],
      })),
      // 29. Deploy and upgrade cUSDCv3 to a new version of Comet
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, USDC_COMET],
      },
      // 30. Deploy and upgrade cUSDTv3 to a new version of Comet
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, USDT_COMET],
      },
      // 31. Deploy and upgrade cUSDSv3 to a new version of Comet
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, USDS_COMET],
      },
      // 32. Deploy and upgrade cWBTCv3 to a new version of Comet
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, WBTC_COMET],
      },
      // 33. Deploy and upgrade cWETHv3 to a new version of Comet
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, WETH_COMET],
      },
      // 34. Deploy and upgrade cWstETHv3 to a new version of Comet
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, WSTETH_COMET],
      },
    ];

    const description = `# Apply the Service Patch V2 to Mainnet Comets

## Proposal summary

WOOF! proposes applying the service patch V2 to all Mainnet Compound III markets (cUSDCv3, cUSDSv3, cUSDTv3, cWBTCv3, cWETHv3 and cWstETHv3), which moves them to a new, upgradeable asset list, together with the Mainnet Configurator they share.

The new Configurator keeps the asset configs of each market apart from the rest of its configuration. With the upgradeable asset list:

- Collateral factors and supply caps are changed on the asset list directly, without deploying a new asset list and Comet.
- The asset list code can be upgraded on its own, without upgrading Comet.
- Collateral factors and supply caps are kept with their exact values. The old asset list kept collateral factors with 4 decimals and supply caps in whole tokens.

The asset configs of every market are copied as they are. This proposal upgrades the Configurator, moves the Configurator and all Comets to a new CometProxyAdmin, sets the new asset list, factories and extension delegate for each market, then deploys the new Comet implementation for each market and upgrades it.

The configuration of every market also gets a max supported utilization of 200%. It caps how far borrows can grow over supplies: a withdrawal or transfer that would take utilization above it reverts. The current Comets have the same 200% limit as a constant, so markets behave as they do today; the new field only makes the limit adjustable per market.

This proposal takes the governance steps recommended and necessary to update Compound III markets. Simulations have confirmed the market's readiness, as much as possible, using the [Comet scenario suite](https://github.com/compound-finance/comet/tree/main/scenario).

Further detailed information can be found on the corresponding proposal pull requests ([Configurator](https://github.com/Compound-Foundation/comet/pull/37), [cUSDCv3 and cUSDTv3](https://github.com/Compound-Foundation/comet/pull/35), [cUSDSv3 and cWBTCv3](https://github.com/Compound-Foundation/comet/pull/42), [cWETHv3 and cWstETHv3](https://github.com/Compound-Foundation/comet/pull/43)) and [forum discussion](https://www.comp.xyz/t/comet-v3-service-patch-2-v1-2-2/8326).

### Audit

The Service Patch V2 update and the Bytecode Repository Update have been audited by Certora and full reports can be found here:

- [Certora Comet Service Patch V2 Audit](https://certora.cdn.prismic.io/certora/tdgONoeH6hjany_f_Certora-CompoundSP2Updates-FinalReport.pdf)
- [Certora Bytecode Repository Update Audit](https://certora.cdn.prismic.io/certora/UmlJY_o6uqaFL_KM_Certora-CompoundBytecodeRepo-PR%2312-FinalReport.pdf)


## Proposal Actions

The first action upgrades the Configurator to an intermediate implementation.

The second action moves the asset configs of cUSDCv3, cUSDSv3, cUSDTv3, cWBTCv3, cWETHv3 and cWstETHv3 to the new storage of the Configurator.

The third action upgrades the Configurator to the new implementation.

The fourth action moves the Configurator to a new CometProxyAdmin, owned by the Timelock.

The 5th - 10th actions move cUSDCv3, cUSDSv3, cUSDTv3, cWBTCv3, cWETHv3 and cWstETHv3 to the new CometProxyAdmin.

The 11th - 16th actions set the asset list factory for cUSDCv3, cUSDSv3, cUSDTv3, cWBTCv3, cWETHv3 and cWstETHv3 to the AssetListFactoryV2.

The 17th - 22nd actions set the configurations of cUSDCv3, cUSDSv3, cUSDTv3, cWBTCv3, cWETHv3 and cWstETHv3 with the newly deployed asset lists and extension delegates, and a max supported utilization of 200%. The other configuration values are kept as they are.

The 23rd - 28th actions set the factory for cUSDCv3, cUSDSv3, cUSDTv3, cWBTCv3, cWETHv3 and cWstETHv3 to the CometFactoryV2.

The 29th - 34th actions deploy the new Comet implementation for cUSDCv3, cUSDTv3, cUSDSv3, cWBTCv3, cWETHv3 and cWstETHv3 and upgrade each market to it.
`;
    const txn = await deploymentManager.retry(async () =>
      trace(
        await governor.propose(...(await proposal(mainnetActions, description)))
      ), 0, 600_000
    );

    const event = txn.events.find(
      (event: { event: string }) => event.event === 'ProposalCreated'
    );
    const [proposalId] = event.args;
    trace(`Created proposal ${proposalId}.`);
  },

  async enacted(): Promise<boolean> {
    return false;
  },

  async verify(deploymentManager: DeploymentManager, _, preMigrationBlockNumber: number): Promise<void> {
    const ethers = deploymentManager.hre.ethers;
    const contracts = await deploymentManager.getContracts();
    const {
      configurator,
      timelock,
      cometAdmin,
      'configurator:implementation': configuratorImplementation,
      assetListFactory,
      cometFactory,
    } = contracts;
    const signer = await deploymentManager.getSigner();
    const preMigrationBlockTag = { blockTag: preMigrationBlockNumber };

    // Sanity check
    expect(assetListFactory.address).to.equal(ASSET_LIST_FACTORY);
    expect(cometFactory.address).to.equal(COMET_FACTORY);

    const cometExtAbi = [
      'function name() external view returns (string)',
      'function symbol() external view returns (string)',
    ];

    async function getImplementation(proxy: string, blockNumber: number): Promise<string> {
      const implementation = await ethers.provider.getStorageAt(proxy, IMPLEMENTATION_SLOT, blockNumber);
      return utils.getAddress(utils.hexDataSlice(implementation, 12));
    }

    async function getProxyAdmin(proxy: string, blockNumber?: number): Promise<string> {
      const admin = await ethers.provider.getStorageAt(proxy, ADMIN_SLOT, blockNumber);
      return utils.getAddress(utils.hexDataSlice(admin, 12));
    }

    // Pre-migration state is read with the V1 ABI
    const oldConfigurator = await ethers.getContractAt('ConfiguratorV1', configurator.address);
    const newConfigurator = await ethers.getContractAt('Configurator', configurator.address);

    // Configurator
    expect(await cometAdmin.owner()).to.equal(timelock.address);
    expect(await getProxyAdmin(configurator.address)).to.equal(cometAdmin.address);
    expect(await cometAdmin.getProxyImplementation(configurator.address)).to.equal(configuratorImplementation.address);
    expect(await newConfigurator.governor()).to.equal(await oldConfigurator.governor(preMigrationBlockTag));
    expect(await assetListFactory.configurator()).to.equal(configurator.address);

    for (const market of MARKETS) {
      const assetList = await ethers.getContractAt('AssetList', contracts[market.assetListAlias].address);
      const cometExt = new Contract(contracts[market.cometExtAlias].address, cometExtAbi, signer);
      const comet = await ethers.getContractAt('CometInterface', market.comet);
      const cometWithAssetList = new Contract(market.comet, [
        'function assetList() external view returns (address)',
        'function extensionDelegate() external view returns (address)',
      ], signer);

      // Proxy admins and the upgrade
      expect(await getProxyAdmin(market.comet)).to.equal(cometAdmin.address);
      expect(await cometAdmin.getProxyImplementation(market.comet))
        .to.not.equal(await getImplementation(market.comet, preMigrationBlockNumber));
      expect(await cometWithAssetList.assetList()).to.equal(assetList.address);
      expect(await cometWithAssetList.extensionDelegate()).to.equal(cometExt.address);
      expect(await getProxyAdmin(assetList.address)).to.equal(cometAdmin.address);

      // Configurator state
      const configurationBefore = await oldConfigurator.getConfiguration(market.comet, preMigrationBlockTag);
      const configuration = await newConfigurator.getConfiguration(market.comet);

      expect(await newConfigurator.factory(market.comet)).to.equal(cometFactory.address);
      expect(await newConfigurator.cometAssetListFactories(market.comet)).to.equal(assetListFactory.address);
      expect(configuration.assetList).to.equal(assetList.address);
      expect(configuration.extensionDelegate).to.equal(cometExt.address);
      expect(configuration.maxSupportedUtilization).to.equal(MAX_SUPPORTED_UTILIZATION);

      // The first 20 fields match between V1 and V2; only the extension delegate (field 4) changes
      expect(configuration.slice(0, 4)).to.deep.equal(configurationBefore.slice(0, 4));
      expect(configuration.slice(5, 20)).to.deep.equal(configurationBefore.slice(5, 20));

      // No asset list redeploy needed
      expect((await newConfigurator.callStatic.deployAssetList(market.comet)).newAssetListImpl).to.equal(constants.AddressZero);

      // CometExt
      expect(await cometExt.name()).to.equal(market.name);
      expect(await cometExt.symbol()).to.equal(market.symbol);
      expect(await cometExt.name()).to.equal(await comet.name());
      expect(await cometExt.symbol()).to.equal(await comet.symbol());

      // Asset list matches the Comet before the upgrade and the Configurator. The old list rounded supply caps to whole tokens
      expect(await assetList.configurator()).to.equal(configurator.address);
      const assetConfigs = await newConfigurator.getAssetConfigs(market.comet);
      const numAssets = await assetList.numAssets();
      expect(numAssets).to.equal(assetConfigs.length);
      expect(numAssets).to.equal(configurationBefore.assetConfigs.length);
      expect(numAssets).to.equal(await comet.numAssets(preMigrationBlockTag));
      expect(numAssets).to.equal(await comet.numAssets());
      for (let i = 0; i < numAssets; i++) {
        const cometAssetInfo = await comet.getAssetInfo(i, preMigrationBlockTag);
        const assetListInfo = await assetList.getAssetInfo(i);

        // The upgraded Comet reads its assets from the asset list
        expect(await comet.getAssetInfo(i)).to.deep.equal(assetListInfo);

        // Migrated asset configs match the V1 ones; V2 has no decimals, the scale comes from the token
        expect(assetConfigs[i].asset).to.equal(configurationBefore.assetConfigs[i].asset);
        expect(assetConfigs[i].priceFeed).to.equal(configurationBefore.assetConfigs[i].priceFeed);
        expect(assetConfigs[i].borrowCollateralFactor).to.equal(configurationBefore.assetConfigs[i].borrowCollateralFactor);
        expect(assetConfigs[i].liquidateCollateralFactor).to.equal(configurationBefore.assetConfigs[i].liquidateCollateralFactor);
        expect(assetConfigs[i].liquidationFactor).to.equal(configurationBefore.assetConfigs[i].liquidationFactor);
        expect(assetConfigs[i].supplyCap).to.equal(configurationBefore.assetConfigs[i].supplyCap);

        expect(assetListInfo.offset).to.equal(cometAssetInfo.offset);
        expect(assetListInfo.asset).to.equal(cometAssetInfo.asset);
        expect(assetListInfo.priceFeed).to.equal(cometAssetInfo.priceFeed);
        expect(assetListInfo.scale).to.equal(cometAssetInfo.scale);
        expect(assetListInfo.borrowCollateralFactor).to.equal(cometAssetInfo.borrowCollateralFactor);
        expect(assetListInfo.liquidateCollateralFactor).to.equal(cometAssetInfo.liquidateCollateralFactor);
        expect(assetListInfo.liquidationFactor).to.equal(cometAssetInfo.liquidationFactor);
        expect(assetListInfo.supplyCap.div(assetListInfo.scale).mul(assetListInfo.scale)).to.equal(cometAssetInfo.supplyCap);

        expect(assetListInfo.asset).to.equal(assetConfigs[i].asset);
        expect(assetListInfo.priceFeed).to.equal(assetConfigs[i].priceFeed);
        expect(assetListInfo.scale).to.equal(BigNumber.from(10).pow(configurationBefore.assetConfigs[i].decimals));
        expect(assetListInfo.borrowCollateralFactor).to.equal(assetConfigs[i].borrowCollateralFactor);
        expect(assetListInfo.liquidateCollateralFactor).to.equal(assetConfigs[i].liquidateCollateralFactor);
        expect(assetListInfo.liquidationFactor).to.equal(assetConfigs[i].liquidationFactor);
        expect(assetListInfo.supplyCap).to.equal(assetConfigs[i].supplyCap);
      }
    }
  },
});
