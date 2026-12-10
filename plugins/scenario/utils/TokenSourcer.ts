import { BigNumber, Contract, Event, constants, utils } from 'ethers';
import { erc20 } from './ERC20';
import { ForkSource, fetchLogs, getForkSource } from './fetchLogs';
import { DeploymentManager } from '../../deployment_manager/DeploymentManager';

const CONCURRENT_WINDOWS = 4;
const CONCURRENT_BALANCES = 40;

interface SourceTokenParameters {
  dm: DeploymentManager;
  amount: number | bigint;
  asset: string;
  address: string;
  blacklist: string[];
  blockNumber?: number;
}

interface CallTrace {
  structLogs: { op: string, stack: string[] }[];
}

// Holders found so far, by network and token. The search isn't cached by the fork, and scenarios repeat it a lot.
const knownHolders = new Map<string, Set<string>>();

/// ETH balance is used for transfer out when amount is negative
export async function sourceTokens({
  dm,
  amount: amount_,
  asset,
  address,
  blacklist,
  blockNumber,
}: SourceTokenParameters) {
  let amount = BigNumber.from(amount_);
  if (amount.isZero()) {
    return;
  } else if (amount.isNegative()) {
    await removeTokens(dm, amount.abs(), asset, address);
  } else {
    await addTokens(dm, amount, asset, address, [address].concat(blacklist), blockNumber);
  }
}

async function removeTokens(
  dm: DeploymentManager,
  amount: BigNumber,
  asset: string,
  address: string
) {
  let ethers = dm.hre.ethers;
  await dm.hre.network.provider.request({
    method: 'hardhat_impersonateAccount',
    params: [address],
  });
  let signer = await dm.getSigner(address);
  let tokenContract = new ethers.Contract(asset, erc20, signer);
  let currentBalance = await tokenContract.balanceOf(address);
  if (currentBalance.lt(amount)) throw 'Error: Insufficient address balance';
  await dm.hre.network.provider.send('hardhat_setNextBlockBaseFeePerGas', ['0x0']);
  await tokenContract.transfer('0x0000000000000000000000000000000000000001', amount, { gasPrice: 0 });
  await dm.hre.network.provider.request({
    method: 'hardhat_stopImpersonatingAccount',
    params: [address],
  });
}

const mintableByBridgeConfig = {
  unichain: [
    '0x927b51f251480a681271180da4de28d44ec4afb8',
    '0x8f187aa05619a017077f5308904739877ce9ea21',
    '0x949d3A70722731d3bA8E0ca4061E12387c659E75',
    '0xdf78e4F0A8279942ca68046476919A90f2288656'
  ],
};

async function addTokens(
  dm: DeploymentManager,
  amount: BigNumber,
  asset: string,
  address: string,
  blacklist: string[],
  block?: number,
  MAX_SEARCH_BLOCKS = 40000,
  BLOCK_SPAN = 2048
) {
  if (asset.toLowerCase() === '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48') { // USDC
    BLOCK_SPAN = 128;
  }

  if(dm.network === 'ronin') {
    MAX_SEARCH_BLOCKS = 500;
  }
  // XXX we should really take min of current balance and amount and transfer that much
  let ethers = dm.hre.ethers;
  block = block ?? (await ethers.provider.getBlockNumber());
  let tokenContract = new ethers.Contract(asset, erc20, ethers.provider);
  if (mintableByBridgeConfig[dm.network] && mintableByBridgeConfig[dm.network].map((addr: string) => addr.toLowerCase()).includes(asset.toLowerCase())) {
    await dm.hre.network.provider.request({
      method: 'hardhat_impersonateAccount',
      params: ['0x4200000000000000000000000000000000000010'],
    });
    await dm.hre.network.provider.send('hardhat_setBalance',
      ['0x4200000000000000000000000000000000000010', '0x1000000000000000']);
    
    const signer = await dm.getSigner('0x4200000000000000000000000000000000000010');
    await tokenContract.connect(signer).mint(address, amount);
    return;
  }
  if (await setBalance(dm, tokenContract, amount, address)) return;

  const holder = await findHolder(dm, tokenContract, amount, blacklist, block, MAX_SEARCH_BLOCKS, BLOCK_SPAN);
  await dm.hre.network.provider.request({
    method: 'hardhat_impersonateAccount',
    params: [holder],
  });
  let impersonatedSigner = await dm.getSigner(holder);
  let impersonatedProviderTokenContract = tokenContract.connect(impersonatedSigner);
  await dm.hre.network.provider.send('hardhat_setNextBlockBaseFeePerGas', ['0x0']);
  await impersonatedProviderTokenContract.transfer(address, amount, { gasPrice: 0 });
  await dm.hre.network.provider.request({
    method: 'hardhat_stopImpersonatingAccount',
    params: [holder],
  });
}

// Storage slots of the token that are read to get the balance of an account
async function getBalanceSlots(dm: DeploymentManager, tokenContract: Contract, account: string): Promise<Set<string>> {
  const data = tokenContract.interface.encodeFunctionData('balanceOf', [account]);
  const { structLogs }: CallTrace = await dm.hre.network.provider.send('debug_traceCall', [
    { to: tokenContract.address, data },
    'latest',
    { disableMemory: true, disableStorage: true },
  ]);
  const slots = structLogs
    .filter(({ op }) => op === 'SLOAD')
    .map(({ stack }) => utils.hexValue('0x' + stack[stack.length - 1].replace('0x', '')));
  return new Set(slots);
}

