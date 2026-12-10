import { expect } from 'chai';
import { DeploymentManager } from '../../../../plugins/deployment_manager/DeploymentManager';
import { migration } from '../../../../plugins/deployment_manager/Migration';
import { proposal, ProposalAction } from '../../../../src/deploy';
import { ConfiguratorV1 } from '../../../../build/types';
import { BigNumber, constants, Contract, utils } from 'ethers';
import { applyL1ToL2Alias, estimateL2Transaction } from '../../../../scenario/utils/arbitrumUtils';

// EIP-1967 admin and implementation slots
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

// V1 has no max supported utilization, so it would read as 0 and block every borrow.
// 200% keeps the limit the service patch Comets have as a constant
const MAX_SUPPORTED_UTILIZATION = utils.parseUnits('2', 18);

// Factors are 18 decimals; the old asset list kept 4 of them
const FACTOR_PRECISION = BigNumber.from(10).pow(14);

const USDC_COMET = '0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf';
const USDCE_COMET = '0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA';
const USDT_COMET = '0xd98Be00b5D27fc98112BdE293e487f8D4cA57d07';
const WETH_COMET = '0x6f7D514bbD4aFf3BcD1140B7344b32f063dEe486';

// ARB on cUSDCev3 has a borrow collateral factor of 0.55e18 + 64 wei. The old asset list read it as 0.55,
// the new one keeps the exact value, so it is set to 0.55 to keep the market as it is
const ARB = '0x912CE59144191C1204E64559FE8253a0e49E6548';
const USDCE_ARB_BORROW_COLLATERAL_FACTOR = utils.parseUnits('0.55', 18);

// The USDC market lives in this deployment, so it keeps the default aliases
const MARKETS = [
  {
    comet: USDC_COMET,
    assetListAlias: 'assetList',
    cometExtAlias: 'comet:implementation:implementation',
  },
  {
    comet: USDCE_COMET,
    assetListAlias: 'usdceAssetList',
    cometExtAlias: 'usdceCometExt',
  },
  {
    comet: USDT_COMET,
    assetListAlias: 'usdtAssetList',
    cometExtAlias: 'usdtCometExt',
  },
  {
    comet: WETH_COMET,
    assetListAlias: 'wethAssetList',
    cometExtAlias: 'wethCometExt',
  },
];

// Bytecode Repository on Arbitrum. Bytecodes are bridged from Mainnet in prepare
const L2_DEPLOY_MANAGER = '0x373D6c8b977DFD1346b7e30C4A727F3B65a35bAE';

// Sends the hash of an audited bytecode to Arbitrum through CCIP. The deployer must be a repository developer on Mainnet
const L1_DEPLOY_MANAGER = '0x1edf6791ba3a3b2caf0f0DB456d168DFe1ed762e';
const VERSION_CONTROLLER = '0x40F1bbcbbD9351E477a68225D544476DADAE4733';
const ARBITRUM_CHAIN_ID = 42161;
// The L2DeployManager only records the hash, which takes ~30k gas
const CCIP_GAS_LIMIT = 100_000;
// GenericExtraArgsV2 tag of the CCIP client library
const CCIP_GENERIC_EXTRA_ARGS_V2_TAG = '0x181dcf10';
// L2DeployManager message types
const SEND_BYTECODE = 0;
const BECOME_DEVELOPER = 1;

// Deployed separately from the Bytecode Repository (AssetListFactoryV2 1.0.0 and CometFactoryV2 1.0.3)
const ASSET_LIST_FACTORY = '0x1D073c96b43fa429f9CA37996A04F4a46b23526b';
const COMET_FACTORY = '0xB534bd08A60173F7783037ed79bEA90121197128';

type BytecodeVersion = {
  contractType: string;
  version: { version: { major: number, minor: number, patch: number }, alternative: string };
};

function bytecodeVersion(contractType: string, major: number, minor: number, patch: number): BytecodeVersion {
  return {
    contractType: utils.formatBytes32String(contractType),
    version: { version: { major, minor, patch }, alternative: '' },
  };
}

