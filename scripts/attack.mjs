// The attack that emptied a Blend pool in February 2026, on a stage of our own: one price,
// 100 times too high. Two pools run side by side on the same contract code and get the same
// signed messages. One feed has its step limit, the other has none. Every run ends with both
// loans repaid and the honest price back; a run that was cut short is settled by the next.
//
//   node scripts/attack.mjs      (after attack-setup.mjs; about 40 seconds)
import { Keypair, Networks } from "@stellar/stellar-sdk";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { account, send } from "./account.mjs";
import { buildMessage, loadSeeds, signMessage } from "./test-signer.mjs";

const root = new URL("../", import.meta.url);
const UNIT = 10_000_000n;
const [SUPPLY_COLLATERAL, WITHDRAW_COLLATERAL, BORROW, REPAY] = [2, 3, 4, 5]; // Blend's request types
const [STORED, JUMP] = [0, 7]; // outcomes of the feed contract
const HONEST = 231; // USD, simulated
const usd = (n) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const [LOAN, MORE] = [100n, 500n]; // USDC. One share carries about 164 at the honest price.

/** The two sides with their clients. Needs ATTACK_SECRETS and the test signer's seeds. */
export async function connectAttack() {
  const stage = JSON.parse(readFileSync(new URL("deployments/attack.json", root), "utf8"));
  const { consumerId, feeds } = JSON.parse(readFileSync(new URL("feeds.json", root), "utf8"));
  const options = { rpcUrl: process.env.RPC_URL ?? "https://soroban-testnet.stellar.org", networkPassphrase: Networks.TESTNET };
  if (!process.env.ATTACK_SECRETS) throw new Error("ATTACK_SECRETS is not set: run `node scripts/attack-setup.mjs`");
  const secrets = process.env.ATTACK_SECRETS.split(",");
  const sides = await Promise.all(["guarded", "open"].map(async (name, i) => {
    const who = account(options, Keypair.fromSecret(secrets[i]));
    const [feed, pool, usdc] = await Promise.all([stage[name].contract, stage[name].pool, stage.payToken].map(who.client));
    return { name, address: who.address, feed, pool, usdc };
  }));
  return { stage, sides, consumerId, seeds: loadSeeds().slice(0, 2), ids: ["USDC", "AAPL"].map((s) => feeds.find((f) => f.symbol === s).id) };
}

/** One run. `say({ side, what, tx, verdict })` is told each step as it happens,
 * with the `price` on the feed and the USDC `lent` where a step changes them. */
export async function attack({ stage, sides, consumerId, seeds, ids }, say) {
  // Waits for both sides even if one fails: an account sends one transaction at a time.
  const both = async (work) => {
    const done = await Promise.allSettled(sides.map(work));
    const failed = done.find((d) => d.status === "rejected");
    if (failed) throw failed.reason;
    return done.map((d) => d.value);
  };
  const submit = (side, requests) =>
    side.pool.submit({ from: side.address, spender: side.address, to: side.address, requests }).then(send);
  const request = (request_type, address, amount) => ({ request_type, address, amount });
  const onChain = async ({ feed }) =>
    Number((await feed.lastprice({ asset: { tag: "Stellar", values: [stage.token] } })).result.price) / 1e14;

  /** Signs one message and delivers it to both feeds; gives each feed's outcome for AAPL. */
  const deliver = (price) => {
    const feeds = [1, price].map((p, i) => ({ feedId: ids[i], price: String(p * 1e8), sources: 8 }));
    const message = buildMessage({ chainId: 2, consumerId, publishTimeUs: Date.now() * 1000, feeds });
    const signatures = signMessage(message, seeds).map((s) => ({ key: Buffer.from(s.key, "hex"), signature: Buffer.from(s.signature, "hex") }));
    return both(async (side) => {
      const { result, tx } = await send(await side.feed.update({ message, signatures }));
      return { outcome: result.unwrap()[1], tx, price: await onChain(side) };
    });
  };
  const position = async (side) => {
    const { result } = await side.pool.get_positions({ address: side.address });
    return { owes: [...result.liabilities].length > 0, holds: [...result.collateral].length > 0 };
  };
  /** Repays whatever is owed and takes the share back: also what an earlier run left. */
  const settle = async (side) => {
    const { owes, holds } = await position(side);
    if (!owes && !holds) return null;
    const { result: balance } = await side.usdc.balance({ id: side.address });
    return submit(side, [
      ...(owes ? [request(REPAY, stage.payToken, balance)] : []),
      request(WITHDRAW_COLLATERAL, stage.token, UNIT),
    ]);
  };

  await both(settle);
  try {
    const honest = await deliver(HONEST);
    sides.forEach((side, i) => say({ side: side.name, what: `Feed says 1 AAPLx is worth ${usd(honest[i].price)} USD`, tx: honest[i].tx, price: honest[i].price, lent: 0 }));
    await both(async (side) => {
      const { tx } = await submit(side, [request(SUPPLY_COLLATERAL, stage.token, UNIT), request(BORROW, stage.payToken, LOAN * UNIT)]);
      say({ side: side.name, what: `Borrower puts up 1 AAPLx and borrows ${LOAN} USDC`, tx, lent: Number(LOAN) });
    });

    const wrong = await deliver(HONEST * 100);
    assert.deepEqual(wrong.map((w) => w.outcome), [JUMP, STORED], "the feeds did not judge the wrong price as configured");
    say({ side: "guarded", what: `The same share is signed at ${usd(HONEST * 100)} USD. Refused: too far from the last price. Feed still says ${usd(wrong[0].price)}`, tx: wrong[0].tx, price: wrong[0].price, verdict: "safe" });
    say({ side: "open", what: `The same share is signed at ${usd(HONEST * 100)} USD. Stored: feed now says ${usd(wrong[1].price)}`, tx: wrong[1].tx, price: wrong[1].price, verdict: "harm" });

    await both(async (side) => {
      const more = submit(side, [request(BORROW, stage.payToken, MORE * UNIT)]);
      if (side.name === "open") {
        const { tx } = await more;
        say({ side: side.name, what: `Borrower asks for ${MORE} USDC more. The pool pays: ${LOAN + MORE} USDC against a share worth ${HONEST}`, tx, lent: Number(LOAN + MORE), verdict: "harm" });
      } else {
        await assert.rejects(more, /#1205/); // Blend: the loan would not be covered
        say({ side: side.name, what: `Borrower asks for ${MORE} USDC more. The pool refuses: the share does not cover it`, verdict: "safe" });
      }
    });
  } finally {
    try {
      const settled = await both(settle);
      sides.forEach((side, i) => settled[i] && say({ side: side.name, what: "Reset: loan repaid, share returned", tx: settled[i].tx }));
    } finally {
      await deliver(HONEST);
    }
  }
  const left = await both(position);
  assert.ok(left.every(({ owes, holds }) => !owes && !holds), "a loan is still open");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.loadEnvFile(fileURLToPath(new URL(".env", root)));
  } catch {
    // No .env: the environment has the keys.
  }
  await attack(await connectAttack(), ({ side, what, tx }) =>
    console.log(`[${side}] ${what}${tx ? `\n  https://stellar.expert/explorer/testnet/tx/${tx}` : ""}`));
  console.log("attack: the guarded pool lost nothing, the open one lent too much; both are settled");
}
