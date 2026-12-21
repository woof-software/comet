// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.15;

import { Test } from "forge-std/Test.sol";
import { CometProxyAdmin } from "@comet-contracts/CometProxyAdmin.sol";
import { Configurator } from "@comet-contracts/Configurator.sol";

/**
 * @dev The live Configurator and Comet proxies of every chain the fork tests run on, taken from the
 *      roots.json files in deployments/. A chain can have several Configurators: mainnet's institutional_usdc
 *      market has its own, with the Optimism storage layout
 */
contract ForkBase is Test {
    uint256 internal constant MAINNET = 1;
    uint256 internal constant OPTIMISM = 10;
    uint256 internal constant BASE = 8453;
    uint256 internal constant ARBITRUM = 42161;

    /// @dev A live Configurator proxy, the Comet proxies it manages, and whether it has the ConfiguratorStorageOptimism
    ///      layout. That layout has marketAdminPermissionChecker where the mainnet one has assetConfigs, so it must be
    ///      migrated with the Optimism Intermediate/final pair
    struct ForkMarkets {
        address configurator;
        address[] comets;
        bool hasMarketAdminLayout;
    }

    mapping(uint256 => ForkMarkets[]) internal forkMarkets;

    /// @dev EIP-1967 slot holding a proxy's admin
    bytes32 internal constant ADMIN_SLOT = 0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103;

    /// @dev The live Configurator proxy being upgraded
    address internal proxy;
    /// @dev The same proxy as the final Configurator. Configurator and ConfiguratorOptimism share every function the
    ///      upgrade tests use, so one type serves both
    Configurator internal configurator;
    /// @dev The live Comet proxies of that Configurator
    address[] internal cometList;
    /// @dev The governor of the live Configurator, also the Configuration's governor
    address internal governor;

    constructor() {
        ForkMarkets storage markets;

        markets = forkMarkets[MAINNET].push();
        markets.configurator = 0x316f9708bB98af7dA9c68C1C3b5e79039cD336E3;
        markets.comets.push(0xc3d688B66703497DAA19211EEdff47f25384cdc3); // usdc
        markets.comets.push(0x5D409e56D886231aDAf00c8775665AD0f9897b56); // usds
        markets.comets.push(0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840); // usdt
        markets.comets.push(0xe85Dc543813B8c2CFEaAc371517b925a166a9293); // wbtc
        markets.comets.push(0xA17581A9E3356d9A858b789D68B4d866e593aE94); // weth
        markets.comets.push(0x3D0bb1ccaB520A66e607822fC55BC921738fAFE3); // wsteth

        markets = forkMarkets[MAINNET].push();
        markets.configurator = 0xd61c0169e931381fb3cC4B40316805333808c1Fa;
        markets.comets.push(0x207158a267CBD2598BB3d611D8CBdEE2709F2F8C); // institutional_usdc
        markets.hasMarketAdminLayout = true;

        markets = forkMarkets[ARBITRUM].push();
        markets.configurator = 0xb21b06D71c75973babdE35b49fFDAc3F82Ad3775;
        markets.comets.push(0xA5EDBDD9646f8dFF606d7448e414884C7d905dCA); // usdc.e
        markets.comets.push(0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf); // usdc
        markets.comets.push(0xd98Be00b5D27fc98112BdE293e487f8D4cA57d07); // usdt
        markets.comets.push(0x6f7D514bbD4aFf3BcD1140B7344b32f063dEe486); // weth

        markets = forkMarkets[BASE].push();
        markets.configurator = 0x45939657d1CA34A8FA39A924B71D28Fe8431e581;
        markets.comets.push(0x784efeB622244d2348d4F2522f8860B96fbEcE89); // aero
        markets.comets.push(0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf); // usdbc
        markets.comets.push(0xb125E6687d4313864e53df431d5425969c15Eb2F); // usdc
        markets.comets.push(0x2c776041CCFe903071AF44aa147368a9c8EEA518); // usds
        markets.comets.push(0x46e6b214b524310239732D51387075E0e70970bf); // weth

        markets = forkMarkets[OPTIMISM].push();
        markets.configurator = 0x84E93EC6170ED630f5ebD89A1AAE72d4F63f2713;
        markets.comets.push(0x2e44e174f7D53F0212823acC11C01A11d58c5bCB); // usdc
        markets.comets.push(0x995E394b8B2437aC8Ce61Ee0bC610D617962B214); // usdt
        markets.comets.push(0xE36A30D249f7761327fd973001A32010b521b6Fd); // weth
        markets.hasMarketAdminLayout = true;
    }

    /// @dev Creates and selects a fork from an rpc alias in foundry.toml, then returns that chain's Configurators and Comets
    function createFork(string memory rpc) internal returns (ForkMarkets[] memory markets) {
        vm.createSelectFork(rpc);
        markets = forkMarkets[block.chainid];
        require(markets.length != 0, "no markets for this chain");
    }

    /// @dev Points the upgrade at one live Configurator and its Comets
    function selectMarkets(ForkMarkets memory markets) internal {
        proxy = markets.configurator;
        cometList = markets.comets;
        configurator = Configurator(proxy);
        governor = configurator.governor();
    }

    /// @dev The proxy admin of a live proxy, read from its EIP-1967 admin slot
    function adminOf(address proxyAddress) internal view returns (CometProxyAdmin) {
        return CometProxyAdmin(address(uint160(uint256(vm.load(proxyAddress, ADMIN_SLOT)))));
    }
}
