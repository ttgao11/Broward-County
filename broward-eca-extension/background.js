// Service worker: orchestrates the whole run.
//  1. Clicking the toolbar icon opens the extension's own page (app.html).
//  2. That page collects the Business Name + date range and sends a RUN message.
//  3. We open the Broward Clerk ECA site, fill the Business Name search, clear
//     the site's challenge wall (Cloudflare Turnstile passes itself; an
//     interactive reCAPTCHA waits on the user), and submit.
//  4. On the results page we read each case row, then drive the tab to open each
//     case, read its defendants, and for each defendant open the eSummons
//     document to pull the defendant's address (read in an offscreen document).
//  5. Store the rows so app.html can render a copy-paste-ready table.
//
//  No Google sign-in / Sheets API — results are pasted into the sheet by hand.

importScripts("config.js");

const INDEX_URL = "https://www.browardclerk.org//Web2/CaseSearchECA/Index/?AccessLevel=ANONYMOUS";
const CAPTCHA_WAIT_MS = 180000;  // interactive challenge: up to 3 min for the user to solve it
const TURNSTILE_WAIT_MS = 15000; // Cloudflare passes itself; short grace period, then just search

// ---- cancellation (Stop button) ---------------------------------------------
let CANCEL = false;
function ckCancel() { if (CANCEL) throw new Error("__CANCELLED__"); }

// ---- status + results shared with app.html via storage ----------------------
async function setStatus(text, kind) {
  await chrome.storage.local.set({ status: { text, kind: kind || "info", at: Date.now() } });
}
async function setResults(rows, running) {
  await chrome.storage.local.set({ results: { rows: rows || [], running: !!running, at: Date.now() } });
}
async function markNotRunning() {
  const cur = (await chrome.storage.local.get("results")).results || { rows: [] };
  await setResults(cur.rows || [], false);
}

// ---- open / focus the extension page ----------------------------------------
async function openAppPage() {
  const url = chrome.runtime.getURL("app.html");
  const existing = await chrome.tabs.query({ url });
  if (existing && existing[0]) {
    await chrome.tabs.update(existing[0].id, { active: true });
    await chrome.windows.update(existing[0].windowId, { focused: true });
  } else {
    await createTab({ url });
  }
}
chrome.action.onClicked.addListener(openAppPage);

// ---- tab + content-script plumbing -----------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitForTabComplete(tabId, timeout = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(listener); resolve(); };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") finish(); };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (t) => { if (chrome.runtime.lastError) return finish(); if (t && t.status === "complete") finish(); });
    setTimeout(finish, timeout); // a tab embedding a PDF may never report "complete"
  });
}

// Wait until the tab finishes loading a URL matching `predicate(url)`.
function waitForNav(tabId, predicate, timeout = 30000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(listener); resolve(v); };
    const check = async () => {
      try {
        const t = await chrome.tabs.get(tabId);
        if (t && t.status === "complete" && predicate(t.url || "")) finish(true);
      } catch (_) {}
    };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") check(); };
    chrome.tabs.onUpdated.addListener(listener);
    check();
    setTimeout(() => finish(false), timeout);
  });
}

async function pingContent(tabId, tries = 30) {
  for (let i = 0; i < tries; i++) {
    try {
      // Per-attempt cap: an orphaned content script (left over from a previous
      // extension reload) can accept the message and never call sendResponse,
      // which would otherwise leave this await pending forever.
      const r = await withTimeout(chrome.tabs.sendMessage(tabId, { type: "PING" }), 2000, "ping timeout");
      if (r && r.ok) return r;
    } catch (_) { /* not ready yet */ }
    await sleep(500);
  }
  throw new Error("Broward content script did not respond (is the Broward tab open?).");
}

// chrome.tabs.create can hang (window in a transient state, target crashed);
// nothing downstream has its own guard, so cap it here.
async function createTab(opts, ms = 15000) {
  return await withTimeout(chrome.tabs.create(opts), ms, "opening a tab timed out");
}

// Never wait forever on a content-script reply: if the page (or a document fetch
// inside it) stalls, reject so the caller can record an error and move on instead
// of wedging the whole run with no output.
function sendToContent(tabId, msg, timeout = 60000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, arg) => { if (done) return; done = true; clearTimeout(timer); fn(arg); };
    const timer = setTimeout(
      () => finish(reject, new Error(`Broward page did not respond to ${(msg && msg.type) || "message"} within ${Math.round(timeout / 1000)}s`)),
      timeout,
    );
    try {
      chrome.tabs.sendMessage(tabId, msg, (resp) => {
        if (chrome.runtime.lastError) return finish(reject, new Error(chrome.runtime.lastError.message));
        if (!resp) return finish(reject, new Error("No response from the Broward page."));
        if (!resp.ok) return finish(reject, new Error(resp.error || "Broward page error"));
        finish(resolve, resp);
      });
    } catch (e) { finish(reject, e); }
  });
}

// Budget for reading ONE defendant's document end to end: opening the viewer,
// downloading the file, the model read, and the OpenAI file-OCR fallback. The
// OCR stage (upload + a second model pass) is what pushed this past the old
// 3 minutes; the offscreen side keeps itself inside its own share (see
// OCR_BUDGET_MS in offscreen.js) so this is a backstop, not the normal path.
const DOC_READ_TIMEOUT_MS = 300000;

// What the offscreen reader gets for one document: the model read plus the
// OpenAI file-OCR fallback. It enforces this itself (DEADLINE in offscreen.js)
// and we race it slightly higher, so a stuck read reports its own error.
const OFFSCREEN_BUDGET_MS = 150000;

// Stamped into error messages so it is obvious which build actually ran — a
// stale service worker silently answering with old code is otherwise
// indistinguishable from a fix that did not work.
const BUILD = chrome.runtime.getManifest().version;

// Breadcrumb for the stage a document read is currently in. A timeout aborts the
// promise and loses its diag, so the message reports this instead of just
// "timed out" with no clue which step hung.
let DOC_STAGE = "";
function docStage(s) { DOC_STAGE = s + " @" + new Date().toISOString().slice(11, 19); }

// Race any promise against a timeout so one stuck step can't stall the run.
// `label` may be a function, which is called WHEN the timer fires — a plain
// template string is built before the promise starts, so anything it interpolates
// (the current stage) would be stale by the time it is reported.
function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const msg = typeof label === "function" ? label() : label;
      reject(new Error(msg || `timed out after ${ms}ms`));
    }, ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

// ---- offscreen document reader ---------------------------------------------
let creatingOffscreen = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["WORKERS"],
      justification: "Parse Broward eSummons documents to extract the defendant's address.",
    });
  }
  await creatingOffscreen;
  creatingOffscreen = null;
}

async function loadAiConfig() {
  try { return (await chrome.storage.local.get("aiConfig")).aiConfig || {}; }
  catch (_) { return {}; }
}

// `mode` picks what the reader is looking for: "" (default) is an eSummons, so
// the answer is the served defendant's mailing address; "complaint" is the
// Complaint, where the answer is the property address on its Note page.
function askOffscreenForAddress(url, defendant, aiConfig, mode) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ target: "offscreen", type: "EXTRACT_ADDRESS", url, defendant, aiConfig, mode }, (resp) => {
      if (chrome.runtime.lastError) { resolve({ address: "", error: chrome.runtime.lastError.message }); return; }
      resolve({ address: (resp && resp.address) || "", error: (resp && resp.error) || "" });
    });
  });
}

function askOffscreenForAddressBytes(b64, mime, defendant, aiConfig, mode) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ target: "offscreen", type: "EXTRACT_ADDRESS_BYTES", b64, mime, defendant, aiConfig, mode }, (resp) => {
      if (chrome.runtime.lastError) { resolve({ address: "", error: chrome.runtime.lastError.message }); return; }
      resolve({ address: (resp && resp.address) || "", error: (resp && resp.error) || "" });
    });
  });
}

// ---- capture a PDF a viewer page loads, via the debugger Network domain ------
function dbgCmd(target, method, params) {
  return new Promise((res, rej) =>
    chrome.debugger.sendCommand(target, method, params, (r) =>
      chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res(r)));
}

