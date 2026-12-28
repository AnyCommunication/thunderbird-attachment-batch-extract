const MENU_EXTRACT_FILES = "extract_files";
const MENU_EXTRACT_ZIP = "extract_zip";

// i18n with optional positional substitutions ($1, $2…). Falls back to a
// hardcoded string (with manual substitution) if the locale key is missing.
function t(key, fallback, subs) {
  const s = browser.i18n.getMessage(key, subs);
  if (s && s.trim()) return s;
  let out = fallback;
  if (Array.isArray(subs)) {
    subs.forEach((v, i) => {
      out = out.replace(new RegExp("\\$" + (i + 1), "g"), String(v));
    });
  }
  return out;
}

async function getSettings() {
  return browser.storage.local.get({
    targetSubdir: "TB_Attachments",
    prefixDate: true,
    timeFormat: "HHmm",
    skipEmbedded: false
  });
}

// Windows reserved device names (case-insensitive, with or without extension).
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_NAME_LENGTH = 150;

// Nettoie un nom de fichier SANS le tronquer (caractères interdits, espaces,
// noms réservés Windows). La troncature est faite séparément par clampName(),
// pour pouvoir préfixer le nom avant de limiter la longueur totale.
function sanitizeName(s) {
  let name = (s || "file")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[ .]+$/g, ""); // Windows: pas de point ni d'espace en fin de nom

  if (!name) name = "file";

  const dot = name.lastIndexOf(".");
  let base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";

  if (RESERVED_NAMES.test(base)) base = "_" + base;
  return base + ext;
}

// Tronque un nom à MAX_NAME_LENGTH en préservant l'extension.
function clampName(name) {
  if (name.length <= MAX_NAME_LENGTH) return name;
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  return base.slice(0, Math.max(1, MAX_NAME_LENGTH - ext.length)) + ext;
}

// Séparateur heure/minutes selon le format choisi dans les options.
const TIME_SEPARATORS = { "HHmm": "", "HHhmm": "h", "HH-mm": "-" };

