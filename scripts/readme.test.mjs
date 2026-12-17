import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the README shows the example that the contract's tests compile and run", () => {
  assert.ok(read("README.md").includes(`\`\`\`rust\n${read("examples/reader.rs")}\`\`\``));
});
