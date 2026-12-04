import assert from 'assert';
import { expect } from 'chai';
import type { HardhatRuntimeEnvironment } from 'hardhat/types';
import { buildToken, deploy, deployBuild, faucetTokenBuildFile, tokenArgs, hre } from './DeployHelpers';

// TODO: Test verify
// TODO: Test caching

describe('Deploy', () => {
  it('deploy', async () => {
    let token = await buildToken();
    expect(await token.symbol()).to.equal('TEST');
  });

  it('retries verification at the same address without redeploying', async () => {
    const [signer] = await hre.ethers.getSigners();
    const initialNonce = await signer.getTransactionCount();
    const verifiedAddresses: string[] = [];
    const verificationHre: HardhatRuntimeEnvironment = {
      ...hre,
      run: async (task, args, subtaskArgs) => {
        if (task !== 'verify:verify') return hre.run(task, args, subtaskArgs);

        verifiedAddresses.push(args?.address);
        if (verifiedAddresses.length === 1) {
          throw new Error('The HTTP server response is not ok. Status code: 503 Response text: unavailable');
        }
      },
    };

    const contract = await deploy('test/FaucetToken.sol', tokenArgs, verificationHre, {
      network: 'test-network',
      connect: signer,
      verificationStrategy: 'eager',
      raiseOnVerificationFailure: true,
    });

    expect(verifiedAddresses).to.deep.equal([contract.address, contract.address]);
    expect(await signer.getTransactionCount()).to.equal(initialNonce + 1);
  });

  it('deployBuild', async () => {
    let token = await deployBuild(faucetTokenBuildFile, tokenArgs, hre, { network: 'test-network' });
    expect(await token.symbol()).to.equal('TEST');
  });

  it('rejects lazy verification without a cache before sending a deployment', async () => {
    const [signer] = await hre.ethers.getSigners();
    const initialNonce = await signer.getTransactionCount();
    const options = { network: 'test-network', connect: signer, verificationStrategy: 'lazy' as const };

    await assert.rejects(deploy('test/FaucetToken.sol', tokenArgs, hre, options), /Lazy verification requires a cache/);
    await assert.rejects(deployBuild(faucetTokenBuildFile, tokenArgs, hre, options), /Lazy verification requires a cache/);
    expect(await signer.getTransactionCount()).to.equal(initialNonce);
  });
});
