import { expect } from 'chai';
import { DeploymentManager } from '../../../../plugins/deployment_manager/DeploymentManager';
import { migration } from '../../../../plugins/deployment_manager/Migration';
import { proposal, ProposalAction } from '../../../../src/deploy';
import { ConfiguratorV1 } from '../../../../build/types';
import { BigNumber, constants, Contract, utils } from 'ethers';

// EIP-1967 admin and implementation slots
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

// V1 has no max supported utilization, so it would read as 0 and block every borrow.
// 200% keeps the limit the service patch Comets have as a constant
const MAX_SUPPORTED_UTILIZATION = utils.parseUnits('2', 18);

// L2 gas limit of each message; they only queue the actions on the BridgeReceiver.
// The first one stores the calldata of every Configurator action, about 7.5M gas
const CONFIGURATOR_MESSAGE_GAS_LIMIT = 8_000_000;
const UPGRADE_MESSAGE_GAS_LIMIT = 1_000_000;

const USDC_COMET = '0xb125E6687d4313864e53df431d5425969c15Eb2F';
const WETH_COMET = '0x46e6b214b524310239732D51387075E0e70970bf';
const AERO_COMET = '0x784efeB622244d2348d4F2522f8860B96fbEcE89';
const USDBC_COMET = '0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf';
const USDS_COMET = '0x2c776041CCFe903071AF44aa147368a9c8EEA518';

// Deployed on Base ahead of the proposal, from the Bytecode Repository where available
const CONFIGURATOR_INTERMEDIATE = '0x0Af91E13383FD771f21B40b79421B2d59E8214C2';
const CONFIGURATOR_IMPLEMENTATION = '0x2529f183b387A8D127961f9e48d2D6336Eb1C043';
const ASSET_LIST_FACTORY = '0x1D073c96b43fa429f9CA37996A04F4a46b23526b';
const COMET_FACTORY = '0xB534bd08A60173F7783037ed79bEA90121197128';
const COMET_PROXY_ADMIN = '0x261841f4Be6066a7F824feEF98798dfdB52F056F';

// The USDC market lives in this deployment, so it keeps the default aliases
const MARKETS = [
  {
    comet: USDC_COMET,
    assetList: '0xA6E2174FBa4A13eeFb0006D6A7c4f338B4F1DaC2',
    cometExt: '0x1e64ECB8CBF3Fc642aE76ca1D5c5F6Ddd6eF9497',
    assetListAlias: 'assetList',
    cometExtAlias: 'comet:implementation:implementation',
  },
  {
    comet: WETH_COMET,
    assetList: '0x943c2789960141Fe8F27f50E1Ceb9Fd8AC63FC4a',
    cometExt: '0x3eB48218bD3C0b6C89592d79f6F63dD243D4ca9B',
    assetListAlias: 'wethAssetList',
    cometExtAlias: 'wethCometExt',
  },
  {
    comet: AERO_COMET,
    assetList: '0x79553746Db89fd07C3FCBB7eC8ce6C91Ea5ED498',
    cometExt: '0xfb029169615cb6F98165aF6b3bFFbdD3B6bfB2F4',
    assetListAlias: 'aeroAssetList',
    cometExtAlias: 'aeroCometExt',
  },
  {
    comet: USDBC_COMET,
    assetList: '0x04eAB657b065238aA67C3879f4d71BfdD09C2796',
    cometExt: '0xC93E5A2f50dFDC1c54Aa343273469c23E8E89dCC',
    assetListAlias: 'usdbcAssetList',
    cometExtAlias: 'usdbcCometExt',
  },
  {
    comet: USDS_COMET,
    assetList: '0xe51a17c21B4CD878CdAE305df9baCC3477425282',
    cometExt: '0x608Ea8aAfBC19D8B8683fa856Ee21E4161e4E2B4',
    assetListAlias: 'usdsAssetList',
    cometExtAlias: 'usdsCometExt',
  },
];

// The factories deploy from the Base L2DeployManager of the Bytecode Repository
const L2_DEPLOY_MANAGER = '0x373D6c8b977DFD1346b7e30C4A727F3B65a35bAE';
const ASSET_LIST_VERSION = { version: { major: 2, minor: 0, patch: 0 }, alternative: '' };
const COMET_VERSION = { version: { major: 1, minor: 2, patch: 2 }, alternative: '' };

