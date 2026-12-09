import hre from 'hardhat';

export async function setupFork(blockNumber?: number, jsonRpcUrl?: string) {
  const mainnet = hre.config.networks.mainnet;
  if (mainnet?.type !== 'http') {
    throw new Error('The mainnet network must use HTTP to create a fork');
  }

  return hre.network.create({
    network: 'hardhat',
    override: {
      chainId: mainnet.chainId,
      forking: {
        enabled: true,
        url: jsonRpcUrl ?? await mainnet.url.get(),
        ...(blockNumber === undefined ? {} : { blockNumber: BigInt(blockNumber) }),
      },
    },
  });
}
