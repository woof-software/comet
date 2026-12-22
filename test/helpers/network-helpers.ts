import { ethers } from 'hardhat';
import { Block } from '@ethersproject/abstract-provider';

export async function getBlock(n?: number, ethers_ = ethers): Promise<Block> {
  const blockNumber = n == undefined ? await ethers_.provider.getBlockNumber() : n;
  return ethers_.provider.getBlock(blockNumber);
}

export async function fastForward(seconds: number, ethers_ = ethers): Promise<Block> {
  const block = await getBlock(undefined, ethers_);
  await ethers_.provider.send('evm_setNextBlockTimestamp', [block.timestamp + seconds]);
  return block;
}
