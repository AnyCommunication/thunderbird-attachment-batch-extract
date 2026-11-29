// Build script for "Attachment Batch Extract".
//
// What it does:
//   1. Reads JSZip from node_modules (installed via `npm install` / `npm ci`
//      at the version pinned in package.json + package-lock.json).
//   2. Verifies the JSZip version and the SHA-256 of its official pre-built
//      dist/jszip.min.js, then copies that file verbatim into
//      extension/lib/jszip.min.js.
//   3. Zips the CONTENTS of extension/ (manifest.json at the archive root)
//      into dist/attachment_batch_extract-<version>.xpi.
//
// No minification, transpilation or bundling is performed here. The add-on
// source files are shipped exactly as written; the only third-party artifact
// is JSZip, which comes straight from npm.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import archiver from "archiver";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const EXT_DIR = path.join(ROOT, "extension");
const DIST_DIR = path.join(ROOT, "dist");

const JSZIP_EXPECTED_VERSION = "3.10.1";
const JSZIP_EXPECTED_SHA256 =
  "acc7e41455a80765b5fd9c7ee1b8078a6d160bbbca455aeae854de65c947d59e";

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function readManifestVersion() {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8")
  );
  return manifest.version;
}

function copyAndVerifyJSZip() {
  const jszipPkgPath = require.resolve("jszip/package.json");
  const jszipPkg = JSON.parse(fs.readFileSync(jszipPkgPath, "utf8"));
  if (jszipPkg.version !== JSZIP_EXPECTED_VERSION) {
    throw new Error(
      `JSZip version mismatch: expected ${JSZIP_EXPECTED_VERSION}, found ${jszipPkg.version}. ` +
        `Run "npm ci" to install the pinned version.`
    );
  }

  const srcMin = path.join(path.dirname(jszipPkgPath), "dist", "jszip.min.js");
  const buf = fs.readFileSync(srcMin);
  const got = sha256(buf);
  if (got !== JSZIP_EXPECTED_SHA256) {
    throw new Error(
      `JSZip dist/jszip.min.js SHA-256 mismatch.\n` +
        `  expected: ${JSZIP_EXPECTED_SHA256}\n  got:      ${got}`
    );
  }

  fs.mkdirSync(path.join(EXT_DIR, "lib"), { recursive: true });
  fs.writeFileSync(path.join(EXT_DIR, "lib", "jszip.min.js"), buf);
  console.log(`✓ JSZip ${jszipPkg.version} verified (sha256 ${got})`);
  console.log(`✓ Copied -> extension/lib/jszip.min.js`);
}

function buildXpi(version) {
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const outPath = path.join(
    DIST_DIR,
    `attachment_batch_extract-${version}.xpi`
  );
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outPath);
    const archive = archiver("zip", { zlib: { level: 9 } });
    output.on("close", () => resolve(outPath));
    archive.on("error", reject);
    archive.pipe(output);
    // Second arg `false` => put the CONTENTS of extension/ at the archive root.
    // Dotfiles are skipped so no stray .DS_Store / Thumbs.db ends up in the XPI.
    archive.directory(EXT_DIR, false, (entry) =>
      entry.name.split("/").some((p) => p.startsWith(".")) ? false : entry
    );
    archive.finalize();
  });
}

(async () => {
  const version = readManifestVersion();
  copyAndVerifyJSZip();
  const xpi = await buildXpi(version);
  const xpiHash = sha256(fs.readFileSync(xpi));
  console.log(`✓ Built ${path.relative(ROOT, xpi)}`);
  console.log(`  XPI SHA-256: ${xpiHash}`);
})().catch((err) => {
  console.error("Build failed:", err.message);
  process.exit(1);
});