async function getPdfViaDebugger(url) {
  const tab = await createTab({ url: "about:blank", active: false });
  const target = { tabId: tab.id };
  const cleanup = async () => {
    try { await new Promise((r) => chrome.debugger.detach(target, () => { void chrome.runtime.lastError; r(); })); } catch (_) {}
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
  };
  try {
    await new Promise((res, rej) => chrome.debugger.attach(target, "1.3", () =>
      chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res()));
    await dbgCmd(target, "Network.enable", {});
    const b64 = await new Promise((resolve) => {
      const pdfReqs = new Set();
      let settled = false;
      const finish = (v) => { if (settled) return; settled = true; chrome.debugger.onEvent.removeListener(onEvent); resolve(v); };
      const onEvent = (src, method, params) => {
        if (!src || src.tabId !== tab.id) return;
        if (method === "Network.responseReceived") {
          const resp = params.response || {};
          const hdr = resp.headers || {};
          const ct = (resp.mimeType || "") + " " + (hdr["content-type"] || hdr["Content-Type"] || "");
          if (/application\/pdf|octet-stream/i.test(ct)) pdfReqs.add(params.requestId);
        } else if (method === "Network.loadingFinished" && pdfReqs.has(params.requestId)) {
          chrome.debugger.sendCommand(target, "Network.getResponseBody", { requestId: params.requestId }, (r) => {
            if (chrome.runtime.lastError || !r || !r.base64Encoded || !r.body) return;
            finish(r.body);
          });
        }
      };
      chrome.debugger.onEvent.addListener(onEvent);
      chrome.tabs.update(tab.id, { url });
      setTimeout(() => finish(""), 20000);
    });
    return b64 || "";
  } finally { await cleanup(); }
}

async function getPdfViaContentScript(url) {
  let tab;
  try {
    tab = await createTab({ url, active: false });
    await waitForTabComplete(tab.id);
    await pingContent(tab.id, 20);
    const resp = await sendToContent(tab.id, { type: "CAPTURE_PDF", timeout: 15000 });
    return (resp && resp.b64) || "";
  } catch (_) { return ""; }
  finally { if (tab && tab.id != null) { try { await chrome.tabs.remove(tab.id); } catch (_) {} } }
}

async function getPdfBytesViaTab(url) {
  try { const b64 = await getPdfViaDebugger(url); if (b64) return b64; } catch (_) {}
  return await getPdfViaContentScript(url);
}

// A document viewer page often embeds the real PDF/image via src/href.
function findEmbeddedDocUrlInHtml(html, baseUrl) {
  const m = (html || "").match(/(?:src|href|data|value)\s*=\s*["']([^"']+\.(?:pdf|tiff?|png|jpe?g)(?:\?[^"']*)?)["']/i) ||
    (html || "").match(/(?:src|href)\s*=\s*["']([^"']*(?:viewdocument|getdocument|documentviewer|\/document\/|viewer)[^"']*)["']/i);
  if (m) { try { return new URL(m[1], baseUrl).href; } catch (_) { return ""; } }
  return "";
}

// The offscreen document writes its current step to storage; read it back when
// it stops answering, so "did not answer" says WHICH step it died on.
async function lastOffscreenStage() {
  try {
    const o = (await chrome.storage.local.get("offStage")).offStage;
    if (!o) return "(no offscreen stage recorded)";
    return `(last offscreen stage: ${o.stage}, ${Math.round((Date.now() - o.at) / 1000)}s ago)`;
  } catch (_) { return "(offscreen stage unreadable)"; }
}

function askOffscreenPagesOnce(pages, defendant, aiConfig, mode) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ target: "offscreen", type: "EXTRACT_ADDRESS_PAGES", pages, defendant, aiConfig, mode, budgetMs: OFFSCREEN_BUDGET_MS }, (resp) => {
      if (chrome.runtime.lastError) { resolve({ address: "", error: chrome.runtime.lastError.message }); return; }
      resolve({ address: (resp && resp.address) || "", error: (resp && resp.error) || "" });
    });
  });
}

// The offscreen document can be torn down mid-read (long uploads, memory
// pressure from big page images), which surfaces as "the message channel closed
// before a response was received". Recreate it and retry once with fewer, and if
// that still fails, fall back to the single biggest page.
async function askOffscreenPages(pages, defendant, aiConfig, mode) {
  await ensureOffscreen();
  let out = await withTimeout(askOffscreenPagesOnce(pages, defendant, aiConfig, mode), OFFSCREEN_BUDGET_MS + 15000,
    () => `the offscreen reader did not answer within ${Math.round(OFFSCREEN_BUDGET_MS / 1000)}s`).catch((e) => ({ address: "", error: String(e.message || e) }));
  if (!out.address && /did not answer/.test(out.error || "")) out.error += " " + (await lastOffscreenStage());
  if (out.address || !/message channel closed|Receiving end does not exist/i.test(out.error || "")) return out;

  const biggest = (pages || []).slice().sort((a, b) => (b.b64 || "").length - (a.b64 || "").length);
  for (const attempt of [biggest.slice(0, 2), biggest.slice(0, 1)]) {
    if (!attempt.length) break;
    try { await chrome.offscreen.closeDocument(); } catch (_) {}
    await ensureOffscreen();
    out = await askOffscreenPagesOnce(attempt, defendant, aiConfig, mode);
    if (out.address) return out;
    if (!/message channel closed|Receiving end does not exist/i.test(out.error || "")) return out;
  }
  return { address: "", error: (out.error || "offscreen reader died") + " (offscreen document kept closing)" };
}

// The eSummons is a multi-page image; one URL returns one page. Build candidate
// "page N" URL variants from the document URL so we can pull every page.
function pageUrlBuilders(url) {
  const out = [];
  let u;
  try { u = new URL(url); } catch (_) { return out; }
  const pageNames = ["page", "pg", "p", "pagenumber", "pageindex", "pageno", "pagenum"];
  // a) an existing numeric query param that names a page
  for (const key of Array.from(u.searchParams.keys())) {
    if (pageNames.includes(key.toLowerCase()) && /^\d+$/.test(u.searchParams.get(key))) {
      const cur = parseInt(u.searchParams.get(key), 10);
      out.push({ current: cur, start: Math.max(0, cur - 1), make: (n) => { const x = new URL(url); x.searchParams.set(key, String(n)); return x.href; } });
    }
  }
  // b) a trailing /<digits> path segment
  const mPath = u.pathname.match(/^(.*\/)(\d+)$/);
  if (mPath) {
    const cur = parseInt(mPath[2], 10);
    out.push({ current: cur, start: Math.max(0, cur - 1), make: (n) => { const x = new URL(url); x.pathname = mPath[1] + n; return x.href; } });
  }
  // c) no obvious param — try appending &page=N
  out.push({ current: -1, start: 0, make: (n) => { const x = new URL(url); x.searchParams.set("page", String(n)); return x.href; } });
  return out;
}

// Collect all pages of a document, given the first page already fetched.
async function collectDocPages(caseTabId, url, firstPage) {
  const pages = [{ b64: firstPage.b64, mime: firstPage.mime || "image/png" }];
  if (caseTabId == null) return pages;
  const seen = new Set([firstPage.b64]);
  let totalFetches = 0;
  for (const b of pageUrlBuilders(url)) {
    const got = [];
    for (let n = b.start; n <= b.start + 6 && totalFetches < 6; n++) {
      if (n === b.current) continue;
      totalFetches++;
      let f; try { f = await sendToContent(caseTabId, { type: "FETCH_DOC", url: b.make(n) }); } catch (_) { f = null; }
      if (!f || !f.b64) { if (got.length) break; else continue; }
      if (seen.has(f.b64)) continue; // duplicate page -> out of range
      seen.add(f.b64); got.push({ b64: f.b64, mime: f.mime || "image/png" });
    }
    if (got.length) { pages.push(...got); break; }
  }
  return pages;
}

// Turn a document-viewer response into a list of page images/PDFs. If it's a PDF
// or image, use it directly (and try sibling pages for single images); if it's
// the viewer HTML, pull out the page image/PDF URLs it references and fetch each.
async function pagesFromResp(caseTabId, resp, baseUrl) {
  const pages = [];
  if (!resp) return pages;
  if (resp.b64) {
    pages.push({ b64: resp.b64, mime: resp.mime || "application/pdf" });
    if (!/pdf/i.test(resp.mime || "") && baseUrl) {
      const more = await collectMorePages(caseTabId, baseUrl, new Set([resp.b64]));
      pages.push(...more);
    }
    return pages;
  }
  if (resp.html) {
    const seen = new Set();
    for (const u of extractDocUrlsFromHtml(resp.html, baseUrl || "")) {
      let f; try { f = await sendToContent(caseTabId, { type: "FETCH_DOC", url: u }); } catch (_) { f = null; }
      if (f && f.b64 && !seen.has(f.b64)) { seen.add(f.b64); pages.push({ b64: f.b64, mime: f.mime || "image/png" }); }
    }
  }
  return pages;
}

