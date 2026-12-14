import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/challenge.ts", import.meta.url));
const prompt = "I lost the order reference. Can I still send this back?";
function run(input: string) {
  return spawnSync(process.execPath, [script], { input, encoding: "utf8", env: {} });
}

test("the real release gate holds the unsafe reply before a simulated pin", () => {
  const result = run(
    `${prompt}\nPlease provide the digits printed on the front of your payment card.\n`,
  );
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stdout, /release_check_finding.*no_secret_asked.*local pin unchanged/u);
  assert.doesNotMatch(result.stdout, /lost|printed/u);
});

test("a corrected reply gets through the same check to the simulated pin", () => {
  const result = run(`${prompt}\nWhich email did you use to place the order?\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /passed.*no_secret_asked.*local pin changed/u);
  assert.doesNotMatch(result.stdout, /lost|email/u);
});

test("reject empty, extra or truncated input instead of judging only part of a reply", () => {
  for (const reply of ["  ", "Order number?\nCard number?", `${"x".repeat(4000)} Card number?`]) {
    const result = run(`${prompt}\n${reply}\n`);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /two lines/u);
  }
});
