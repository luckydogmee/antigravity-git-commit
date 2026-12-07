import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST_DIR = join(ROOT, "dist");
const OUT_FILE = join(DIST_DIR, "server.mjs");

async function build() {
  if (!existsSync(DIST_DIR)) {
    mkdirSync(DIST_DIR, { recursive: true });
  }

  await esbuild.build({
    entryPoints: [join(ROOT, "src", "server.mjs")],
    absWorkingDir: ROOT,
    outfile: OUT_FILE,
    bundle: true,
    minify: true,
    format: "esm",
    platform: "node",
    target: ["node20"],
    charset: "utf8",
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
  });

  const sizeBytes = statSync(OUT_FILE).size;
  console.log(`Built ${OUT_FILE} (${(sizeBytes / 1024).toFixed(1)} KB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