// Pull document/page image URLs out of a viewer HTML page.
function extractDocUrlsFromHtml(html, base) {
  const urls = []; const seen = new Set();
  const re = /(?:src|href|data|data-src|value)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    const v = m[1];
    if (/^data:image\//i.test(v)) { if (!seen.has(v)) { seen.add(v); urls.push(v); } continue; }
    if (/\.(css|js|ico|svg|gif|woff2?|ttf)(\?|$)/i.test(v)) continue;
    if (!/\.(pdf|tiff?|png|jpe?g)(\?|$)|getdocument|documentimage|docimage|getpage|viewdocument|image\/|\/image|\/page|content/i.test(v)) continue;
    try { const abs = new URL(v, base).href; if (!seen.has(abs)) { seen.add(abs); urls.push(abs); } } catch (_) {}
  }
  return urls;
}

// Try sibling pages of a single-image document via page-number URL variants.
async function collectMorePages(caseTabId, url, seen) {
  const out = [];
  if (caseTabId == null || !url) return out;
  let total = 0;
  for (const b of pageUrlBuilders(url)) {
    const got = [];
    for (let n = b.start; n <= b.start + 6 && total < 6; n++) {
      if (n === b.current) continue;
      total++;
      let f; try { f = await sendToContent(caseTabId, { type: "FETCH_DOC", url: b.make(n) }); } catch (_) { f = null; }
      if (!f || !f.b64) { if (got.length) break; else continue; }
      if (seen.has(f.b64)) continue;
      seen.add(f.b64); got.push({ b64: f.b64, mime: f.mime || "image/png" });
    }
    if (got.length) { out.push(...got); break; }
  }
  return out;
}

// Open the document in a throwaway tab and let the viewer's own JavaScript
// render every page, then capture them. The most reliable path for multi-page
// docs whose later pages load lazily.
function captureVisible(windowId) {
  return new Promise((resolve) => {
    chrome.tabs.captureVisibleTab(windowId, { format: "png" }, (dataUrl) => {
      resolve({ dataUrl: dataUrl || "", err: chrome.runtime.lastError ? chrome.runtime.lastError.message : "" });
    });
  });
}

