#!/usr/bin/env node
// Starts Myelin on Bun. npm installs Bun together with this package, so Node is only needed for this file.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const exe = process.platform === "win32" ? "bun.exe" : "bun";
const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");

function* candidates() {
  if (process.env.MEELIN_BUN) yield process.env.MEELIN_BUN;
  if (process.versions.bun) yield process.execPath;
  try { // the copy npm installed with this package
    const pkg = require.resolve("bun/package.json"), at = createRequire(pkg);
    yield join(dirname(pkg), "bin", "bun.exe"); // same name on every system
    // With --ignore-scripts that file is a stub. The real one is in the package for this computer.
    for (const name of Object.keys(at("./package.json").optionalDependencies ?? {})) {
      try { const bin = join(dirname(at.resolve(`${name}/package.json`)), "bin"); yield join(bin, "bun.exe"); yield join(bin, "bun"); } catch {}
    }
  } catch {}
  yield join(process.env.BUN_INSTALL ?? join(homedir(), ".bun"), "bin", exe);
  yield exe; // PATH
}

let bun;
for (const c of candidates()) {
  if (c !== exe && !existsSync(c)) continue;
  if (spawnSync(c, ["--version"], { stdio: "ignore", windowsHide: true }).status === 0) { bun = c; break; }
}
if (!bun) {
  console.error("meelin needs Bun, and none was found. Install it from https://bun.sh, or reinstall with: npm install -g meelin");
  process.exit(1);
}

const child = spawn(bun, [cli, ...process.argv.slice(2)], { stdio: "inherit" });
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => { if (s !== "SIGINT") child.kill(s); }); // Ctrl+C reaches the child by itself
child.on("error", (e) => { console.error(String(e.message)); process.exit(1); });
child.on("exit", (code, signal) => process.exit(code ?? (signal === "SIGINT" ? 130 : 1)));