// The same versions as on Mainnet
const CONFIGURATOR_VERSION = bytecodeVersion('Configurator', 1, 0, 0);
const COMET_PROXY_ADMIN_VERSION = bytecodeVersion('CometProxyAdmin', 1, 0, 0);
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

const L1_DEPLOY_MANAGER_ABI = [
  `function sendBytecodeToOtherChain(${BYTECODE_VERSION_TYPE} bytecodeVersion, uint256 chainId, uint256 gasLimit) payable`,
  'function becomeDeveloperOnOtherChain(uint256 chainId, uint256 gasLimit) payable',
  'function isVersionSentToChain(uint256 chainId, bytes32 bytecodeHash) view returns (bool)',
  'function chainConfigs(uint256 chainId) view returns (address l2DeployManager, uint64 destinationChainSelector)',
  'function routerClient() view returns (address)',
];

const VERSION_CONTROLLER_ABI = [
  `function computeBytecodeHash(bytes32 contractType, ${VERSION_WITH_ALTERNATIVE_TYPE} version) view returns (bytes32)`,
  `function getVerifiedBytecode(${BYTECODE_VERSION_TYPE} version) view returns (bytes)`,
];

const CCIP_ROUTER_ABI = [
  'function getFee(uint64 destinationChainSelector, tuple(bytes receiver, bytes data, tuple(address token, uint256 amount)[] tokenAmounts, address feeToken, bytes extraArgs) message) view returns (uint256)',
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

// CCIP delivery takes ~20 minutes
const CCIP_POLL_INTERVAL = 30_000;
const CCIP_TIMEOUT = 60 * 60_000;

async function waitForCcip(description: string, delivered: () => Promise<boolean>) {
  const deadline = Date.now() + CCIP_TIMEOUT;
  while (!(await delivered())) {
    if (Date.now() > deadline) throw new Error(`${description} is not delivered to Arbitrum after ${CCIP_TIMEOUT / 60_000} minutes`);
    await new Promise((resolve) => setTimeout(resolve, CCIP_POLL_INTERVAL));
  }
}

// The fee is paid from the L1DeployManager balance, which the sent value tops up
async function getCcipFee(l1DeployManager: Contract, data: string): Promise<BigNumber> {
  const { l2DeployManager, destinationChainSelector } = await l1DeployManager.chainConfigs(ARBITRUM_CHAIN_ID);
  const ccipRouter = new Contract(await l1DeployManager.routerClient(), CCIP_ROUTER_ABI, l1DeployManager.provider);
  return ccipRouter.getFee(destinationChainSelector, {
    receiver: utils.defaultAbiCoder.encode(['address'], [l2DeployManager]),
    data,
    tokenAmounts: [],
    feeToken: constants.AddressZero,
    extraArgs: utils.hexConcat([
      CCIP_GENERIC_EXTRA_ARGS_V2_TAG,
      utils.defaultAbiCoder.encode(['uint256', 'bool'], [CCIP_GAS_LIMIT, true]),
    ]),
  });
}

// L1 sends the hash of each bytecode through CCIP, then anyone uploads the matching init code on Arbitrum.
// The deployer also gets developer access on Arbitrum, which deploying through the L2DeployManager needs
async function bridgeBytecodes(
  deploymentManager: DeploymentManager,
  govDeploymentManager: DeploymentManager,
  l2DeployManager: Contract,
  versions: BytecodeVersion[]
) {
  const trace = deploymentManager.tracer();
  const govSigner = await govDeploymentManager.getSigner();
  const l1DeployManager = new Contract(L1_DEPLOY_MANAGER, L1_DEPLOY_MANAGER_ABI, govSigner);
  const versionController = new Contract(VERSION_CONTROLLER, VERSION_CONTROLLER_ABI, govSigner);

  const pending: { label: string, version: BytecodeVersion, bytecodeHash: string, initCode: string }[] = [];
  for (const version of versions) {
    if (await l2DeployManager.versionExists(version)) continue;
    const label = `${utils.parseBytes32String(version.contractType)} ${Object.values(version.version.version).join('.')}`;
    const bytecodeHash = await versionController.computeBytecodeHash(version.contractType, version.version);
    const initCode = await versionController.getVerifiedBytecode(version);
    pending.push({ label, version, bytecodeHash, initCode });

    if (await l1DeployManager.isVersionSentToChain(ARBITRUM_CHAIN_ID, bytecodeHash)) continue;
    const fee = await getCcipFee(l1DeployManager, utils.defaultAbiCoder.encode(
      ['uint8', 'bytes32', 'bytes32'],
      [SEND_BYTECODE, bytecodeHash, utils.keccak256(initCode)]
    ));
    await govDeploymentManager.retry(async () =>
      (await l1DeployManager.sendBytecodeToOtherChain(version, ARBITRUM_CHAIN_ID, CCIP_GAS_LIMIT, { value: fee })).wait()
    );
    trace(`Sent ${label} to Arbitrum`);
  }

  const deployer = await deploymentManager.getSigner();
  if (!(await l2DeployManager.isDeveloper(deployer.address))) {
    const fee = await getCcipFee(l1DeployManager, utils.defaultAbiCoder.encode(['uint8', 'address'], [BECOME_DEVELOPER, deployer.address]));
    await govDeploymentManager.retry(async () =>
      (await l1DeployManager.becomeDeveloperOnOtherChain(ARBITRUM_CHAIN_ID, CCIP_GAS_LIMIT, { value: fee })).wait()
    );
    trace(`Requested developer access on Arbitrum for ${deployer.address}`);
  }

  for (const { label, version, bytecodeHash, initCode } of pending) {
    await waitForCcip(label, async () =>
      (await l2DeployManager.bytecodeRequested(bytecodeHash)) !== constants.HashZero || l2DeployManager.versionExists(version)
    );
    if (await l2DeployManager.versionExists(version)) continue;
    await deploymentManager.retry(async () => (await l2DeployManager.uploadBytecode(version, initCode)).wait());
    trace(`Uploaded ${label} to Arbitrum`);
  }
  await waitForCcip('Developer access', () => l2DeployManager.isDeveloper(deployer.address));
}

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
  if ((await ethers.provider.getCode(address)) === '0x') {
    await deploymentManager.retry(async () =>
      (await l2DeployManager.connect(deployer).deploy(version, salt, constructorParams)).wait()
    );
  }
  const contract = await ethers.getContractAt(artifact, address);
  await deploymentManager.putAlias(alias, contract);
  return contract;
}