// Open the document in a visible tab so the viewer renders it, then screenshot
// the page top-to-bottom. Works regardless of how the doc is rendered (image,
// canvas, PDF plugin, TIFF) because it captures pixels.
async function getDocViaScreenshots(action, viewer) {
  const tab = await createTab({ url: "https://www.browardclerk.org/Web2/CaseSearchECA/", active: true });
  try {
    await waitForTabComplete(tab.id);
    await pingContent(tab.id, 20);
    docStage("viewer: submitting token");
    await sendToContent(tab.id, { type: "SUBMIT_VIEWER", action, viewer });
    await sleep(900);
    await waitForTabComplete(tab.id);
    await pingContent(tab.id, 20);
    await sleep(2500); // let the viewer render

    try { await chrome.windows.update(tab.windowId, { focused: true }); } catch (_) {}
    let info = { scrollHeight: 0, innerHeight: 900, diag: null };
    try { info = await sendToContent(tab.id, { type: "SCROLL_INFO" }); } catch (_) {}
    const shots = [];
    let capErr = "";
    const step = Math.max(300, (info.innerHeight || 900) - 90);
    const maxShots = 8;
    let y = 0, guard = 0;
    do {
      try { await sendToContent(tab.id, { type: "SCROLL_TO", y }); } catch (_) {}
      await sleep(550);
      try { await chrome.tabs.update(tab.id, { active: true }); } catch (_) {}
      const c = await captureVisible(tab.windowId);
      if (c.dataUrl) shots.push(c.dataUrl); else if (c.err) capErr = c.err;
      y += step; guard++;
    } while (y < (info.scrollHeight || 0) && guard < maxShots);

    const pages = shots.map((d) => ({ b64: d.slice(d.indexOf(",") + 1), mime: "image/png" }));
    return { pages, diag: { shots: shots.length, capErr, scrollHeight: info.scrollHeight, viewer: info.diag } };
  } catch (e) { return { pages: [], diag: { error: String(e.message || e) } }; }
  finally { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
}

// Open the viewer (POST the token) in a tab with the debugger attached, and grab
// the image/PDF response bodies the viewer downloads — the real page bytes,
// regardless of how the DOM presents them. One tab, one token use.
async function getDocViaDebugger(action, viewer) {
  const tab = await createTab({ url: "https://www.browardclerk.org/Web2/CaseSearchECA/", active: false });
  const target = { tabId: tab.id };
  const collected = [];
  const wanted = new Map();
  const onEvent = (src, method, params) => {
    if (!src || src.tabId !== tab.id) return;
    if (method === "Network.responseReceived") {
      const mime = ((params.response || {}).mimeType || "").toLowerCase();
      if (/image\/(png|jpe?g|tiff?|bmp)|application\/pdf|octet-stream/.test(mime)) wanted.set(params.requestId, mime);
    } else if (method === "Network.loadingFinished" && wanted.has(params.requestId)) {
      const rid = params.requestId, mime = wanted.get(rid); wanted.delete(rid);
      chrome.debugger.sendCommand(target, "Network.getResponseBody", { requestId: rid }, (r) => {
        if (chrome.runtime.lastError || !r || !r.base64Encoded || !r.body || r.body.length < 2500) return;
        const m = /pdf/.test(mime) ? "application/pdf" : (/tiff?/.test(mime) ? "image/tiff" : (mime.split(";")[0] || "image/png"));
        collected.push({ b64: r.body, mime: m });
      });
    }
  };
  const cleanup = async () => {
    try { chrome.debugger.onEvent.removeListener(onEvent); } catch (_) {}
    try { await new Promise((r) => chrome.debugger.detach(target, () => { void chrome.runtime.lastError; r(); })); } catch (_) {}
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
  };
  try {
    await waitForTabComplete(tab.id);
    await pingContent(tab.id, 12);
    await new Promise((res, rej) => chrome.debugger.attach(target, "1.3", () => chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res()));
    await dbgCmd(target, "Network.enable", {});
    chrome.debugger.onEvent.addListener(onEvent);
    await sendToContent(tab.id, { type: "SUBMIT_VIEWER", action, viewer });
    const start = Date.now();
    while (Date.now() - start < 9000) { await sleep(500); if (collected.length >= 2) break; }
    await sleep(1500); // let pending getResponseBody callbacks finish
    return { pages: collected.slice(), diag: { captured: collected.length, mimes: collected.map((p) => p.mime) } };
  } finally { await cleanup(); }
}

async function getDocViaViewerTab(action, viewer) {
  const tab = await createTab({ url: "https://www.browardclerk.org/Web2/CaseSearchECA/", active: false });
  try {
    await waitForTabComplete(tab.id);
    await pingContent(tab.id, 20);
    await sendToContent(tab.id, { type: "SUBMIT_VIEWER", action, viewer });
    await sleep(600);
    await waitForTabComplete(tab.id); // navigation to DocumentViewer
    await pingContent(tab.id, 20);
    const resp = await sendToContent(tab.id, { type: "CAPTURE_VIEWER", timeout: 14000 });
    return { pages: (resp && resp.pages) || [], diag: (resp && resp.diag) || null };
  } catch (e) { return { pages: [], diag: { error: String(e.message || e) } }; }
  finally { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
}

// Open the viewer ONCE (the Viewer token is single-use), VISIBLY (so the PDF —
// which loads a few seconds late — actually renders). First try to grab the PDF
// bytes (hook/embed). If it's shown in the browser's PDF viewer (unreadable by
// script), screenshot the rendered page instead.
async function getDocFromViewer(action, viewer) {
  const diag = {};
  docStage("viewer: opening tab");
  const tab = await createTab({ url: "https://www.browardclerk.org/Web2/CaseSearchECA/", active: true });
  docStage("viewer: tab " + tab.id + " created");
  let pdfB64 = "";
  const onMsg = (m, sender) => {
    if (m && m.type === "PDF_CAPTURED" && sender.tab && sender.tab.id === tab.id && m.b64 && m.b64.length > pdfB64.length) pdfB64 = m.b64;
  };
  chrome.runtime.onMessage.addListener(onMsg);
  try {
    docStage("viewer: waiting for the tab to finish loading");
    await waitForTabComplete(tab.id, 15000);
    try {
      docStage("viewer: waiting for the content script");
      await pingContent(tab.id, 40); // ~20s: a freshly opened ECA tab can be slow to inject the content script
    } catch (e) {
      // Ping failed — record what the tab is ACTUALLY showing so the diag is
      // actionable (redirect, Cloudflare/session page, or a raw PDF with no
      // content script) instead of a bare "did not respond".
      try {
        const t = await chrome.tabs.get(tab.id);
        diag.tabUrl = t.url || t.pendingUrl || "";
        diag.tabStatus = t.status;
        diag.tabTitle = t.title || "";
      } catch (_) {}
      throw e;
    }
    docStage("viewer: submitting the Viewer token");
    await sendToContent(tab.id, { type: "SUBMIT_VIEWER", action, viewer });
    await sleep(900);
    docStage("viewer: waiting for the document page to load");
    await waitForTabComplete(tab.id, 8000); // PDF tab may never report "complete"
    try { await pingContent(tab.id, 6); } catch (_) {} // a top-level PDF has no content script

    // The viewer is a toolbar page with the file in an <embed src="PDF.aspx?…">.
    // Download that file from inside the tab first — a real PDF beats pixels.
    try {
      docStage("viewer: downloading the document file");
      // Enough time to walk every page: the viewer serves one page per request,
      // and a complaint's Note sits several pages in.
      const dl = await sendToContent(tab.id, { type: "CAPTURE_VIEWER_DOC", timeout: 45000 }, 70000);
      diag.dl = dl && dl.diag;
      if (dl && dl.docs && dl.docs.length) {
        diag.via = "viewer-download";
        return { pages: dl.docs, diag };
      }
    } catch (e) { diag.dlErr = String(e.message || e); }

    // Wait up to ~14s for the PDF to load + be captured (hook/embed scan).
    docStage("viewer: waiting for PDF bytes");
    const start = Date.now();
    while (Date.now() - start < 14000) {
      await sleep(700);
      if (pdfB64 && pdfB64.length > 3000) break;
      try { const r = await sendToContent(tab.id, { type: "CAPTURE_PDF", timeout: 1 }); if (r && r.b64 && r.b64.length > pdfB64.length) pdfB64 = r.b64; } catch (_) {}
      if (pdfB64 && pdfB64.length > 3000) break;
    }
    if (pdfB64 && pdfB64.length > 3000) {
      diag.via = "pdf-bytes"; diag.pdfBytes = Math.round(pdfB64.length * 3 / 4);
      return { pages: [{ b64: pdfB64, mime: "application/pdf" }], diag };
    }

    // Fallback: screenshot the rendered PDF (the browser's PDF viewer). Page 1 of
    // a summons carries the name + address. Take a couple of viewport shots.
    try { await chrome.tabs.update(tab.id, { active: true }); await chrome.windows.update(tab.windowId, { focused: true }); } catch (_) {}
    await sleep(1200);
    docStage("viewer: screenshotting the rendered page");
    const shots = [];
    for (let k = 0; k < 3; k++) {
      const c = await captureVisible(tab.windowId);
      if (c.dataUrl) shots.push(c.dataUrl); else if (c.err) diag.capErr = c.err;
      try { await sendToContent(tab.id, { type: "SCROLL_TO", y: (k + 1) * 750 }); } catch (_) {}
      await sleep(700);
    }
    const uniq = Array.from(new Set(shots));
    diag.shots = uniq.length;
    // also include any DOM images we can read (data: URIs / same-origin iframes)
    let cap = null; try { cap = await sendToContent(tab.id, { type: "CAPTURE_VIEWER", timeout: 3000 }); } catch (_) {}
    diag.view = cap && cap.diag;
    const pages = uniq.map((d) => ({ b64: d.slice(d.indexOf(",") + 1), mime: "image/png" })).concat((cap && cap.pages) || []);
    return { pages, diag };
  } catch (e) { diag.err = String(e.message || e); return { pages: [], diag }; }
  finally { chrome.runtime.onMessage.removeListener(onMsg); try { await chrome.tabs.remove(tab.id); } catch (_) {} }
}

// Resolve a document to an address (single token use). `mode` is "" for an
// eSummons (the served defendant's address) or "complaint" (the property
// address on the Note filed with the Complaint).
async function getDocAddress(caseTabId, ref, defendant, aiConfig, mode) {
  const diag = {};
  if (ref && ref.viewer) {
    try {
      // Hard cap: the viewer path must leave room in the per-document budget for
      // the model read and the OpenAI file-OCR fallback that follow it.
      const r = await withTimeout(getDocFromViewer(ref.action, ref.viewer), 120000, () => `viewer capture timed out (stage: ${DOC_STAGE})`);
      diag.cap = r.diag;
      if (r.pages && r.pages.length) {
        docStage(`model: reading ${r.pages.length} page(s) [${r.diag && r.diag.via || "capture"}]`);
        const out = await askOffscreenPages(r.pages, defendant, aiConfig, mode);
        if (out.address) return { address: out.address, url: ref.action, error: "" };
        diag.model = out.error;
      } else { diag.note = "viewer rendered but no page images captured"; }
    } catch (e) { diag.err = String(e.message || e); }
  } else if (caseTabId != null && ref && ref.url) {
    try {
      const resp = await sendToContent(caseTabId, { type: "FETCH_DOC", url: ref.url });
      const pages = await pagesFromResp(caseTabId, resp, ref.url);
      if (pages.length) {
        docStage(`model: reading ${pages.length} fetched page(s)`);
        const out = await askOffscreenPages(pages, defendant, aiConfig, mode);
        if (out.address) return { address: out.address, url: ref.url, error: "" };
        diag.model = out.error;
      } else { diag.fetch = (resp && (resp.mime || resp.error)) || "no pages"; }
    } catch (e) { diag.err = String(e.message || e); }
  }
  // Nothing worked above — download the document file and hand it to OpenAI's
  // OCR (offscreen uploads it via the Files API and asks the model directly).
  if (ref && ref.url) {
    try {
      let b64 = "", mime = "";
      if (caseTabId != null) {
        const resp = await sendToContent(caseTabId, { type: "FETCH_DOC", url: ref.url });
        if (resp && resp.b64) { b64 = resp.b64; mime = resp.mime || "application/pdf"; }
      }
      if (!b64) { b64 = await getPdfBytesViaTab(ref.url); mime = "application/pdf"; }
      if (b64) {
        docStage("openai file OCR: uploading the downloaded file");
        const out = await askOffscreenForAddressBytes(b64, mime, defendant, aiConfig, mode);
        if (out.address) return { address: out.address, url: ref.url, error: "" };
        diag.ocr = out.error;
      } else {
        // Let the offscreen document download it itself (session cookies included).
        const out = await askOffscreenForAddress(ref.url, defendant, aiConfig, mode);
        if (out.address) return { address: out.address, url: ref.url, error: "" };
        diag.ocr = out.error;
      }
    } catch (e) { diag.ocrErr = String(e.message || e); }
  }
  // The model/OCR errors are the ones worth reading, so lead with them and trim
  // the noisy capture dump (viewer tokens and page-image URLs are hundreds of
  // chars each and used to push the real reason past the truncation limit).
  const head = [diag.model && "model: " + diag.model, diag.ocr && "ocr: " + diag.ocr,
    diag.err && "err: " + diag.err, diag.ocrErr && "ocrErr: " + diag.ocrErr,
    diag.note, diag.fetch && "fetch: " + diag.fetch].filter(Boolean).join(" | ");
  return {
    address: "", url: (ref && (ref.url || ref.action)) || "",
    error: "no address. " + head + " cap=" + JSON.stringify(compactCapDiag(diag.cap)).slice(0, 900),
  };
}

// Shrink the viewer-capture diagnostic: keep the counts and the page-image
// filenames, drop the multi-hundred-char Viewer tokens and query strings.
function shortUrl(u) {
  if (!u) return "";
  if (/^data:/i.test(u)) return "data:" + u.slice(5, 25) + "…(" + u.length + ")";
  try { const x = new URL(u); return x.pathname.split("/").pop() + (x.search ? "?…" : ""); }
  catch (_) { return String(u).slice(0, 60); }
}
function compactCapDiag(cap) {
  if (!cap || typeof cap !== "object") return cap || null;
  const v = cap.view || {};
  const dl = cap.dl || {};
  return {
    via: cap.via, pdfBytes: cap.pdfBytes, shots: cap.shots, capErr: cap.capErr, err: cap.err,
    dlErr: cap.dlErr,
    dl: dl.tried ? {
      docs: dl.docs,
      tried: dl.tried.slice(0, 6).map((t) => shortUrl(t.url) + ` ${t.status || t.err || "?"} ${t.ct || ""} ${t.bytes || 0}b${t.sniff ? " " + t.sniff : ""}${t.nested != null ? " nested:" + t.nested : ""}`),
    } : undefined,
    tabUrl: shortUrl(cap.tabUrl), title: v.title,
    imgCount: v.imgCount, canvasCount: v.canvasCount,
    imgs: (v.imgs || []).slice(0, 8).map((i) => shortUrl(i.src) + ` ${i.w}x${i.h}`),
    embeds: (v.embeds || []).slice(0, 3).map(shortUrl),
    body: (v.bodyText || "").slice(0, 120),
  };
}

// Two defendants on one case are often served at the same address, and the same
// address comes back punctuated differently from run to run ("1 ST TER POMPANO"
// vs "1 ST TER, POMPANO"). Compare on letters and digits only — also folding
// "Florida"/"FL" and common street-type abbreviations — and keep the first
// spelling of each distinct address.
function addressKey(a) {
  return (a || "")
    .toLowerCase()
    .replace(/\bflorida\b/g, "fl")
    .replace(/\b(street|str)\b/g, "st")
    .replace(/\b(avenue|ave)\b/g, "av")
    .replace(/\b(terrace|terr)\b/g, "ter")
    .replace(/\b(drive)\b/g, "dr")
    .replace(/\b(road)\b/g, "rd")
    .replace(/\b(boulevard|blvd)\b/g, "bl")
    .replace(/\b(court)\b/g, "ct")
    .replace(/\b(lane)\b/g, "ln")
    .replace(/\b(place)\b/g, "pl")
    .replace(/\b(suite|ste|unit|apartment|apt)\b/g, "ste")
    .replace(/\b(north|n)\b/g, "n").replace(/\b(south|s)\b/g, "s")
    .replace(/\b(east|e)\b/g, "e").replace(/\b(west|w)\b/g, "w")
    .replace(/(\d{5})-\d{4}/g, "$1")   // 33064-1234 -> 33064
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

// A parcel's LEGAL DESCRIPTION ("Lot 5, Block J of Cypress Run, according to the
// Plat thereof, as recorded in Plat Book 93, Page 16, of the public records of
// Broward County, Florida") is not a mailing address — it can't be served or
// mapped. The reader rejects it too, but this is the last gate every address
// passes through no matter which path produced it, so it is enforced here as
// well: a wrong address in the sheet is worse than a blank one.
function isLegalDescriptionAddr(s) {
  const t = (s || "").trim();
  if (/^\s*(lot|block|parcel|tract)\b/i.test(t)) return true;
  return /\bplat\s+book\b|\baccording\s+to\s+the\s+(plat|map)\b|\bpublic\s+records\s+of\b|\bplat\s+thereof\b|\bsection\s+\d+\s*,\s*township\b|\blot\s+\d+\s*,\s*block\b/i.test(t);
}

function dedupeAddresses(list) {
  const seen = new Set();
  const out = [];
  for (const a of list || []) {
    if (isLegalDescriptionAddr(a)) continue;
    const k = addressKey(a);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(String(a).trim());
  }
  return out;
}


// ---- Zillow residence check -------------------------------------------------
// Run each extracted address through Zillow the way a person would — a search
// URL in a normal tab, using the browser's own session — and keep only the ones
// Zillow shows as a residence. Zillow fronts its pages with bot detection, so a
// lookup can come back as a challenge page instead of data; that is reported as
// "blocked" and the address is KEPT. Addresses are only dropped on a conclusive
// answer (Zillow found the place and it is not a residence, or found nothing).

// Runs in the Zillow page. Must be self-contained — it is injected, so it cannot
// see anything from this file.
function zillowProbe() {
  const text = (document.body && document.body.innerText) || "";
  const html = (document.body && document.body.innerHTML) || "";
  const blocked =
    /press\s*(&|and)\s*hold|are you a human|please verify|unusual traffic|captcha|help us keep zillow/i.test(text) ||
    /px-captcha|perimeterx|distil_r_captcha/i.test(html) ||
    text.replace(/\s+/g, "").length < 200;

  // The structured data Zillow puts on a property page is the clearest signal.
  const types = [];
  for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const parsed = JSON.parse(el.textContent || "{}");
      for (const o of Array.isArray(parsed) ? parsed : [parsed]) {
        if (!o) continue;
        if (o["@type"]) types.push(String(o["@type"]));
        if (o.about && o.about["@type"]) types.push(String(o.about["@type"]));
        if (o.mainEntity && o.mainEntity["@type"]) types.push(String(o.mainEntity["@type"]));
      }
    } catch (_) {}
  }
  const noMatch = /no matching results|couldn.t find|didn.t match any|0 results|no results found/i.test(text);
  // A property page states beds and baths; a search page for a business does not.
  const beds = /\b\d+\s*(bd|beds?|bedrooms?)\b/i.test(text);
  const baths = /\b\d+(\.\d+)?\s*(ba|baths?|bathrooms?)\b/i.test(text);
  return {
    url: location.href, title: (document.title || "").slice(0, 120),
    blocked, types: types.slice(0, 6), noMatch, beds, baths,
    snippet: text.replace(/\s+/g, " ").slice(0, 200),
  };
}

// Zillow's type vocabulary for places people live. A defendant may well live in
// a condo or townhouse, so those count as a residence, not just a detached house.
const ZILLOW_RESIDENCE_TYPES = /SingleFamilyResidence|House|Townhouse|Residence|Apartment|Condominium|Duplex|MobileHome/i;

async function zillowCheckAddress(address) {
  const url = "https://www.zillow.com/homes/" + encodeURIComponent(String(address).replace(/\s+/g, " ").trim()) + "_rb/";
  let tab = null;
  try {
    tab = await createTab({ url, active: false });
    await waitForTabComplete(tab.id, 25000);
    await sleep(2000); // Zillow renders the property card after load
    const injected = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: zillowProbe });
    const r = (injected && injected[0] && injected[0].result) || null;
    if (!r) return { status: "unknown", why: "no probe result" };
    if (r.blocked) return { status: "blocked", why: "Zillow served a bot challenge", probe: r };
    if (r.types.some((t) => ZILLOW_RESIDENCE_TYPES.test(t))) return { status: "house", why: "ld+json " + r.types.join("/"), probe: r };
    if (r.beds && r.baths) return { status: "house", why: "beds+baths on page", probe: r };
    if (r.noMatch) return { status: "not-house", why: "Zillow found no matching property", probe: r };
    return { status: "unknown", why: "no residence signal on the page", probe: r };
  } catch (e) {
    return { status: "unknown", why: String((e && e.message) || e) };
  } finally {
    if (tab && tab.id != null) { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
  }
}

