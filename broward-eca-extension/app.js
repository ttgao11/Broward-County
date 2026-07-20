// The extension's own page. Collects the search inputs, kicks off the run in the
// background service worker, and renders results in a copy-paste-ready table.

const $ = (id) => document.getElementById(id);
const runBtn = $("run");
const statusEl = $("status");

// ---- status ----------------------------------------------------------------
function renderStatus(s) {
  if (!s || !s.text) { statusEl.style.display = "none"; return; }
  statusEl.style.display = "inline-block";
  statusEl.className = s.kind || "info";
  statusEl.textContent = s.text;
}

// ---- results table + TSV ---------------------------------------------------
function esc(s) {
  return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderResults(res) {
  const rows = (res && res.rows) || [];
  const running = res && res.running;
  runBtn.disabled = !!running;
  runBtn.textContent = running ? "Running…" : "Run search";

  $("stop").disabled = !running;
  if (!rows.length && !running) { $("resultsWrap").style.display = "none"; return; }
  $("resultsWrap").style.display = "block";
  $("count").textContent = rows.length + (running ? " so far…" : " case(s)");

  $("rows").innerHTML = rows.map((r) => {
    const link = r.docUrl
      ? `<a href="${esc(r.docUrl)}" target="_blank" rel="noopener">open</a>`
      : `<span class="muted">—</span>`;
    // What the Zillow check dropped or couldn't confirm — shown on the page only,
    // never in the copy-paste block, so the pasted column D stays clean.
    const note = r.addressNote
      ? `<div class="muted" style="font-size:11px" title="${esc(r.addressNote)}">${esc(r.addressNote.slice(0, 90))}</div>`
      : "";
    const addr = r.address
      ? esc(r.address) + note
      : r.addressError
        ? `<span style="color:#b91c1c" title="${esc(r.addressError)}">${esc(r.addressError)}</span>`
        : `<span class="muted">${running ? "…" : "(not found)"}</span>`;
    return `<tr><td>${esc(r.caseNumber)}</td><td>${esc(r.style)}</td><td>${esc(r.defendants || "")}</td><td>${addr}</td><td>${link}</td></tr>`;
  }).join("");

  // TSV for pasting at A3: A=case number, B=style, C=defendants, D=address.
  $("tsv").value = rows
    .map((r) => [r.caseNumber || "", r.style || "", r.defendants || "", r.address || ""].join("\t"))
    .join("\n");
}

// ---- AI provider + keys (stored locally, used by the offscreen PDF reader) --
const providerEl = $("provider");
function currentAiConfig() {
  return { provider: providerEl.value, openaiKey: $("openaiKey").value.trim(), geminiKey: $("geminiKey").value.trim() };
}
function keyIndicator(cfg) {
  const which = [cfg.openaiKey ? "OpenAI" : null, cfg.geminiKey ? "Gemini" : null].filter(Boolean);
  return which.length ? "Saved ✓ (" + which.join(" + ") + ")" : "No key set";
}
let savedTimer = null;
function saveAIConfig() {
  const cfg = currentAiConfig();
  chrome.storage.local.set({ aiConfig: cfg }).then(() => {
    $("keySaved").textContent = keyIndicator(cfg);
    if (savedTimer) clearTimeout(savedTimer);
    savedTimer = setTimeout(() => { $("keySaved").textContent = keyIndicator(cfg); }, 1500);
  });
}
providerEl.addEventListener("change", saveAIConfig);
$("openaiKey").addEventListener("input", saveAIConfig);
$("geminiKey").addEventListener("input", saveAIConfig);

// ---- search type: label + date visibility ----------------------------------
const LIST_LABELS = { business: "Business names", caseNumber: "Case numbers", citation: "Citation numbers" };
const LIST_PLACEHOLDERS = {
  business: "Lakeview Loan Servicing\nFreedom Mortgage\n…",
  caseNumber: "CACE26009858\nCACE26009929\n…",
  citation: "Citation numbers, one per line",
};
function applySearchType() {
  const t = $("searchType").value;
  $("listLabel").textContent = LIST_LABELS[t] || "Search terms";
  $("businesses").placeholder = LIST_PLACEHOLDERS[t] || "";
  $("dateRow").style.display = t === "business" ? "grid" : "none"; // dates only apply to business
}

// ---- remember the last search inputs ---------------------------------------
function saveInputs() {
  chrome.storage.local.set({ lastInputs: {
    searchType: $("searchType").value, businesses: $("businesses").value,
    fromDate: $("from").value, toDate: $("to").value,
  }});
}
["businesses", "from", "to"].forEach((id) => $(id).addEventListener("input", saveInputs));
$("searchType").addEventListener("change", () => { applySearchType(); saveInputs(); });

function namesList() {
  return $("businesses").value.split("\n").map((s) => s.trim()).filter(Boolean);
}

// ---- run -------------------------------------------------------------------
runBtn.addEventListener("click", async () => {
  // Persist whatever is currently in the AI fields BEFORE running, so a pasted
  // key that didn't fire an input event is still saved.
  await chrome.storage.local.set({ aiConfig: currentAiConfig() });
  renderStatus({ text: "Starting…", kind: "info" });
  runBtn.disabled = true;
  $("stop").disabled = false;
  chrome.runtime.sendMessage({
    type: "RUN",
    params: { searchType: $("searchType").value, names: namesList(), fromDate: $("from").value, toDate: $("to").value },
  });
});

$("stop").addEventListener("click", () => {
  $("stop").disabled = true;
  renderStatus({ text: "Stopping…", kind: "warn" });
  chrome.runtime.sendMessage({ type: "STOP" });
});

// ---- copy ------------------------------------------------------------------
$("copy").addEventListener("click", async () => {
  const text = $("tsv").value;
  try { await navigator.clipboard.writeText(text); }
  catch (_) { $("tsv").select(); document.execCommand("copy"); }
  $("copied").textContent = "Copied ✓";
  setTimeout(() => ($("copied").textContent = ""), 1500);
});

// ---- debug capture ---------------------------------------------------------
$("debug").addEventListener("click", () => {
  $("debugMsg").textContent = "Capturing…";
  chrome.runtime.sendMessage({ type: "DEBUG" }, (resp) => {
    if (chrome.runtime.lastError) { $("debugMsg").textContent = chrome.runtime.lastError.message; return; }
    if (!resp || !resp.ok) { $("debugMsg").textContent = (resp && resp.error) || "Capture failed."; return; }
    $("debugOut").value = JSON.stringify(resp.dump, null, 2);
    $("debugMsg").textContent = "Captured ✓ — copy the box and send it over.";
  });
});
$("debugClick").addEventListener("click", () => {
  $("debugMsg").textContent = "Clicking document & capturing…";
  chrome.runtime.sendMessage({ type: "DEBUG_CLICK" }, (resp) => {
    if (chrome.runtime.lastError) { $("debugMsg").textContent = chrome.runtime.lastError.message; return; }
    if (!resp || !resp.ok) { $("debugMsg").textContent = (resp && resp.error) || "Capture failed."; return; }
    $("debugOut").value = JSON.stringify(resp.dump, null, 2);
    $("debugMsg").textContent = "Captured ✓ — copy the box and send it over.";
  });
});
$("testDoc").addEventListener("click", async () => {
  const url = $("testUrl").value.trim();
  if (!url) { $("debugMsg").textContent = "Paste a document URL first."; return; }
  await chrome.storage.local.set({ aiConfig: currentAiConfig() });
  $("debugMsg").textContent = "Testing…";
  chrome.runtime.sendMessage({ type: "TEST_DOC", url }, (resp) => {
    if (chrome.runtime.lastError) { $("debugMsg").textContent = chrome.runtime.lastError.message; return; }
    if (!resp || !resp.ok) { $("debugMsg").textContent = (resp && resp.error) || "Test failed."; return; }
    $("debugOut").value = JSON.stringify(resp.out, null, 2);
    $("debugMsg").textContent = "Done ✓ — copy the box and send it over.";
  });
});
$("copyDebug").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("debugOut").value); }
  catch (_) { $("debugOut").select(); document.execCommand("copy"); }
  $("debugMsg").textContent = "Copied ✓";
});

// ---- live updates from the background run ----------------------------------
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.status) renderStatus(changes.status.newValue);
  if (changes.results) renderResults(changes.results.newValue);
});

// ---- initial load ----------------------------------------------------------
chrome.storage.local.get(["aiConfig", "lastInputs", "status", "results"]).then((d) => {
  const c = d.aiConfig || {};
  providerEl.value = c.provider === "gemini" ? "gemini" : "openai";
  // Back-compat: an old single-key config maps that key to its provider.
  $("openaiKey").value = c.openaiKey || (c.provider !== "gemini" ? c.key : "") || "";
  $("geminiKey").value = c.geminiKey || (c.provider === "gemini" ? c.key : "") || "";
  $("keySaved").textContent = keyIndicator(currentAiConfig());
  const li = d.lastInputs || {};
  $("searchType").value = li.searchType || "business";
  $("businesses").value = li.businesses || li.businessName || "";
  $("from").value = li.fromDate || "";
  $("to").value = li.toDate || "";
  applySearchType();
  renderStatus(d.status);
  renderResults(d.results);
});
