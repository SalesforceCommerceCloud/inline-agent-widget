import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const bundleName = "inline-agent-widget.umd.js";
const [expectedSha, outputDir, ...extra] = process.argv.slice(2);

if (!/^[a-f0-9]{40}$/.test(expectedSha ?? "") || !outputDir || extra.length) {
  throw new Error("Usage: node scripts/sfra-preview-candidate.mjs <full-widget-sha> <new-output-dir>");
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (git("rev-parse", "HEAD") !== expectedSha) {
  throw new Error("Widget checkout does not match the requested SHA");
}
if (git("status", "--porcelain")) {
  throw new Error("Build the widget candidate from a clean checkout");
}

const output = resolve(outputDir);
mkdirSync(output);
execFileSync("npm", ["run", "build:umd", "--", "--outDir", output], { stdio: "inherit" });

const bundle = readFileSync(join(output, bundleName));
if (!bundle.length) throw new Error("The widget UMD is empty");

const manifest = {
  widgetSha: expectedSha,
  sha256: createHash("sha256").update(bundle).digest("hex"),
  bytes: bundle.length,
};
writeFileSync(join(output, "candidate.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify(manifest));
