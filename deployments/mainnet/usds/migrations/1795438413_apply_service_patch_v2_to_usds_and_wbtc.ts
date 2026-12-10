import { expect } from 'chai';
import { DeploymentManager } from '../../../../plugins/deployment_manager/DeploymentManager';
import { migration } from '../../../../plugins/deployment_manager/Migration';
import { proposal, ProposalAction } from '../../../../src/deploy';
import { getSignerForProposal } from '../../../../scenario/utils';
import { Contract } from 'ethers';

const USDS_COMET = '0x5D409e56D886231aDAf00c8775665AD0f9897b56';
const WBTC_COMET = '0xe85Dc543813B8c2CFEaAc371517b925a166a9293';

const COMET_PROXY_ADMIN = '0x6eAB7C2e26333037754C5EB53230CC15F2Fa6ff0';
const USDS_ASSET_LIST = '0xF6Be9b283aa5fc00dbC6beF56842C7e7AE0C761d';
const WBTC_ASSET_LIST = '0xD1BAb300A0ee5Df7f3eDd274955fCC461Cb0d8A3';
const USDS_COMET_EXT = '0x218C02cDBcb1F5dcF3945D58Ffc4565190fa5274';
const WBTC_COMET_EXT = '0x7903344fB8fe6dAdeE36bdb8d3A2bBa6cfb342f6';

