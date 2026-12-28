function localizePage() {
  // Renseigne la langue du document pour l'accessibilité.
  try { document.documentElement.lang = browser.i18n.getUILanguage(); } catch (e) {}

  // Text nodes
  for (const el of document.querySelectorAll("[data-i18n]")) {
    const key = el.getAttribute("data-i18n");
    const msg = browser.i18n.getMessage(key);
    if (msg) el.textContent = msg;
  }

  // Attributes: data-i18n-attr="attr:key" or "attr:key;attr2:key2"
  for (const el of document.querySelectorAll("[data-i18n-attr]")) {
    const spec = el.getAttribute("data-i18n-attr");
    for (const part of spec.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const [attr, key] = trimmed.split(":").map(s => s.trim());
      const msg = browser.i18n.getMessage(key);
      if (msg) el.setAttribute(attr, msg);
    }
  }

  // Page title (some Thunderbird contexts ignore <title> textContent)
  const t = browser.i18n.getMessage("options_page_title");
  if (t) document.title = t;
}

// Le format de l'heure n'a d'effet que si le préfixe est activé.
function syncTimeFormat() {
  document.getElementById("timeFormat").disabled = !document.getElementById("prefixDate").checked;
}

async function load() {
  const { targetSubdir, prefixDate, timeFormat, skipEmbedded } = await browser.storage.local.get({
    targetSubdir: "TB_Attachments",
    prefixDate: true,
    timeFormat: "HHmm",
    skipEmbedded: false
  });
  document.getElementById("subdir").value = targetSubdir;
  document.getElementById("prefixDate").checked = !!prefixDate;
  document.getElementById("timeFormat").value = timeFormat;
  document.getElementById("skipEmbedded").checked = !!skipEmbedded;
  syncTimeFormat();
}

async function save() {
  const v = document.getElementById("subdir").value.trim() || "TB_Attachments";
  const prefixDate = document.getElementById("prefixDate").checked;
  const timeFormat = document.getElementById("timeFormat").value;
  const skipEmbedded = document.getElementById("skipEmbedded").checked;
  await browser.storage.local.set({ targetSubdir: v, prefixDate, timeFormat, skipEmbedded });
  document.getElementById("status").textContent = browser.i18n.getMessage("status_saved") || "Saved";
}

document.addEventListener("DOMContentLoaded", () => {
  localizePage();
  document.getElementById("save").addEventListener("click", save);
  document.getElementById("prefixDate").addEventListener("change", syncTimeFormat);
  load();
});
