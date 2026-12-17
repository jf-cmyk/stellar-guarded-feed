// A new testnet account for a script or a demo visitor: funded by the public faucet, with
// the trustlines asked for and testnet USDC bought with the XLM the faucet gave it.
import { Asset, BASE_FEE, contract, Horizon, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";

/** Circle's USDC on testnet. */
export const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");

/** `options` are those of `connect()`; `usdc` is the whole amount of USDC to buy. */
export async function newAccount(options, { trust = [USDC], usdc = 0, keypair = Keypair.random() } = {}) {
  const funded = await fetch(`https://friendbot.stellar.org?addr=${keypair.publicKey()}`);
  if (!funded.ok) throw new Error("the testnet faucet did not fund the account");
  const tx = new TransactionBuilder(await horizon.loadAccount(keypair.publicKey()), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET });
  trust.forEach((asset) => tx.addOperation(Operation.changeTrust({ asset })));
  if (usdc) tx.addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "9000", destination: keypair.publicKey(), destAsset: USDC, destAmount: String(usdc) }));
  const built = tx.setTimeout(60).build();
  built.sign(keypair);
  const { hash } = await horizon.submitTransaction(built);
  return { tx: hash, ...account(options, keypair) };
}

/** An account that exists: its address, and contract clients that sign with its key. */
export function account(options, keypair) {
  const as = { ...options, publicKey: keypair.publicKey(), ...contract.basicNodeSigner(keypair, Networks.TESTNET) };
  return { address: keypair.publicKey(), client: (contractId) => contract.Client.from({ ...as, contractId }) };
}

/** Signs and sends a contract call; gives its result and transaction hash. */
export async function send(assembled) {
  const done = await assembled.signAndSend();
  return { result: done.result, tx: done.getTransactionResponse?.txHash };
}
