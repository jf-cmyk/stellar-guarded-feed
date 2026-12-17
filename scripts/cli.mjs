// What the deployment scripts share: the Stellar CLI, its identities and the deployment's file.
import { execFileSync } from "node:child_process";

export const root = new URL("../", import.meta.url);
export const NETWORK = "testnet";
export const admin = process.env.ADMIN_IDENTITY ?? "guarded-feed-testnet";
export const file = new URL(`deployments/${process.env.DEPLOYMENT ?? "testnet"}.json`, root);

/** Runs the Stellar CLI and returns what it printed; its progress goes to the terminal. */
export const stellar = (...args) =>
  execFileSync("stellar", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

/** A contract call by the admin. */
export const invoke = (contract, ...call) =>
  stellar("contract", "invoke", "--id", contract, "--source", admin, "--network", NETWORK, "--send=yes", "--", ...call);

/** The address of a CLI identity, created and funded by the public faucet if it is new. */
export function identity(name) {
  try {
    return stellar("keys", "address", name);
  } catch {
    stellar("keys", "generate", name, "--network", NETWORK, "--fund");
    return stellar("keys", "address", name);
  }
}

/** The contract address of an asset the admin issues, deployed on first use. */
export function token(code) {
  const asset = `${code}:${stellar("keys", "address", admin)}`;
  try {
    return stellar("contract", "asset", "deploy", "--asset", asset, "--source", admin, "--network", NETWORK);
  } catch {
    return stellar("contract", "id", "asset", "--asset", asset, "--network", NETWORK);
  }
}

/** A trustline for USDC or a tokenized share; having it already is fine. */
export function trust(line, source) {
  try {
    stellar("tx", "new", "change-trust", "--line", line, "--source", source, "--network", NETWORK);
  } catch {
    // It is there from an earlier run.
  }
}