// The factories come from the Bytecode Repository, so they have no artifact here
const REPOSITORY_FACTORY_ABI = [
  'function version() view returns (tuple(uint64 major, uint64 minor, uint64 patch) version, string alternative)',
  'function bytecodeProvider() view returns (address)',
  'function timelock() view returns (address)',
];

const SET_CONFIGURATION_SIGNATURE = 'setConfiguration(address,(address,address,address,address,address,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint64,uint104,uint104,uint104,uint64,address))';

type L2Action = { contract: Contract, signature: string, args: unknown[] };

// BridgeReceiver takes the calldata without the function selector
function encodeL2Proposal(actions: L2Action[]): string {
  return utils.defaultAbiCoder.encode(
    ['address[]', 'uint256[]', 'string[]', 'bytes[]'],
    [
      actions.map(({ contract }) => contract.address),
      actions.map(() => 0),
      actions.map(({ signature }) => signature),
      actions.map(({ contract, signature, args }) => utils.hexDataSlice(contract.interface.encodeFunctionData(signature, args), 4)),
    ]
  );
}

export default migration('1796151064_apply_service_patch_v2_on_base', {
  async prepare() {
    return {};
  },

  async enact(deploymentManager: DeploymentManager, govDeploymentManager: DeploymentManager) {
    const trace = deploymentManager.tracer();
    const ethers = deploymentManager.hre.ethers;
    const { bridgeReceiver, configurator } = await deploymentManager.getContracts();
    const { governor, baseL1CrossDomainMessenger } = await govDeploymentManager.getContracts();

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
    const oldConfigurator = (await ethers.getContractAt('ConfiguratorV1', configurator.address)) as ConfiguratorV1;

    // The V2 Configuration is the V1 one without the asset configs, with the new extension delegate and asset list.
    // setConfiguration is the only way to set the first asset list, so it is built from the current V1 values
    const configurationFields = newConfigurator.interface.getFunction('setConfiguration').inputs[1].components
      .map(({ name }) => name);
    const configurations: Record<string, Record<string, unknown>> = {};
    for (const { comet, assetList, cometExt } of MARKETS) {
      const configurationV1 = await oldConfigurator.getConfiguration(comet);
      configurations[comet] = {
        ...Object.fromEntries(configurationFields.map((field) => [field, configurationV1[field as keyof typeof configurationV1]])),
        extensionDelegate: cometExt,
        maxSupportedUtilization: MAX_SUPPORTED_UTILIZATION,
        assetList,
      };
    }

    // Message 1: move the Configurator and every Comet to the new storage, admin, asset list and factories
    const configuratorActions: L2Action[] = [
      {
        contract: oldCometAdmin,
        signature: 'upgrade(address,address)',
        args: [configurator.address, CONFIGURATOR_INTERMEDIATE],
      },
      {
        contract: configuratorIntermediate,
        signature: 'migrateAssetConfig(address[])',
        args: [MARKETS.map(({ comet }) => comet)],
      },
      {
        contract: oldCometAdmin,
        signature: 'upgrade(address,address)',
        args: [configurator.address, CONFIGURATOR_IMPLEMENTATION],
      },
      {
        contract: oldCometAdmin,
        signature: 'changeProxyAdmin(address,address)',
        args: [configurator.address, COMET_PROXY_ADMIN],
      },
      ...MARKETS.map(({ comet }) => ({
        contract: oldCometAdmin,
        signature: 'changeProxyAdmin(address,address)',
        args: [comet, COMET_PROXY_ADMIN],
      })),
      ...MARKETS.map(({ comet }) => ({
        contract: newConfigurator,
        signature: 'setAssetListFactory(address,address)',
        args: [comet, ASSET_LIST_FACTORY],
      })),
      ...MARKETS.map(({ comet }) => ({
        contract: newConfigurator,
        signature: SET_CONFIGURATION_SIGNATURE,
        args: [comet, configurations[comet]],
      })),
      ...MARKETS.map(({ comet }) => ({
        contract: newConfigurator,
        signature: 'setFactory(address,address)',
        args: [comet, COMET_FACTORY],
      })),
    ];

    // Messages 2 and 3: deploy and upgrade the Comets to the new implementation.
    // The upgrades are split over two messages, so that each L2 execution stays under the transaction gas limit
    const firstUpgradeActions: L2Action[] = [
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, USDC_COMET],
      },
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, WETH_COMET],
      },
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, AERO_COMET],
      },
    ];
    const secondUpgradeActions: L2Action[] = [
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, USDBC_COMET],
      },
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, USDS_COMET],
      },
    ];

    const mainnetActions: ProposalAction[] = [
      // 1. Prepare the Base Configurator and Comets
      {
        contract: baseL1CrossDomainMessenger,
        signature: 'sendMessage(address,bytes,uint32)',
        args: [bridgeReceiver.address, encodeL2Proposal(configuratorActions), CONFIGURATOR_MESSAGE_GAS_LIMIT],
      },
      // 2. Upgrade cUSDCv3, cWETHv3 and cAEROv3
      {
        contract: baseL1CrossDomainMessenger,
        signature: 'sendMessage(address,bytes,uint32)',
        args: [bridgeReceiver.address, encodeL2Proposal(firstUpgradeActions), UPGRADE_MESSAGE_GAS_LIMIT],
      },
      // 3. Upgrade cUSDbCv3 and cUSDSv3
      {
        contract: baseL1CrossDomainMessenger,
        signature: 'sendMessage(address,bytes,uint32)',
        args: [bridgeReceiver.address, encodeL2Proposal(secondUpgradeActions), UPGRADE_MESSAGE_GAS_LIMIT],
      },
    ];

    const description = `# Apply the Service Patch V2 to Base Comets

## Proposal summary

WOOF! proposes applying the service patch V2 to all Base Compound III markets (cUSDCv3, cWETHv3, cAEROv3, cUSDbCv3 and cUSDSv3). It moves them to a new, upgradeable asset list, together with the Base Configurator they share.

The new Configurator keeps the asset configs of each market apart from the rest of its configuration. With the upgradeable asset list:

- Collateral factors and supply caps are changed on the asset list directly, without deploying a new asset list and Comet.
- The asset list code can be upgraded on its own, without upgrading Comet.
- Collateral factors and supply caps are kept with their exact values. The old asset list kept collateral factors with 4 decimals and supply caps in whole tokens.

The asset configs of every market are copied as they are. The proposal sends three messages to Base. The first one upgrades the Configurator, moves the Configurator and all Comets to a new CometProxyAdmin, and sets the new asset list, factories and extension delegate for each market. The second and third ones deploy the new Comet implementation for each market and upgrade it. The upgrades are split over two messages, so that each execution on Base stays under the transaction gas limit.

The new Configurator implementation, CometProxyAdmin, factories, asset list implementations and extension delegates are deployed from the audited bytecodes of the Bytecode Repository through the Base L2DeployManager. The new factories also take the asset list and Comet bytecodes from it, so the new Comet implementation is deployed from the CometWithAssetList 1.2.2 bytecode.

This proposal takes the governance steps recommended and necessary to update Compound III markets. Simulations have confirmed the market's readiness, as much as possible, using the [Comet scenario suite](https://github.com/compound-finance/comet/tree/main/scenario).

Further detailed information can be found on the corresponding [proposal pull request](https://github.com/Compound-Foundation/comet/pull/39) and [forum discussion](https://www.comp.xyz/t/comet-v3-service-patch-2-v1-2-2/8326).

### Audit

The Service Patch V2 update and the Bytecode Repository Update have been audited by Certora and full reports can be found here:

- [Certora Comet Service Patch V2 Audit](https://certora.cdn.prismic.io/certora/tdgONoeH6hjany_f_Certora-CompoundSP2Updates-FinalReport.pdf)
- [Certora Bytecode Repository Update Audit](https://certora.cdn.prismic.io/certora/UmlJY_o6uqaFL_KM_Certora-CompoundBytecodeRepo-PR%2312-FinalReport.pdf)


## Proposal Actions

The first action sends a message to Base to:
- upgrade the Configurator to an intermediate implementation;
- move the asset configs of cUSDCv3, cWETHv3, cAEROv3, cUSDbCv3 and cUSDSv3 to the new storage of the Configurator;
- upgrade the Configurator to the new implementation;
- move the Configurator and all Comets to a new CometProxyAdmin, owned by the Base Timelock;
- set the asset list factory for every Comet to the newly deployed factory;
- set the configuration of every Comet with the newly deployed asset list and extension delegate, and a max supported utilization of 200%. The other configuration values are kept as they are;
- set the factory for every Comet to the newly deployed factory.

The second action sends a message to Base to deploy and upgrade cUSDCv3, cWETHv3 and cAEROv3 to the new implementation.

The third action sends a message to Base to deploy and upgrade cUSDbCv3 and cUSDSv3 to the new implementation.
`;
    const txn = await govDeploymentManager.retry(async () =>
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

    const cometExtAbi = [
      'function name() external view returns (string)',
      'function symbol() external view returns (string)',
    ];
    const cometAbi = [
      'function assetList() external view returns (address)',
      'function extensionDelegate() external view returns (address)',
      'function maxSupportedUtilization() external view returns (uint64)',
    ];

    async function getProxyAdmin(proxy: string, blockNumber?: number): Promise<string> {
      const admin = await ethers.provider.getStorageAt(proxy, ADMIN_SLOT, blockNumber);
      return utils.getAddress(utils.hexDataSlice(admin, 12));
    }

    // The new CometProxyAdmin does not exist before the migration, so the slot is read directly
    async function getProxyImplementation(proxy: string, blockNumber?: number): Promise<string> {
      const implementation = await ethers.provider.getStorageAt(proxy, IMPLEMENTATION_SLOT, blockNumber);
      return utils.getAddress(utils.hexDataSlice(implementation, 12));
    }

    // Pre-migration state is read with the V1 ABI
    const oldConfigurator = (await ethers.getContractAt('ConfiguratorV1', configurator.address)) as ConfiguratorV1;
    const newConfigurator = await ethers.getContractAt('Configurator', configurator.address);

    // Configurator
    expect(await cometAdmin.owner()).to.equal(timelock.address);
    expect(await getProxyAdmin(configurator.address)).to.equal(cometAdmin.address);
    expect(await cometAdmin.getProxyImplementation(configurator.address)).to.equal(configuratorImplementation.address);
    expect(await newConfigurator.governor()).to.equal(await oldConfigurator.governor(preMigrationBlockTag));
    expect(await assetListFactory.configurator()).to.equal(configurator.address);

    // Factories deploy from the Bytecode Repository
    for (const [factoryAddress, deployedVersion] of [
      [assetListFactory.address, ASSET_LIST_VERSION],
      [cometFactory.address, COMET_VERSION],
    ] as const) {
      const factory = new Contract(factoryAddress, REPOSITORY_FACTORY_ABI, signer);
      const { version, alternative } = await factory.version();
      expect(await factory.bytecodeProvider()).to.equal(L2_DEPLOY_MANAGER);
      expect(await factory.timelock()).to.equal(timelock.address);
      expect([version.major, version.minor, version.patch].map(Number)).to.deep.equal(Object.values(deployedVersion.version));
      expect(alternative).to.equal(deployedVersion.alternative);
    }

    for (const market of MARKETS) {
      const assetList = await ethers.getContractAt('AssetList', contracts[market.assetListAlias].address);
      const cometExt = new Contract(contracts[market.cometExtAlias].address, cometExtAbi, signer);
      const comet = await ethers.getContractAt('CometInterface', market.comet);
      const cometWithAssetList = new Contract(market.comet, cometAbi, signer);

      // Proxy admins
      expect(await getProxyAdmin(market.comet)).to.equal(cometAdmin.address);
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

      // Comet runs the new implementation with the new asset list and CometExt
      expect(await cometAdmin.getProxyImplementation(market.comet)).to.equal(await getProxyImplementation(market.comet));
      expect(await getProxyImplementation(market.comet))
        .to.not.equal(await getProxyImplementation(market.comet, preMigrationBlockNumber));
      expect(await cometWithAssetList.assetList()).to.equal(assetList.address);
      expect(await cometWithAssetList.extensionDelegate()).to.equal(cometExt.address);
      expect(await cometWithAssetList.maxSupportedUtilization()).to.equal(MAX_SUPPORTED_UTILIZATION);

      // CometExt
      expect(await cometExt.name()).to.equal(await comet.name(preMigrationBlockTag));
      expect(await cometExt.symbol()).to.equal(await comet.symbol(preMigrationBlockTag));
      expect(await comet.name()).to.equal(await comet.name(preMigrationBlockTag));
      expect(await comet.symbol()).to.equal(await comet.symbol(preMigrationBlockTag));

      // Asset list matches the Comet before the upgrade and the Configurator. The old list rounded supply caps to whole tokens
      expect(await assetList.configurator()).to.equal(configurator.address);
      const assetConfigs = await newConfigurator.getAssetConfigs(market.comet);
      const numAssets = await assetList.numAssets();
      expect(numAssets).to.equal(assetConfigs.length);
      expect(numAssets).to.equal(configurationBefore.assetConfigs.length);
      expect(numAssets).to.equal(await comet.numAssets(preMigrationBlockTag));
      expect(numAssets).to.equal(await comet.numAssets());
      for (let i = 0; i < numAssets; i++) {
        const cometAssetInfoBefore = await comet.getAssetInfo(i, preMigrationBlockTag);
        const cometAssetInfo = await comet.getAssetInfo(i);
        const assetListInfo = await assetList.getAssetInfo(i);

        // Migrated asset configs match the V1 ones; V2 has no decimals, the scale comes from the token
        expect(assetConfigs[i].asset).to.equal(configurationBefore.assetConfigs[i].asset);
        expect(assetConfigs[i].priceFeed).to.equal(configurationBefore.assetConfigs[i].priceFeed);
        expect(assetConfigs[i].borrowCollateralFactor).to.equal(configurationBefore.assetConfigs[i].borrowCollateralFactor);
        expect(assetConfigs[i].liquidateCollateralFactor).to.equal(configurationBefore.assetConfigs[i].liquidateCollateralFactor);
        expect(assetConfigs[i].liquidationFactor).to.equal(configurationBefore.assetConfigs[i].liquidationFactor);
        expect(assetConfigs[i].supplyCap).to.equal(configurationBefore.assetConfigs[i].supplyCap);

        expect(assetListInfo.offset).to.equal(cometAssetInfoBefore.offset);
        expect(assetListInfo.asset).to.equal(cometAssetInfoBefore.asset);
        expect(assetListInfo.priceFeed).to.equal(cometAssetInfoBefore.priceFeed);
        expect(assetListInfo.scale).to.equal(cometAssetInfoBefore.scale);
        expect(assetListInfo.borrowCollateralFactor).to.equal(cometAssetInfoBefore.borrowCollateralFactor);
        expect(assetListInfo.liquidateCollateralFactor).to.equal(cometAssetInfoBefore.liquidateCollateralFactor);
        expect(assetListInfo.liquidationFactor).to.equal(cometAssetInfoBefore.liquidationFactor);
        expect(assetListInfo.supplyCap.div(assetListInfo.scale).mul(assetListInfo.scale)).to.equal(cometAssetInfoBefore.supplyCap);

        expect(assetListInfo.asset).to.equal(assetConfigs[i].asset);
        expect(assetListInfo.priceFeed).to.equal(assetConfigs[i].priceFeed);
        expect(assetListInfo.scale).to.equal(BigNumber.from(10).pow(configurationBefore.assetConfigs[i].decimals));
        expect(assetListInfo.borrowCollateralFactor).to.equal(assetConfigs[i].borrowCollateralFactor);
        expect(assetListInfo.liquidateCollateralFactor).to.equal(assetConfigs[i].liquidateCollateralFactor);
        expect(assetListInfo.liquidationFactor).to.equal(assetConfigs[i].liquidationFactor);
        expect(assetListInfo.supplyCap).to.equal(assetConfigs[i].supplyCap);

        // The upgraded Comet reads its asset info from the asset list
        expect(cometAssetInfo.asset).to.equal(assetListInfo.asset);
        expect(cometAssetInfo.priceFeed).to.equal(assetListInfo.priceFeed);
        expect(cometAssetInfo.scale).to.equal(assetListInfo.scale);
        expect(cometAssetInfo.borrowCollateralFactor).to.equal(assetListInfo.borrowCollateralFactor);
        expect(cometAssetInfo.liquidateCollateralFactor).to.equal(assetListInfo.liquidateCollateralFactor);
        expect(cometAssetInfo.liquidationFactor).to.equal(assetListInfo.liquidationFactor);
        expect(cometAssetInfo.supplyCap).to.equal(assetListInfo.supplyCap);
      }
    }
  },
});
