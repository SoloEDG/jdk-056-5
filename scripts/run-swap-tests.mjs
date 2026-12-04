/**
 * 换电引擎自检（非单元测试框架，纯 node 断言）。
 * 运行：node scripts/run-swap-tests.mjs
 */
import assert from "node:assert/strict";
import { build } from "esbuild";
import { rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const entry = resolve(here, "swap-test-entry.ts");
const outfile = resolve(here, ".swap-test.bundle.mjs");

await build({
  entryPoints: [entry],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile,
  logLevel: "silent",
});

try {
  const mod = await import(outfile);
  const results = mod.runAll({ assert });
  for (const line of results) console.log(line);
  console.log(`\n${results.length} 项检查全部通过`);
} finally {
  rmSync(outfile, { force: true });
}
void root;
