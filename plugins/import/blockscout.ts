import 'dotenv/config';

const BLOCKSCOUT_HOSTS: { [network: string]: string } = {
  mainnet: 'eth.blockscout.com',
  optimism: 'optimism.blockscout.com',
  base: 'base.blockscout.com',
  arbitrum: 'arbitrum.blockscout.com',
  unichain: 'unichain.blockscout.com',
  scroll: 'scrollscan.com',
  ronin: 'explorer.roninchain.com',
  polygon: 'polygon.blockscout.com',
};

export function hasBlockscout(network: string): boolean {
  return network in BLOCKSCOUT_HOSTS;
}

export function getBlockscoutUrl(network: string): string {
  const host = BLOCKSCOUT_HOSTS[network];
  if (!host) {
    throw new Error(`Unknown blockscout host for network ${network}`);
  }
  return `https://${host}`;
}

export function getBlockscoutApiUrl(network: string): string {
  return `${getBlockscoutUrl(network)}/api`;
}

export function getBlockscoutApiKey(network: string): string | undefined {
  return {
    unichain: process.env.UNICHAIN_BLOCKSCOUT_API_KEY,
  }[network] || undefined;
}

export function getBlockscoutRPCUrl(network: string): string {
  const url = {
    mainnet: process.env.MAINNET_QUICKNODE_LINK,
    optimism: process.env.OPTIMISM_QUICKNODE_LINK,
    base: process.env.BASE_QUICKNODE_LINK,
    arbitrum: process.env.ARBITRUM_QUICKNODE_LINK,
    unichain: process.env.UNICHAIN_QUICKNODE_LINK,
    scroll: 'https://scroll-mainnet.gateway.tenderly.co',
    ronin: process.env.RONIN_QUICKNODE_LINK,
    polygon: process.env.POLYGON_QUICKNODE_LINK,
  }[network];
  if (!url) {
    throw new Error(`Unknown blockscout RPC host for network ${network}`);
  }
  return url;
}
