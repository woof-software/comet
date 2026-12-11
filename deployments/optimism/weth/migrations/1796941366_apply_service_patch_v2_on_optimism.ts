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
// The first one stores the calldata of every Configurator action
const CONFIGURATOR_MESSAGE_GAS_LIMIT = 8_000_000;
const UPGRADE_MESSAGE_GAS_LIMIT = 1_000_000;

const USDC_COMET = '0x2e44e174f7D53F0212823acC11C01A11d58c5bCB';
const USDT_COMET = '0x995E394b8B2437aC8Ce61Ee0bC610D617962B214';
const WETH_COMET = '0xE36A30D249f7761327fd973001A32010b521b6Fd';

// Deployed by the first prepare run, which stopped on an RPC failure. A rerun reuses them instead of deploying again
const DEPLOYED_CONFIGURATOR_INTERMEDIATE = '0xA6E2174FBa4A13eeFb0006D6A7c4f338B4F1DaC2';

// The USDC market lives in this deployment, so it keeps the default aliases
const MARKETS: { comet: string, assetListAlias: string, cometExtAlias: string, deployedAssetList?: string }[] = [
  {
    comet: USDC_COMET,
    assetListAlias: 'assetList',
    cometExtAlias: 'comet:implementation:implementation',
    deployedAssetList: '0x6Af327313876eF9a5D342105747Ebf3aa2543547',
  },
  {
    comet: USDT_COMET,
    assetListAlias: 'usdtAssetList',
    cometExtAlias: 'usdtCometExt',
    deployedAssetList: '0x98fA39d63cD7fa3cB265b8eDEFFf468Dd90509B1',
  },
  {
    comet: WETH_COMET,
    assetListAlias: 'wethAssetList',
    cometExtAlias: 'wethCometExt',
  },
];

// Bytecode Repository on Optimism. The bytecodes are already sent from Mainnet and only uploaded in prepare
const L2_DEPLOY_MANAGER = '0x373D6c8b977DFD1346b7e30C4A727F3B65a35bAE';
// Mainnet source of the audited init codes
const VERSION_CONTROLLER = '0x40F1bbcbbD9351E477a68225D544476DADAE4733';

// Deployed separately from the Bytecode Repository (AssetListFactoryV2 1.0.0 and CometFactoryV2 1.0.3)
const ASSET_LIST_FACTORY = '0x1D073c96b43fa429f9CA37996A04F4a46b23526b';
const COMET_FACTORY = '0xB534bd08A60173F7783037ed79bEA90121197128';

type BytecodeVersion = {
  contractType: string;
  version: { version: { major: number, minor: number, patch: number }, alternative: string };
};

function bytecodeVersion(contractType: string, major: number, minor: number, patch: number, alternative = ''): BytecodeVersion {
  return {
    contractType: utils.formatBytes32String(contractType),
    version: { version: { major, minor, patch }, alternative },
  };
}

// The same versions as on Mainnet. The Optimism Configurator and CometProxyAdmin also check the market admin,
// so they are the optimism alternatives (ConfiguratorOptimism and CometProxyAdminOptimism)
const CONFIGURATOR_VERSION = bytecodeVersion('Configurator', 1, 0, 0, 'optimism');
const COMET_PROXY_ADMIN_VERSION = bytecodeVersion('CometProxyAdmin', 1, 0, 0, 'optimism');
const ASSET_LIST_VERSION = bytecodeVersion('AssetList', 2, 0, 0);
const COMET_EXT_VERSION = bytecodeVersion('CometExtWithAssetList', 1, 2, 2);
// Deployed by the Comet factory on upgrade
const COMET_VERSION = bytecodeVersion('CometWithAssetList', 1, 2, 2);

const BYTECODE_VERSION_TYPE = 'tuple(bytes32 contractType, tuple(tuple(uint64 major, uint64 minor, uint64 patch) version, string alternative) version)';
const VERSION_WITH_ALTERNATIVE_TYPE = 'tuple(tuple(uint64 major, uint64 minor, uint64 patch) version, string alternative)';