// One lookup per distinct address per run.
const ZILLOW_CACHE = new Map();
async function zillowCheckCached(address) {
  const k = addressKey(address);
  if (ZILLOW_CACHE.has(k)) return ZILLOW_CACHE.get(k);
  const r = await withTimeout(zillowCheckAddress(address), 45000, "Zillow lookup timed out")
    .catch((e) => ({ status: "unknown", why: String(e.message || e) }));
  ZILLOW_CACHE.set(k, r);
  return r;
}

// Filter a list of addresses down to the ones Zillow shows as a residence.
// Returns { kept, notes } — notes explains every drop and every inconclusive check.
async function keepResidences(addresses) {
  if (!self.ZILLOW_CHECK || !addresses.length) return { kept: addresses, notes: "" };
  const kept = [];
  const notes = [];
  for (const a of addresses) {
    ckCancel();
    const r = await zillowCheckCached(a);
    if (r.status === "not-house") { notes.push(`dropped "${a}" — ${r.why}`); continue; }
    if (r.status !== "house") notes.push(`kept "${a}" unverified — ${r.why}`);
    kept.push(a);
    await sleep(1500); // be gentle: a handful of lookups per run, paced out
  }
  return { kept, notes: notes.join("; ") };
}

// Fallback defendant name from the case style: the text between "vs." and the
// first comma, e.g. "…Plaintiff vs. Tamara C Arencibia, et al Defendant" ->
// "Tamara C Arencibia".
function styleDefendant(style) {
  const m = /\bvs?\.?\s*(.+)/i.exec(style || "");
  if (!m) return "";
  let after = m[1].split(",")[0];
  after = after.replace(/\bet\s+al\b.*/i, "").replace(/\bdefendant\b.*/i, "").trim();
  return after.replace(/\s+/g, " ").trim();
}

