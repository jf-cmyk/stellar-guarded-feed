// Starts the demo server and presses its three buttons, on testnet: fails if a step is
// missing its transaction or the feed has no price afterwards.
//
//   node scripts/demo-check.mjs [symbol]     (default QQQ; after setup, blend, attack-setup and faucet)
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const symbol = process.argv[2] ?? "QQQ";
const base = "http://localhost:8791";
const server = spawn("node", [fileURLToPath(new URL("../web/server.mjs", import.meta.url))], { env: { ...process.env, PORT: "8791" }, stdio: "inherit" });
try {
  for (let tries = 0; !(await fetch(base).then((r) => r.ok, () => false)); tries++) {
    assert.ok(tries < 60, "the server did not start");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  for (const [action, least] of [["attack", 10], ["borrow", 4], ["subscribe", 3]]) {
    const reply = await fetch(`${base}/api/${action}?feed=${symbol}`, { method: "POST" });
    const lines = (await reply.text()).trim().split("\n").map((line) => JSON.parse(line));
    const last = lines.pop();
    assert.ok(last.done && lines.length >= least, `${action}: ${JSON.stringify(last)}`);
    // Only a step the pool refuses has no transaction: it fails before it is sent.
    assert.ok(lines.every((step) => step.tx || step.verdict === "safe"), JSON.stringify(lines));
    lines.forEach((step) => console.log(`${step.what}${step.tx ? `\n  https://stellar.expert/explorer/testnet/tx/${step.tx}` : ""}`));
  }
  const state = await (await fetch(`${base}/api/state`)).json();
  const row = state.feeds.find((f) => f.symbol === symbol);
  assert.ok(state.feeds.length === 30 && row.price > 0 && row.paidUntil > state.now, JSON.stringify(row));
  console.log("demo check: ok");
} finally {
  server.kill();
}
