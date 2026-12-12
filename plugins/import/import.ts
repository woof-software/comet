import { providers } from 'ethers';
import { get, getChainId, getEtherscanApiKey, getEtherscanApiUrl, getEtherscanUrl, MAX_KEY_ROTATIONS } from './etherscan';
import { getBlockscoutApiKey, getBlockscoutApiUrl, getBlockscoutRPCUrl, getBlockscoutUrl, hasBlockscout } from './blockscout';
import { debug, retry } from '../deployment_manager/Utils';

/**
 * Copied from Saddle import with some small modifications.
 *
 * See docs/contract-import.md for the fetch waterfall this file implements: Blockscout
 * V2 -> Blockscout V1 (legacy) -> Sourcify -> Etherscan, first success wins. The archive
 * and local-cache steps before all of this live in deployment_manager/Import.ts instead,
 * since they resolve straight to a finished BuildFile rather than raw source data.
 */

// Prefixes a DEBUG log with the (network, address) it's about, so output interleaved
// across many contracts during a spider crawl stays attributable to one lookup.
export function trace(network: string, address: string, ...args: any[]) {
  debug(`[${network} ${address}]`, ...args);
}

// Thrown by every step for "definitively not verified here" - distinguishes that from a
// transient error so the waterfall can skip straight to the next step without retrying.
const NOT_VERIFIED = 'Contract source code not verified';

export function isNotVerified(e: any): boolean {
  return !!e?.message?.includes(NOT_VERIFIED);
}

function strip0x(hex: string | undefined): string | undefined {
  return hex?.replace(/^0x/, '');
}

// The normalized shape every source step returns
interface SourceData {
  source: string;
  abi: object;
  contract: string;
  compiler: string;
  optimized: boolean;
  optimizationRuns: number;
  constructorArgs: string;
  creationCode?: string;
}

type CreationCodeStrategy = (network: string, address: string) => Promise<string>;

/* ---------- Creation code ---------- */

// txlist's first entry is only the creation tx when an EOA deployed the contract; for a
// factory deployment it is some later call, whose input is not creation code.
async function pullCreationTx(network: string, address: string, apiUrl: string, apikey: string | undefined) {
  trace(network, address, `Attempting to pull Contract Creation code from first tx at ${apiUrl}`);
  const { result } = await get(apiUrl, {
    module: 'account',
    action: 'txlist',
    address,
    startblock: 0,
    endblock: 99999999,
    page: 1,
    offset: 10,
    sort: 'asc',
    apikey,
  });
  const tx = Array.isArray(result) ? result[0] : undefined;
  if (tx?.contractAddress?.toLowerCase() !== address.toLowerCase() || !tx.input) {
    throw new Error(`Unable to find Contract Creation tx at ${apiUrl}`);
  }
  return tx.input;
}

const pullCreationTxFromBlockscout: CreationCodeStrategy = (network, address) =>
  pullCreationTx(network, address, getBlockscoutApiUrl(network), getBlockscoutApiKey(network));

const pullCreationTxFromEtherscan = (i: number): CreationCodeStrategy => (network, address) =>
  pullCreationTx(network, address, getEtherscanApiUrl(network), getEtherscanApiKey(network, i));

/**
 * @description Does not work for 0x566511a1A09561e2896F8c0fD77E8544E59bFDB0 as etherscan starts using some firewall
 */
