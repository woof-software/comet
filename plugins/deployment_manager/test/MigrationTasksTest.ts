import assert from 'assert';
import hre from 'hardhat';

describe('Migration CLI', () => {
  for (const task of ['migrate', 'deploy_and_migrate']) {
    for (const flag of ['tenderly', 'tenderlyVnet']) {
      it(`rejects ${task} with ${flag} before accessing the network`, async () => {
        const provider = hre.network.provider;
        const send = provider.send;
        provider.send = async () => { throw new Error('Unexpected RPC call'); };
        try {
          await assert.rejects(hre.run(task, {
            migration: 'unused',
            deployment: 'unused',
            enact: true,
            [flag]: true,
          }), /Tenderly requires --simulate/);
        } finally {
          provider.send = send;
        }
      });
    }
  }
});
