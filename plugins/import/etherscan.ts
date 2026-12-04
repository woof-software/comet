import axios from 'axios';
import { networkConfigs } from '../../hardhat.config';

export interface Result {
  status: string;
  message: string;
  result: string;
}

// Updated because of Etherscan V2 update. Not tested and could lead to issues
export function getEtherscanApiUrl(network: string): string {
  const chainId = networkConfigs.find(config => config.network.toLowerCase() === network.toLowerCase())?.chainId;

  if (!chainId) {
    throw new Error(`Unknown etherscan API host for network ${network}`);
  }

  return `https://api.etherscan.io/v2/api?chainid=${chainId}`;
}

export function getEtherscanUrl(network: string): string {
  let host = {
    mainnet: 'etherscan.io',
    polygon: 'polygonscan.com',
    arbitrum: 'arbiscan.io',
    base: 'basescan.org',
    optimism: 'optimistic.etherscan.io',
    mantle: 'mantlescan.xyz',
    linea: 'lineascan.build',
    ronin: 'explorer-kintsugi.roninchain.com/v2/2020',
    scroll: 'scrollscan.com'
  }[network];

  if (!host) {
    throw new Error(`Unknown etherscan host for network ${network}`);
  }

  return `https://${host}`;
}

export function getEtherscanApiKey(network: string, i = 0): string {
  // Primary key for each network
  const primaryKeys = {
    mainnet: process.env.ETHERSCAN_KEY,
    polygon: process.env.ETHERSCAN_KEY_FOR_POLYGON,
    arbitrum: process.env.ETHERSCAN_KEY_FOR_ARBITRUM,
    base: process.env.ETHERSCAN_KEY_FOR_BASE,
    optimism: process.env.ETHERSCAN_KEY_FOR_OPTIMISM,
    mantle: process.env.ETHERSCAN_KEY,
    scroll: process.env.ETHERSCAN_KEY,
    linea: process.env.ETHERSCAN_KEY_FOR_LINEA,
  };

  const keys = [...new Set([
    primaryKeys[network],
    process.env.ETHERSCAN_KEY,
    process.env.ETHERSCAN_KEY_FOR_POLYGON,
    process.env.ETHERSCAN_KEY_FOR_ARBITRUM,
    process.env.ETHERSCAN_KEY_FOR_BASE,
    process.env.ETHERSCAN_KEY_FOR_OPTIMISM,
    process.env.ETHERSCAN_KEY_FOR_LINEA
  ].filter(Boolean))];

  if (!keys.length) {
    throw new Error(`No etherscan API keys configured for network ${network}`);
  }
  return keys[i % keys.length];
}

export async function get(url, data, signal?: AbortSignal) {
  const res = (await axios.get(url, { params: data, signal }))['data'];
  return res;
}

export async function post(url, data) {
  const res = (await axios.post(url, data))['data'];
  return res;
}
