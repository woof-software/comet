import { expect } from 'chai';
import hre from 'hardhat';
import { HardhatRuntimeEnvironment } from 'hardhat/types';
import nock from 'nock';

import {
  Dog,
  ProxyAdmin,
  TransparentUpgradeableProxy,
} from '../../../build/types';

import { Cache } from '../Cache';
import { spider } from '../Spider';
import { RelationConfigMap } from '../RelationConfig';
import { objectFromMap } from '../Utils';
import { deploy } from '../Deploy';

interface TestContracts {
  finn: Dog;
  molly: Dog;
  spot: Dog;
  proxy: TransparentUpgradeableProxy;
  finnImpl: Dog;
  proxyAdmin: ProxyAdmin;
}

async function setupContracts(
  cache: Cache,
  hre: HardhatRuntimeEnvironment
): Promise<TestContracts> {
  const signers = await hre.ethers.getSigners();
  let proxyAdmin: ProxyAdmin = await deploy(
    'vendor/proxy/transparent/ProxyAdmin.sol',
    [signers[0].address],
    hre,
    { cache, network: 'test-network' }
  );

  let finnImpl: Dog = await deploy(
    'test/Dog.sol',
    ['finn:implementation', '0x0000000000000000000000000000000000000000', []],
    hre,
    { cache, network: 'test-network' }
  );

  let proxy: TransparentUpgradeableProxy = await deploy(
    'vendor/proxy/transparent/TransparentUpgradeableProxy.sol',
    [
      finnImpl.address,
      proxyAdmin.address,
      (
        await finnImpl.populateTransaction.initializeDog(
          'finn',
          finnImpl.address,
          []
        )
      ).data,
    ],
    hre,
    { cache, network: 'test-network' }
  );

  let molly: Dog = await deploy(
    'test/Dog.sol',
    ['molly', proxy.address, []],
    hre,
    { cache, network: 'test-network' }
  );

  let spot: Dog = await deploy(
    'test/Dog.sol',
    ['spot', proxy.address, []],
    hre,
    { cache, network: 'test-network' }
  );

  let finn = finnImpl.attach(proxy.address);

  await finn.addPup(molly.address);
  await finn.addPup(spot.address);

  return {
    finn,
    molly,
    spot,
    proxy,
    finnImpl,
    proxyAdmin,
  };
}

describe('Spider', () => {
  beforeEach(async () => {
    nock.disableNetConnect();
  });

  it('runs valid spider', async () => {
    let cache = new Cache('test-network', 'test-deployment');
    let { finn, molly, spot, finnImpl } = await setupContracts(cache, hre);

    let roots = new Map([['finn', finn.address]]);

    let relationConfig: RelationConfigMap = {
      finn: {
        delegates: {
          field: {
            slot: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
          },
        },
        relations: {
          father: {
            alias: '.name',
          },
          pups: {
            field: async (dog) => (await dog.callStatic.puppers()).map(({ pup }) => pup),
            alias: ['.name'],
          },
        },
      },
    };

    let { aliases, contracts } = await spider(cache, 'test-network', hre, relationConfig, roots);

    expect(objectFromMap(aliases)).to.eql({
      finn: finn.address,
      'finn:implementation': finnImpl.address,
      molly: molly.address,
      spot: spot.address,
      // TODO: Dictionary?
      // pups: [
      //   '0x0000000000000000000000000000000000000003',
      //   '0x0000000000000000000000000000000000000004',
      // ],
    });

    let check = {};
    for (let [alias, contract] of contracts) {
      // Just make sure these contracts are working, too.
      let name = contract.hasOwnProperty('name') ? await contract.name() : null;
      check[alias] = name ? name : contract.address;
    }
    expect(check).to.eql({
      finn: 'finn',
      'finn:implementation': 'finn:implementation',
      molly: 'molly',
      spot: 'spot',
    });
  });

  it('builds upon a previous crawl', async () => {
    const cache = new Cache('test-network', 'test-deployment');
    const { finn, finnImpl, molly } = await setupContracts(cache, hre);
    const relationConfig: RelationConfigMap = {
      finn: {
        delegates: {
          field: {
            slot: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
          },
        },
      },
      molly: {
        relations: {
          // reads what the previous crawl found
          grandfather: {
            field: async (_, context) => context.finn[0].address,
            alias: 'father',
          },
        },
      },
    };

    const previous = await spider(cache, 'test-network', hre, relationConfig, new Map([['finn', finn.address]]));
    const trace: string[] = [];
    const { roots, aliases, contracts } = await spider(
      cache,
      'test-network',
      hre,
      relationConfig,
      new Map([['molly', molly.address]]),
      (msg) => trace.push(String(msg)),
      previous
    );

    expect(objectFromMap(roots)).to.eql({ finn: finn.address, molly: molly.address });
    expect(objectFromMap(aliases)).to.eql({
      finn: finn.address,
      'finn:implementation': finnImpl.address,
      molly: molly.address,
      father: finn.address,
    });
    expect([...contracts.keys()]).to.have.members(['finn', 'finn:implementation', 'molly', 'father']);

    // the previous contracts are not crawled again, and the previous result is left alone
    expect(trace).to.have.lengthOf(2);
    expect([...previous.aliases.keys()]).to.eql(['finn', 'finn:implementation']);
    expect(Object.keys(previous.context)).to.have.members(['finn', 'finn:implementation']);
  });
});