// Adds to an account's balance by writing to the token's storage, like Foundry's `deal`. The total supply stays as is.
// Returns false, with nothing changed, if the token doesn't simply store balances (e.g. because it rebases).
async function setBalance(
  dm: DeploymentManager,
  tokenContract: Contract,
  amount: BigNumber,
  address: string
): Promise<boolean> {
  const { provider } = dm.hre.network;
  const token = tokenContract.address;

  // Slots that are read for any account hold something else, e.g. the implementation of a proxy
  const slots = await getBalanceSlots(dm, tokenContract, address);
  const sharedSlots = await getBalanceSlots(dm, tokenContract, utils.hexlify(utils.randomBytes(20)));

  const balance: BigNumber = await tokenContract.balanceOf(address);
  for (const slot of slots) {
    if (sharedSlots.has(slot)) continue;

    // Added to the whole slot, as it may hold more than the balance (e.g. USDC's blacklist flag, in the highest bit)
    const oldValue = await tokenContract.provider.getStorageAt(token, slot);
    const newValue = BigNumber.from(oldValue).add(amount);
    if (newValue.gt(constants.MaxUint256)) continue;

    await provider.send('hardhat_setStorageAt', [token, slot, utils.hexZeroPad(newValue.toHexString(), 32)]);
    const newBalance: BigNumber = await tokenContract.balanceOf(address);
    if (newBalance.eq(balance.add(amount))) return true;

    await provider.send('hardhat_setStorageAt', [token, slot, utils.hexZeroPad(oldValue, 32)]);
  }
  return false;
}

// Finds an account that holds enough of the token, among those that transferred it most recently
async function findHolder(
  dm: DeploymentManager,
  tokenContract: Contract,
  amount: BigNumber,
  blacklist: string[],
  block: number,
  maxSearchBlocks: number,
  blockSpan: number
): Promise<string> {
  const source = getForkSource(dm.hre);
  const filter = tokenContract.filters.Transfer();
  const checked = new Set(blacklist.map((address) => address.toLowerCase()));

  const key = `${dm.network}:${tokenContract.address}`;
  const known = knownHolders.get(key) ?? new Set<string>();
  knownHolders.set(key, known);
  for (const holder of known) {
    if (checked.has(holder.toLowerCase())) continue;
    const balance: BigNumber = await tokenContract.balanceOf(holder);
    if (balance.gte(amount)) return holder;
  }

  // Newest first, so that the search can stop early
  const windows: [number, number][] = [];
  for (let to = block; to - blockSpan >= Math.max(block - maxSearchBlocks, 0); to -= blockSpan) {
    windows.push([to - blockSpan + 1, to]);
  }

  // The newest window usually has a holder already, so only look at several at once after that
  for (let i = 0; i < windows.length; i += i === 0 ? 1 : CONCURRENT_WINDOWS) {
    const batch = windows.slice(i, i + (i === 0 ? 1 : CONCURRENT_WINDOWS));
    const logsByWindow = await Promise.all(
      batch.map(([from, to]) => fetchLogs(dm.hre, tokenContract, filter, from, to))
    );
    for (const logs of logsByWindow) {
      // Accounts that got tokens on the fork have a balance the remote chain doesn't know about
      const localLogs = logs.filter(({ blockNumber }) => !source || blockNumber > source.blockNumber);
      const remoteLogs = logs.filter(({ blockNumber }) => source && blockNumber <= source.blockNumber);
      const holder = await searchLogs(localLogs, amount, tokenContract, checked)
        ?? await searchLogs(remoteLogs, amount, tokenContract, checked, source);
      if (holder) {
        known.add(holder);
        return holder;
      }
    }
  }
  throw new Error(`No holder of ${amount} found within ${maxSearchBlocks} blocks for ${tokenContract.address}`);
}

async function searchLogs(
  logs: Event[],
  amount: BigNumber,
  tokenContract: Contract,
  checked: Set<string>, // lowercase addresses to skip; the ones looked at here are added
  source?: ForkSource // where to read balances, if not from the fork: reads can run concurrently there
): Promise<string | null> {
  const addresses: string[] = [];
  for (const address of logs.flatMap(({ args: [from, to] }): string[] => [from, to])) {
    if (checked.has(address.toLowerCase())) continue;
    checked.add(address.toLowerCase());
    addresses.push(address);
  }

  const balanceReader = source ? tokenContract.connect(source.provider) : tokenContract;
  const overrides = source ? { blockTag: source.blockNumber } : {};

  for (let i = 0; i < addresses.length; i += CONCURRENT_BALANCES) {
    const balances = await Promise.all(
      addresses.slice(i, i + CONCURRENT_BALANCES).map(async (address) => ({
        address,
        balance: await balanceReader.balanceOf(address, overrides) as BigNumber,
      }))
    );
    const candidates = balances
      .filter(({ balance }) => balance.gte(amount))
      .sort((a, b) => a.balance.gt(b.balance) ? -1 : 1);
    for (const { address } of candidates) {
      // It may have been spent on the fork since
      const balance: BigNumber = await tokenContract.balanceOf(address);
      if (balance.gte(amount)) return address;
    }
  }
  return null;
}
