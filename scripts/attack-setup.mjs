// Deploys the stage for attack.mjs: the same feed contract twice, each the oracle of a Blend
// pool of its own. The two differ in one setting, the step limit: 5 % on the guarded one,
// none on the open one. Prices are simulated: both trust the throwaway test signer.
// Writes deployments/attack.json, and the keys of two throwaway borrowers to .env.
//
//   node scripts/attack-setup.mjs      (after setup.mjs and blend.mjs)
import { Asset, Keypair, Networks } from "@stellar/stellar-sdk";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { newAccount, send, USDC } from "./account.mjs";
import { file, invoke, NETWORK, root } from "./cli.mjs";
import { addFeed, build, deployFeed, feeds, payToken } from "./feed.mjs";
import { openPool } from "./pool.mjs";

const UNIT = 10_000_000n;
const { admin, blend, tokens } = JSON.parse(readFileSync(file, "utf8"));
const [aapl, usdc] = ["AAPL", "USDC"].map((symbol) => feeds.find((f) => f.symbol === symbol));
const signers = JSON.parse(execFileSync("node", ["scripts/test-signer.mjs", "keygen"], { cwd: root, encoding: "utf8" }));
const options = { rpcUrl: "https://soroban-testnet.stellar.org", networkPassphrase: Networks.TESTNET };

// One pair of borrowers for good: a run that was cut short is settled by the next one.
const env = new URL(".env", root);
const saved = existsSync(env) && readFileSync(env, "utf8").match(/^ATTACK_SECRETS=(.+)$/m)?.[1];
const keypairs = saved ? saved.split(",").map((secret) => Keypair.fromSecret(secret)) : [Keypair.random(), Keypair.random()];
if (!saved) {
  for (const keypair of keypairs) {
    await newAccount(options, { keypair, trust: [USDC, new Asset("AAPLx", admin)], usdc: 10 });
  }
  appendFileSync(env, `ATTACK_SECRETS=${keypairs.map((k) => k.secret()).join(",")}\n`, { mode: 0o600 });
}
// On every setup: a share may still be in a pool of the stage before this one.
for (const keypair of keypairs) {
  invoke(tokens.AAPL, "transfer", "--from", admin, "--to", keypair.publicKey(), "--amount", String(UNIT));
}

const wasmHash = build();
const sides = {};
const lender = await newAccount(options, { usdc: 1400 });
for (const [name, rules] of [["guarded", {}], ["open", { max_jump_bps: 2 ** 32 - 1 }]]) {
  const contract = deployFeed(signers, 2);
  addFeed(contract, usdc);
  addFeed(contract, aapl, tokens.AAPL, { ...rules, free: true });
  const pool = openPool(blend, { name: `Attack ${name}`, oracle: contract, payToken, stocks: [tokens.AAPL] });
  const requests = [{ request_type: 0, address: payToken, amount: 700n * UNIT }];
  await send(await (await lender.client(pool)).submit({ from: lender.address, spender: lender.address, to: lender.address, requests }));
  sides[name] = { contract, pool };
}
writeFileSync(new URL("deployments/attack.json", root), JSON.stringify({ network: NETWORK, wasmHash, signers, payToken, token: tokens.AAPL, ...sides }, null, 2) + "\n");
console.log(`attack stage: ${JSON.stringify(sides)}`);