// Étiquette de date locale du mail : "2026-01-31_1432" (ou 14h32, 14-32).
function dateTag(d, timeFormat) {
  if (!(d instanceof Date) || isNaN(d.getTime())) return null;
  const p = (n) => String(n).padStart(2, "0");
  const sep = TIME_SEPARATORS[timeFormat] ?? "";
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${sep}${p(d.getMinutes())}`;
}

// Construit le nom final d'une pièce jointe.
//  - nom de repli intelligent si la PJ n'a pas de nom (ex. message attaché .eml)
//  - préfixe optionnel "AAAA-MM-JJ_HHMM_" issu de la date du mail (format
//    de l'heure réglable)
//  - longueur totale limitée
function buildName(rawName, contentType, msgDate, usePrefix, timeFormat) {
  let raw = rawName;
  if (!raw || !raw.trim()) {
    if (contentType && /message\/rfc822/i.test(contentType)) raw = "message.eml";
    else raw = "attachment";
  }
  let name = sanitizeName(raw);
  if (usePrefix) {
    const tag = dateTag(msgDate, timeFormat);
    if (tag) name = `${tag}_${name}`;
  }
  return clampName(name);
}

// Renvoie un nom unique pour l'archive ZIP : "facture.pdf", "facture (1).pdf"…
function uniqueZipName(used, name) {
  if (!used.has(name)) {
    used.add(name);
    return name;
  }
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let i = 1;
  let candidate;
  do {
    candidate = `${base} (${i++})${ext}`;
  } while (used.has(candidate));
  used.add(candidate);
  return candidate;
}

// Image candidate à l'exclusion : elle porte un Content-ID et l'expéditeur ne l'a
// pas déclarée comme vraie pièce jointe. On lit l'en-tête d'origine et non
// att.contentDisposition, car Thunderbird y met "attachment" quand l'en-tête est
// absent. Avant Thunderbird 135, att.headers n'existe pas : on n'exclut rien.
function mayBeEmbeddedImage(att) {
  if (!att.headers || !att.contentId) return false;
  if (!/^image\//i.test(att.contentType || "")) return false;
  const raw = att.headers["content-disposition"]?.[0] || "";
  return raw.split(";")[0].trim().toLowerCase() !== "attachment";
}

// Content-ID des images réellement affichées par le corps HTML ("cid:…").
async function getReferencedContentIds(messageId) {
  const ids = new Set();
  const parts = await browser.messages.listInlineTextParts(messageId);
  for (const part of parts) {
    if (!/^text\/html/i.test(part.contentType || "")) continue;
    for (const [, ref] of (part.content || "").matchAll(/\bcid:([^"'\s<>)]+)/gi)) {
      const id = ref.replace(/&amp;/gi, "&");
      ids.add(id);
      try { ids.add(decodeURIComponent(id)); } catch (e) { /* "%" isolé */ }
    }
  }
  return ids;
}

// Sépare les pièces jointes à garder des images intégrées au corps du mail.
// Dans le doute (corps illisible, image non référencée), on garde le fichier.
async function dropEmbeddedImages(messageId, atts) {
  if (!atts.some(mayBeEmbeddedImage)) return { kept: atts, skipped: 0 };
  try {
    const ids = await getReferencedContentIds(messageId);
    const kept = atts.filter((att) => !(mayBeEmbeddedImage(att) && ids.has(att.contentId.trim())));
    return { kept, skipped: atts.length - kept.length };
  } catch (e) {
    console.error("Corps du message illisible, images intégrées conservées:", messageId, e);
    return { kept: atts, skipped: 0 };
  }
}

// Liste toutes les pièces jointes des messages. Le listage de CHAQUE message est
// isolé : un message illisible (ex. structure inattendue) est compté en erreur
// et n'interrompt plus tout le lot. On conserve la date du message pour le préfixe.
async function getAllAttachmentsForMessages(messages, skipEmbedded) {
  const items = [];
  let messageErrors = 0;
  let skipped = 0;
  for (const msg of messages) {
    try {
      let atts = await browser.messages.listAttachments(msg.id);
      if (skipEmbedded) {
        const result = await dropEmbeddedImages(msg.id, atts);
        atts = result.kept;
        skipped += result.skipped;
      }
      for (const att of atts) {
        items.push({ messageId: msg.id, msgDate: msg.date, attachment: att });
      }
    } catch (e) {
      messageErrors++;
      console.error("Échec du listage des pièces jointes du message:", msg.id, e);
    }
  }
  return { items, messageErrors, skipped };
}

function normalizeSubdir(input) {
  let s = (input || "TB_Attachments").trim();
  s = s.replace(/\\/g, "/");      // Convertit \ en / pour Windows
  s = s.replace(/^\/+/, "");      // Retire les / au début
  s = s.replace(/\.\./g, "_");    // Empêche les remontées de dossier
  s = s.replace(/\/{2,}/g, "/");  // Retire les doubles //
  s = s.replace(/\/+$/, "");      // Retire le / final
  return s || "TB_Attachments";
}

// Attend la fin d'UN téléchargement précis (filtré par downloadId) ET ferme la
// course : si l'événement a déjà eu lieu avant l'attachement du listener,
// downloads.search() le rattrape immédiatement.
function waitForDownloadComplete(downloadId) {
  return new Promise((resolve) => {
    let settled = false;
    function finish(state) {
      if (settled) return;
      settled = true;
      browser.downloads.onChanged.removeListener(handler);
      resolve(state);
    }
    function handler(delta) {
      if (delta.id !== downloadId) return;
      if (delta.state && (delta.state.current === "complete" || delta.state.current === "interrupted")) {
        finish(delta.state.current);
      }
    }
    browser.downloads.onChanged.addListener(handler);
    browser.downloads.search({ id: downloadId }).then((results) => {
      const item = results && results[0];
      if (item && (item.state === "complete" || item.state === "interrupted")) {
        finish(item.state);
      }
    }).catch(() => {});
  });
}

async function downloadBlobToSubdir(subdir, filename, blob) {
  const safeSubdir = normalizeSubdir(subdir);
  const url = URL.createObjectURL(blob);
  try {
    const downloadId = await browser.downloads.download({
      url,
      filename: `${safeSubdir}/${filename}`,
      conflictAction: "uniquify",
      saveAs: false
    });
    const state = await waitForDownloadComplete(downloadId);
    if (state === "interrupted") {
      const [item] = await browser.downloads.search({ id: downloadId });
      throw new Error("download_interrupted: " + (item?.error || "unknown"));
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function extractAsFiles(selectedMessages) {
  const { targetSubdir, prefixDate, timeFormat, skipEmbedded } = await getSettings();
  const subdir = normalizeSubdir(targetSubdir);
  const { items, messageErrors, skipped } = await getAllAttachmentsForMessages(selectedMessages, skipEmbedded);

  let ok = 0;
  let failed = messageErrors;
  for (const item of items) {
    try {
      const att = item.attachment;
      const file = await browser.messages.getAttachmentFile(item.messageId, att.partName);
      const name = buildName(att.name || file.name, att.contentType, item.msgDate, prefixDate, timeFormat);
      const blob = file instanceof Blob ? file : new Blob([await file.arrayBuffer()]);
      await downloadBlobToSubdir(subdir, name, blob);
      ok++;
    } catch (e) {
      failed++;
      console.error("Échec d'une pièce jointe (fichiers):", item, e);
    }
  }
  return { total: items.length + messageErrors, ok, failed, skipped, subdir };
}

async function extractAsZip(selectedMessages) {
  const { targetSubdir, prefixDate, timeFormat, skipEmbedded } = await getSettings();
  const subdir = normalizeSubdir(targetSubdir);
  const zip = new JSZip();
  const { items, messageErrors, skipped } = await getAllAttachmentsForMessages(selectedMessages, skipEmbedded);

  const used = new Set();
  let ok = 0;
  let failed = messageErrors;
  for (const item of items) {
    try {
      const att = item.attachment;
      const file = await browser.messages.getAttachmentFile(item.messageId, att.partName);
      const name = uniqueZipName(
        used,
        buildName(att.name || file.name, att.contentType, item.msgDate, prefixDate, timeFormat)
      );
      const buf = await file.arrayBuffer();
      zip.file(name, buf);
      ok++;
    } catch (e) {
      failed++;
      console.error("Échec d'une pièce jointe (zip):", item, e);
    }
  }

  if (ok === 0) {
    return { total: items.length + messageErrors, ok: 0, failed, skipped, subdir };
  }

  const zipBlob = await zip.generateAsync({ type: "blob" });
  const zipName = `attachments_${new Date().toISOString().replace(/[:.]/g, "_")}.zip`;
  await downloadBlobToSubdir(subdir, zipName, zipBlob);
  return { total: items.length + messageErrors, ok, failed, skipped, subdir, zipName };
}

function notify(message) {
  try {
    browser.notifications.create({
      type: "basic",
      iconUrl: browser.runtime.getURL("icons/icon-64.png"),
      title: t("extName", "Attachment Batch Extract"),
      message
    });
  } catch (e) {
    console.error("notify failed:", e);
  }
}

async function ensureMenus() {
  try {
    // En dev (installation temporaire), onInstalled ne se déclenche pas toujours.
    // removeAll évite les doublons lors des reloads.
    await browser.menus.removeAll();

    browser.menus.create({
      id: MENU_EXTRACT_FILES,
      title: t("menu_extract_files", "Extract attachments, separate files"),
      contexts: ["message_list"]
    });

    browser.menus.create({
      id: MENU_EXTRACT_ZIP,
      title: t("menu_extract_zip", "Extract attachments, ZIP file"),
      contexts: ["message_list"]
    });
  } catch (e) {
    console.error("ensureMenus failed:", e);
  }
}

// Crée les menus dans tous les cas : installation, démarrage, et chargement (dev/reload)
browser.runtime.onInstalled.addListener(() => { ensureMenus(); });
browser.runtime.onStartup.addListener(() => { ensureMenus(); });
ensureMenus();

// Parcourt toutes les pages d'une MessageList pour dépasser la limite de 100 messages/page.
async function getAllSelectedMessages(messageList) {
  let page = messageList;
  const all = [...page.messages];
  while (page.id) {
    page = await browser.messages.continueList(page.id);
    all.push(...page.messages);
  }
  return all;
}

// Verrou : empêche deux extractions simultanées (double-clic, etc.).
let busy = false;

browser.menus.onClicked.addListener(async (info) => {
  if (info.menuItemId !== MENU_EXTRACT_FILES && info.menuItemId !== MENU_EXTRACT_ZIP) return;
  if (!info.selectedMessages?.messages?.length) return;

  if (busy) {
    notify(t("notif_busy", "An extraction is already running, please wait."));
    return;
  }
  busy = true;

  try {
    const selectedMessages = await getAllSelectedMessages(info.selectedMessages);
    notify(t("notif_start", "Extracting… ($1 message(s))", [selectedMessages.length]));

    const result = info.menuItemId === MENU_EXTRACT_ZIP
      ? await extractAsZip(selectedMessages)
      : await extractAsFiles(selectedMessages);

    const skippedNote = result.skipped > 0
      ? "\n" + t("notif_skipped", "$1 embedded image(s) skipped", [result.skipped])
      : "";

    if (result.total === 0) {
      notify(t("notif_none", "No attachments found in the selected messages.") + skippedNote);
    } else if (result.failed > 0) {
      notify(t(
        "notif_done_partial",
        "Done with errors: $1/$2 → $3 ($4 failed)",
        [result.ok, result.total, result.subdir, result.failed]
      ) + skippedNote);
    } else {
      notify(t("notif_done", "Done: $1 attachment(s) → $2", [result.ok, result.subdir]) + skippedNote);
    }
  } catch (e) {
    console.error(e);
    notify(t("notif_error", "Extraction failed. See console for details."));
  } finally {
    busy = false;
  }
});