export default migration('1795438413_apply_service_patch_v2_to_usds_and_wbtc', {
  async prepare() {
    return {};
  },

  async enact(deploymentManager: DeploymentManager, govDeploymentManager: DeploymentManager) {
    const trace = deploymentManager.tracer();
    const { governor, configurator } = await deploymentManager.getContracts();
    // The previous proposal is still live in simulations, so it is proposed by another signer
    const signer = await getSignerForProposal(deploymentManager, govDeploymentManager);
    const cometAdmin = await deploymentManager.hre.ethers.getContractAt('CometProxyAdmin', COMET_PROXY_ADMIN);

    const mainnetActions: ProposalAction[] = [
      // 1. Deploy and upgrade cUSDSv3 to the new implementation
      {
        contract: cometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, USDS_COMET],
      },
      // 2. Deploy and upgrade cWBTCv3 to the new implementation
      {
        contract: cometAdmin,
        signature: 'deployAndUpgradeTo(address,address)',
        args: [configurator.address, WBTC_COMET],
      },
    ];

    const description = `# Apply the Service Patch V2 to cUSDSv3 and cWBTCv3 on Mainnet

## Proposal summary

Woof proposes applying the service patch V2 to the cUSDSv3 and cWBTCv3 markets on Mainnet. A [previous proposal](<>) moved all Mainnet markets to the new Configurator and CometProxyAdmin, and set the new asset list, factories and extension delegate for each market. This proposal deploys the new Comet implementation for cUSDSv3 and cWBTCv3 and upgrades them to it, so they start using the upgradeable asset list.

This proposal takes the governance steps recommended and necessary to update Compound III markets. Simulations have confirmed the market's readiness, as much as possible, using the [Comet scenario suite](https://github.com/compound-finance/comet/tree/main/scenario).

Further detailed information can be found on the corresponding [proposal pull request](https://github.com/Compound-Foundation/comet/pull/42) and [forum discussion](https://www.comp.xyz/t/comet-v3-service-patch-2-v1-2-2/8326).

### Audit

The Service Patch V2 update and the Bytecode Repository Update have been audited by Certora and full reports can be found here:

- [Certora Comet Service Patch V2 Audit](https://certora.cdn.prismic.io/certora/tdgONoeH6hjany_f_Certora-CompoundSP2Updates-FinalReport.pdf)
- [Certora Bytecode Repository Update Audit](https://certora.cdn.prismic.io/certora/UmlJY_o6uqaFL_KM_Certora-CompoundBytecodeRepo-PR%2312-FinalReport.pdf)


## Proposal Actions

The first action deploys and upgrades cUSDSv3 to the new implementation.

The second action deploys and upgrades cWBTCv3 to the new implementation.
`;
    const txn = await deploymentManager.retry(async () =>
      trace(
        await governor.connect(signer).propose(...(await proposal(mainnetActions, description)))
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
    const cometAdmin = await ethers.getContractAt('CometProxyAdmin', COMET_PROXY_ADMIN);
    const signer = await deploymentManager.getSigner();
    const preMigrationBlockTag = { blockTag: preMigrationBlockNumber };

    const cometAbi = [
      'function assetList() external view returns (address)',
      'function extensionDelegate() external view returns (address)',
    ];

    // cUSDSv3
    const usdsAssetList = await ethers.getContractAt('AssetList', USDS_ASSET_LIST);
    const usdsComet = await ethers.getContractAt('CometInterface', USDS_COMET);
    const usdsCometWithAssetList = new Contract(USDS_COMET, cometAbi, signer);

    expect(await cometAdmin.getProxyImplementation(USDS_COMET))
      .to.not.equal(await cometAdmin.getProxyImplementation(USDS_COMET, preMigrationBlockTag));
    expect(await usdsCometWithAssetList.assetList()).to.equal(USDS_ASSET_LIST);
    expect(await usdsCometWithAssetList.extensionDelegate()).to.equal(USDS_COMET_EXT);

    const usdsNumAssets = await usdsComet.numAssets();
    expect(usdsNumAssets).to.equal(await usdsAssetList.numAssets());
    expect(usdsNumAssets).to.equal(await usdsComet.numAssets(preMigrationBlockTag));
    for (let i = 0; i < usdsNumAssets; i++) {
      const before = await usdsComet.getAssetInfo(i, preMigrationBlockTag);
      const after = await usdsComet.getAssetInfo(i);
      expect(after.asset).to.equal(before.asset);
      expect(after.priceFeed).to.equal(before.priceFeed);
      expect(after.scale).to.equal(before.scale);
      expect(after.borrowCollateralFactor).to.equal(before.borrowCollateralFactor);
      expect(after.liquidateCollateralFactor).to.equal(before.liquidateCollateralFactor);
      expect(after.liquidationFactor).to.equal(before.liquidationFactor);
      // The old list rounded supply caps to whole tokens
      expect(after.supplyCap.div(after.scale).mul(after.scale)).to.equal(before.supplyCap);
    }

    // cWBTCv3
    const wbtcAssetList = await ethers.getContractAt('AssetList', WBTC_ASSET_LIST);
    const wbtcComet = await ethers.getContractAt('CometInterface', WBTC_COMET);
    const wbtcCometWithAssetList = new Contract(WBTC_COMET, cometAbi, signer);

    expect(await cometAdmin.getProxyImplementation(WBTC_COMET))
      .to.not.equal(await cometAdmin.getProxyImplementation(WBTC_COMET, preMigrationBlockTag));
    expect(await wbtcCometWithAssetList.assetList()).to.equal(WBTC_ASSET_LIST);
    expect(await wbtcCometWithAssetList.extensionDelegate()).to.equal(WBTC_COMET_EXT);

    const wbtcNumAssets = await wbtcComet.numAssets();
    expect(wbtcNumAssets).to.equal(await wbtcAssetList.numAssets());
    expect(wbtcNumAssets).to.equal(await wbtcComet.numAssets(preMigrationBlockTag));
    for (let i = 0; i < wbtcNumAssets; i++) {
      const before = await wbtcComet.getAssetInfo(i, preMigrationBlockTag);
      const after = await wbtcComet.getAssetInfo(i);
      expect(after.asset).to.equal(before.asset);
      expect(after.priceFeed).to.equal(before.priceFeed);
      expect(after.scale).to.equal(before.scale);
      expect(after.borrowCollateralFactor).to.equal(before.borrowCollateralFactor);
      expect(after.liquidateCollateralFactor).to.equal(before.liquidateCollateralFactor);
      expect(after.liquidationFactor).to.equal(before.liquidationFactor);
      // The old list rounded supply caps to whole tokens
      expect(after.supplyCap.div(after.scale).mul(after.scale)).to.equal(before.supplyCap);
    }
  },
});
