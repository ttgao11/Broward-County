// Runs on the Broward County Clerk ECA site. The background service worker
// drives it across page navigations (the site is server-rendered, so each step
// is a separate page load):
//   { type: 'FILL_BUSINESS_FORM', businessName, fromDate, toDate } -> { captchaPresent }
//   { type: 'CAPTCHA_STATUS' }   -> { solved, present, kind, error }
//   { type: 'SUBMIT_SEARCH' }    -> { resultsUrlHint }
//   { type: 'PARSE_RESULTS' }    -> { cases: [...] }
//   { type: 'OPEN_CASE', index } -> clicks the Nth case (navigates)
//   { type: 'EXTRACT_CASE' }     -> { caseNumber, style, defendants, docs }
//   { type: 'OPEN_DOC', defendant } -> clicks that defendant's eSummons icon
//   { type: 'COMPLAINT_DOCS' }   -> { refs, any, diag } (eSummons fallback)
//   { type: 'GO_BACK' }          -> history.back() to the results list
//   { type: 'DEBUG' } / 'DEBUG_CLICK' / 'CAPTURE_PDF'  -> tuning helpers
//
// Everything site-specific is in the SEL object below.

const SEL = {
  businessTabHref: "#BusiNameSearch",
  businessTabText: "Business Name",
  busiInput: "#BusiName",
  dateFromInput: "#filingDateOnOrAfterB",
  dateToInput: "#filingDateOnOrBeforeB",
  businessForm: "#businessSearchForm",
  submitBtn: "#BusinessSearchResults",
  recaptchaField: "#RecaptchaField2",
  resultsActionHint: "BusinessSearchResults", // results URL path fragment
  // A Broward case number, e.g. CACE26009858, COCE25001234, FMCE24001111.
  caseNumberRe: /\b[A-Z]{3,5}\d{6,}\b/,
  caseNumberLabel: "Broward County Case Number",
  // Defendant names containing any of these words are skipped (companies,
  // agencies, HOAs — never an individual we can serve at a home address).
  // Whole words only: "\binc\b" skips "SUNRISE INC" but keeps "Vincent",
  // and "\bhome\b" skips "HOME LOAN SERVICING" but keeps "Homer".
  bannedDefendant: /\b(association|bank|unknown|parties|inc|tenant|corporation|llc|mortgage|united|urban|housing|county|states|home)\b/i,
  esummonsText: "esummons",
  // A docket row that is a summons issuance, however the site spells it:
  // "eSummons Issuance", "e-Summons", "Summons Issued/Filed", etc.
  summonsRe: /e-?summons|summons\s*(?:issu|filed|e-?filed|-\s*issu)/i,
  // The Complaint that opened the case — "Complaint (eFiled)" most of the time.
  // Read as a fallback when the case has no eSummons: the promissory Note filed
  // with the Complaint carries the property address.
  complaintRe: /\bcomplaint\b/i,
  // Docket rows that mention the complaint but are not it (an answer to it, a
  // motion about it, the return of service on it).
  notComplaintRe: /\b(answer|response|reply|motion|order|notice|affidavit|return\s+of\s+service|certificate|memorandum|opposition)\b/i,
  partiesLabels: ["party(ies)", "parties", "party"],
  eventsLabels: ["event(s) & document(s)", "events & documents", "event(s)", "events", "dockets"],
  waitTimeout: 25000,
  waitInterval: 250,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => (s || "").replace(/\s+/g, " ").trim();

// hook.js (page context) posts the document URL whenever the page calls
// window.open, and raw bytes whenever it loads a PDF response.
let LAST_DOC_OPEN = "";
let BEST_PDF_B64 = "";
let BEST_PDF_URL = "";
const NET_LOG = [];
window.addEventListener("message", (e) => {
  if (e.source !== window || !e.data) return;
  if (e.data.__bwDocOpen) {
    try { LAST_DOC_OPEN = new URL(e.data.__bwDocOpen, location.href).href; }
    catch (_) { LAST_DOC_OPEN = e.data.__bwDocOpen; }
  }
  if (e.data.__bwPdf && e.data.__bwPdf.length > BEST_PDF_B64.length) {
    BEST_PDF_B64 = e.data.__bwPdf; BEST_PDF_URL = e.data.__bwPdfUrl || "";
    // Relay to the background — the PDF may load inside an iframe, so this lets
    // the orchestrator collect it regardless of which frame captured it.
    try { chrome.runtime.sendMessage({ type: "PDF_CAPTURED", b64: BEST_PDF_B64, url: BEST_PDF_URL }); } catch (_) {}
  }
  if (e.data.__bwNet) { NET_LOG.push(e.data.__bwNet); if (NET_LOG.length > 60) NET_LOG.shift(); }
});
const b64Bytes = (b) => Math.round((b.length * 3) / 4);

function abToB64(buf) {
  const b = new Uint8Array(buf);
  let s = ""; const c = 0x8000;
  for (let i = 0; i < b.length; i += c) s += String.fromCharCode.apply(null, b.subarray(i, i + c));
  return btoa(s);
}

const PDF_MIN_BYTES = 20000;
// All embed/object/iframe doc holders, including those inside same-origin iframes.
function pdfHolders() {
  const out = Array.from(document.querySelectorAll("embed[src], iframe[src], object[data]"));
  for (const frame of document.querySelectorAll("iframe")) {
    let doc = null;
    try { doc = frame.contentDocument; } catch (_) { doc = null; }
    if (doc) out.push(...doc.querySelectorAll("embed[src], iframe[src], object[data]"));
  }
  return out;
}
async function capturePdf(timeout = 30000) {
  const start = Date.now();
  do {
    for (const x of pdfHolders()) {
      const s = x.src || x.getAttribute("src") || x.data || x.getAttribute("data") || "";
      if (!(/^blob:|\.pdf|getdocument|viewdocument|document|image/i.test(s) || /pdf/i.test(x.type || ""))) continue;
      try {
        const r = await fetch(s, { credentials: "include" });
        const buf = await r.arrayBuffer();
        const h = new Uint8Array(buf.slice(0, 4));
        if (h[0] === 37 && h[1] === 80 && h[2] === 68 && h[3] === 70) {
          const b64 = abToB64(buf);
          if (b64.length > BEST_PDF_B64.length) { BEST_PDF_B64 = b64; BEST_PDF_URL = s; }
        }
      } catch (_) {}
    }
    if (BEST_PDF_B64 && b64Bytes(BEST_PDF_B64) >= PDF_MIN_BYTES) break;
    if (timeout > 1) await sleep(400);
  } while (Date.now() - start < timeout);
  return { b64: BEST_PDF_B64, url: BEST_PDF_URL };
}

function captureDiag() {
  const embeds = Array.from(document.querySelectorAll("embed[src], iframe[src], object[data]"))
    .map((x) => x.src || x.getAttribute("src") || x.data || x.getAttribute("data") || "").filter(Boolean).slice(0, 10);
  return {
    url: location.href,
    pdfCaptured: !!BEST_PDF_B64,
    pdfBytes: BEST_PDF_B64 ? b64Bytes(BEST_PDF_B64) : 0,
    pdfUrl: BEST_PDF_URL,
    embeds,
    net: NET_LOG.slice(-50),
  };
}

function log(...a) { console.log("[Broward]", ...a); }
function status(text, kind) {
  try { chrome.runtime.sendMessage({ type: "STATUS", text, kind: kind || "info" }); } catch (_) {}
}

async function waitFor(fn, { timeout = SEL.waitTimeout, interval = SEL.waitInterval, label = "" } = {}) {
  const start = Date.now();
  for (;;) {
    let val;
    try { val = fn(); } catch (_) { val = null; }
    if (val) return val;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${label || "condition"}`);
    await sleep(interval);
  }
}

function isVisible(el) {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none";
}

function findByText(selector, text, { exact = false, mustBeVisible = true } = {}) {
  const needle = text.toLowerCase();
  return Array.from(document.querySelectorAll(selector)).find((el) => {
    if (mustBeVisible && !isVisible(el)) return false;
    const t = norm(el.textContent).toLowerCase();
    return exact ? t === needle : t.includes(needle);
  });
}

function clickEl(el) {
  try { el.scrollIntoView({ block: "center" }); } catch (_) {}
  try { if (el.focus) el.focus(); } catch (_) {}
  const opts = { bubbles: true, cancelable: true, view: window };
  el.dispatchEvent(new MouseEvent("mousedown", opts));
  el.dispatchEvent(new MouseEvent("mouseup", opts));
  el.dispatchEvent(new MouseEvent("click", opts));
}

function setNativeValue(el, value) {
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value");
  if (desc && desc.set) desc.set.call(el, value); else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  el.dispatchEvent(new Event("blur", { bubbles: true }));
}

// yyyy-mm-dd (from the <input type=date> on the app page) -> MM/DD/YYYY, the
// format Broward's Kendo date pickers expect. Passes other formats through.
function toBrowardDate(s) {
  s = norm(s);
  if (!s) return "";
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[2]}/${m[3]}/${m[1]}`;
  return s;
}

// ----------------------------- search flow --------------------------------
// Each search tab on the Index page. Business has a date range; Case/Citation
// number searches are a single field. Tokens are read per-form.
const SEARCH_FORMS = {
  business: { tab: "#BusiNameSearch", tabText: "Business Name", form: "#businessSearchForm", input: "#BusiName", recaptcha: "#RecaptchaField2", dates: true },
  caseNumber: { tab: "#caseNumberSearch", tabText: "Case Number", form: "#caseSearchForm", input: "#CaseNumber", recaptcha: "#RecaptchaField3", dates: false },
  citation: { tab: "#citNumberSearch", tabText: "Citation Number", form: "#citationSearchForm", input: "#CitNumber", recaptcha: "#RecaptchaField4", dates: false },
};
function searchCfg(type) { return SEARCH_FORMS[type] || SEARCH_FORMS.business; }

function showTab(cfg) {
  const tab = document.querySelector(`a[href="${cfg.tab}"]`) ||
    findByText('a[data-toggle="tab"], a', cfg.tabText);
  if (tab) clickEl(tab);
}

async function fillSearch(msg) {
  const cfg = searchCfg(msg.searchType);
  const query = msg.query != null ? msg.query : msg.businessName; // back-compat
  showTab(cfg);
  await sleep(300);

  if (cfg.dates) {
    // Ask the page-context hook to fill via jQuery/Kendo (date pickers + validation).
    window.postMessage({ __bwFill: { busiName: query, fromDate: toBrowardDate(msg.fromDate), toDate: toBrowardDate(msg.toDate) } }, "*");
    await sleep(400);
  }
  const input = document.querySelector(cfg.input);
  if (input && norm(input.value) !== String(query || "")) setNativeValue(input, query || "");
  if (cfg.dates) {
    if (msg.fromDate) { const d = document.querySelector(SEL.dateFromInput); if (d && !norm(d.value)) setNativeValue(d, toBrowardDate(msg.fromDate)); }
    if (msg.toDate) { const d = document.querySelector(SEL.dateToInput); if (d && !norm(d.value)) setNativeValue(d, toBrowardDate(msg.toDate)); }
  }
  return { captchaPresent: captchaPresent(cfg), captchaKind: captchaKind(cfg) };
}

// ----------------------------- captcha -------------------------------------
// The search forms have carried two different challenge widgets. Google
// reCAPTCHA needs a human to click "I'm not a robot". Cloudflare Turnstile,
// which the site uses now, normally passes on its own and just renders
// "Success!" — so it is a wall we can search straight through unless it is
// actually reporting an error. Both drop a token into a hidden field.
const TURNSTILE_SEL =
  '.cf-turnstile, iframe[src*="challenges.cloudflare.com"], [name="cf-turnstile-response"], input[id^="cf-chl-widget"]';
const RECAPTCHA_SEL = '.g-recaptcha, iframe[src*="recaptcha"]';
const TOKEN_SEL =
  'textarea[name="g-recaptcha-response"], [id^="g-recaptcha-response"], ' +
  '[name="cf-turnstile-response"], input[id^="cf-chl-widget"]';

function formScope(cfg) {
  return (cfg && document.querySelector(cfg.form)) || document.querySelector(SEL.businessForm) || document;
}

// "" | "turnstile" | "recaptcha". Turnstile is checked first because the site
// reuses the same #RecaptchaField* containers for whichever widget it renders.
function captchaKind(cfg) {
  if (document.querySelector(TURNSTILE_SEL)) return "turnstile";
  if (document.querySelector(RECAPTCHA_SEL)) return "recaptcha";
  if (cfg && document.querySelector(cfg.recaptcha)) return "recaptcha";
  return "";
}

function captchaPresent(cfg) {
  return !!captchaKind(cfg);
}

function captchaToken(cfg) {
  const scope = formScope(cfg);
  for (const el of scope.querySelectorAll(TOKEN_SEL)) { const v = norm(el.value); if (v) return v; }
  // Some widgets render outside the <form> they belong to.
  if (scope !== document) {
    for (const el of document.querySelectorAll(TOKEN_SEL)) { const v = norm(el.value); if (v) return v; }
  }
  return "";
}

function isVisible(el) {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const cs = getComputedStyle(el);
  return cs.visibility !== "hidden" && cs.display !== "none";
}

const CAPTCHA_ERR_RE =
  /(verification|challenge|captcha|turnstile)[^.]{0,60}?(fail|error|expire|timed out|could not|couldn'?t)|error\s*code\s*[:#]?\s*\d|please\s+(complete|verify|solve)[^.]{0,40}(captcha|verification|challenge|robot)/i;

// A Turnstile wall that passed silently is fine to search through; one that is
// showing an error (or never rendered) still needs a human. Returns the message
// so the status line can say what went wrong, or "" when nothing is wrong.
function captchaError(cfg) {
  const sel = '.field-validation-error, .validation-summary-errors, .text-danger, .alert-danger, [role="alert"]';
  const nodes = new Set([...formScope(cfg).querySelectorAll(sel), ...document.querySelectorAll(sel)]);
  for (const el of nodes) {
    const t = norm(el.textContent);
    if (t && CAPTCHA_ERR_RE.test(t) && isVisible(el)) return t.slice(0, 160);
  }
  // Container present but the widget never drew itself into it.
  for (const box of document.querySelectorAll(".cf-turnstile")) {
    if (!box.querySelector("iframe") && !box.querySelector('[name="cf-turnstile-response"]')) {
      return "Cloudflare widget did not load";
    }
  }
  return "";
}

function submitSearch(cfg) {
  const form = document.querySelector(cfg.form);
  const btn = (form && form.querySelector('button[type="submit"], input[type="submit"]')) ||
    findByText("button, input[type=submit]", "Search");
  if (!btn) throw new Error(`Could not find the Search button for ${cfg.tabText}.`);
  clickEl(btn);
  return { resultsUrlHint: SEL.resultsActionHint, formAction: form ? form.action : "" };
}

// ----------------------------- results parsing -----------------------------
function findResultsTable() {
  const tables = Array.from(document.querySelectorAll("table"));
  return tables.find((t) => {
    const txt = norm(t.textContent).toLowerCase();
    return txt.includes("case number") && (txt.includes("case style") || txt.includes("case type"));
  }) || tables.find((t) => SEL.caseNumberRe.test(norm(t.textContent)));
}

// Map header label -> column index, so cells are read by meaning not position.
function resultsColumnIndex(table) {
  const idx = { number: -1, style: -1, type: -1, date: -1 };
  const headRow = table.querySelector("thead tr") || table.querySelector("tr");
  if (!headRow) return idx;
  const cells = Array.from(headRow.querySelectorAll("th, td"));
  cells.forEach((c, i) => {
    const t = norm(c.textContent).toLowerCase();
    if (idx.number < 0 && t.includes("case number")) idx.number = i;
    if (idx.style < 0 && t.includes("case style")) idx.style = i;
    if (idx.type < 0 && t.includes("case type")) idx.type = i;
    if (idx.date < 0 && t.includes("filing date")) idx.date = i;
  });
  return idx;
}

// The results grid is a Kendo grid: its header and its data rows live in two
// SEPARATE <table> elements, so we can't scope to one table. Instead we find the
// data rows globally by the case-number button each one carries
// (<button class="bc-casedetail-viewer" onclick="ViewDetails('…')">CACE…</button>),
// falling back to any row that holds a case number.
const CASE_BTN_SEL = 'button.bc-casedetail-viewer, a.bc-casedetail-viewer, [onclick*="ViewDetails"]';

function caseButtonInRow(tr) {
  return tr.querySelector(CASE_BTN_SEL);
}

function resultRows() {
  const seen = new Set();
  const out = [];
  for (const tr of document.querySelectorAll("tr")) {
    if (seen.has(tr)) continue;
    seen.add(tr);
    const btn = caseButtonInRow(tr);
    const hasNum = tr.querySelector("td") && SEL.caseNumberRe.test(norm(tr.textContent));
    if (btn || hasNum) out.push(tr);
  }
  return out;
}

function parseResults() {
  const out = [];
  for (const tr of resultRows()) {
    const btn = caseButtonInRow(tr);
    const cellText = Array.from(tr.querySelectorAll("td")).map((td) => norm(td.textContent));
    let caseNumber = btn ? norm(btn.textContent) : "";
    if (!caseNumber || !SEL.caseNumberRe.test(caseNumber)) {
      const m = norm(tr.textContent).match(SEL.caseNumberRe);
      caseNumber = m ? m[0] : caseNumber;
    }
    if (!caseNumber) continue;
    // Case Style is the next cell; verify it reads like a style, else search.
    let style = cellText[1] || "";
    if (!/plaintiff|defendant|\bvs?\.?\b/i.test(style)) {
      style = cellText.find((t) => /plaintiff|defendant|\bvs?\.?\b/i.test(t)) ||
        cellText.filter((t) => t && t !== caseNumber).sort((a, b) => b.length - a.length)[0] || style;
    }
    out.push({ caseNumber, style, type: cellText[2] || "", date: cellText[3] || "" });
  }
  return out;
}

// Click the Nth case in the results list (fires ViewDetails -> navigates).
function openCaseByIndex(index) {
  const rows = resultRows();
  const tr = rows[index];
  if (!tr) throw new Error(`results row ${index} not found (have ${rows.length})`);
  const btn = caseButtonInRow(tr) || tr.querySelector("button, a");
  const num = (norm((btn && btn.textContent) || tr.textContent).match(SEL.caseNumberRe) || [])[0] || "";
  const target = btn ||
    Array.from(tr.querySelectorAll("td")).find((c) => norm(c.textContent).includes(num)) || tr;
  clickEl(target);
  return { ok: true, caseNumber: num };
}

// ----------------------------- case page -----------------------------------
// Best-effort: reveal a named section/tab (Party(ies), Event(s) & Document(s))
// so its rows are in the DOM, whether it's a bootstrap tab or a collapsed panel.
function revealSection(labels) {
  const sel = 'a[data-toggle="tab"], a[role="tab"], [role="tab"], a, button, ' +
    'h2, h3, h4, summary, [role="button"], .panel-title, .panel-heading, ' +
    '.card-header, .accordion-toggle, [data-toggle="collapse"], [aria-controls]';
  for (const label of labels) {
    const el = findByText(sel, label);
    if (el) { clickEl(el); return true; }
  }
  return false;
}

function caseNumberOnPage() {
  // "Broward County Case Number: CACE26009858"
  const re = new RegExp(SEL.caseNumberLabel + "\\s*:?\\s*([A-Z]{3,5}\\d{6,})", "i");
  const m = norm(document.body.innerText).match(re);
  if (m) return m[1];
  const any = norm(document.body.innerText).match(SEL.caseNumberRe);
  return any ? any[0] : "";
}

function caseStyleOnPage() {
  // The big title bar: "<PLAINTIFF> Plaintiff vs. <DEFENDANT>, et al Defendant".
  const candidates = Array.from(document.querySelectorAll("h1, h2, h3, h4, .panel-title, [class*='title'], div, span"))
    .filter((el) => isVisible(el))
    .map((el) => norm(el.textContent))
    .filter((t) => /plaintiff/i.test(t) && /\bvs?\.?\b/i.test(t) && t.length < 300);
  // Shortest such text is the title itself (not a wrapper containing extra UI).
  candidates.sort((a, b) => a.length - b.length);
  return candidates[0] || "";
}

// The party-name cell often appends an alias ("Blue, Jesse DanielAlso Known As
// Blue, Jesse" / "...Inc Nominee ..."). Keep only the primary name.
function cleanDefendantName(s) {
  let t = norm(s);
  t = t.split(/also known as|a\/k\/a|f\/k\/a|d\/b\/a|formerly known as|nominee/i)[0];
  return norm(t);
}

// Defendant party names from the Party(ies) section, minus the banned words.
function extractDefendants() {
  // Not gated on visibility — the Party(ies) section is often collapsed, but its
  // rows are present in the DOM.
  const rows = Array.from(document.querySelectorAll("tr, [role='row']"))
    .filter((r) => r.children.length >= 2 && r.children.length <= 10);
  const out = [];
  for (const r of rows) {
    const cells = Array.from(r.children);
    const typeText = norm(cells[0].textContent).toLowerCase();
    if (typeText !== "defendant") continue;
    const name = cleanDefendantName(cells[1] ? cells[1].textContent : "");
    if (!name) continue;
    if (SEL.bannedDefendant.test(name)) continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

async function getDefendants() {
  if (extractDefendants().length) return extractDefendants();
  const found = await waitFor(() => {
    revealSection(SEL.partiesLabels);
    const d = extractDefendants();
    return d.length ? d : null;
  }, { label: "parties", timeout: 9000 }).catch(() => null);
  return found || extractDefendants();
}

// Match a defendant across name formats: the Party(ies) table lists
// "Rivera, Henry" (Last, First [Middle]) but the eSummons row shows "HENRY RIVERA"
// (First [Middle] Last). We compare on the first + last name regardless of order,
// commas, or dropped middle initials.
function normName(s) { return (s || "").toLowerCase().replace(/[.,]/g, " ").replace(/\s+/g, " ").trim(); }
function nameKeyTokens(name) {
  const raw = name || "";
  if (raw.includes(",")) {
    const parts = raw.split(",");
    const lt = normName(parts[0]).split(" ").filter((w) => w.length > 1);
    const rt = normName(parts.slice(1).join(" ")).split(" ").filter((w) => w.length > 1);
    return { last: lt[0] || "", first: rt[0] || "" };
  }
  const t = normName(raw).split(" ").filter((w) => w.length > 1);
  return { first: t[0] || "", last: t[t.length - 1] || "" };
}
function nameMatchesText(name, text) {
  const { first, last } = nameKeyTokens(name);
  const rt = " " + normName(text) + " ";
  const has = (w) => !!w && rt.includes(" " + w + " ");
  if (first && last) return has(first) && has(last);
  return has(first) || has(last);
}

// The party-name cell of an eSummons row (the cell that isn't the date, the
// "eSummons Issuance" label, or the document-button cell).
function esummonsPartyText(row) {
  let best = "";
  for (const c of Array.from(row.children)) {
    if (c.querySelector("form, button, input")) continue;
    const t = norm(c.textContent);
    if (!t || /esummons/i.test(t) || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(t)) continue;
    if (t.length > best.length) best = t;
  }
  return best;
}

function nameTokensAll(name) {
  return normName(name).split(" ").filter((w) => w.length > 1);
}

// Score how well a party text matches the wanted defendant.
//   2   = exact name set
//   ~1  = first + last both present
//   ~0.3 = ANY single name word present (the "match on one word" rule)
// A penalty applies when the party is clearly a DIFFERENT person (e.g. "Unknown
// Spouse Of …", a tenant) so the real defendant always wins the tie.
function nameMatchScore(name, party) {
  const { first, last } = nameKeyTokens(name);
  const p = " " + normName(party) + " ";
  const has = (w) => !!w && p.includes(" " + w + " ");
  const extra = /\b(unknown|spouse|tenant|guardian|estate|behalf|minor|deceased|trustee)\b/i.test(party);
  if (first && last && has(first) && has(last)) {
    const exact = nameTokensAll(party).sort().join(" ") === [first, last].sort().join(" ");
    return (exact ? 2 : 1) - (extra ? 0.6 : 0);
  }
  // Last name alone is a solid match against the eSummons "Additional Text" (the
  // summons usually names only the one person served), so a defendant whose first
  // name is formatted differently or dropped still matches their document. Scored
  // below a full first+last match so two same-surname defendants (e.g. Jason and
  // Alicia Miller) each still win their own exact row first.
  if (last && has(last)) return 0.9 - (extra ? 0.5 : 0);
  if (first && has(first)) return 0.3 - (extra ? 0.2 : 0);
  return 0;
}

// The Event(s) & Document(s) rows that are eSummons issuances for a defendant,
// best match first. NOTE: does not require the row to be visible — the section
// is often collapsed, but the rows (and their document tokens) are in the DOM.
function isSummonsRow(r) {
  const t = norm(r.textContent);
  return SEL.summonsRe.test(t) || t.toLowerCase().includes(SEL.esummonsText);
}

function esummonsRowsFor(name) {
  const scored = [];
  for (const r of document.querySelectorAll("tr, [role='row']")) {
    if (!isSummonsRow(r)) continue;
    const s = nameMatchScore(name, esummonsPartyText(r));
    if (s > 0) scored.push({ r, s });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.map((x) => x.r);
}

// The eSummons document opens via a form POST, not a link:
//   <form action="/Web2/CaseSearchECA/DocumentViewer" method="Post">
//     <button type="submit">…</button>
//     <input name="Viewer" hidden value="<TOKEN>">
//   </form>
// Pull out the action URL + the Viewer token so we can POST it ourselves.
function docFormInRow(row) {
  const form = row.querySelector("form");
  if (!form) return null;
  const input = form.querySelector('input[name="Viewer" i]') ||
    form.querySelector('input[type="text"][hidden]') || form.querySelector("input[hidden]");
  const viewer = input ? input.value : "";
  if (!viewer) return null;
  let action = form.getAttribute("action") || "/Web2/CaseSearchECA/DocumentViewer";
  try { action = new URL(action, location.href).href; } catch (_) {}
  return { action, viewer };
}

// Does this href/URL look like it points at a document (not a CSS/JS asset)?
function docLikeHref(h) {
  const s = h || "";
  if (/\.(css|js|ico|svg|gif|woff2?|ttf)(\?|$)/i.test(s)) return false;
  return /documentviewer|viewdocument|getdocument|docview|getpage|\/document|\/image|\.pdf|\.tiff?/i.test(s);
}

// A defendant's eSummons document can be exposed several ways depending on how
// Broward renders the docket. Try them in order and return whichever we find:
//   { action, viewer } -> a form POST that carries a viewer token
//   { url }            -> a direct link / onclick target we can fetch or POST
function docRefInRow(row) {
  // 1) Form POST carrying a viewer/document token (the documented path). Accept a
  //    token input whether or not it is literally named "Viewer".
  for (const form of row.querySelectorAll("form")) {
    const input = form.querySelector('input[name="Viewer" i]') ||
      form.querySelector('input[hidden]') ||
      Array.from(form.querySelectorAll('input[type="hidden"], input[type="text"]'))
        .find((i) => (i.value || "").length > 8);
    const viewer = input ? input.value : "";
    if (!viewer) continue;
    let action = form.getAttribute("action") || "/Web2/CaseSearchECA/DocumentViewer";
    try { action = new URL(action, location.href).href; } catch (_) {}
    return { action, viewer };
  }
  // 2) A direct link to the document.
  const a = Array.from(row.querySelectorAll("a[href]")).find((x) => docLikeHref(x.getAttribute("href")));
  if (a) { try { return { url: new URL(a.getAttribute("href"), location.href).href }; } catch (_) { return { url: a.getAttribute("href") }; } }
  // 3) An onclick handler that names a document URL or carries a viewer token.
  for (const el of row.querySelectorAll('[onclick], button, a, [role="button"]')) {
    const oc = el.getAttribute("onclick") || "";
    if (!oc) continue;
    const mUrl = oc.match(/['"]([^'"]*(?:documentviewer|viewdocument|getdocument|\/document|\.pdf|\.tiff?)[^'"]*)['"]/i);
    if (mUrl) { try { return { url: new URL(mUrl[1], location.href).href }; } catch (_) { return { url: mUrl[1] }; } }
    if (/document|viewer|summons/i.test(oc)) {
      const mTok = oc.match(/['"]([A-Za-z0-9+/=_\-]{16,})['"]/);
      if (mTok) { try { return { action: new URL("/Web2/CaseSearchECA/DocumentViewer", location.href).href, viewer: mTok[1] }; } catch (_) {} }
    }
  }
  return null;
}

// Every summons row on the page that carries a usable document reference — used
// as a fallback when a defendant's name isn't printed in the docket event text.
function allEsummonsDocRefs() {
  const out = [];
  for (const r of document.querySelectorAll("tr, [role='row']")) {
    if (!isSummonsRow(r)) continue;
    const ref = docRefInRow(r);
    if (ref) out.push(ref);
  }
  return out;
}

// ----------------------------- complaint fallback --------------------------
// Cases with no eSummons still have the Complaint on the docket, and the
// promissory Note filed with it prints the property address. Rank the docket's
// complaint rows so the plain "Complaint (eFiled)" wins over anything that
// merely mentions a complaint.
function complaintScore(r) {
  const t = norm(r.textContent);
  if (!SEL.complaintRe.test(t)) return 0;
  let s = 1;
  if (/complaint\s*\(\s*e-?filed\s*\)/i.test(t)) s = 3;
  else if (/(?:^|[\s|>:-])complaint\b/i.test(t)) s = 2;
  // An amended complaint may not re-attach the exhibits, so the original wins.
  if (/\b(amended|supplemental)\b/i.test(t)) s -= 0.25;
  if (SEL.notComplaintRe.test(t)) s -= 1.5;
  return s;
}

function complaintRows(minScore) {
  const scored = [];
  for (const r of document.querySelectorAll("tr, [role='row']")) {
    const s = complaintScore(r);
    if (s >= (minScore || 0.01)) scored.push({ r, s });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.map((x) => x.r);
}

function complaintRowsAny() {
  return Array.from(document.querySelectorAll("tr, [role='row']")).some((r) => complaintScore(r) > 0);
}

// Other filings that print the mortgaged property's address: the lis pendens
// names it, and the mortgage/note exhibits carry it. Second choice after the
// complaint when the docket labels don't match anything we recognise.
const PROPERTY_DOC_RE = /lis\s*pendens|mortgage|foreclos|petition|affidavit\s+of\s+amounts|final\s+judgment/i;

// EVERY docket row that carries a usable document reference, ranked: complaint
// first, then filings that name the property, then docket order. This is both
// the fallback pool (when no row looks like a complaint) and the diagnostic
// (when nothing on the docket has a document at all).
// Each `viewer` token is single-use, so the caller must not replay a spent one.
function docketDocRefs() {
  const out = [];
  const seen = new Set();
  const rows = Array.from(document.querySelectorAll("tr, [role='row']"));
  rows.forEach((r, i) => {
    const ref = docRefInRow(r);
    if (!ref) return;
    const key = ref.viewer || ref.url;
    if (seen.has(key)) return;
    seen.add(key);
    const label = norm(r.textContent).slice(0, 120);
    const cs = complaintScore(r);
    out.push({ ...ref, label, score: cs, property: PROPERTY_DOC_RE.test(label), order: i });
  });
  // Below the complaint threshold the score means nothing — a row that merely
  // mentions a complaint must not outrank a lis pendens, which names the property.
  const rank = (x) => (x.score >= 1.5 ? x.score : 0);
  out.sort((a, b) =>
    (rank(b) - rank(a)) || (Number(b.property) - Number(a.property)) || (a.order - b.order));
  return out;
}

// Just the ones that really look like the complaint. 1.5 keeps out rows that
// only mention a complaint (an answer to it, a motion about it) — no Note there.
function allComplaintDocRefs() {
  return docketDocRefs().filter((r) => r.score >= 1.5);
}

// What the docket actually offered, for when nothing matched — this is the
// difference between "the case has no documents" and "we didn't recognise them".
function docketDiag() {
  const all = docketDocRefs();
  return {
    rows: document.querySelectorAll("tr, [role='row']").length,
    withDocs: all.length,
    complaintRows: complaintRows(1.5).length,
    esummonsRows: esummonsRowsAny() ? Array.from(document.querySelectorAll("tr, [role='row']")).filter(isSummonsRow).length : 0,
    labels: all.slice(0, 8).map((r) => r.label),
  };
}

// The clickable icon (for the debug "Capture document open" helper only).
function docIconInRow(row) {
  const cells = Array.from(row.children);
  const last = cells[cells.length - 1] || row;
  return last.querySelector("button, a, [role='button'], svg, img, i") ||
    row.querySelector("button, a, [role='button'], svg, img, i");
}

// For each filtered defendant, find their eSummons document form (action+token).
function collectDefendantDocs(defendants) {
  const pool = allEsummonsDocRefs(); // every summons doc in the case, in order
  let poolIdx = 0;
  const docs = [];
  for (const name of defendants) {
    let ref = null;
    for (const r of esummonsRowsFor(name)) { ref = docRefInRow(r); if (ref) break; }
    // No name match in the docket text — take the next unassigned summons document
    // in this case (common when the event row prints only "eSummons Issuance").
    if (!ref && poolIdx < pool.length) ref = pool[poolIdx++];
    docs.push(ref ? { defendant: name, ...ref } : { defendant: name });
  }
  return docs;
}

// Find one defendant's eSummons document reference (used as a fallback by name).
function getDocForm(defendant) {
  for (const r of esummonsRowsFor(defendant)) { const f = docRefInRow(r); if (f) return f; }
  const pool = allEsummonsDocRefs();
  return pool[0] || {};
}

// All eSummons party names on the page + whether each has a doc form — for
// diagnosing why a defendant didn't match.
function esummonsDiag() {
  const out = [];
  for (const r of document.querySelectorAll("tr, [role='row']")) {
    if (!isSummonsRow(r)) continue;
    const ref = docRefInRow(r);
    out.push({ party: esummonsPartyText(r), hasForm: !!(ref && ref.viewer), hasUrl: !!(ref && ref.url) });
  }
  return out.slice(0, 25);
}

async function extractCase() {
  revealSection(SEL.partiesLabels);
  const defendants = await getDefendants();
  revealSection(SEL.eventsLabels);
  // Genuinely wait for the Event(s) & Document(s) rows to be present (the section
  // may render lazily when revealed). Keep re-revealing while we wait.
  await waitFor(() => {
    // A case with no summons at all is normal — the complaint rows are enough to
    // know the docket has rendered, so don't sit out the full timeout for it.
    if (esummonsRowsAny() || complaintRowsAny()) return true;
    revealSection(SEL.eventsLabels);
    return null;
  }, { label: "events", timeout: 8000 }).catch(() => null);
  const caseNumber = caseNumberOnPage();
  const style = caseStyleOnPage();
  const docs = collectDefendantDocs(defendants);
  const complaints = allComplaintDocRefs().slice(0, 3);
  return { caseNumber, style, defendants, docs, complaints };
}

function esummonsRowsAny() {
  return Array.from(document.querySelectorAll("tr, [role='row']")).some((r) => isSummonsRow(r));
}

// POST the eSummons Viewer token to the DocumentViewer endpoint from WITHIN the
// case page (cookies + same-origin referrer) and return the response bytes
// (PDF/image) or HTML. This is how the green document button works.
async function fetchDocPost(action, viewer) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(action, {
      method: "POST", credentials: "include", signal: ctrl.signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "Viewer=" + encodeURIComponent(viewer),
    });
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    const buf = await r.arrayBuffer();
    const sm = sniffMime(buf);
    if (sm) return { b64: abToB64(buf), mime: sm, status: r.status, finalUrl: r.url };
    if (/application\/pdf|octet-stream/.test(ct)) return { b64: abToB64(buf), mime: "application/pdf", status: r.status, finalUrl: r.url };
    if (/^image\//.test(ct)) return { b64: abToB64(buf), mime: ct.split(";")[0].trim(), status: r.status, finalUrl: r.url };
    const text = new TextDecoder("utf-8").decode(buf).slice(0, 500000);
    return { html: text, mime: ct, status: r.status, finalUrl: r.url };
  } catch (e) { return { error: String(e && e.message ? e.message : e) }; }
  finally { clearTimeout(timer); }
}

// Fetch a document URL from WITHIN the case page so the request carries the
// Broward session cookies AND a same-origin Referer (the case page) — the doc
// endpoints reject requests without that referrer, which is why an extension-
// origin fetch or a fresh tab can fail. Returns PDF/image bytes, or the HTML.
// Identify a document by its magic bytes, regardless of the server's
// content-type (clerk docs are often octet-stream-wrapped TIFFs).
function sniffMime(buf) {
  const b = new Uint8Array(buf.slice(0, 4));
  if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return "application/pdf"; // %PDF
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) ||
      (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a)) return "image/tiff";
  return "";
}

async function fetchDoc(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, { credentials: "include", signal: ctrl.signal });
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    const buf = await r.arrayBuffer();
    const sm = sniffMime(buf);
    if (sm) return { b64: abToB64(buf), mime: sm, status: r.status };
    if (/application\/pdf|octet-stream/.test(ct)) return { b64: abToB64(buf), mime: "application/pdf", status: r.status };
    if (/^image\//.test(ct)) return { b64: abToB64(buf), mime: ct.split(";")[0].trim(), status: r.status };
    const text = new TextDecoder("utf-8").decode(buf).slice(0, 300000);
    return { html: text, mime: ct, status: r.status };
  } catch (e) { return { error: String(e && e.message ? e.message : e) }; }
  finally { clearTimeout(timer); }
}

// The ECA document viewer (Document.aspx) is a toolbar page — its <img>s are
// just the First/Next/Close GIFs — and the actual file is loaded inside an
// <embed src="PDF.aspx?…">. Download THAT from inside the viewer tab, so the
// request carries the session cookies and a same-origin referrer, and follow one
// level of HTML wrapper if PDF.aspx returns a page instead of the file.
function docUrlsInHtml(html, base) {
  const out = []; const seen = new Set();
  const re = /(?:src|href|data|data-url|value)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    const v = m[1];
    if (/\.(css|js|ico|svg|gif|woff2?|ttf)(\?|$)/i.test(v)) continue;
    if (!/\.(pdf|tiff?|png|jpe?g)(\?|$)|pdf\.aspx|image\.aspx|getdocument|viewdocument|getpage|docimage|showdoc/i.test(v)) continue;
    try { const abs = new URL(v, location.href).href; if (!seen.has(abs)) { seen.add(abs); out.push(abs); } } catch (_) {}
  }
  return out;
}

// PDF.aspx serves ONE page per request — the viewer is a toolbar with
// First/Next around a single-page <embed> — so a 30-page complaint comes back as
// page 1 unless we walk the pages ourselves. Derive page-N URLs from the
// document URL: an existing page-ish query param, a trailing /N path segment,
// or, failing both, an appended &page=N.
const PAGE_PARAM_RE = /^(page|pg|p|pagenumber|pageindex|pageno|pagenum|pn)$/i;

function pageUrlVariants(url) {
  const out = [];
  let u;
  try { u = new URL(url, location.href); } catch (_) { return out; }
  for (const key of Array.from(u.searchParams.keys())) {
    const v = u.searchParams.get(key);
    if (PAGE_PARAM_RE.test(key) && /^\d+$/.test(v)) {
      out.push({ current: parseInt(v, 10), make: (n) => { const x = new URL(u.href); x.searchParams.set(key, String(n)); return x.href; } });
    }
  }
  const mPath = u.pathname.match(/^(.*\/)(\d+)$/);
  if (mPath) {
    out.push({ current: parseInt(mPath[2], 10), make: (n) => { const x = new URL(u.href); x.pathname = mPath[1] + n; return x.href; } });
  }
  out.push({ current: 1, make: (n) => { const x = new URL(u.href); x.searchParams.set("page", String(n)); return x.href; } });
  return out;
}

// Cheap identity for a downloaded page, to spot a server that ignores the page
// parameter and keeps handing back the same one.
function pageKey(b64) { return b64.length + ":" + b64.slice(0, 96); }

function viewerDocCandidates() {
  const urls = [];
  const add = (u) => { if (!u) return; try { const a = new URL(u, location.href).href; if (!urls.includes(a)) urls.push(a); } catch (_) {} };
  for (const e of document.querySelectorAll("embed[src], iframe[src], object[data]")) add(e.src || e.getAttribute("src") || e.getAttribute("data"));
  for (const a of document.querySelectorAll("a[href]")) {
    const h = a.getAttribute("href") || "";
    if (/^javascript:/i.test(h)) continue;
    if (/pdf|download|allpages|\.tif|image\.aspx|getdocument|viewdocument/i.test(h)) add(h);
  }
  // Toolbar buttons (View All Pages / download) keep the URL in an attribute.
  for (const el of document.querySelectorAll("[onclick], [data-url], [data-src], [href]")) {
    const s = (el.getAttribute("onclick") || "") + " " + (el.getAttribute("data-url") || "") +
      " " + (el.getAttribute("data-src") || "");
    const m = s.match(/['"]([^'"]*(?:pdf|image|document|download|allpages)[^'"]*\.aspx[^'"]*)['"]/i);
    if (m) add(m[1]);
  }
  // A "view/download all pages" URL hands back the whole document in one
  // request, so it beats walking page by page — try those first.
  return urls.sort((a, b) => wholeDocRank(b) - wholeDocRank(a));
}

function wholeDocRank(u) {
  return /allpages|all_pages|all=|download|entire|full|multipage/i.test(u) ? 1 : 0;
}

// A foreclosure complaint with its exhibits (note, mortgage, assignments) runs
// well past 30 pages, and the walk stops on its own at the end of the document —
// so this only bites when a filing is genuinely longer. Hitting it is reported,
// because a silent truncation looks exactly like "the Note isn't in here".
const MAX_VIEWER_PAGES = 60;
// Page count alone is a bad budget: 60 scanned pages can be 100MB, and every one
// of them is held as base64 here, passed through a runtime message, held again by
// the reader and parsed by pdf.js. Cap the total instead — a text complaint runs
// ~80kB a page, so this still reaches page 60, while a heavy scan stops early
// with the pages it did get rather than taking the extension down.
const MAX_VIEWER_BYTES = 12 * 1024 * 1024;

async function downloadViewerDoc(timeout, maxPages) {
  const diag = { tried: [] };
  const docs = [];
  const seen = new Set();
  const seenPages = new Set();
  const deadline = Date.now() + (timeout || 15000);
  let docUrl = ""; // the URL page 1 came from — the one we page-walk

  const take = (buf, ct, sm) => {
    const b64 = abToB64(buf);
    const k = pageKey(b64);
    if (seenPages.has(k)) return false;
    seenPages.add(k);
    docs.push({ b64, mime: sm || ct });
    return true;
  };

  const grab = async (url, depth) => {
    if (seen.has(url) || Date.now() > deadline || docs.length) return;
    seen.add(url);
    const rec = { url: url.slice(0, 100), depth };
    try {
      const r = await fetch(url, { credentials: "include" });
      const buf = await r.arrayBuffer();
      const ct = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const sm = sniffMime(buf);
      rec.status = r.status; rec.ct = ct; rec.bytes = buf.byteLength; rec.sniff = sm;
      if ((sm || /^application\/pdf$|^image\//.test(ct)) && buf.byteLength > 1500) {
        if (take(buf, ct, sm)) docUrl = url;
      } else if (depth < 2) {
        const html = new TextDecoder("utf-8").decode(buf).slice(0, 400000);
        const nested = docUrlsInHtml(html, url);
        rec.nested = nested.length;
        for (const n of nested.slice(0, 6)) await grab(n, depth + 1);
      }
    } catch (e) { rec.err = String(e && e.message ? e.message : e); }
    diag.tried.push(rec);
  };

  // The embed appears a moment after the viewer's own JS runs.
  while (Date.now() < deadline && !viewerDocCandidates().length) await sleep(400);
  const cands = viewerDocCandidates();
  diag.candidates = cands.map((u) => u.slice(0, 100));
  for (const u of cands) { await grab(u, 0); if (docs.length) break; }

  // We now hold page 1. Walk the rest: try each URL-variant scheme in turn and
  // keep the first that actually yields a DIFFERENT page. Stops on a repeat (the
  // parameter is ignored), a non-document response (past the last page), or the
  // deadline — so a one-page document costs exactly one extra request.
  if (docs.length && docUrl) {
    const cap = maxPages || MAX_VIEWER_PAGES;
    // Stop when a fetch comes back as page 1 again — that means the parameter is
    // being ignored. Two identical pages MID-document (blank separators in a
    // scan) are genuine and must not truncate a 30-page walk.
    const firstKey = pageKey(docs[0].b64);
    let bytes = docs.reduce((n, d) => n + d.b64.length, 0);
    for (const v of pageUrlVariants(docUrl)) {
      const before = docs.length;
      let n = v.current + 1;
      for (; n < v.current + cap; n++) {
        if (Date.now() > deadline) { diag.pageWalkStop = "deadline"; break; }
        if (bytes > MAX_VIEWER_BYTES) { diag.pageWalkStop = `size cap at ${docs.length} page(s) (${Math.round(bytes / 1048576)}MB)`; break; }
        let r, buf;
        try {
          r = await fetch(v.make(n), { credentials: "include" });
          if (!r.ok) { diag.pageWalkStop = "http " + r.status; break; }
          buf = await r.arrayBuffer();
        } catch (e) { diag.pageWalkStop = "fetch: " + String(e && e.message ? e.message : e); break; }
        const ct = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        const sm = sniffMime(buf);
        if (!(sm || /^application\/pdf$|^image\//.test(ct)) || buf.byteLength <= 1500) { diag.pageWalkStop = "not a document page"; break; }
        const b64 = abToB64(buf);
        if (pageKey(b64) === firstKey) { diag.pageWalkStop = "page " + n + " repeated page 1 (parameter ignored)"; break; }
        docs.push({ b64, mime: sm || ct });
        bytes += b64.length;
      }
      if (n >= v.current + cap) diag.pageWalkStop = `hit the ${cap}-page cap — the document may be longer`;
      if (docs.length > before) { diag.pageWalk = `+${docs.length - before} page(s)`; break; }
    }
  }

  diag.docs = docs.length;
  return { docs, diag };
}

// Open the eSummons document in THIS (helper) tab by POST-submitting a Viewer
// form, so the viewer's own JavaScript loads every page. Submit is deferred a
// tick so this message's response is delivered before navigation.
function submitViewer(action, viewer) {
  setTimeout(() => {
    try {
      const f = document.createElement("form");
      f.method = "POST"; f.action = action;
      const i = document.createElement("input");
      i.type = "hidden"; i.name = "Viewer"; i.value = viewer;
      f.appendChild(i); document.body.appendChild(f); f.submit();
    } catch (_) {}
  }, 60);
  return { ok: true };
}

// Capture every rendered page of the document viewer as image/PDF bytes.
async function captureViewer(timeout) {
  const start = Date.now();
  let pages = [];
  while (Date.now() - start < (timeout || 12000)) {
    pages = await collectViewerPages();
    if (pages.length) break;
    await sleep(500);
  }
  await sleep(500); // let any remaining pages finish loading
  pages = await collectViewerPages();
  return { pages, diag: viewerDiag() };
}

// Detailed report of the viewer page: every <img> with its fetch result, plus
// embeds/iframes — so we can see exactly why pages aren't captured.
async function captureViewerDebug() {
  const imgs = [];
  for (const img of document.querySelectorAll("img")) {
    const s = img.src || img.getAttribute("src") || "";
    const rec = { src: s.slice(0, 150), w: img.naturalWidth, h: img.naturalHeight };
    if (s && !/logo|spinner|sprite|avatar|\.svg(\?|$)/i.test(s)) {
      try {
        const r = await fetch(s, { credentials: "include" });
        const buf = await r.arrayBuffer();
        rec.status = r.status; rec.bytes = buf.byteLength;
        rec.ct = (r.headers.get("content-type") || "").split(";")[0];
      } catch (e) { rec.err = String(e && e.message ? e.message : e); }
    } else { rec.skipped = true; }
    imgs.push(rec);
  }
  // Same-origin iframe contents.
  const frames = [];
  for (const frame of document.querySelectorAll("iframe")) {
    const f = { src: (frame.src || "").slice(0, 120) };
    let doc = null;
    try { doc = frame.contentDocument; } catch (_) { doc = null; }
    if (doc) {
      f.accessible = true;
      f.imgs = Array.from(doc.querySelectorAll("img")).slice(0, 10).map((i) => ({ src: (i.src || "").slice(0, 120), w: i.naturalWidth, h: i.naturalHeight }));
      f.canvas = doc.querySelectorAll("canvas").length;
    } else { f.accessible = false; }
    frames.push(f);
  }
  return {
    url: location.href, title: document.title,
    imgCount: document.querySelectorAll("img").length,
    canvasCount: document.querySelectorAll("canvas").length,
    imgs: imgs.slice(0, 20),
    frames: frames.slice(0, 6),
    embeds: Array.from(document.querySelectorAll("embed[src], iframe[src], object[data]")).map((e) => (e.src || e.getAttribute("src") || e.data || "").slice(0, 150)).slice(0, 10),
    bodyText: norm(document.body ? document.body.innerText : "").slice(0, 300),
  };
}

// Report what's actually on the viewer page, so the capture can be targeted.
function viewerDiag() {
  const imgs = Array.from(document.querySelectorAll("img"))
    .map((i) => ({ src: (i.src || "").slice(0, 160), w: i.naturalWidth, h: i.naturalHeight })).slice(0, 15);
  const embeds = Array.from(document.querySelectorAll("embed[src], iframe[src], object[data]"))
    .map((e) => (e.src || e.getAttribute("src") || e.data || "").slice(0, 160)).slice(0, 10);
  return {
    url: location.href, title: document.title,
    imgCount: document.querySelectorAll("img").length,
    canvasCount: document.querySelectorAll("canvas").length,
    imgs, embeds,
    bodyText: norm(document.body ? document.body.innerText : "").slice(0, 400),
  };
}

async function collectViewerPages() {
  const out = [];
  const seen = new Set();
  const push = (b64, mime) => { if (b64 && !seen.has(b64)) { seen.add(b64); out.push({ b64, mime: mime || "image/png" }); } };
  const sniff = (buf) => {
    const h = new Uint8Array(buf.slice(0, 4));
    if (h[0] === 37 && h[1] === 80 && h[2] === 68 && h[3] === 70) return "application/pdf";
    if ((h[0] === 0x49 && h[1] === 0x49 && h[2] === 0x2a) || (h[0] === 0x4d && h[1] === 0x4d && h[2] === 0x00)) return "image/tiff";
    return "";
  };
  // Page images — fetch by src regardless of whether the <img> finished loading
  // (naturalWidth may still be 0); filter out tiny UI graphics by byte size.
  for (const img of document.querySelectorAll("img")) {
    const s = img.src || img.getAttribute("src") || "";
    if (!s || /logo|spinner|sprite|avatar|\.svg(\?|$)/i.test(s)) continue;
    try {
      if (s.startsWith("data:")) { const b64 = s.slice(s.indexOf(",") + 1); if (b64.length > 2000) push(b64, s.slice(5, s.indexOf(";"))); continue; }
      const r = await fetch(s, { credentials: "include" });
      const buf = await r.arrayBuffer();
      if (buf.byteLength < 3000) continue;
      push(abToB64(buf), sniff(buf) || (r.headers.get("content-type") || "image/png").split(";")[0].trim());
    } catch (_) {}
  }
  // Canvas-painted pages.
  for (const c of document.querySelectorAll("canvas")) {
    try { if (c.width < 150 || c.height < 150) continue; const d = c.toDataURL("image/png"); push(d.slice(d.indexOf(",") + 1), "image/png"); } catch (_) {}
  }
  // Same-origin iframes: the pages may be rendered inside one. Look at each
  // accessible iframe's document for <img>/<canvas> page content.
  for (const frame of document.querySelectorAll("iframe")) {
    let doc = null;
    try { doc = frame.contentDocument; } catch (_) { doc = null; } // cross-origin -> blocked
    if (!doc) continue;
    for (const img of doc.querySelectorAll("img")) {
      const s = img.src || img.getAttribute("src") || "";
      if (!s || /logo|spinner|sprite|avatar|\.svg(\?|$)/i.test(s)) continue;
      try {
        if (s.startsWith("data:")) { const b64 = s.slice(s.indexOf(",") + 1); if (b64.length > 2000) push(b64, s.slice(5, s.indexOf(";"))); continue; }
        const r = await fetch(s, { credentials: "include" });
        const buf = await r.arrayBuffer();
        if (buf.byteLength < 3000) continue;
        push(abToB64(buf), sniff(buf) || (r.headers.get("content-type") || "image/png").split(";")[0].trim());
      } catch (_) {}
    }
    for (const c of doc.querySelectorAll("canvas")) {
      try { if (c.width < 150 || c.height < 150) continue; const d = c.toDataURL("image/png"); push(d.slice(d.indexOf(",") + 1), "image/png"); } catch (_) {}
    }
  }

  // Embedded PDF/TIFF.
  for (const e of document.querySelectorAll("embed[src], iframe[src], object[data]")) {
    const s = e.src || e.getAttribute("src") || e.data || "";
    if (!/pdf|document|getdocument|viewdocument|\.tif/i.test(s)) continue;
    try {
      const r = await fetch(s, { credentials: "include" });
      const buf = await r.arrayBuffer();
      if (buf.byteLength < 1500) continue;
      push(abToB64(buf), sniff(buf) || "image/png");
    } catch (_) {}
  }
  return out;
}

function collectDocEls() {
  return Array.from(document.querySelectorAll("iframe[src], embed[src], object[data], img[src]"))
    .map((el) => ({ el, src: el.src || el.getAttribute("src") || el.data || el.getAttribute("data") || "" }))
    .filter((d) => d.src);
}
function looksLikeDoc(s) {
  return /\.(pdf|tiff?|png|jpe?g)(\?|$)|viewer|document|docview|getdocument|viewdocument|image\.aspx|\/doc|\/image|content/i.test(s || "");
}
function waitForLastDocOpen(timeout) {
  return (async () => {
    const start = Date.now();
    while (Date.now() - start < timeout) { if (LAST_DOC_OPEN) return LAST_DOC_OPEN; await sleep(200); }
    return "";
  })();
}

// ----------------------------- debug helpers -------------------------------
function attrList(el) {
  return Array.from((el && el.attributes) || []).map((a) => a.name + "=" + a.value).join(" ");
}

function debugDump() {
  const links = Array.from(document.querySelectorAll("a"))
    .map((a) => ({ text: norm(a.textContent).slice(0, 80), href: a.getAttribute("href"), target: a.getAttribute("target") }))
    .filter((x) => x.text || x.href)
    .slice(0, 250);
  const esummons = Array.from(document.querySelectorAll("tr, li, div"))
    .filter((el) => {
      const t = norm(el.textContent).toLowerCase();
      return t.includes("esummons") && el.children.length <= 14 && t.length < 400;
    })
    .slice(0, 12)
    .map((el) => el.outerHTML.replace(/\s+/g, " ").slice(0, 1600));
  const partyRows = Array.from(document.querySelectorAll("tr, [role='row']"))
    .filter((r) => /defendant|plaintiff/i.test(norm(r.textContent)) && r.children.length <= 10)
    .slice(0, 12)
    .map((r) => r.outerHTML.replace(/\s+/g, " ").slice(0, 800));
  return {
    url: location.href,
    title: document.title,
    hasResultsTable: resultRows().length > 0,
    resultRowCount: resultRows().length,
    parsedResults: parseResults().slice(0, 5),
    captchaPresent: captchaPresent(),
    captchaKind: captchaKind(),
    captchaSolved: !!captchaToken(),
    captchaError: captchaError(),
    caseNumberOnPage: caseNumberOnPage(),
    caseStyleOnPage: caseStyleOnPage(),
    defendants: extractDefendants(),
    esummonsFound: esummonsRowsAny(),
    docket: docketDiag(),
    totalLinks: document.querySelectorAll("a").length,
    partyRows,
    esummonsElements: esummons,
    links: links.slice(0, 120),
  };
}

async function debugClickDoc() {
  const defendants = extractDefendants();
  const out = { defendants };
  let row = null, who = "";
  for (const d of defendants) { const rs = esummonsRowsFor(d); if (rs.length) { row = rs[0]; who = d; break; } }
  if (!row) {
    const any = Array.from(document.querySelectorAll("tr, [role='row']")).find((r) => norm(r.textContent).toLowerCase().includes(SEL.esummonsText));
    row = any || null;
  }
  if (!row) return { ...out, error: "No eSummons row found — open a case and show Event(s) & Document(s) first." };
  const icon = docIconInRow(row);
  out.matchedDefendant = who;
  out.rowHtml = row.outerHTML.replace(/\s+/g, " ").slice(0, 800);
  out.iconTag = icon ? icon.tagName : "";
  out.iconAttrs = icon ? attrList(icon) : "";
  out.docForm = docFormInRow(row);
  const beforeSrcs = collectDocEls().map((d) => d.src);
  const beforeUrl = location.href;
  LAST_DOC_OPEN = "";
  if (icon) clickEl(icon);
  await sleep(3000);
  out.windowOpenUrl = LAST_DOC_OPEN;
  out.urlChanged = location.href !== beforeUrl;
  out.newUrl = location.href !== beforeUrl ? location.href : "";
  out.newDocSrcs = collectDocEls().map((d) => d.src).filter((s) => !beforeSrcs.includes(s));
  return out;
}

// ----------------------------- messaging -----------------------------------
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Only the top frame answers commands; iframe content scripts exist only to run
  // the PDF hook + relay captured PDFs (so they must not hijack these responses).
  if (window.top !== window) return false;
  (async () => {
    try {
      if (msg.type === "PING") sendResponse({ ok: true, url: location.href });
      else if (msg.type === "FILL_BUSINESS_FORM" || msg.type === "FILL_SEARCH") sendResponse({ ok: true, ...(await fillSearch(msg)) });
      else if (msg.type === "CAPTCHA_STATUS") {
        const cfg = searchCfg(msg.searchType);
        sendResponse({ ok: true, solved: !!captchaToken(cfg), present: captchaPresent(cfg), kind: captchaKind(cfg), error: captchaError(cfg) });
      }
      else if (msg.type === "SUBMIT_SEARCH") sendResponse({ ok: true, ...submitSearch(searchCfg(msg.searchType)) });
      else if (msg.type === "PARSE_RESULTS") sendResponse({ ok: true, cases: parseResults() });
      else if (msg.type === "OPEN_CASE") sendResponse({ ok: true, ...openCaseByIndex(msg.index) });
      else if (msg.type === "EXTRACT_CASE") sendResponse({ ok: true, ...(await extractCase()) });
      else if (msg.type === "OPEN_DOC") sendResponse({ ok: true, ...getDocForm(msg.defendant), parties: esummonsDiag() });
      else if (msg.type === "COMPLAINT_DOCS") {
        // This can be asked long after EXTRACT_CASE ran, and Event(s) &
        // Document(s) is collapsed by default — reveal it and let it render.
        revealSection(SEL.eventsLabels);
        await waitFor(() => {
          if (docketDocRefs().length) return true;
          revealSection(SEL.eventsLabels);
          return null;
        }, { label: "docket documents", timeout: 6000 }).catch(() => null);
        sendResponse({ ok: true, refs: allComplaintDocRefs().slice(0, 3), any: docketDocRefs().slice(0, 4), diag: docketDiag() });
      }
      else if (msg.type === "FETCH_DOC") sendResponse({ ok: true, ...(await fetchDoc(msg.url)) });
      else if (msg.type === "FETCH_DOC_POST") sendResponse({ ok: true, ...(await fetchDocPost(msg.action, msg.viewer)) });
      else if (msg.type === "SUBMIT_VIEWER") sendResponse({ ok: true, ...submitViewer(msg.action, msg.viewer) });
      else if (msg.type === "CAPTURE_VIEWER") sendResponse({ ok: true, ...(await captureViewer(msg.timeout || 12000)) });
      else if (msg.type === "CAPTURE_VIEWER_DOC") sendResponse({ ok: true, ...(await downloadViewerDoc(msg.timeout || 15000, msg.maxPages)) });
      else if (msg.type === "CAPTURE_VIEWER_DEBUG") sendResponse({ ok: true, ...(await captureViewerDebug()) });
      else if (msg.type === "SCROLL_INFO") sendResponse({ ok: true, scrollHeight: Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement.scrollHeight), innerHeight: window.innerHeight, diag: viewerDiag() });
      else if (msg.type === "SCROLL_TO") { window.scrollTo(0, msg.y || 0); sendResponse({ ok: true }); }
      else if (msg.type === "GO_BACK") { history.back(); sendResponse({ ok: true }); }
      else if (msg.type === "CAPTURE_PDF") sendResponse({ ok: true, ...(await capturePdf(msg.timeout || 20000)) });
      else if (msg.type === "CAPTURE_DIAG") { await capturePdf(msg.timeout || 15000); sendResponse({ ok: true, diag: captureDiag() }); }
      else if (msg.type === "DEBUG") sendResponse({ ok: true, dump: debugDump() });
      else if (msg.type === "DEBUG_CLICK") sendResponse({ ok: true, dump: await debugClickDoc() });
      else sendResponse({ ok: false, error: "unknown message type" });
    } catch (e) {
      log("error:", e);
      sendResponse({ ok: false, error: String(e && e.message ? e.message : e) });
    }
  })();
  return true;
});

log("content script ready on", location.href);