export default migration('1796307443_apply_service_patch_v2_on_arbitrum', {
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
    await bridgeBytecodes(deploymentManager, govDeploymentManager, l2DeployManager, [
      CONFIGURATOR_VERSION,
      COMET_PROXY_ADMIN_VERSION,
      ASSET_LIST_VERSION,
      COMET_EXT_VERSION,
      COMET_VERSION,
    ]);

    // Not in the Bytecode Repository, only used during the migration. Forced, so the alias always points to a fresh contract
    const configuratorIntermediate = await deploymentManager.deploy(
      'configuratorIntermediate',
      'migration/ConfiguratorIntermediate.sol',
      [],
      true
    );

    // Configurator
    const configuratorImplementation = await deployFromRepository(
      deploymentManager,
      l2DeployManager,
      'configurator:implementation',
      'Configurator',
      CONFIGURATOR_VERSION,
      '0x'
    );

    // Factories are already deployed, so they are only registered under their aliases for verify and scenarios
    const assetListFactory = await ethers.getContractAt('AssetListFactory', ASSET_LIST_FACTORY);
    await deploymentManager.putAlias('assetListFactory', assetListFactory);
    const cometFactory = await ethers.getContractAt('CometFactoryWithExtendedAssetList', COMET_FACTORY);
    await deploymentManager.putAlias('cometFactory', cometFactory);

    // New CometProxyAdmin, owned by the local Timelock
    const cometAdmin = await deployFromRepository(
      deploymentManager,
      l2DeployManager,
      'cometAdmin',
      'CometProxyAdmin',
      COMET_PROXY_ADMIN_VERSION,
      await encodeDeploy('CometProxyAdmin', [timelock.address])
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
      const assetList = await deploymentManager.deploy(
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
      );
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
      await ethers.getContractAt('Configurator', configurator.address)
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
    const { bridgeReceiver, configurator, timelock: l2Timelock } = await deploymentManager.getContracts();
    const { governor, timelock, arbitrumInbox } = await govDeploymentManager.getContracts();

    // The cometAdmin alias already points to the new admin, so the current one is read from the proxy
    const oldCometAdmin = await ethers.getContractAt(
      'CometProxyAdmin',
      utils.getAddress(utils.hexDataSlice(await ethers.provider.getStorageAt(configurator.address, ADMIN_SLOT), 12))
    );
    const newCometAdmin = await ethers.getContractAt('CometProxyAdmin', cometAdminAddress);
    const configuratorIntermediate = await ethers.getContractAt('ConfiguratorIntermediate', configurator.address);
    const newConfigurator = await ethers.getContractAt('Configurator', configurator.address);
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

    // Message 1: move the Configurator and every Comet to the new storage, admin, asset list and factories
    const configuratorActions: L2Action[] = [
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
      {
        contract: newConfigurator,
        signature: 'updateAssetBorrowCollateralFactor(address,address,uint64)',
        args: [USDCE_COMET, ARB, USDCE_ARB_BORROW_COLLATERAL_FACTOR],
      },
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
        args: [configurator.address, USDCE_COMET],
      },
    ];
    const secondUpgradeActions: L2Action[] = [
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, USDT_COMET],
      },
      {
        contract: newCometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, WETH_COMET],
      },
    ];

    // The retryable ticket only queues the actions on the BridgeReceiver, so its gas does not depend on the earlier messages
    async function createRetryableTicket(actions: L2Action[]): Promise<ProposalAction> {
      const data = encodeL2Proposal(actions);
      const gasParams = await estimateL2Transaction(
        {
          from: applyL1ToL2Alias(timelock.address),
          to: bridgeReceiver.address,
          data,
        },
        deploymentManager
      );
      return {
        contract: arbitrumInbox,
        signature: 'createRetryableTicket(address,uint256,uint256,address,address,uint256,uint256,bytes)',
        args: [
          bridgeReceiver.address,       // address to
          0,                            // uint256 l2CallValue
          gasParams.maxSubmissionCost,  // uint256 maxSubmissionCost
          l2Timelock.address,           // address excessFeeRefundAddress
          l2Timelock.address,           // address callValueRefundAddress
          gasParams.gasLimit,           // uint256 gasLimit
          gasParams.maxFeePerGas * 2,   // uint256 maxFeePerGas
          data,                         // bytes data
        ],
        value: gasParams.deposit.mul(2),
      };
    }

    const mainnetActions: ProposalAction[] = [
      // 1. Prepare the Arbitrum Configurator and Comets
      await createRetryableTicket(configuratorActions),
      // 2. Upgrade cUSDCv3 and cUSDCev3
      await createRetryableTicket(firstUpgradeActions),
      // 3. Upgrade cUSDTv3 and cWETHv3
      await createRetryableTicket(secondUpgradeActions),
    ];

    const description = `# Apply the Service Patch V2 to Arbitrum Comets

## Proposal summary

WOOF! proposes applying the service patch V2 to all Arbitrum Compound III markets (cUSDCv3, cUSDCev3, cUSDTv3 and cWETHv3). It moves them to a new, upgradeable asset list, together with the Arbitrum Configurator they share.

The new Configurator keeps the asset configs of each market apart from the rest of its configuration. With the upgradeable asset list:

- Collateral factors and supply caps are changed on the asset list directly, without deploying a new asset list and Comet.
- The asset list code can be upgraded on its own, without upgrading Comet.
- Collateral factors and supply caps are kept with their exact values. The old asset list kept collateral factors with 4 decimals and supply caps in whole tokens.

The asset configs of every market are copied as they are. The proposal sends three messages to Arbitrum. The first one upgrades the Configurator, moves the Configurator and all Comets to a new CometProxyAdmin, and sets the new asset list, factories and extension delegate for each market. The second and third ones deploy the new Comet implementation for each market and upgrade it. The upgrades are split over two messages, so that each execution on Arbitrum stays under the transaction gas limit.

The new Configurator implementation, CometProxyAdmin, factories, asset list implementations and extension delegates are deployed from the audited bytecodes of the Bytecode Repository through the Arbitrum L2DeployManager. The new factories also take the asset list and Comet bytecodes from it, so the new Comet implementation is deployed from the CometWithAssetList 1.2.2 bytecode.

This proposal takes the governance steps recommended and necessary to update Compound III markets. Simulations have confirmed the market's readiness, as much as possible, using the [Comet scenario suite](https://github.com/compound-finance/comet/tree/main/scenario).

Further detailed information can be found on the corresponding [proposal pull request](<>) and [forum discussion](https://www.comp.xyz/t/comet-v3-service-patch-2-v1-2-2/8326).

### Audit

The Service Patch V2 update and the Bytecode Repository Update have been audited by Certora and full reports can be found here:

- [Certora Comet Service Patch V2 Audit](https://certora.cdn.prismic.io/certora/tdgONoeH6hjany_f_Certora-CompoundSP2Updates-FinalReport.pdf)
- [Certora Bytecode Repository Update Audit](https://certora.cdn.prismic.io/certora/UmlJY_o6uqaFL_KM_Certora-CompoundBytecodeRepo-PR%2312-FinalReport.pdf)


## Proposal Actions

The first action sends a message to Arbitrum to:
- upgrade the Configurator to an intermediate implementation;
- move the asset configs of cUSDCv3, cUSDCev3, cUSDTv3 and cWETHv3 to the new storage of the Configurator;
- upgrade the Configurator to the new implementation;
- move the Configurator and all Comets to a new CometProxyAdmin, owned by the Arbitrum Timelock;
- set the asset list factory for every Comet to the newly deployed factory;
- set the configuration of every Comet with the newly deployed asset list and extension delegate, and a max supported utilization of 200%. The other configuration values are kept as they are;
- set the borrow collateral factor of ARB on cUSDCev3 to 0.55. The Configurator holds 0.55 plus 64 wei, which the current Comet reads as 0.55, so the market keeps its current value;
- set the factory for every Comet to the newly deployed factory.

The second action sends a message to Arbitrum to deploy and upgrade cUSDCv3 and cUSDCev3 to the new implementation.

The third action sends a message to Arbitrum to deploy and upgrade cUSDTv3 and cWETHv3 to the new implementation.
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

    // The old asset list kept factors with 4 decimals, and the migration trims the Configurator values to match
    function roundFactor(factor: BigNumber): BigNumber {
      return factor.div(FACTOR_PRECISION).mul(FACTOR_PRECISION);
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

        // Migrated asset configs match the V1 ones with trimmed factors; V2 has no decimals, the scale comes from the token
        expect(assetConfigs[i].asset).to.equal(configurationBefore.assetConfigs[i].asset);
        expect(assetConfigs[i].priceFeed).to.equal(configurationBefore.assetConfigs[i].priceFeed);
        expect(assetConfigs[i].borrowCollateralFactor).to.equal(roundFactor(configurationBefore.assetConfigs[i].borrowCollateralFactor));
        expect(assetConfigs[i].liquidateCollateralFactor).to.equal(roundFactor(configurationBefore.assetConfigs[i].liquidateCollateralFactor));
        expect(assetConfigs[i].liquidationFactor).to.equal(roundFactor(configurationBefore.assetConfigs[i].liquidationFactor));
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