// When a document opens in a new tab via JS, watch for it, grab its URL, close it.
function captureNextDocTab(timeout = 10000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (url) => { if (done) return; done = true; chrome.tabs.onCreated.removeListener(onCreated); resolve(url || ""); };
    const onCreated = (t) => {
      const tabId = t.id;
      const start = Date.now();
      const poll = async () => {
        if (done) return;
        try {
          const tt = await chrome.tabs.get(tabId);
          const u = tt.url || tt.pendingUrl || "";
          if (u && u !== "about:blank") { try { await chrome.tabs.remove(tabId); } catch (_) {} finish(u); return; }
        } catch (_) { finish(""); return; }
        if (Date.now() - start > timeout) { finish(""); return; }
        setTimeout(poll, 250);
      };
      poll();
    };
    chrome.tabs.onCreated.addListener(onCreated);
    setTimeout(() => finish(""), timeout);
  });
}

// Watch for a NEW Broward tab opening (e.g. ViewDetails opening a case in a new
// tab). Returns the new tab id, or null if none opened within the timeout.
function waitForNewBrowardTab(beforeIds, timeout = 9000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; chrome.tabs.onCreated.removeListener(onCreated); resolve(v); };
    const onCreated = (t) => {
      if (beforeIds.includes(t.id)) return;
      const id = t.id;
      const start = Date.now();
      const poll = async () => {
        if (done) return;
        try {
          const tt = await chrome.tabs.get(id);
          const u = tt.url || tt.pendingUrl || "";
          if (/browardclerk\.org/i.test(u)) { finish(id); return; }
          if (Date.now() - start > timeout) { finish(id); return; } // assume it's the case tab
        } catch (_) { finish(null); return; }
        setTimeout(poll, 200);
      };
      poll();
    };
    chrome.tabs.onCreated.addListener(onCreated);
    setTimeout(() => finish(null), timeout);
  });
}

// After history.back(), wait until the results list is showing again.
async function waitForResults(tabId, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      await pingContent(tabId, 2);
      const r = await sendToContent(tabId, { type: "PARSE_RESULTS" });
      if (r.cases && r.cases.length) return true;
    } catch (_) {}
    await sleep(500);
  }
  throw new Error("could not return to the results list (the browser may have asked to resubmit the form)");
}

// ---- main run, triggered from app.html --------------------------------------
async function startRun(params) {
  CANCEL = false;
  await setResults([], true);
  try {
    const queries = ((params && params.names) || []).map((s) => (s || "").trim()).filter(Boolean);
    const searchType = (params && params.searchType) || "business";
    if (queries.length) {
      await runBatch(searchType, queries, params.fromDate, params.toDate); // auto-search each
    } else {
      await runScrape(params || {});                                       // scrape an open tab
    }
  } catch (e) {
    if (String(e.message) === "__CANCELLED__") await setStatus("Stopped.", "warn");
    else await setStatus("Run failed: " + e.message, "error");
    try { await chrome.offscreen.closeDocument(); } catch (_) {}
    await markNotRunning();
  }
}

// Batch mode: open Broward once, then for each query (business name, case number,
// or citation number) fill the matching search tab, clear the challenge wall if
// the site puts one up, submit, and scrape every case found.
async function runBatch(searchType, queries, fromDate, toDate) {
  const aiConfig = await loadAiConfig();
  const hasKey = !!(aiConfig.openaiKey || aiConfig.geminiKey || aiConfig.key);
  if (!hasKey) await setStatus("No AI key set — paste your OpenAI key on the page, then run again.", "warn");
  await ensureOffscreen();

  const tab = await createTab({ url: INDEX_URL, active: true });
  await waitForTabComplete(tab.id);
  await pingContent(tab.id);

  const rows = [];
  for (let n = 0; n < queries.length; n++) {
    ckCancel();
    const query = queries[n];
    const tag = `[${n + 1}/${queries.length}] ${query}`;

    // Fresh search form (fresh captcha widget) for each query.
    await setStatus(`${tag} — opening the search form…`, "info");
    await chrome.tabs.update(tab.id, { url: INDEX_URL, active: true });
    await waitForTabComplete(tab.id);
    await pingContent(tab.id);
    await sendToContent(tab.id, { type: "FILL_SEARCH", searchType, query, fromDate, toDate });

    // Clear the challenge wall. Cloudflare Turnstile passes on its own (the
    // widget just shows "Success!"), so we give it a few seconds and then
    // search anyway unless it is actually reporting an error. Google reCAPTCHA
    // still needs you to click the checkbox; we can't, cross-origin.
    const askCaptcha = async () => {
      try { return await sendToContent(tab.id, { type: "CAPTCHA_STATUS", searchType }); }
      catch (_) { return { solved: false, present: false, kind: "", error: "" }; }
    };
    const waitCaptcha = async (limit) => {
      const start = Date.now();
      let st = await askCaptcha();
      while (!st.solved && Date.now() - start < limit) {
        ckCancel();
        await sleep(1000);
        st = await askCaptcha();
      }
      return st;
    };

    let st = await askCaptcha();
    if (!st.solved && st.present) {
      if (st.kind === "turnstile") {
        await setStatus(`${tag} — waiting for the Cloudflare check…`, "info");
        st = await waitCaptcha(TURNSTILE_WAIT_MS);
        // Silent pass (or still working) is fine — only a visible error needs you.
        if (!st.solved && st.error) {
          await setStatus(`${tag} — Cloudflare check failed (${st.error}). Clear it in the Broward tab…`, "warn");
          st = await waitCaptcha(CAPTCHA_WAIT_MS);
        }
      } else {
        await setStatus(`${tag} — solve the "I'm not a robot" captcha in the Broward tab…`, "warn");
        st = await waitCaptcha(CAPTCHA_WAIT_MS);
      }
    }

    await setStatus(`${tag} — searching…`, "info");
    try { await sendToContent(tab.id, { type: "SUBMIT_SEARCH", searchType }); } catch (_) {}
    await sleep(800);
    await waitForNav(tab.id, (u) => /Results|CaseDetail/i.test(u), 30000);
    try { await pingContent(tab.id); } catch (_) {}

    let cases = [];
    try { cases = (await sendToContent(tab.id, { type: "PARSE_RESULTS" })).cases || []; } catch (_) {}
    if (cases.length) {
      await setStatus(`${tag} — ${cases.length} case(s). Reading…`, "info");
      await scrapeCaseList(tab.id, cases, aiConfig, hasKey, rows);
      continue;
    }

    // A case-number search may land straight on the case detail page (no list).
    let landedCase = "";
    try { landedCase = (await sendToContent(tab.id, { type: "EXTRACT_CASE" })).caseNumber || ""; } catch (_) {}
    if (landedCase) {
      const row = { caseNumber: landedCase, style: "", defendants: "", address: "", docUrl: "" };
      rows.push(row);
      await processCaseOnTab(tab.id, row, tag, aiConfig, hasKey, rows);
    } else {
      await setStatus(`${tag} — no case found (no match, or the challenge wall blocked the search). Continuing…`, "warn");
    }
  }

  try { await chrome.offscreen.closeDocument(); } catch (_) {}
  await setResults(rows, false);
  await setStatus(`Done — ${rows.length} case(s) across ${queries.length} search(es). Copy into your sheet (A3 down).`, "ok");
}