async function scrapeCreationCodeFromEtherscan(network: string, address: string) {
  const url = `${getEtherscanUrl(network)}/address/${address}#code`;
  trace(network, address, `Attempting to scrape Contract Creation code at ${url}`);
  const page = <string>await get(url, {});
  const match = page.match(/<div id=['"]verifiedbytecode2['"]>\s*([0-9a-fA-F]*)\s*<\/div>/);
  if (!match) {
    throw new Error(/request throttled|try again later/i.test(page)
      ? `Request throttled: ${url}`
      : `Failed to pull deployed contract code from Etherscan: ${url}`);
  }
  return match[1];
}

async function pullCreationCodeFromSourcify(network: string, address: string) {
  const url = sourcifyUrl(network, address);
  trace(network, address, `Attempting to pull Contract Creation code from ${url}`);
  const result = await get(url, { fields: 'creationBytecode' });
  const code = result?.creationBytecode?.onchainBytecode;
  if (!code) {
    throw new Error(`Unable to find Contract Creation code at ${url}`);
  }
  return code;
}

// eth_getCode returns runtime, not creation, code: only a last resort so ABI-only imports
// still resolve. Deploying from such a build file reverts.
async function getRuntimeCodeFromEtherscan(network: string, address: string) {
  const { result } = await get(getEtherscanApiUrl(network), {
    module: 'proxy',
    action: 'eth_getCode',
    address,
    apikey: getEtherscanApiKey(network),
  });
  if (!result) {
    throw new Error(`Unable to find Contract code from Etherscan API for ${address}`);
  }
  return result;
}

async function getRuntimeCodeFromRPC(network: string, address: string) {
  const provider = new providers.StaticJsonRpcProvider(getBlockscoutRPCUrl(network));
  return provider.send('eth_getCode', [address, 'latest']);
}

// Real creation-code sources strictly before the runtime-code fallbacks
const blockscoutCreationCode: CreationCodeStrategy[] = [
  pullCreationTxFromBlockscout,
  pullCreationCodeFromSourcify,
  getRuntimeCodeFromRPC,
];

const etherscanCreationCode: CreationCodeStrategy[] = [
  ...Array.from({ length: MAX_KEY_ROTATIONS }, (_, i) => pullCreationTxFromEtherscan(i)),
  scrapeCreationCodeFromEtherscan,
  pullCreationCodeFromSourcify,
  getRuntimeCodeFromEtherscan,
  getRuntimeCodeFromRPC,
];

async function getContractCreationCode(network: string, address: string, strategies: CreationCodeStrategy[]) {
  const errors: string[] = [];
  for (const strategy of strategies) {
    try {
      return await strategy(network, address);
    } catch (e) {
      errors.push(e.message);
    }
  }
  throw new Error(errors.join('; '));
}

/* ---------- Source steps ---------- */

// Explorers answer 404 for an address they have no verified source for
async function getOrNotVerified(url: string, params: object) {
  try {
    return await get(url, params);
  } catch (e) {
    if (e?.response?.status === 404) throw new Error(NOT_VERIFIED);
    throw e;
  }
}

function sourcifyUrl(network: string, address: string): string {
  const chainId = getChainId(network);
  if (!chainId) {
    throw new Error(NOT_VERIFIED);
  }
  return `https://sourcify.dev/server/v2/contract/${chainId}/${address}`;
}

async function getBlockscoutV2ApiData(network: string, address: string): Promise<SourceData> {
  const result = await getOrNotVerified(
    `${getBlockscoutUrl(network)}/api/v2/smart-contracts/${address}`,
    { apikey: getBlockscoutApiKey(network) }
  );
  if (!result?.source_code) {
    throw new Error(NOT_VERIFIED);
  }

  const files = [{ file_path: result.file_path, source_code: result.source_code }, ...(result.additional_sources ?? [])];
  const sources = Object.fromEntries(files.map(({ file_path, source_code }) => [file_path, { content: source_code }]));

  return {
    // Double-braced: see parseSources()
    source: `{${JSON.stringify({ language: 'Solidity', sources, settings: result.compiler_settings })}}`,
    abi: result.abi,
    contract: result.name,
    compiler: result.compiler_version,
    optimized: result.optimization_enabled,
    optimizationRuns: result.optimization_runs,
    constructorArgs: result.constructor_args ?? '',
    creationCode: result.creation_bytecode,
  };
}

// Etherscan-compatible `getsourcecode` API, served by both Blockscout V1 and Etherscan.
// Etherscan additionally requires SourceCode and ContractName to count as verified.
async function getSourceCodeV1(label: string, apiUrl: string, apikey: string | undefined, address: string, strict: boolean): Promise<SourceData> {
  const result = await get(apiUrl, { module: 'contract', action: 'getsourcecode', address, apikey });
  if (result.status !== '1') {
    throw new Error(`${label} Error: ${result.message} - ${result.result}`);
  }

  const s = result.result[0];
  if (!s.ABI || s.ABI === NOT_VERIFIED || (strict && (!s.SourceCode || !s.ContractName))) {
    throw new Error(NOT_VERIFIED);
  }

  return {
    source: s.SourceCode,
    abi: JSON.parse(s.ABI),
    contract: s.ContractName,
    compiler: s.CompilerVersion,
    optimized: s.OptimizationUsed !== '0',
    optimizationRuns: Number(s.Runs ?? s.OptimizationRuns),
    constructorArgs: s.ConstructorArguments,
  };
}

function getBlockscoutV1ApiData(network: string, address: string): Promise<SourceData> {
  return getSourceCodeV1('Blockscout', getBlockscoutApiUrl(network), getBlockscoutApiKey(network), address, false);
}

// Key rotation stays internal to this step rather than part of the waterfall's retry policy
async function getEtherscanApiData(network: string, address: string): Promise<SourceData> {
  let lastError: Error;
  for (let i = 0; i < MAX_KEY_ROTATIONS; i++) {
    try {
      return await getSourceCodeV1('Etherscan', getEtherscanApiUrl(network), getEtherscanApiKey(network, i), address, true);
    } catch (e) {
      if (isNotVerified(e)) throw e;
      lastError = e;
      trace(network, address, `Etherscan attempt ${i + 1} failed: ${e.message}`);
    }
  }
  throw lastError;
}

async function getSourcifyApiData(network: string, address: string): Promise<SourceData> {
  const result = await getOrNotVerified(sourcifyUrl(network, address), {
    fields: 'abi,compilation,metadata,sources,creationBytecode',
  });
  if (!result?.metadata) {
    throw new Error(NOT_VERIFIED);
  }

  const { abi, compilation, metadata, sources, creationBytecode } = result;
  return {
    // Double-braced: see parseSources(). Real file content replaces the keccak256/urls
    // that metadata.sources normally carries.
    source: `{${JSON.stringify({ ...metadata, sources })}}`,
    abi,
    contract: compilation.name,
    compiler: compilation.compilerVersion,
    optimized: metadata.settings?.optimizer?.enabled ?? false,
    optimizationRuns: metadata.settings?.optimizer?.runs ?? 0,
    constructorArgs: creationBytecode?.transformationValues?.constructorArguments ?? '',
    creationCode: creationBytecode?.onchainBytecode,
  };
}

interface SourceStep {
  name: string;
  configured: (network: string) => boolean;
  fetch: (network: string, address: string) => Promise<SourceData>;
  // Where to look for creation code when the step's own data lacks it
  creationCode: CreationCodeStrategy[];
}

const hasEtherscan = (network: string) => !!getChainId(network);

const sourceSteps: SourceStep[] = [
  { name: 'Blockscout V2', configured: hasBlockscout, fetch: getBlockscoutV2ApiData, creationCode: blockscoutCreationCode },
  { name: 'Blockscout V1', configured: hasBlockscout, fetch: getBlockscoutV1ApiData, creationCode: blockscoutCreationCode },
  // No allowlist: every network is attempted, same as an unverified address would fail.
  { name: 'Sourcify', configured: () => true, fetch: getSourcifyApiData, creationCode: etherscanCreationCode },
  { name: 'Etherscan', configured: hasEtherscan, fetch: getEtherscanApiData, creationCode: etherscanCreationCode },
];

async function fetchContractSource(network: string, address: string): Promise<{ data: SourceData, step: SourceStep }> {
  const errors: string[] = [];
  let allDefinitive = true;
  for (const step of sourceSteps.filter(s => s.configured(network))) {
    try {
      const data = await retry(() => step.fetch(network, address), {
        retries: 1,
        delay: 2000,
        giveUp: isNotVerified,
        onRetry: e => trace(network, address, `${step.name} failed (${e.message}), retrying once`),
      });
      trace(network, address, `resolved via ${step.name}`);
      return { data, step };
    } catch (e) {
      allDefinitive = allDefinitive && isNotVerified(e);
      errors.push(`${step.name}: ${e.message}`);
    }
  }
  const summary = errors.join('; ') || 'no source configured for this network';
  // Only a unanimous "not verified" across every tried step is definitive; if any step
  // failed transiently, surface a plain error so importContract's outer retry still fires.
  throw new Error(allDefinitive ? `${NOT_VERIFIED} (${summary})` : summary);
}

/* ---------- Build file ---------- */

// Etherscan's SourceCode is either a single file, a JSON map of files, or standard-json-input
// double-wrapped in an extra pair of braces; the other sources mimic the last form.
function parseSources({ source, contract, optimized, optimizationRuns }: SourceData) {
  const settings = { optimizer: { enabled: optimized, runs: optimizationRuns } };
  if (source.startsWith('{') && source.endsWith('}')) {
    const sliced = source.slice(1, -1);
    if (sliced.startsWith('{') && sliced.endsWith('}')) {
      return JSON.parse(sliced);
    }
    return { language: 'Solidity', settings, sources: JSON.parse(source) };
  }
  // Note: legacy for tests, but is this even right?
  return {
    language: 'Solidity',
    settings,
    sources: { [`contracts/${contract}.sol`]: { content: source, keccak256: '' } },
  };
}

async function buildContractFromSourceData(network: string, address: string, data: SourceData, step: SourceStep) {
  const { abi, contract, compiler } = data;
  const { language, settings, sources } = parseSources(data);
  const contractFQN = `${Object.keys(sources)[0]}:${contract}`;

  // Every source and strategy is normalized here, once: unprefixed hex, constructor args stripped
  const constructorArgs = strip0x(data.constructorArgs);
  let bin = strip0x(data.creationCode || await getContractCreationCode(network, address, step.creationCode));
  if (constructorArgs?.length > 0 && bin?.endsWith(constructorArgs)) {
    bin = bin.slice(0, -constructorArgs.length);
  }

  const encodedABI = JSON.stringify(abi);
  return {
    contract,
    contracts: {
      [contractFQN]: {
        network,
        address,
        name: contract,
        abi: encodedABI,
        bin,
        constructorArgs,
        metadata: JSON.stringify({
          compiler: { version: compiler },
          language,
          output: { abi: encodedABI },
          devdoc: {},
          sources,
          settings,
          version: 1,
        }),
      },
    },
    version: compiler,
  };
}

export async function loadContract(network: string, address: string) {
  if (address === '0x0000000000000000000000000000000000000000') {
    throw new Error(`Cannot load contract for address ${address} on network ${network}. Address invalid.`);
  }
  const { data, step } = await fetchContractSource(network, address);
  return await buildContractFromSourceData(network, address, data, step);
}
