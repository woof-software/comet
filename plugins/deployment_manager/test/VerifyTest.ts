import hre from 'hardhat';
import { HardhatRuntimeEnvironment } from 'hardhat/types';
import * as fs from 'fs';
import * as path from 'path';
import { verifyContract } from '../Verify';
import { deployBuild } from '../Deploy';
import { buildToken, faucetTokenBuildFile, tokenArgs } from './DeployHelpers';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici';

export async function withVerifyMock(hre: HardhatRuntimeEnvironment, verify: () => Promise<void>) {
  const mockAgent = new MockAgent();
  const solcList = JSON.parse(fs.readFileSync(path.join(__dirname, './SolcList.json'), 'utf8'));

  const solcMockPool = mockAgent.get('https://solc-bin.ethereum.org');
  const etherscanMockPool = mockAgent.get('https://api-goerli.etherscan.io');

  solcMockPool.intercept({
    path: '/bin/list.json',
    method: 'GET'
  }).reply(200, solcList);

  etherscanMockPool.intercept({
    path: '/api',
    method: 'POST',
    body: /action=verifysourcecode/
  }).reply(200, {
    status: 1,
    message: 'OK',
    result: 'MYGUID',
  });

  etherscanMockPool.intercept({
    path: '/api',
    method: 'GET',
    query: {
      apikey: 'GOERLI_KEY',
      module: 'contract',
      action: 'checkverifystatus',
      guid: 'MYGUID',
    }
  }).reply(200, {
    status: 1,
    message: 'OK',
    result: 'Pass - Verified',
  });

  // Hardhat Etherscan now checks to see if a contract is already verified before verifying it
  etherscanMockPool.intercept({
    path: /api\?action=getsourcecode.*/,
    method: 'GET',
  }).reply(200, {
    status: 1,
    message: 'OK',
    result: 'Source code not found',
  });

  const dispatcher = getGlobalDispatcher();
  const { name, provider } = hre.network;
  const { apiKey } = hre.config.etherscan;
  const { run } = hre;
  const { send } = provider;
  const taskRunner = hre as { run: typeof hre.run };
  try {
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
    // The Etherscan plugin probes the Goerli name and chain ID.
    hre.config.etherscan.apiKey = { goerli: 'GOERLI_KEY' };
    hre.network.name = 'goerli';
    provider.send = (...args) => args.length === 1 && args[0] === 'eth_chainId'
      ? Promise.resolve(5)
      : send.apply(provider, args);

    // The test already uses compiled artifacts. Skip the verification task's project compile.
    taskRunner.run = (taskIdentifier, taskArguments, ...rest) =>
      run.call(hre, taskIdentifier, taskIdentifier === 'verify:verify'
        ? { ...taskArguments, noCompile: true }
        : taskArguments, ...rest);

    await verify();
  } finally {
    taskRunner.run = run;
    provider.send = send;
    hre.network.name = name;
    hre.config.etherscan.apiKey = apiKey;
    setGlobalDispatcher(dispatcher);
    await mockAgent.close();
  }
}

describe('Verify', () => {
  describe('via artifacts', () => {
    it('verify from artifacts [success]', async () => {
      await withVerifyMock(hre, async () => {
        const token = await buildToken();
        await verifyContract(
          { via: 'artifacts', address: token.address, constructorArguments: tokenArgs },
          hre,
          true
        );
      });
    });
  });

  describe('via buildfile', () => {
    it('verify from build file', async () => {
      await withVerifyMock(hre, async () => {
        const contract = await deployBuild(faucetTokenBuildFile, tokenArgs, hre, { network: 'test-network' });
        await verifyContract(
          { via: 'buildfile', contract, buildFile: faucetTokenBuildFile, deployArgs: tokenArgs },
          hre,
          true
        );
      });
    });
  });
});