// Find the Broward tab that is showing a results list. You run the Business Name
// search (and solve the captcha) yourself; the extension scrapes whatever results
// tab is already open. Prefers a tab whose content reports parsed cases.
async function findResultsTab() {
  const tabs = await chrome.tabs.query({ url: "https://*.browardclerk.org/*" });
  if (!tabs.length) {
    throw new Error("No Broward tab is open. Open browardclerk.org, run your Business Name search and solve the captcha until the results LIST is showing, then click Run.");
  }
  // Check the active tab first, then the rest. Retry each a few times in case the
  // content script is still loading.
  const active = tabs.filter((t) => t.active);
  const ordered = active.concat(tabs.filter((t) => !t.active));
  let fallback = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const t of ordered) {
      try {
        await pingContent(t.id, 6);
        const r = await sendToContent(t.id, { type: "PARSE_RESULTS" });
        if (r.cases && r.cases.length) return { tabId: t.id, cases: r.cases };
      } catch (_) { /* not ready / not a results page */ }
      if (fallback == null) fallback = t.id;
    }
    await sleep(700);
  }
  return { tabId: fallback, cases: [] };
}

async function runScrape(params) {
  ckCancel();
  await setStatus("Looking for your Broward results tab…", "info");
  const found = await findResultsTab();
  const tab = { id: found.tabId };
  try { await chrome.tabs.update(tab.id, { active: true }); } catch (_) {}

  let cases = found.cases;
  if (!cases.length) {
    // Focus + retry once, in case it just needed a moment / a content-script ping.
    try { await pingContent(tab.id, 6); cases = (await sendToContent(tab.id, { type: "PARSE_RESULTS" })).cases || []; } catch (_) {}
  }
  await setStatus(`Found ${cases.length} case(s).`, "info");
  if (!cases.length) {
    await setResults([], false);
    await setStatus("No cases found on the open Broward tab. Make sure the results LIST (Case Number / Case Style columns) is showing, then click Run. If it IS showing, open Troubleshooting → Capture Broward page and send me the output so I can fix the results selector.", "warn");
    return;
  }

  const aiConfig = await loadAiConfig();
  const hasKey = !!(aiConfig.openaiKey || aiConfig.geminiKey || aiConfig.key);
  if (!hasKey) await setStatus("No AI key set — paste your OpenAI key on the page, then run again.", "warn");
  await ensureOffscreen();

  const rows = [];
  await scrapeCaseList(tab.id, cases, aiConfig, hasKey, rows);

  try { await chrome.offscreen.closeDocument(); } catch (_) {}
  await setResults(rows, false);
  await setStatus(`Done — ${rows.length} case(s). Copy the table into your sheet (A3 down).`, "ok");
}

// Read one already-open case page (on caseTabId) into `row`: defendants + each
// defendant's eSummons address. Streams live updates.
async function processCaseOnTab(caseTabId, row, label, aiConfig, hasKey, rows) {
  const info = await sendToContent(caseTabId, { type: "EXTRACT_CASE" });
  if (info.caseNumber) row.caseNumber = info.caseNumber;
  if (info.style) row.style = info.style;
  const defendants = info.defendants || [];
  row.defendants = defendants.join("; ");
  await setResults(rows, true);
  if (!(hasKey && defendants.length)) return;

  await setStatus(`${label} ${row.caseNumber} — reading eSummons for the address…`, "info");
  const addresses = [];
  const who = defendants[0] || styleDefendant(row.style) || ""; // whose address we want
  let lastError = "";
  let triedRef = false; // did we ever have a usable doc token? (single-use)
  const docs = info.docs || defendants.map((d) => ({ defendant: d, action: "", viewer: "" }));
  for (const doc of docs) {
    ckCancel();
    let ref = doc.viewer ? { action: doc.action, viewer: doc.viewer } : (doc.url ? { url: doc.url } : null);
    let openResp = null;
    if (!ref) {
      try {
        openResp = await sendToContent(caseTabId, { type: "OPEN_DOC", defendant: doc.defendant });
        if (openResp && openResp.viewer) ref = { action: openResp.action, viewer: openResp.viewer };
        else if (openResp && openResp.url) ref = { url: openResp.url };
      } catch (_) {}
    }
    if (!ref) { lastError = `no eSummons match for "${doc.defendant}"; eSummons rows: ` + JSON.stringify((openResp && openResp.parties) || []).slice(0, 350); continue; }
    triedRef = true;
    if (!row.docUrl) row.docUrl = ref.action || ref.url; // keep a link even if extraction fails
    let out;
    try { out = await withTimeout(getDocAddress(caseTabId, ref, doc.defendant, aiConfig), DOC_READ_TIMEOUT_MS, () => `reading the document for "${doc.defendant}" timed out [v${BUILD}] (stage: ${DOC_STAGE})`); }
    catch (e) { out = { address: "", error: String(e.message || e) }; }
    if (out.address) { addresses.push(out.address); row.docUrl = out.url || ref.action || ref.url; }
    else lastError = out.error || lastError;
  }

  // Fallback (only if NO defendant matched a document — the token is single-use,
  // so retrying a spent one is pointless): use the case-style name.
  if (!addresses.length && !triedRef) {
    const primary = styleDefendant(row.style);
    if (primary) {
      await setStatus(`${label} ${row.caseNumber} — no eSummons matched; trying "${primary}"…`, "info");
      let ref = null;
      try {
        const r = await sendToContent(caseTabId, { type: "OPEN_DOC", defendant: primary });
        if (r && r.viewer) ref = { action: r.action, viewer: r.viewer };
        else if (r && r.url) ref = { url: r.url };
      } catch (_) {}
      if (ref) {
        if (!row.docUrl) row.docUrl = ref.action || ref.url;
        let out;
        try { out = await withTimeout(getDocAddress(caseTabId, ref, primary, aiConfig), DOC_READ_TIMEOUT_MS, () => `reading the document timed out [v${BUILD}] (stage: ${DOC_STAGE})`); }
        catch (e) { out = { address: "", error: String(e.message || e) }; }
        if (out.address) { addresses.push(out.address); row.docUrl = out.url || ref.action || ref.url; }
        else lastError = out.error || lastError;
      } else { lastError = `no eSummons document found (incl. fallback "${primary}")`; }
    }
  }

  // Still nothing — the case has no eSummons (or none we could read). Fall back
  // to the Complaint: the promissory Note filed with it prints the property
  // address, which is what we would have gotten off the summons anyway.
  let sourceNote = "";
  if (!addresses.length) {
    // Always ask the page, even when EXTRACT_CASE already returned complaints:
    // the reply carries the docket diagnostic, which is the only way to tell
    // "this case has no documents" from "we didn't recognise its labels".
    let refs = [], anyDocs = [], docketInfo = null;
    try {
      const r = await sendToContent(caseTabId, { type: "COMPLAINT_DOCS" });
      refs = r.refs || [];
      anyDocs = r.any || [];
      docketInfo = r.diag || null;
    } catch (_) {}
    if (!refs.length) refs = (info.complaints || []).slice();

    // Nothing labelled like a complaint. Rather than give up, try the docket's
    // other documents — a lis pendens, mortgage or foreclosure filing prints the
    // same property address, and the reader is asking for that address anyway.
    let usingFallbackDocs = false;
    if (!refs.length && anyDocs.length) { refs = anyDocs; usingFallbackDocs = true; }

    // Always carried, not just when the pool is empty: when we end up reading
    // the wrong filing (a Civil Cover Sheet instead of the Complaint), this is
    // the only thing that says whether the docket even offered a Complaint.
    const docketNote = docketInfo
      ? ` [docket: ${docketInfo.rows} row(s), ${docketInfo.withDocs} with documents, ${docketInfo.complaintRows} complaint row(s)` +
        (docketInfo.labels && docketInfo.labels.length ? `; docs: ${JSON.stringify(docketInfo.labels).slice(0, 400)}` : "") + "]"
      : "";

    if (!refs.length) lastError = "no eSummons and no readable document on the docket" + docketNote;

    // Guessing from the whole docket is worth more attempts than reading the one
    // filing we actually identified as the complaint.
    for (const ref of refs.slice(0, usingFallbackDocs ? 3 : 2)) {
      ckCancel();
      const what = usingFallbackDocs ? `"${(ref.label || "document").slice(0, 40)}"` : "the Complaint";
      await setStatus(`${label} ${row.caseNumber} — no eSummons; reading ${what} for the property address…`, "info");
      if (!row.docUrl) row.docUrl = ref.action || ref.url;
      let out;
      try { out = await withTimeout(getDocAddress(caseTabId, ref, who, aiConfig, "complaint"), DOC_READ_TIMEOUT_MS, () => `reading ${what} timed out [v${BUILD}] (stage: ${DOC_STAGE})`); }
      catch (e) { out = { address: "", error: String(e.message || e) }; }
      if (out.address) {
        addresses.push(out.address);
        row.docUrl = out.url || ref.action || ref.url;
        sourceNote = usingFallbackDocs ? `from ${what}` : "from the Complaint (Note page)";
        break;
      }
      lastError = out.error ? `${usingFallbackDocs ? what : "complaint"}: ${out.error}${docketNote}` : lastError;
    }
  }

  const unique = dedupeAddresses(addresses);
  // Everything found was a legal description — say so rather than leaving a
  // blank cell with no explanation.
  if (addresses.length && !unique.length) {
    lastError = "the document gave only the parcel's legal description (Lot/Block/Plat), not a street address";
  }
  let kept = unique, zNotes = "";
  if (self.ZILLOW_CHECK && unique.length) {
    await setStatus(`${label} ${row.caseNumber} — checking ${unique.length} address(es) on Zillow…`, "info");
    try { ({ kept, notes: zNotes } = await keepResidences(unique)); }
    catch (e) { if (String(e.message || e) === "__CANCELLED__") throw e; zNotes = "Zillow check failed: " + String(e.message || e); }
  }
  row.address = kept.join("; ");
  row.addressNote = [sourceNote, zNotes].filter(Boolean).join(" | ");
  if (!row.address && lastError) row.addressError = lastError;
  else if (!row.address && zNotes) row.addressError = zNotes;
  await setResults(rows, true);
}

