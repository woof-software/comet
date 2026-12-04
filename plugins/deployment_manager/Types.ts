import { TransactionReceipt, TransactionResponse } from '@ethersproject/abstract-provider';
import { ContractReceipt, ContractTransaction } from 'ethers';

export type ABI = string | any[];
export type Address = string;
export type Alias = string;

export interface BuildFile {
  contract: string;
  contracts: {
    [fileContractName: string]: ContractMetadata | { [contractName: string]: ContractMetadata };
  };
  version: string;
}

export interface ContractMetadata {
  network?: string;
  address: Address;
  name: string;
  abi: ABI;
  bin: string;
  metadata: string;
  source?: string;
  constructorArgs: string;
}

export type TraceArg = string | ContractTransaction | TransactionResponse;

// Logs a message only
export type LogFn = (msg: string, ...rest: unknown[]) => void;

// Logs a message, or waits for a transaction and resolves with its receipt
export interface TraceFn extends LogFn {
  (tx: ContractTransaction, ...rest: unknown[]): Promise<ContractReceipt>;
  (tx: TransactionResponse, ...rest: unknown[]): Promise<TransactionReceipt>;
}
