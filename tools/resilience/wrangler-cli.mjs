import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";

const require = createRequire(import.meta.url);
const packageFile = require.resolve("wrangler/package.json");
const cli = path.resolve(path.dirname(packageFile), require(packageFile).bin.wrangler);

// Use the installed, locked CLI without invoking a Windows .cmd shim or shell.
export function runWrangler(args, cwd) {
  return execFileSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CI: process.env.CI || "1" },
    maxBuffer: 32 * 1024 * 1024
  });
}
