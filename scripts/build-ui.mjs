import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const UI_DIR = join(ROOT, "ui");
const DIST_DIR = join(ROOT, "dist");

async function build() {
  if (!existsSync(DIST_DIR)) {
    mkdirSync(DIST_DIR, { recursive: true });
  }

  const result = await esbuild.build({
    entryPoints: [join(UI_DIR, "app.ts")],
    bundle: true,
    minify: true,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    charset: "utf8",
    write: false,
  });

  const js = result.outputFiles[0].text;
  const css = readFileSync(join(UI_DIR, "styles.css"), "utf-8");
  const template = readFileSync(join(UI_DIR, "index.html"), "utf-8");

  // Use function replacer so '$' sequences in minified JS are never interpreted as backreferences
  let html = template.replace("<!-- __INLINE_STYLES__ -->", () => `<style>\n${css}\n</style>`);
  html = html.replace("<!-- __INLINE_SCRIPT__ -->", () => `<script>\n${js}\n</script>`);

  if (/<script[^>]+src=/i.test(html) || /<link[^>]+href=/i.test(html)) {
    throw new Error("Bundle check failed: external script/link tags are forbidden by CSP.");
  }

  const outPath = join(DIST_DIR, "app.html");
  writeFileSync(outPath, html, "utf-8");

  const sizeBytes = Buffer.byteLength(html, "utf-8");
  if (sizeBytes >= 1024 * 1024) {
    throw new Error(`Bundle too large (${sizeBytes} bytes >= 1 MiB)`);
  }

  console.log(`Built ${outPath} (${(sizeBytes / 1024).toFixed(1)} KB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