const L2_DEPLOY_MANAGER_ABI = [
  `function deploy(${BYTECODE_VERSION_TYPE} bytecodeVersion, bytes32 salt, bytes constructorParams) payable returns (address)`,
  `function computeAddress(${BYTECODE_VERSION_TYPE} bytecodeVersion, bytes32 salt, bytes constructorParams, address deployer) view returns (address)`,
  `function uploadBytecode(${BYTECODE_VERSION_TYPE} bytecodeVersion, bytes initCode)`,
  `function versionExists(${BYTECODE_VERSION_TYPE} version) view returns (bool)`,
  'function bytecodeRequested(bytes32 bytecodeHash) view returns (bytes32)',
  'function isDeveloper(address account) view returns (bool)',
];

const VERSION_CONTROLLER_ABI = [
  `function computeBytecodeHash(bytes32 contractType, ${VERSION_WITH_ALTERNATIVE_TYPE} version) view returns (bytes32)`,
  `function getVerifiedBytecode(${BYTECODE_VERSION_TYPE} version) view returns (bytes)`,
];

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

// Each bytecode is sent from Mainnet through CCIP ahead of the migration, which records its hash on Optimism.
// Anyone can then upload the matching init code. Deploying through the L2DeployManager needs developer access on Optimism
async function uploadBytecodes(
  deploymentManager: DeploymentManager,
  govDeploymentManager: DeploymentManager,
  l2DeployManager: Contract,
  versions: BytecodeVersion[]
) {
  const trace = deploymentManager.tracer();
  const deployer = await deploymentManager.getSigner();
  if (!(await l2DeployManager.isDeveloper(deployer.address))) {
    throw new Error(`${deployer.address} is not a Bytecode Repository developer on Optimism`);
  }

  const versionController = new Contract(VERSION_CONTROLLER, VERSION_CONTROLLER_ABI, await govDeploymentManager.getSigner());
  for (const version of versions) {
    if (await l2DeployManager.versionExists(version)) continue;
    const label = `${utils.parseBytes32String(version.contractType)} ${Object.values(version.version.version).join('.')}${version.version.alternative ? ` (${version.version.alternative})` : ''}`;
    const bytecodeHash = await versionController.computeBytecodeHash(version.contractType, version.version);
    if ((await l2DeployManager.bytecodeRequested(bytecodeHash)) === constants.HashZero) {
      throw new Error(`${label} is not sent to Optimism yet`);
    }
    const initCode = await versionController.getVerifiedBytecode(version);
    await deploymentManager.retry(async () => (await l2DeployManager.uploadBytecode(version, initCode)).wait());
    trace(`Uploaded ${label} to Optimism`);
  }
}

const CODE_VISIBLE_POLL_INTERVAL = 2_000;
const CODE_VISIBLE_TIMEOUT = 120_000;

// CREATE2 through the L2DeployManager: the address only depends on the deployer, salt and arguments, so an existing deployment is reused
async function deployFromRepository(
  deploymentManager: DeploymentManager,
  l2DeployManager: Contract,
  alias: string,
  artifact: string,
  version: BytecodeVersion,
  constructorParams: string
): Promise<Contract> {
  const ethers = deploymentManager.hre.ethers;
  const deployer = await deploymentManager.getSigner();
  const salt = utils.id(alias);
  const address = await l2DeployManager.computeAddress(version, salt, constructorParams, deployer.address);
  const isDeployed = async () => (await ethers.provider.getCode(address)) !== '0x';
  // A deployment sent by an attempt whose receipt timed out can still land, and deploying again would revert
  await deploymentManager.retry(async () => {
    if (await isDeployed()) return;
    await (await l2DeployManager.connect(deployer).deploy(version, salt, constructorParams)).wait();
  });
  // The RPC can answer from a node that has not seen the deployment yet, and the next transaction may use the contract
  const deadline = Date.now() + CODE_VISIBLE_TIMEOUT;
  while (!(await isDeployed())) {
    if (Date.now() > deadline) throw new Error(`${alias} ${address} has no code ${CODE_VISIBLE_TIMEOUT / 1000}s after deploying`);
    await new Promise((resolve) => setTimeout(resolve, CODE_VISIBLE_POLL_INTERVAL));
  }
  const contract = await ethers.getContractAt(artifact, address);
  await deploymentManager.putAlias(alias, contract);
  return contract;
}