// Open each case in a results list, read it, and append a row per case to `rows`
// (streaming). Shared by open-tab mode and batch mode.
async function scrapeCaseList(resultsTabId, cases, aiConfig, hasKey, rows) {
  for (let i = 0; i < cases.length; i++) {
    ckCancel();
    const c = cases[i];
    const row = { caseNumber: c.caseNumber, style: c.style, defendants: "", address: "", docUrl: "" };
    rows.push(row);
    let caseTabId = resultsTabId;
    let openedNewTab = false;
    try {
      await setStatus(`(${i + 1}/${cases.length}) ${c.caseNumber} — opening case…`, "info");
      // ViewDetails() may navigate this tab OR open a new one — handle both.
      const beforeIds = (await chrome.tabs.query({ url: "https://*.browardclerk.org/*" })).map((t) => t.id);
      const capNew = waitForNewBrowardTab(beforeIds, 9000);
      await sendToContent(resultsTabId, { type: "OPEN_CASE", index: i });
      await sleep(900);
      const newId = await capNew;
      if (newId) { caseTabId = newId; openedNewTab = true; }
      await waitForTabComplete(caseTabId);
      await pingContent(caseTabId);
      await withTimeout(
        processCaseOnTab(caseTabId, row, `(${i + 1}/${cases.length})`, aiConfig, hasKey, rows),
        360000, "case took too long — skipped to keep the run moving",
      );
    } catch (e) {
      if (String(e.message) === "__CANCELLED__") throw e;
      row.addressError = String(e.message || e);
      await setResults(rows, true);
    }

    // Return to the results list for the next case.
    if (i < cases.length - 1) {
      if (openedNewTab) {
        try { await chrome.tabs.remove(caseTabId); } catch (_) {}
        try { await chrome.tabs.update(resultsTabId, { active: true }); } catch (_) {}
      } else {
        try {
          await sendToContent(resultsTabId, { type: "GO_BACK" });
          await waitForResults(resultsTabId);
        } catch (e) {
          await setStatus("Lost the results list after a case — stopping this search. " + String(e.message || e), "error");
          break;
        }
      }
    } else if (openedNewTab) {
      try { await chrome.tabs.remove(caseTabId); } catch (_) {}
    }
  }
}

// ---- debug helpers ----------------------------------------------------------
async function runDebug() {
  const tabs = await chrome.tabs.query({ url: "https://*.browardclerk.org/*" });
  if (!tabs || !tabs[0]) return { ok: false, error: "No Broward tab is open. Open the results list or a case page on browardclerk.org first, then click Capture." };
  try { await pingContent(tabs[0].id, 6); return { ok: true, dump: (await sendToContent(tabs[0].id, { type: "DEBUG" })).dump }; }
  catch (e) { return { ok: false, error: e.message }; }
}

// Full document-flow diagnostic for the case open in the Broward tab: extract the
// first defendant's eSummons token, open the viewer, and report every <img>'s
// fetch result + whether the model found an address. One click -> copyable dump.
async function runDebugClick() {
  const tabs = await chrome.tabs.query({ url: "https://*.browardclerk.org/*" });
  const caseTab = (tabs && (tabs.find((t) => t.active) || tabs[0]));
  if (!caseTab) return { ok: false, error: "Open a case page on browardclerk.org first." };
  const report = {};
  let info;
  try { await pingContent(caseTab.id, 8); info = await sendToContent(caseTab.id, { type: "EXTRACT_CASE" }); }
  catch (e) { return { ok: false, error: "EXTRACT_CASE failed: " + e.message }; }
  report.caseNumber = info.caseNumber;
  report.defendants = info.defendants;
  const docs = (info.docs || []).filter((d) => d.viewer);
  report.docsWithToken = docs.length;
  if (!docs.length) { report.note = "No eSummons document token found. Open a case detail page with eSummons rows, then retry."; return { ok: true, dump: report }; }

  const ref = docs[0];
  report.using = ref.defendant;
  const tab = await createTab({ url: "https://www.browardclerk.org/Web2/CaseSearchECA/", active: false });
  try {
    await waitForTabComplete(tab.id);
    await pingContent(tab.id, 12);
    await sendToContent(tab.id, { type: "SUBMIT_VIEWER", action: ref.action, viewer: ref.viewer });
    await sleep(900);
    await waitForTabComplete(tab.id);
    await pingContent(tab.id, 12);
    await sleep(1500);
    try { report.viewer = await sendToContent(tab.id, { type: "CAPTURE_VIEWER_DEBUG" }); } catch (e) { report.viewer = { error: String(e.message || e) }; }
    let cap = null;
    try { cap = await sendToContent(tab.id, { type: "CAPTURE_VIEWER", timeout: 5000 }); } catch (_) {}
    report.pagesCaptured = (cap && cap.pages && cap.pages.length) || 0;
    if (report.pagesCaptured) {
      try {
        await ensureOffscreen();
        const out = await askOffscreenPages(cap.pages, ref.defendant, await loadAiConfig());
        report.modelAddress = out.address; report.modelError = out.error;
      } catch (e) { report.modelError = String(e.message || e); }
    }
  } catch (e) { report.flowError = String(e.message || e); }
  finally { try { await chrome.tabs.remove(tab.id); } catch (_) {} }
  return { ok: true, dump: report };
}

// ---- messages from app.html -------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === "RUN") {
      await startRun(msg.params || {});
      sendResponse({ ok: true });
    } else if (msg.type === "STOP") {
      CANCEL = true;
      await setStatus("Stopping…", "warn");
      sendResponse({ ok: true });
    } else if (msg.type === "STATUS") {
      await setStatus(msg.text, msg.kind);
      sendResponse({ ok: true });
    } else if (msg.type === "DEBUG") {
      sendResponse(await runDebug());
    } else if (msg.type === "DEBUG_CLICK") {
      sendResponse(await runDebugClick());
    } else if (msg.type === "TEST_DOC") {
      try {
        await ensureOffscreen();
        const aiConfig = await loadAiConfig();
        const direct = await new Promise((resolve) => {
          chrome.runtime.sendMessage({ target: "offscreen", type: "DEBUG_DOC", url: msg.url, aiConfig }, (r) => {
            if (chrome.runtime.lastError) resolve({ error: chrome.runtime.lastError.message });
            else resolve(r || {});
          });
        });
        sendResponse({ ok: true, out: { direct } });
      } catch (e) { sendResponse({ ok: false, error: String(e.message || e) }); }
    }
  })();
  return true; // keep the channel open for async sendResponse
});
