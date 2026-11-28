import fs from "node:fs";

const text = fs.readFileSync("test/retry.test.mjs", "utf8");
if (!/strict\s*:\s*true/.test(text)) {
  console.error("lint-strict: AI emulator must set strict: true so unmatched calls fail instead of returning default responses");
  process.exit(1);
}
console.log("lint-strict: ok");
