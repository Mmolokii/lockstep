import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * Bundles the sync server into one ESM file for production (see the
 * Dockerfile). Every dependency is bundled, so the image needs only Node.
 */
export async function bundle(outfile: string): Promise<void> {
  await build({
    entryPoints: [fileURLToPath(new URL("src/main.ts", import.meta.url))],
    outfile,
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    sourcemap: true,
    // ws and pg load these native add-ons only if present; we don't install them.
    external: ["bufferutil", "utf-8-validate", "pg-native"],
    // ws is CommonJS and calls require() for Node built-ins.
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    logLevel: "warning",
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await bundle(fileURLToPath(new URL("dist/main.js", import.meta.url)));
}