async function readSlotAddress(deploymentManager: DeploymentManager, address: string, slot: string): Promise<string> {
  return utils.getAddress(utils.hexDataSlice(await deploymentManager.hre.ethers.provider.getStorageAt(address, slot), 12));
}

// Registers a contract the first prepare run deployed, or deploys it when there is none
async function reuseOrDeploy(
  deploymentManager: DeploymentManager,
  alias: string,
  artifact: string,
  deployedAddress: string | undefined,
  deploy: () => Promise<Contract>
): Promise<Contract> {
  if (!deployedAddress) return deploy();
  const ethers = deploymentManager.hre.ethers;
  if ((await ethers.provider.getCode(deployedAddress)) === '0x') throw new Error(`${alias} ${deployedAddress} has no code`);
  const contract = await ethers.getContractAt(artifact, deployedAddress);
  await deploymentManager.putAlias(alias, contract);
  return contract;
}

export default migration('1796941366_apply_service_patch_v2_on_optimism', {
  async prepare(deploymentManager: DeploymentManager, govDeploymentManager: DeploymentManager) {
    const ethers = deploymentManager.hre.ethers;
    const {
      configurator,
      timelock
    } = await deploymentManager.getContracts();
    const l2DeployManager = new Contract(L2_DEPLOY_MANAGER, L2_DEPLOY_MANAGER_ABI, await deploymentManager.getSigner());
    const encodeDeploy = async (artifact: string, args: unknown[]) =>
      (await ethers.getContractFactory(artifact)).interface.encodeDeploy(args);

    // The factories are deployed separately, the Comet bytecode is deployed by the Comet factory on upgrade
    await uploadBytecodes(deploymentManager, govDeploymentManager, l2DeployManager, [
      CONFIGURATOR_VERSION,
      COMET_PROXY_ADMIN_VERSION,
      ASSET_LIST_VERSION,
      COMET_EXT_VERSION,
      COMET_VERSION,
    ]);

    // Not in the Bytecode Repository, only used during the migration. Forced, so the alias always points to a fresh contract.
    // The Optimism Configurator stores the market admin permission checker, so it has its own storage layout
    const configuratorIntermediate = await reuseOrDeploy(
      deploymentManager,
      'configuratorIntermediate',
      'ConfiguratorIntermediateOptimism',
      DEPLOYED_CONFIGURATOR_INTERMEDIATE,
      () => deploymentManager.deploy('configuratorIntermediate', 'migration/ConfiguratorIntermediateOptimism.sol', [], true)
    );

    // Configurator
    const configuratorImplementation = await deployFromRepository(
      deploymentManager,
      l2DeployManager,
      'configurator:implementation',
      'ConfiguratorOptimism',
      CONFIGURATOR_VERSION,
      '0x'
    );

    // Factories are already deployed, so they are only registered under their aliases for verify and scenarios
    const assetListFactory = await ethers.getContractAt('AssetListFactory', ASSET_LIST_FACTORY);
    await deploymentManager.putAlias('assetListFactory', assetListFactory);
    const cometFactory = await ethers.getContractAt('CometFactoryWithExtendedAssetList', COMET_FACTORY);
    await deploymentManager.putAlias('cometFactory', cometFactory);

    // New CometProxyAdmin, owned by the local Timelock. The proposal sets its market admin permission checker
    const cometAdmin = await deployFromRepository(
      deploymentManager,
      l2DeployManager,
      'cometAdmin',
      'CometProxyAdminOptimism',
      COMET_PROXY_ADMIN_VERSION,
      await encodeDeploy('CometProxyAdminOptimism', [timelock.address])
    );

    // Asset lists are built from the current configs: immutable part in the implementation, storage part in initialize
    const oldConfigurator = (await ethers.getContractAt('ConfiguratorV1', configurator.address)) as ConfiguratorV1;
    const assetLists: Record<string, string> = {};
    const cometExts: Record<string, string> = {};
    for (const market of MARKETS) {
      const { assetConfigs } = await oldConfigurator.getConfiguration(market.comet);
      const comet = await ethers.getContractAt('CometInterface', market.comet);

      const assetListImplementation = await deployFromRepository(
        deploymentManager,
        l2DeployManager,
        `${market.assetListAlias}:implementation`,
        'AssetList',
        ASSET_LIST_VERSION,
        await encodeDeploy('AssetList', [assetConfigs.map(({ asset, priceFeed }) => ({ asset, priceFeed })), configurator.address])
      );
      // Not in the Bytecode Repository
      const assetList = await reuseOrDeploy(
        deploymentManager,
        market.assetListAlias,
        'TransparentUpgradeableProxy',
        market.deployedAssetList,
        () => deploymentManager.deploy(
          market.assetListAlias,
          'vendor/proxy/transparent/TransparentUpgradeableProxy.sol',
          [
            assetListImplementation.address,
            cometAdmin.address,
            assetListImplementation.interface.encodeFunctionData('initialize', [
              assetConfigs.map(({ borrowCollateralFactor, liquidateCollateralFactor, liquidationFactor, supplyCap }) => (
                { borrowCollateralFactor, liquidateCollateralFactor, liquidationFactor, supplyCap }
              )),
            ]),
          ],
          true
        )
      );
      // A reused proxy must point to this implementation and admin
      const assetListImplementationAddress = await readSlotAddress(deploymentManager, assetList.address, IMPLEMENTATION_SLOT);
      const assetListAdmin = await readSlotAddress(deploymentManager, assetList.address, ADMIN_SLOT);
      if (assetListImplementationAddress !== assetListImplementation.address || assetListAdmin !== cometAdmin.address) {
        throw new Error(`${market.assetListAlias} ${assetList.address} has implementation ${assetListImplementationAddress} and admin ${assetListAdmin}`);
      }
      const cometExt = await deployFromRepository(
        deploymentManager,
        l2DeployManager,
        market.cometExtAlias,
        'CometExt',
        COMET_EXT_VERSION,
        await encodeDeploy('CometExt', [{
          name32: utils.formatBytes32String(await comet.name()),
          symbol32: utils.formatBytes32String(await comet.symbol()),
        }])
      );

      assetLists[market.comet] = assetList.address;
      cometExts[market.comet] = cometExt.address;
    }

    // Switch the alias to the new Configurator ABI for enact, verify and scenarios
    await deploymentManager.putAlias(
      'configurator',
      await ethers.getContractAt('ConfiguratorOptimism', configurator.address)
    );

    return {
      configuratorIntermediate: configuratorIntermediate.address,
      configuratorImplementation: configuratorImplementation.address,
      assetListFactory: assetListFactory.address,
      cometFactory: cometFactory.address,
      cometAdmin: cometAdmin.address,
      assetLists,
      cometExts,
    };
  },

  async enact(deploymentManager: DeploymentManager, govDeploymentManager: DeploymentManager,
    {
      configuratorIntermediate: configuratorIntermediateAddress,
      configuratorImplementation: configuratorImplementationAddress,
      assetListFactory: assetListFactoryAddress,
      cometFactory: cometFactoryAddress,
      cometAdmin: cometAdminAddress,
      assetLists,
      cometExts,
    }
  ) {
    const trace = deploymentManager.tracer();
    const ethers = deploymentManager.hre.ethers;
    const { bridgeReceiver, configurator } = await deploymentManager.getContracts();
    const { governor, opL1CrossDomainMessenger } = await govDeploymentManager.getContracts();

    // The cometAdmin alias already points to the new admin, so the current one is read from the proxy
    const oldCometAdmin = await ethers.getContractAt(
      'CometProxyAdminOptimism',
      utils.getAddress(utils.hexDataSlice(await ethers.provider.getStorageAt(configurator.address, ADMIN_SLOT), 12))
    );
    const newCometAdmin = await ethers.getContractAt('CometProxyAdminOptimism', cometAdminAddress);
    const configuratorIntermediate = await ethers.getContractAt('ConfiguratorIntermediateOptimism', configurator.address);
    const newConfigurator = await ethers.getContractAt('ConfiguratorOptimism', configurator.address);
    const oldConfigurator = (await ethers.getContractAt('ConfiguratorV1', configurator.address)) as ConfiguratorV1;

    // The V2 Configuration is the V1 one without the asset configs, with the new extension delegate and asset list.
    // setConfiguration is the only way to set the first asset list, so it is built from the current V1 values
    const configurationFields = newConfigurator.interface.getFunction('setConfiguration').inputs[1].components
      .map(({ name }) => name);
    const configurations: Record<string, Record<string, unknown>> = {};
    for (const { comet } of MARKETS) {
      const configurationV1 = await oldConfigurator.getConfiguration(comet);
      configurations[comet] = {
        ...Object.fromEntries(configurationFields.map((field) => [field, configurationV1[field as keyof typeof configurationV1]])),
        extensionDelegate: cometExts[comet],
        maxSupportedUtilization: MAX_SUPPORTED_UTILIZATION,
        assetList: assetLists[comet],
      };
    }

    // The market admin keeps its permissions on the new CometProxyAdmin
    const marketAdminPermissionChecker = await oldCometAdmin.marketAdminPermissionChecker();

    // Message 1: move the Configurator and every Comet to the new storage, admin, asset list and factories
    const configuratorActions: L2Action[] = [
      {
        contract: newCometAdmin,
        signature: 'setMarketAdminPermissionChecker(address)',
        args: [marketAdminPermissionChecker],
      },
      {
        contract: oldCometAdmin,
        signature: 'upgrade(address,address)',
        args: [configurator.address, configuratorIntermediateAddress],
      },
      {
        contract: configuratorIntermediate,
        signature: 'migrateAssetConfig(address[])',
        args: [MARKETS.map(({ comet }) => comet)],
      },
      {
        contract: oldCometAdmin,
        signature: 'upgrade(address,address)',
        args: [configurator.address, configuratorImplementationAddress],
      },
      {
        contract: oldCometAdmin,
        signature: 'changeProxyAdmin(address,address)',
        args: [configurator.address, cometAdminAddress],
      },
      ...MARKETS.map(({ comet }) => ({
        contract: oldCometAdmin,
        signature: 'changeProxyAdmin(address,address)',
        args: [comet, cometAdminAddress],
      })),
      ...MARKETS.map(({ comet }) => ({
        contract: newConfigurator,
        signature: 'setAssetListFactory(address,address)',
        args: [comet, assetListFactoryAddress],
      })),
      ...MARKETS.map(({ comet }) => ({
        contract: newConfigurator,
        signature: SET_CONFIGURATION_SIGNATURE,
        args: [comet, configurations[comet]],
      })),
      ...MARKETS.map(({ comet }) => ({
        contract: newConfigurator,
        signature: 'setFactory(address,address)',
        args: [comet, cometFactoryAddress],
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
        args: [configurator.address, USDT_COMET],
      },
    ];
    const secondUpgradeActions: L2Action[] = [
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, WETH_COMET],
      },
    ];

    const mainnetActions: ProposalAction[] = [
      // 1. Prepare the Optimism Configurator and Comets
      {
        contract: opL1CrossDomainMessenger,
        signature: 'sendMessage(address,bytes,uint32)',
        args: [bridgeReceiver.address, encodeL2Proposal(configuratorActions), CONFIGURATOR_MESSAGE_GAS_LIMIT],
      },
      // 2. Upgrade cUSDCv3 and cUSDTv3
      {
        contract: opL1CrossDomainMessenger,
        signature: 'sendMessage(address,bytes,uint32)',
        args: [bridgeReceiver.address, encodeL2Proposal(firstUpgradeActions), UPGRADE_MESSAGE_GAS_LIMIT],
      },
      // 3. Upgrade cWETHv3
      {
        contract: opL1CrossDomainMessenger,
        signature: 'sendMessage(address,bytes,uint32)',
        args: [bridgeReceiver.address, encodeL2Proposal(secondUpgradeActions), UPGRADE_MESSAGE_GAS_LIMIT],
      },
    ];

    const description = `# Apply the Service Patch V2 to Optimism Comets

## Proposal summary

WOOF! proposes applying the service patch V2 to all Optimism Compound III markets (cUSDCv3, cUSDTv3 and cWETHv3). It moves them to a new, upgradeable asset list, together with the Optimism Configurator they share.

The new Configurator keeps the asset configs of each market apart from the rest of its configuration. With the upgradeable asset list:

- Collateral factors and supply caps are changed on the asset list directly, without deploying a new asset list and Comet.
- The asset list code can be upgraded on its own, without upgrading Comet.
- Collateral factors and supply caps are kept with their exact values. The old asset list kept collateral factors with 4 decimals and supply caps in whole tokens.

The asset configs of every market are copied as they are. The proposal sends three messages to Optimism. The first one upgrades the Configurator, moves the Configurator and all Comets to a new CometProxyAdmin with the current market admin permission checker, and sets the new asset list, factories and extension delegate for each market. The second and third ones deploy the new Comet implementation for each market and upgrade it. The upgrades are split over two messages, so that each execution on Optimism stays under the transaction gas limit.

The Optimism Configurator and CometProxyAdmin also let the market admin update the markets, so they are the optimism alternatives of the Configurator 1.0.0 and CometProxyAdmin 1.0.0 bytecodes. The market admin keeps its permissions. The new Configurator implementation, CometProxyAdmin, factories, asset list implementations and extension delegates are deployed from the audited bytecodes of the Bytecode Repository through the Optimism L2DeployManager. The new factories also take the asset list and Comet bytecodes from it, so the new Comet implementation is deployed from the CometWithAssetList 1.2.2 bytecode.

This proposal takes the governance steps recommended and necessary to update Compound III markets. Simulations have confirmed the market's readiness, as much as possible, using the [Comet scenario suite](https://github.com/compound-finance/comet/tree/main/scenario).

Further detailed information can be found on the corresponding [proposal pull request](<>) and [forum discussion](https://www.comp.xyz/t/comet-v3-service-patch-2-v1-2-2/8326).

### Audit

The Service Patch V2 update and the Bytecode Repository Update have been audited by Certora and full reports can be found here:

- [Certora Comet Service Patch V2 Audit](https://certora.cdn.prismic.io/certora/tdgONoeH6hjany_f_Certora-CompoundSP2Updates-FinalReport.pdf)
- [Certora Bytecode Repository Update Audit](https://certora.cdn.prismic.io/certora/UmlJY_o6uqaFL_KM_Certora-CompoundBytecodeRepo-PR%2312-FinalReport.pdf)


## Proposal Actions

The first action sends a message to Optimism to:
- set the market admin permission checker of the new CometProxyAdmin to the current one;
- upgrade the Configurator to an intermediate implementation;
- move the asset configs of cUSDCv3, cUSDTv3 and cWETHv3 to the new storage of the Configurator;
- upgrade the Configurator to the new implementation;
- move the Configurator and all Comets to a new CometProxyAdmin, owned by the Optimism Timelock;
- set the asset list factory for every Comet to the newly deployed factory;
- set the configuration of every Comet with the newly deployed asset list and extension delegate, and a max supported utilization of 200%. The other configuration values are kept as they are;
- set the factory for every Comet to the newly deployed factory.

The second action sends a message to Optimism to deploy and upgrade cUSDCv3 and cUSDTv3 to the new implementation.

The third action sends a message to Optimism to deploy and upgrade cWETHv3 to the new implementation.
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
    const newConfigurator = await ethers.getContractAt('ConfiguratorOptimism', configurator.address);
    const newCometAdmin = await ethers.getContractAt('CometProxyAdminOptimism', cometAdmin.address);
    const oldCometAdmin = await ethers.getContractAt('CometProxyAdminOptimism', await getProxyAdmin(configurator.address, preMigrationBlockNumber));

    // The market admin keeps its permissions on the Configurator and the new CometProxyAdmin
    const marketAdminPermissionChecker = await oldCometAdmin.marketAdminPermissionChecker(preMigrationBlockTag);
    expect(marketAdminPermissionChecker).to.not.equal(constants.AddressZero);
    expect(await newCometAdmin.marketAdminPermissionChecker()).to.equal(marketAdminPermissionChecker);
    expect(await newConfigurator.marketAdminPermissionChecker()).to.equal(marketAdminPermissionChecker);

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
      expect([version.major, version.minor, version.patch].map(Number)).to.deep.equal(Object.values(deployedVersion.version.version));
      expect(alternative).to.equal(deployedVersion.version.alternative);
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
