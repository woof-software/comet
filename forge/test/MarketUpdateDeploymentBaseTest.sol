pragma solidity ^0.8.15;

import "@forge-std/src/Vm.sol";
import "@comet-contracts/bridges/arbitrum/ArbitrumBridgeReceiver.sol";
import "@comet-contracts/marketupdates/MarketAdminPermissionChecker.sol";
import "@comet-contracts/CometWithExtendedAssetList.sol";
import "@comet-contracts/AssetList.sol";
import "@comet-contracts/test/assetList/AssetListFactory.sol";
import "@comet-contracts/test/CometFactoryWithExtendedAssetList.sol";
import "@comet-contracts/migration/ConfiguratorIntermediateOptimism.sol";
import "../script/marketupdates/helpers/GovernanceHelper.sol";
import "../script/marketupdates/helpers/MarketUpdateAddresses.sol";
import "../script/marketupdates/helpers/ChainAddresses.sol";
import "../script/marketupdates/helpers/MarketUpdateContractsDeployer.sol";
import "../script/marketupdates/helpers/BridgeHelper.sol";
import "@forge-std/src/console.sol";
import "forge-std/Test.sol";

abstract contract MarketUpdateDeploymentBaseTest is Test {

    /// @dev The target health factor every moved market is given. The live Configuration has no such field, so it
    ///      reads as zero, and a zero target makes the Comet constructor revert with TargetHealthFactorBelowMin
    uint64 internal constant TARGET_HEALTH_FACTOR = 1.05e18;

    IGovernorBravo public governorBravo = IGovernorBravo(MarketUpdateAddresses.GOVERNOR_BRAVO_PROXY_ADDRESS);

    // Forks a few blocks behind the latest one, which can still be reorged away or be missing on
    // some of the provider's nodes, failing the fork with "header for hash not found".
    function createSelectForkBehindHead(string memory chain, uint256 blocksBehind) internal {
        bytes memory head = vm.rpc(chain, "eth_blockNumber", "[]");
        uint256 headBlock = uint256(bytes32(head)) >> (256 - head.length * 8);
        vm.createSelectFork(chain, headBlock - blocksBehind);
    }

    function createMarketUpdateDeployment(Vm vm) public returns (MarketUpdateContractsDeployer.DeployedContracts memory) {
        bytes32 salt = keccak256(abi.encodePacked(vm.envOr("SALT", string("comet"))));
        ChainAddresses.Chain chain = ChainAddresses.getChainBasedOnChainId(1);
        ChainAddresses.ChainAddressesStruct memory chainAddresses = ChainAddresses.getChainAddresses(chain);

        MarketUpdateContractsDeployer.DeployedContracts memory deployedContracts = MarketUpdateContractsDeployer.deployContracts(
            vm,
            salt,
            chainAddresses.marketAdmin,
            chainAddresses.marketUpdatePauseGuardian,
            chainAddresses.marketUpdateProposalGuardian,
            chainAddresses.governorTimelockAddress
        );


        console.log("MarketUpdateTimelock: ", deployedContracts.marketUpdateTimelock);
        console.log("MarketUpdateProposer: ", deployedContracts.marketUpdateProposer);
        console.log("NewConfiguratorImplementation: ", deployedContracts.newConfiguratorImplementation);
        console.log("NewCometProxyAdmin: ", deployedContracts.newCometProxyAdmin);
        console.log("MarketAdminPermissionChecker: ", deployedContracts.marketAdminPermissionChecker);


        address proposalCreator = GovernanceHelper.getTopDelegates()[0];

        MarketUpdateAddresses.MarketUpdateAddressesStruct memory addresses = MarketUpdateAddresses.getAddressesForChain(
            ChainAddresses.Chain.ETHEREUM,
            deployedContracts,
            MarketUpdateAddresses.MARKET_UPDATE_MULTISIG_ADDRESS
        );

        uint256 proposalId = GovernanceHelper.createDeploymentProposal(vm, addresses, proposalCreator);

        GovernanceHelper.moveProposalToActive(vm, proposalId);

        GovernanceHelper.voteOnProposal(vm, proposalId, proposalCreator);

        GovernanceHelper.moveProposalToSucceed(vm, proposalId);

        governorBravo.queue(proposalId);

        GovernanceHelper.moveProposalToExecution(vm, proposalId);

        console.log("proposal state after execution: ", uint(governorBravo.state(proposalId)));

        return deployedContracts;
    }

    function createMarketUpdateDeploymentForL2(Vm vm, ChainAddresses.Chain chain) public returns (MarketUpdateContractsDeployer.DeployedContracts memory) {
        bytes32 salt = keccak256(abi.encodePacked(vm.envOr("SALT", string("comet"))));

        address localTimelock = ChainAddresses.getLocalTimelockAddress(chain);
        ChainAddresses.ChainAddressesStruct memory chainAddresses = ChainAddresses.getChainAddresses(chain);

        // Since the contacts are already deployed on Optimism, we will return the addresses
        if(chain == ChainAddresses.Chain.OPTIMISM) {
            console.log("Contacts are already deployed on Optimism so returning those addresses");
            return MarketUpdateContractsDeployer.DeployedContracts({
                marketUpdateTimelock: 0x81Bc6016Fa365bfE929a51Eec9217B441B598eC6,
                marketUpdateProposer: 0xB6Ef3AC71E9baCF1F4b9426C149d855Bfc4415F9,
                newConfiguratorImplementation: 0x371DB45c7ee248dAFf4Dc1FFB67A20faa0ecFE02,
                newCometProxyAdmin: 0x24D86Da09C4Dd64e50dB7501b0f695d030f397aF,
                marketAdminPermissionChecker: 0x62DD0452411113404cf9a7fE88A5E6E86f9B71a6
            });
        }

        MarketUpdateContractsDeployer.DeployedContracts memory deployedContracts = MarketUpdateContractsDeployer.deployContracts(
            vm,
            salt,
            chainAddresses.marketAdmin,
            chainAddresses.marketUpdatePauseGuardian,
            chainAddresses.marketUpdateProposalGuardian,
            localTimelock
        );


        console.log("MarketUpdateTimelock: ", deployedContracts.marketUpdateTimelock);
        console.log("MarketUpdateProposer: ", deployedContracts.marketUpdateProposer);
        console.log("NewConfiguratorImplementation: ", deployedContracts.newConfiguratorImplementation);
        console.log("NewCometProxyAdmin: ", deployedContracts.newCometProxyAdmin);
        console.log("MarketAdminPermissionChecker: ", deployedContracts.marketAdminPermissionChecker);


        MarketUpdateAddresses.MarketUpdateAddressesStruct memory addresses = MarketUpdateAddresses.getAddressesForChain(
            chain,
            deployedContracts,
            MarketUpdateAddresses.MARKET_UPDATE_MULTISIG_ADDRESS
        );

        GovernanceHelper.ProposalRequest memory proposalRequest = GovernanceHelper.createDeploymentProposalRequest(addresses);

        BridgeHelper.simulateMessageAndExecuteProposal(vm, chain, MarketUpdateAddresses.GOVERNOR_BRAVO_TIMELOCK_ADDRESS, proposalRequest);

        return deployedContracts;
    }

    // The live Configurator and Comets predate the asset list, so a market is moved onto it before it is redeployed:
    // its asset configs are migrated out of the Configuration, then it gets an asset list proxy owned by the new
    // proxy admin and a factory that builds Comets on that list
    function moveMarketToAssetList(
        address configuratorProxy,
        address cometProxy,
        MarketUpdateContractsDeployer.DeployedContracts memory deployedContracts
    ) internal {
        CometProxyAdminOptimism proxyAdmin = CometProxyAdminOptimism(deployedContracts.newCometProxyAdmin);
        ConfiguratorOptimism configurator = ConfiguratorOptimism(configuratorProxy);
        address proxyAdminOwner = proxyAdmin.owner();
        address governor = configurator.governor();
        address[] memory comets = new address[](1);
        comets[0] = cometProxy;

        address intermediate = address(new ConfiguratorIntermediateOptimism());
        vm.prank(proxyAdminOwner);
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(configuratorProxy)), intermediate);
        vm.prank(governor);
        ConfiguratorIntermediateOptimism(configuratorProxy).migrateAssetConfig(comets);
        vm.prank(proxyAdminOwner);
        proxyAdmin.upgrade(TransparentUpgradeableProxy(payable(configuratorProxy)), deployedContracts.newConfiguratorImplementation);

        address assetListFactory = address(new AssetListFactory(address(configurator)));
        address cometFactory = address(new CometFactoryWithExtendedAssetList());

        vm.startPrank(governor);
        configurator.setAssetListFactory(cometProxy, assetListFactory);
        // The market has no list yet and deployAssetList only redeploys an existing one, so the first implementation
        // comes straight from the factory
        address assetListImpl = AssetListFactory(assetListFactory).createAssetList(configurator.getImmutableAssetConfig(cometProxy));
        address assetList = address(new TransparentUpgradeableProxy(
            assetListImpl,
            address(proxyAdmin),
            abi.encodeCall(AssetList.initialize, (configurator.getStorageAssetConfig(cometProxy)))
        ));
        // setConfiguration sets the list proxy once, for a market that has none yet
        ConfiguratorOptimism.Configuration memory configuration = configurator.getConfiguration(cometProxy);
        configuration.assetList = assetList;
        configurator.setConfiguration(cometProxy, configuration);
        configurator.setFactory(cometProxy, cometFactory);
        configurator.setTargetHealthFactor(cometProxy, TARGET_HEALTH_FACTOR);
        vm.stopPrank();
    }

    function updateAndVerifySupplyKink(
        Vm vm,
        string memory marketName,
        address cometProxy,
        ChainAddresses.ChainAddressesStruct memory chainAddresses,
        MarketUpdateContractsDeployer.DeployedContracts memory deployedContracts
    ) public {
        address configuratorProxy = chainAddresses.configuratorProxyAddress;
        address cometProxyAdminNew = deployedContracts.newCometProxyAdmin;
        address marketUpdateProposer = deployedContracts.marketUpdateProposer;
        uint256 oldSupplyKinkBeforeGovernorUpdate = CometWithExtendedAssetList(payable(cometProxy)).supplyKink();
        uint256 newSupplyKinkByGovernorTimelock = 300000000000000000;

        moveMarketToAssetList(configuratorProxy, cometProxy, deployedContracts);

        assertEq(MarketAdminPermissionChecker(deployedContracts.marketAdminPermissionChecker).marketAdmin(), deployedContracts.marketUpdateTimelock);

        address[] memory targets = new address[](2);
        uint256[] memory values = new uint256[](2);
        string[] memory signatures = new string[](2);
        bytes[] memory calldatas = new bytes[](2);
        string memory description = string(abi.encodePacked("Proposal to update Supply Kink for ", marketName, " Market by Governor Timelock"));

        targets[0] = configuratorProxy;
        signatures[0] = "setSupplyKink(address,uint64)";
        calldatas[0] = abi.encode(cometProxy, newSupplyKinkByGovernorTimelock);

        targets[1] = cometProxyAdminNew;
        signatures[1] = "deployAndUpgradeTo(address,address)";
        calldatas[1] = abi.encode(configuratorProxy, cometProxy);

        GovernanceHelper.ProposalRequest memory proposalRequest = GovernanceHelper.ProposalRequest({
            targets: targets,
            values: values,
            signatures: signatures,
            calldatas: calldatas
        });

        GovernanceHelper.createProposalAndPass(vm, proposalRequest, description);

        // check the new kink value
        uint256 newSupplyKinkAfterGovernorUpdate = CometWithExtendedAssetList(payable(cometProxy)).supplyKink();
        assert(newSupplyKinkAfterGovernorUpdate == newSupplyKinkByGovernorTimelock);

        // Setting new Supply Kink using Market Admin
        uint256 oldSupplyKinkBeforeMarketAdminUpdate = CometWithExtendedAssetList(payable(cometProxy)).supplyKink();
        uint256 newSupplyKinkByMarketAdmin = 400000000000000000;

        assert(oldSupplyKinkBeforeMarketAdminUpdate != newSupplyKinkByMarketAdmin);

        calldatas[0] = abi.encode(cometProxy, newSupplyKinkByMarketAdmin);

        description = string(abi.encodePacked("Proposal to update Supply Kink for ", marketName, " Market by Market Admin"));
        GovernanceHelper.createAndPassMarketUpdateProposal(vm, chainAddresses.marketAdmin, proposalRequest, description, marketUpdateProposer);

        uint256 newSupplyKinkAfterMarketAdminUpdate = CometWithExtendedAssetList(payable(cometProxy)).supplyKink();
        assert(newSupplyKinkAfterMarketAdminUpdate == newSupplyKinkByMarketAdmin);
    }

    function updateAndVerifySupplyKinkInL2(
        Vm vm,
        string memory marketName,
        ChainAddresses.Chain chain,
        address cometProxy,
        MarketUpdateContractsDeployer.DeployedContracts memory deployedContracts
    ) public {

        ChainAddresses.ChainAddressesStruct memory chainAddresses = ChainAddresses.getChainAddresses(chain);

        address configuratorProxy = chainAddresses.configuratorProxyAddress;
        address cometProxyAdminNew = deployedContracts.newCometProxyAdmin;
        address marketUpdateProposer = deployedContracts.marketUpdateProposer;

        uint256 oldSupplyKinkBeforeGovernorUpdate = CometWithExtendedAssetList(payable(cometProxy)).supplyKink();
        uint256 newSupplyKinkByGovernorTimelock = 300000000000000000;

        assert(oldSupplyKinkBeforeGovernorUpdate != newSupplyKinkByGovernorTimelock);

        // Optimism runs on the contracts already deployed there, which predate the asset list
        if (chain != ChainAddresses.Chain.OPTIMISM) moveMarketToAssetList(configuratorProxy, cometProxy, deployedContracts);

        address[] memory targets = new address[](2);
        uint256[] memory values = new uint256[](2);
        string[] memory signatures = new string[](2);
        bytes[] memory calldatas = new bytes[](2);
        string memory description = string(abi.encodePacked("Proposal to update Supply Kink for ", marketName, " Market by Governor Timelock"));

        targets[0] = configuratorProxy;
        signatures[0] = "setSupplyKink(address,uint64)";
        calldatas[0] = abi.encode(cometProxy, newSupplyKinkByGovernorTimelock);

        targets[1] = cometProxyAdminNew;
        signatures[1] = "deployAndUpgradeTo(address,address)";
        calldatas[1] = abi.encode(configuratorProxy, cometProxy);

        GovernanceHelper.ProposalRequest memory proposalRequest = GovernanceHelper.ProposalRequest({
            targets: targets,
            values: values,
            signatures: signatures,
            calldatas: calldatas
        });

        BridgeHelper.simulateMessageAndExecuteProposal(vm, chain, MarketUpdateAddresses.GOVERNOR_BRAVO_TIMELOCK_ADDRESS, proposalRequest);

        // check the new kink value
        uint256 newSupplyKinkAfterGovernorUpdate = CometWithExtendedAssetList(payable(cometProxy)).supplyKink();
        assert(newSupplyKinkAfterGovernorUpdate == newSupplyKinkByGovernorTimelock);

        // Setting new Supply Kink using Market Admin
        uint256 oldSupplyKinkBeforeMarketAdminUpdate = CometWithExtendedAssetList(payable(cometProxy)).supplyKink();
        uint256 newSupplyKinkByMarketAdmin = 400000000000000000;

        assert(oldSupplyKinkBeforeMarketAdminUpdate != newSupplyKinkByMarketAdmin);

        calldatas[0] = abi.encode(cometProxy, newSupplyKinkByMarketAdmin);

        description = string(abi.encodePacked("Proposal to update Supply Kink for ", marketName, " Market by Market Admin"));
        GovernanceHelper.createAndPassMarketUpdateProposalL2(vm, chainAddresses.marketAdmin, proposalRequest, description, marketUpdateProposer);

        uint256 newSupplyKinkAfterMarketAdminUpdate = CometWithExtendedAssetList(payable(cometProxy)).supplyKink();
        assert(newSupplyKinkAfterMarketAdminUpdate == newSupplyKinkByMarketAdmin);
    }
}
