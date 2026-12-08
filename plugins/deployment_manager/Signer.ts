import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import { providers, utils } from 'ethers';

const sendsByProvider = new WeakMap<providers.Provider, Map<string, Promise<void>>>();
const wrappedSigners = new WeakSet<SignerWithAddress>();

export function serializeSignerSends(signer: SignerWithAddress): SignerWithAddress {
  if (wrappedSigners.has(signer)) return signer;
  const provider = signer.provider;
  if (!provider) throw new Error('Deployment signer has no provider');

  let sends = sendsByProvider.get(provider);
  if (!sends) {
    sends = new Map();
    sendsByProvider.set(provider, sends);
  }
  const pending = sends;
  const address = signer.address.toLowerCase();
  const send = signer.sendTransaction.bind(signer);
  signer.sendTransaction = async request => {
    const previous = pending.get(address) ?? Promise.resolve();
    const transaction = previous.then(async () => {
      const tx = await utils.resolveProperties(request);
      const nonce = tx.nonce ?? await provider.getTransactionCount(address, 'pending');
      return send({ ...tx, nonce });
    });
    const done = transaction.then(() => undefined, () => undefined);
    pending.set(address, done);
    try {
      return await transaction;
    } finally {
      if (pending.get(address) === done) pending.delete(address);
    }
  };
  wrappedSigners.add(signer);
  return signer;
}
