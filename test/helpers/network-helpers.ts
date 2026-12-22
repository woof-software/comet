import hre from 'hardhat';
import { ethers } from 'hardhat';
import { BigNumber, BigNumberish } from 'ethers';
import { Block } from '@ethersproject/abstract-provider';

interface EthersBigNumberLike {
  toHexString(): string;
}

interface BNLike {
  toNumber(): number;
  toString(base?: number): string;
}

export type NumberLike =
  | number
  | bigint
  | string
  | EthersBigNumberLike
  | BNLike;

/**
 * Sets the balance for the given address.
 *
 * @param address The address whose balance will be edited.
 * @param balance The new balance to set for the given address, in wei.
 */
export async function setBalance(
  address: string,
  balance: NumberLike
): Promise<void> {
  if (!ethers.utils.isAddress(address)) {
    throw new Error(`${address} is not a valid address`);
  }

  let balanceHex: string;
  if (typeof balance === 'bigint' || typeof balance === 'number') {
    balanceHex = `0x${balance.toString(16)}`;
  } else if (typeof balance === 'string') {
    // decimal string, or an already hex-encoded value
    balanceHex = balance.startsWith('0x') ? balance : `0x${BigInt(balance).toString(16)}`;
  } else if (typeof (balance as EthersBigNumberLike).toHexString === 'function') {
    // ethers BigNumber (e.g. ethers.utils.parseEther). String(BigNumber) is decimal, so it must not be prefixed with 0x
    balanceHex = (balance as EthersBigNumberLike).toHexString();
  } else if (typeof (balance as BNLike).toNumber === 'function') {
    // BN.js-like value: toString(16) gives hex
    balanceHex = `0x${(balance as BNLike).toString(16)}`;
  } else {
    throw new Error(`setBalance: unsupported balance type for ${String(balance)}`);
  }

  // Normalize: drop leading zeros, keep at least one digit (e.g. ethers' 0 is "0x00", which must become "0x0")
  balanceHex = `0x${balanceHex.slice(2).replace(/^0+/, '') || '0'}`;

  await hre.network.provider.request({
    method: 'hardhat_setBalance',
    params: [address, balanceHex],
  });
}

/**
 * Allows Hardhat Network to sign transactions as the given address
 *
 * @param address The address to impersonate
 */
export async function impersonateAccount(address: string): Promise<void> {
  if (!ethers.utils.isAddress(address)) {
    throw new Error(`${address} is not a valid address`);
  }

  await hre.network.provider.request({
    method: 'hardhat_impersonateAccount',
    params: [address],
  });
}

// Funds `to` with `amount` of `token` from `whale`'s balance.
export async function fundFromWhale(
  token: string,
  whale: string,
  to: string,
  amount: BigNumberish
): Promise<void> {
  await impersonateAccount(whale);
  await setBalance(whale, ethers.utils.parseEther('10').toBigInt());
  const signer = await ethers.getSigner(whale);
  const erc20 = new ethers.Contract(
    token,
    ['function transfer(address,uint256) returns (bool)'],
    signer
  );
  await erc20.transfer(to, amount);
}

// Sets an ERC-20 balance directly via storage (no whale needed) using `hardhat_setStorageAt`.
// Storage slot of OpenZeppelin's ERC-7201 namespaced ERC20 storage, which is where the `_balances`
// mapping lives on tokens that use it. Computed as
// keccak256(abi.encode(uint256(keccak256("openzeppelin.storage.ERC20")) - 1)) & ~bytes32(uint256(0xff)).
export const ERC7201_OZ_ERC20_BALANCES =
  '0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00';

export async function setErc20Balance(
  token: string,
  account: string,
  balance: BigNumberish,
  slot: BigNumberish = 0
): Promise<void> {
  if (!ethers.utils.isAddress(token)) {
    throw new Error(`${token} is not a valid address`);
  }
  if (!ethers.utils.isAddress(account)) {
    throw new Error(`${account} is not a valid address`);
  }

  const index = ethers.utils.keccak256(
    ethers.utils.defaultAbiCoder.encode(['address', 'uint256'], [account, slot])
  );
  const value = ethers.utils.hexZeroPad(BigNumber.from(balance).toHexString(), 32);

  await hre.network.provider.request({
    method: 'hardhat_setStorageAt',
    params: [token, index, value],
  });
  await hre.network.provider.request({ method: 'evm_mine', params: [] });
}

export async function getBlock(n?: number, ethers_ = ethers): Promise<Block> {
  const blockNumber = n == undefined ? await ethers_.provider.getBlockNumber() : n;
  return ethers_.provider.getBlock(blockNumber);
}

export async function fastForward(seconds: number, ethers_ = ethers): Promise<Block> {
  const block = await getBlock();
  await ethers_.provider.send('evm_setNextBlockTimestamp', [block.timestamp + seconds]);
  return block;
}
