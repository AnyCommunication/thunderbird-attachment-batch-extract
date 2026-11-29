// Packages the source archive to upload alongside the XPI on
// addons.thunderbird.net.
//
// It zips the whole project EXCEPT node_modules/ and dist/, so the archive
// contains the add-on source files plus package.json and package-lock.json
// (which pin the exact JSZip version) — including the official bundled JSZip file. A reviewer reproduces the build with:
//
//     npm ci
//     npm run build
//
// Output: attachment_batch_extract-<version>-source.zip

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import archiver from "archiver";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const version = JSON.parse(
  fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8")
).version;

const outName = `attachment_batch_extract-${version}-source.zip`;
const outPath = path.join(ROOT, outName);

if (!fs.existsSync(path.join(ROOT, "package-lock.json"))) {
  console.warn(
    "! package-lock.json not found. Run `npm install` first so the archive " +
      "pins exact dependency versions (recommended)."
  );
}

const output = fs.createWriteStream(outPath);
const archive = archiver("zip", { zlib: { level: 9 } });
output.on("close", () =>
  console.log(`✓ Wrote ${outName} (${archive.pointer()} bytes)`)
);
archive.on("error", (e) => {
  throw e;
});
archive.pipe(output);
archive.glob("**/*", {
  cwd: ROOT,
  dot: true,
  ignore: [
    ".git/**",
    ".env",
    ".env.*",
    "**/.env",
    "**/.env.*",
    "node_modules/**",
    "dist/**",
    "**/*.xpi",
    outName,
    "attachment_batch_extract-*-source.zip",
  ],
});
archive.finalize();
