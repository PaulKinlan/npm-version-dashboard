import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("locked dependencies use the public npm registry over HTTPS", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path) continue;
    assert.equal(new URL(entry.resolved).origin, "https://registry.npmjs.org", path);
  }
});
