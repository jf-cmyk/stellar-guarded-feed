import assert from "node:assert/strict";
import { test } from "node:test";
import { byteRange } from "../web/range.mjs";

test("a Range header is read as the bytes it asks for", () => {
  assert.deepEqual(byteRange("bytes=0-", 100), [0, 99]);
  assert.deepEqual(byteRange("bytes=10-19", 100), [10, 19]);
  assert.deepEqual(byteRange("bytes=90-500", 100), [90, 99]);
  assert.deepEqual(byteRange("bytes=-10", 100), [90, 99]);
  assert.deepEqual(byteRange("bytes=-500", 100), [0, 99]);
  for (const none of ["bytes=100-", "bytes=20-10", "bytes=-0", "bytes=-", "bytes=a-b", "lines=0-1", undefined]) assert.equal(byteRange(none, 100), null);
});
