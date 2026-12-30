import { spawnSync } from "node:child_process";
import { chmod, copyFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

await rm(new URL("../dist/", import.meta.url), { recursive: true, force: true });

const compiler = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
const compilation = spawnSync(process.execPath, [compiler, "--project", "tsconfig.json"], {
  cwd: new URL("../", import.meta.url),
  stdio: "inherit",
});
if (compilation.error) throw compilation.error;
if (compilation.status !== 0) process.exit(compilation.status ?? 1);
await chmod(new URL("../dist/cjs/cli.js", import.meta.url), 0o755);

await writeFile(new URL("../dist/cjs/package.json", import.meta.url), '{"type":"commonjs"}\n');

// Both entry points must load the same classes and share their TypeScript identities.
const require = createRequire(import.meta.url);
const sdk = require("../dist/cjs/index.js");
const { version } = require("../package.json");
if (sdk.SDK_VERSION !== version) {
  throw new Error(`SDK_VERSION (${sdk.SDK_VERSION}) must equal package.json version (${version})`);
}

const bindings = Object.keys(sdk).sort().map((name) => `export const ${name} = sdk.${name};`);
await Promise.all([
  writeFile(
    new URL("../dist/index.mjs", import.meta.url),
    ['import sdk from "./cjs/index.js";', "", ...bindings, ""].join("\n"),
  ),
  writeFile(
    new URL("../dist/index.d.mts", import.meta.url),
    'export * from "./cjs/index.js";\n',
  ),
  copyFile(
    new URL("../contracts/openapi.json", import.meta.url),
    new URL("../dist/openapi.json", import.meta.url),
  ),
]);
