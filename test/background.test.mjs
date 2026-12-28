// Runs extension/background.js unmodified against a simulated Thunderbird API.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

const JSZip = createRequire(import.meta.url)("jszip");
const code = fs.readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
const DATE = new Date(2025, 3, 15, 11, 14);

function att(name, contentType, { cid, disposition, legacy } = {}) {
  const a = { name, contentType, partName: name, size: 1 };
  if (cid) a.contentId = cid;
  if (!legacy) {
    a.headers = disposition ? { "content-disposition": [`${disposition}; filename="${name}"`] } : {};
    a.contentDisposition = disposition || "attachment"; // what Thunderbird reports
  }
  return a;
}

async function run({ settings = {}, atts, html = "", menu = "extract_files", bodyFails = false }) {
  const saved = [], notes = [], blobs = new Map();
  let click;
  const ev = { addListener() {}, removeListener() {} };
  const browser = {
    i18n: { getMessage: () => "" },
    storage: { local: { get: async (d) => ({ ...d, ...settings }) } },
    runtime: { onInstalled: ev, onStartup: ev, getURL: (u) => u },
    menus: { removeAll: async () => {}, create() {}, onClicked: { addListener: (f) => (click = f) } },
    notifications: { create: (n) => notes.push(n.message) },
    downloads: {
      onChanged: ev,
      download: async (o) => saved.push(o),
      search: async () => [{ state: "complete" }]
    },
    messages: {
      listAttachments: async () => atts,
      listInlineTextParts: async () => {
        if (bodyFails) throw new Error("unreadable");
        return [{ contentType: "text/html", content: html }];
      },
      getAttachmentFile: async (_, part) => new File(["x"], part)
    }
  };
  vm.runInNewContext(code, {
    browser, JSZip, Blob, Date, console: { error() {} },
    URL: { createObjectURL: (b) => (blobs.set("last", b), "blob:x"), revokeObjectURL() {} }
  });
  await click({ menuItemId: menu, selectedMessages: { id: null, messages: [{ id: 1, date: DATE }] } });
  let names = saved.map((o) => o.filename.replace("TB_Attachments/", ""));
  if (menu === "extract_zip" && saved.length) {
    names = Object.keys((await JSZip.loadAsync(await blobs.get("last").arrayBuffer())).files);
  }
  return { names, last: notes.at(-1) };
}

const pdf = att("a.pdf", "application/pdf", { disposition: "attachment" });
const logo = att("logo.png", "image/png", { cid: "logo@x", disposition: "inline" });
const html = '<img src="cid:logo@x">';
const plain = { prefixDate: false };
const skip = { prefixDate: false, skipEmbedded: true };

test("time formats, default unchanged, unknown value falls back", async () => {
  for (const [f, exp] of [[undefined, "1114"], ["HHmm", "1114"], ["HHhmm", "11h14"], ["HH-mm", "11-14"], ["bad", "1114"]]) {
    const { names } = await run({ settings: f ? { timeFormat: f } : {}, atts: [pdf] });
    assert.deepEqual(names, [`2025-04-15_${exp}_a.pdf`]);
  }
});

test("embedded images are kept by default", async () => {
  const r = await run({ settings: plain, atts: [pdf, logo], html });
  assert.deepEqual(r.names, ["a.pdf", "logo.png"]);
  assert.doesNotMatch(r.last, /embedded/);
});

for (const menu of ["extract_files", "extract_zip"]) {
  test(`${menu}: skips the logo, keeps genuine photos, reports the count`, async () => {
    const photo = att("photo.jpg", "image/jpeg", { disposition: "attachment" });
    const outlook = att("scan.png", "image/png", { cid: "scan@x", disposition: "attachment" });
    const r = await run({ settings: skip, atts: [pdf, logo, photo, outlook], html, menu });
    assert.deepEqual(r.names, ["a.pdf", "photo.jpg", "scan.png"]);
    assert.match(r.last, /Done: 3 .*\n1 embedded image/);
  });
}

test("skips an image without a disposition header when the body displays it", async () => {
  const r = await run({ settings: skip, atts: [pdf, att("l.gif", "image/gif", { cid: "logo@x" })], html });
  assert.deepEqual(r.names, ["a.pdf"]);
});

test("matches escaped and percent-encoded references", async () => {
  const atts = [att("1.png", "image/png", { cid: "a&b@x", disposition: "inline" }), att("2.png", "image/png", { cid: "c d@x", disposition: "inline" })];
  const r = await run({ settings: skip, atts, html: "<img src='cid:a&amp;b@x'><td style=\"background:url(cid:c%20d%40x)\">" });
  assert.deepEqual(r.names, []);
  assert.match(r.last, /No attachments found.*\n2 embedded/);
});

test("when in doubt, keeps the file", async () => {
  assert.deepEqual((await run({ settings: skip, atts: [logo], html: "<p>no image</p>" })).names, ["logo.png"]);
  assert.deepEqual((await run({ settings: skip, atts: [logo], html, bodyFails: true })).names, ["logo.png"]);
  const old = att("logo.png", "image/png", { cid: "logo@x", legacy: true });
  assert.deepEqual((await run({ settings: skip, atts: [old], html })).names, ["logo.png"]);
});
