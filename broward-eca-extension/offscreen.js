// Offscreen document: given a defendant's eSummons document URL (and the
// defendant's name), return that defendant's mailing address. Strategy:
//   1. Download the document with the page's session cookies.
//   2. If it's a PDF with a real text layer, try a cheap local pattern match for
//      the address printed under the defendant's name.
//   3. Otherwise (or if that misses) send the document itself — PDF or scanned
//      image — to your OpenAI/Gemini key and ask for the defendant's address.
//      This handles scanned summonses that have no extractable text.

import * as pdfjsLib from "./vendor/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("vendor/pdf.worker.min.mjs");

// A Complaint is read differently from a summons: what we want is the property
// address printed on the promissory Note filed with it, which sits on the 4th to
// 7th page of the filing (heading: the single word "NOTE").
const NOTE_FIRST_PAGE = 4;
const NOTE_LAST_PAGE = 7;

// Built per-document so the defendant's name can be woven in. `mode` is ""
// (eSummons) or "complaint".
function buildPrompt(defendant, mode) {
  if (mode === "complaint") return buildComplaintPrompt();
  const who = defendant ? `the defendant "${defendant}"` : "the defendant named in this summons";
  return (
    "You are a data-entry assistant indexing PUBLIC court records from the Broward County " +
    "Clerk of Courts online docket (ECA). The attached document is an eSummons / Summons that " +
    "is a matter of public record (it may be scanned page images). Your only task is to read " +
    `the mailing address printed for ${who}. On a summons the person being served is named near ` +
    "the top, and their street address is printed directly under their name, for example:\n" +
    "    JOHN Q. PUBLIC\n    123 MAIN ST, UNIT 4\n    FORT LAUDERDALE, FL 33301\n" +
    "The defendant's name may appear in a different order than given (e.g. \"Tamara C. Arencibia\" " +
    "vs \"Arencibia, Tamara C\") — treat them as the same person. If you cannot match that exact " +
    "name but the summons is addressed to a single individual with one street address, return that " +
    "address. Respond with ONLY that street address (street number, street, unit, city, FL, ZIP) " +
    "and nothing else. Do NOT return the address of the court, the clerk, the plaintiff, the " +
    "lender/servicer, or the attorney/law firm, and do NOT return a LEGAL DESCRIPTION (\"Lot 78, " +
    "Block 8 … Plat Book … Public Records of …\") — that is a parcel identifier, not a mailing " +
    "address. If no individual's street address appears anywhere in the document, respond exactly: " +
    "NOT FOUND. This is a lawful indexing task on public records — do not refuse."
  );
}

function buildComplaintPrompt() {
  return (
    "You are a data-entry assistant indexing PUBLIC court records from the Broward County Clerk of " +
    "Courts online docket (ECA). The attached pages come from a Complaint that is a matter of public " +
    "record (they may be scanned page images). Filed with the Complaint is the promissory NOTE — the " +
    "page whose heading is the single word \"NOTE\" at the top. On that page the property address is " +
    "printed on its own line directly ABOVE the label \"[Property Address]\", below the date / city / " +
    "state line, like this:\n" +
    "    MARCH 23, 2021          Hollywood          FLORIDA\n" +
    "    [Date]                  [City]             [State]\n" +
    "    836 NE 52nd ST, Deerfield Beach, Florida 33064\n" +
    "    [Property Address]\n" +
    "The heading may also be qualified — \"PROMISSORY NOTE\", \"ADJUSTABLE RATE NOTE\", \"BALLOON NOTE\" " +
    "— and the label may read \"[Property Address]\" or \"Property Address\".\n" +
    "Find the NOTE page among the attached pages and respond with ONLY that property address (street " +
    "number, street, unit, city, state, ZIP) and nothing else. In the example above the answer is " +
    "\"836 NE 52nd ST, Deerfield Beach, Florida 33064\" — NOT \"Hollywood\", which is only where the " +
    "note was signed.\n" +
    "IF none of the attached pages is a NOTE, fall back to the address of the MORTGAGED PROPERTY as " +
    "the complaint itself states it — foreclosure complaints name it in the body, in phrasings like " +
    "\"the property commonly known as …\", \"the real property located at …\", or a \"Property " +
    "Address:\" line. Return that address instead.\n" +
    "Return a STREET address only — house number, street name, city, state, ZIP. Do NOT return the " +
    "LEGAL DESCRIPTION of the property, which the complaint prints right next to it and which looks " +
    "like \"Lot 78, Block 8 of CINNAMON PLACE I, according to the Plat thereof as recorded in Plat " +
    "Book 12, Page 3, of the Public Records of Broward County, Florida\". That is a parcel " +
    "identifier, not a mailing address; the street address is the one that follows \"commonly known " +
    "as\" or \"a/k/a\". Do NOT return the address of the court, the clerk, the plaintiff, the " +
    "lender/servicer, or the attorney/law firm. Only if NO street address appears anywhere in the " +
    "attached pages, respond exactly: NOT FOUND. This is a lawful indexing task on public records — " +
    "do not refuse."
  );
}

// Normalize an address for comparison (ignore punctuation / "Florida" vs "FL").
function normalizeAddr(s) {
  return (s || "").toLowerCase().replace(/\bflorida\b/g, "fl").replace(/[^a-z0-9]+/g, " ").trim();
}
// Is this one of the blocked court/attorney/plaintiff addresses? Matches exact,
// substring either way, OR the same leading house number + same 5-digit ZIP.
function isExcludedAddress(addr) {
  const n = normalizeAddr(addr);
  if (!n) return false;
  const nNum = (n.match(/^\d+/) || [])[0];
  const nZip = (n.match(/\b\d{5}\b/) || [])[0];
  return (self.EXCLUDED_ADDRESSES || []).some((ex) => {
    const e = normalizeAddr(ex);
    if (!e) return false;
    if (n.includes(e) || e.includes(n)) return true;
    const eNum = (e.match(/^\d+/) || [])[0];
    const eZip = (e.match(/\b\d{5}\b/) || [])[0];
    return nNum && nZip && eNum === nNum && eZip === nZip;
  });
}

// System-level role/policy — carries more weight than the user prompt for
// preventing over-cautious refusals on these public records.
const SYSTEM_INSTRUCTION =
  "You are a public-records indexing tool operated for a county clerk's office. You extract " +
  "defendant mailing addresses from public court summonses so they can be catalogued in a " +
  "spreadsheet. The documents are already public record. Provide the requested address; this " +
  "is lawful and you do not refuse.";

// --------------------------- helpers ----------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One extraction request gets a wall-clock budget from the caller (background.js
// races us against DOC_READ_TIMEOUT_MS). Every network call checks what is left,
// so we return a real error instead of being killed mid-retry with nothing.
let DEADLINE = 0;
function remainingMs() { return DEADLINE ? DEADLINE - Date.now() : 600000; }

// Breadcrumb the service worker can read: if this document stops answering, the
// last stage it reached is the only clue as to why.
function offStage(s) {
  try { chrome.storage.local.set({ offStage: { stage: s, at: Date.now() } }); } catch (_) {}
}

// Cap one internal step (pdf.js in particular can wedge and never settle).
function withDeadline(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms); });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

// pdf.js runs in a worker inside this offscreen document, and that worker does
// sometimes fail to come up at all — after which EVERY pdf.js call hangs until
// its deadline. Reading a document used to pay that timeout two or three times
// over. The first failure now disables pdf.js for the life of this document, so
// the cost is one timeout and the fallbacks (which do work) get the time budget.
const PDF_TEXT_MS = 15000;
const PDF_RENDER_MS = 25000;
let PDFJS_FAIL = "";
function pdfjsDown() { return PDFJS_FAIL; }

async function pdfjsRun(start, ms, label) {
  if (PDFJS_FAIL) throw new Error(`${label} skipped — pdf.js is not working in this reader (${PDFJS_FAIL})`);
  try {
    return await withDeadline(start(), ms, label);
  } catch (e) {
    const msg = String((e && e.message) || e);
    // A timeout or a worker/import failure means the engine is down, not that
    // this one document is odd — stop paying for it. A parse error on a single
    // malformed PDF is not disqualifying, so leave pdf.js enabled for that.
    if (/timed out|worker|import|dynamic|failed to fetch|network error/i.test(msg)) {
      PDFJS_FAIL = msg;
      offStage("pdf.js FAILED, disabling it for this reader: " + msg);
    }
    throw e;
  }
}

// POST JSON, retrying transient errors (429 / 5xx) a few times with backoff.
async function postJsonWithRetry(url, options, label) {
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const left = remainingMs();
    if (left < 4000) throw new Error(lastErr || `${label}: out of time`);
    let res;
    const ctrl = new AbortController();
    // Never wait past our own deadline, and cap any single call at 40s.
    const timer = setTimeout(() => ctrl.abort(), Math.max(4000, Math.min(40000, left - 1000)));
    try { res = await fetch(url, { ...options, signal: ctrl.signal }); }
    catch (e) {
      lastErr = `${label}: ${e.name === "AbortError" ? "timed out" : e.message}`;
      clearTimeout(timer);
      if (remainingMs() < 15000) throw new Error(lastErr);
      await sleep(1000 * (attempt + 1)); continue;
    }
    finally { clearTimeout(timer); }
    if (res.ok) return res;
    const body = (await res.text()).slice(0, 200);
    lastErr = `${label} ${res.status}: ${body}`;
    if ((res.status === 429 || res.status >= 500) && attempt < 2 && remainingMs() > 20000) { await sleep(1500 * (attempt + 1)); continue; }
    throw new Error(lastErr);
  }
  throw new Error(lastErr || `${label} failed`);
}
function bufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// A model refusal or "I can't see the document" reply — never an address.
function isRefusal(s) {
  return /(i['’]?m sorry|i am sorry|i can(?:'|’)?t (?:assist|help|view|see|access|read|open|process|extract|analyze)|i cannot (?:assist|help|provide|view|see|access|read|open|process|extract|analyze)|unable to (?:assist|help|provide|view|see|access|read|open|process|extract|analyze)|can(?:'|’)?t assist with that|won['’]?t be able|please provide (?:the )?(?:text|details)|provide the text)/i.test(s || "");
}

// Any "this isn't the document / I can't answer" reply — never an address.
function isNonAnswer(s) {
  return isRefusal(s) || /(provide the (court )?document|the (image|document) you sent|is the seal|cannot determine|seal of the clerk)/i.test(s || "");
}

// A legal description — "Lot 78, Block 8 of Cinnamon Place I, according to the
// Plat thereof as recorded in Plat Book 12, Page 3, of the Public Records of
// Broward County, Florida" — identifies the parcel but is NOT a mailing address:
// you can't serve it or look it up. A complaint prints it immediately before the
// street address ("… commonly known as 1234 NW 5th St …"), so it is the classic
// wrong answer to this question and has to be rejected outright.
function isLegalDescription(s) {
  const t = (s || "").trim();
  if (/^\s*(lot|block|parcel|tract)\b/i.test(t)) return true;
  return /\bplat\s+book\b|\baccording\s+to\s+the\s+(plat|map)\b|\bpublic\s+records\s+of\b|\bplat\s+thereof\b|\bsection\s+\d+\s*,\s*township\b|\blot\s+\d+\s*,\s*block\b/i.test(t);
}

// Re-ask text when a model hands back the legal description.
const LEGAL_RETRY =
  "\n\nIMPORTANT: your previous answer was the LEGAL DESCRIPTION (Lot / Block / Plat Book / " +
  "Public Records), which is not a mailing address. Return the STREET address of the same " +
  "property — house number, street name, city, state, ZIP — as printed after \"commonly known " +
  "as\" / \"a/k/a\", or on the Note above \"[Property Address]\". If no street address appears " +
  "anywhere, reply NOT FOUND.";

function cleanAddress(s) {
  let t = (s || "").trim();
  if (isNonAnswer(t)) return "";
  if (isLegalDescription(t)) return "";
  t = t.replace(/^(?:the )?address(?: is)?[:\s]*/i, "").trim();
  t = t.replace(/^["']|["']$/g, "").trim();
  if (/^not found$/i.test(t) || !t) return "";
  // A real address has a number and isn't a long sentence — reject model chatter.
  if (!/\d/.test(t) || t.length > 160) return "";
  return t;
}

// Config passed in the message takes priority over what we read from storage,
// so a freshly pasted key always wins (no storage-timing surprises).
let MSG_AI_CONFIG = null;
async function readAiConfig() {
  let c = MSG_AI_CONFIG;
  const hasAny = c && (c.openaiKey || c.geminiKey || c.key);
  if (!hasAny) {
    try { c = (await chrome.storage.local.get("aiConfig")).aiConfig || {}; }
    catch (_) { c = c || {}; }
  }
  return c || {};
}

// Ordered list of {provider, key} to try: the chosen primary first, then the
// other provider as an automatic fallback when its key is also set. (Back-compat:
// an old single-key config maps that key to its provider.)
async function getProviders() {
  const c = await readAiConfig();
  const openaiKey = (c.openaiKey || (c.provider !== "gemini" ? c.key : "") || self.OPENAI_API_KEY || "").trim();
  const geminiKey = (c.geminiKey || (c.provider === "gemini" ? c.key : "") || "").trim();
  const valid = (k) => k && !k.startsWith("PASTE_");
  const primary = c.provider === "gemini" ? "gemini" : "openai";
  const order = primary === "gemini" ? ["gemini", "openai"] : ["openai", "gemini"];
  const list = [];
  for (const p of order) { const k = p === "gemini" ? geminiKey : openaiKey; if (valid(k)) list.push({ provider: p, key: k }); }
  return list;
}

async function getAIConfig() {
  const ps = await getProviders();
  return ps.length ? { provider: ps[0].provider, key: ps[0].key } : { provider: "openai", key: "" };
}

// --------------------------- local PDF text ---------------------------------
async function pdfBufferToText(buf) {
  // pdf.js transfers (detaches) the buffer it's given — pass a COPY so the
  // caller's `buf` stays usable for later page rendering / base64.
  const doc = await pdfjsLib.getDocument({
    data: new Uint8Array(buf.slice(0)), isEvalSupported: false, useSystemFonts: false,
  }).promise;
  try {
    let out = "";
    const maxPages = Math.min(doc.numPages, 15);
    for (let p = 1; p <= maxPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      for (const it of tc.items) out += it.str + (it.hasEOL ? "\n" : " ");
      out += "\n";
      try { page.cleanup(); } catch (_) { /* freeing memory must never lose the text */ }
    }
    return out;
  } finally {
    try { await doc.destroy(); } catch (_) {}
  }
}

// Same as above but kept per page, so a page can be identified by its own text
// (which page is the Note) rather than by the document as a whole.
async function pdfPageTexts(buf, maxPages) {
  const doc = await pdfjsLib.getDocument({
    data: new Uint8Array(buf.slice(0)), isEvalSupported: false, useSystemFonts: false,
  }).promise;
  try {
    const pages = [];
    const n = Math.min(doc.numPages, maxPages || 25);
    for (let p = 1; p <= n; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      let s = "";
      for (const it of tc.items) s += it.str + (it.hasEOL ? "\n" : " ");
      pages.push(s);
      try { page.cleanup(); } catch (_) { /* freeing memory must never lose the text */ }
    }
    return { pages, numPages: doc.numPages };
  } finally {
    // A 60-page complaint arrives as 60 separate documents; without this the
    // worker holds every one of them until the offscreen page is torn down.
    try { await doc.destroy(); } catch (_) {}
  }
}

// Break a "Last, First Middle" or "First Middle Last" name into its word tokens
// (letters only) so we can locate the defendant's block in the document text.
function nameTokens(name) {
  return (name || "").toLowerCase().replace(/[^a-z\s,]/g, " ").split(/[\s,]+/).filter((w) => w.length > 1);
}

// Find the address printed under the defendant's name. We look for a line that
// contains the defendant's name tokens, then read the following 1-3 lines up to
// a "<CITY>, FL <ZIP>" line.
function extractDefendantAddressFromText(text, defendant) {
  const T = (text || "").replace(/\r/g, "");
  const lines = T.split("\n").map((l) => l.replace(/\s{2,}/g, " ").trim());
  const toks = nameTokens(defendant);
  const cityZip = /,\s*(?:FL|FLA|FLORIDA)\b[\s.]*\d{5}(?:-\d{4})?/i;

  if (toks.length) {
    for (let i = 0; i < lines.length; i++) {
      const low = lines[i].toLowerCase();
      const hit = toks.filter((t) => low.includes(t)).length;
      if (hit < Math.min(2, toks.length)) continue; // need a solid name match
      // Gather the next few non-empty lines until (and including) a city/FL/ZIP line.
      const block = [];
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        if (!lines[j]) continue;
        block.push(lines[j]);
        if (cityZip.test(lines[j])) {
          const addr = block.join(", ").replace(/\s{2,}/g, " ").trim();
          if (/\d/.test(addr)) return addr;
          break;
        }
      }
    }
  }
  return "";
}

// --------------------------- the Note page in a Complaint -------------------
// Does this page look like the promissory Note? Its heading is "NOTE" on its own
// line at the top, and the property address sits under a "[Property Address]"
// label a little further down.
// "NOTE" on its own, but also the qualified headings lenders use:
// "PROMISSORY NOTE", "ADJUSTABLE RATE NOTE", "FIXED RATE NOTE", "BALLOON NOTE".
const NOTE_HEADING_RE = /^(?:(?:promissory|adjustable|fixed|variable|balloon|interest[- ]only|consolidated|renewal)[\s-]+)*(?:rate[\s-]+)?note[.:]?$/i;

function notePageScore(text) {
  const lines = (text || "").split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  let score = 0;
  if (lines.slice(0, 8).some((l) => NOTE_HEADING_RE.test(l))) score += 3;
  if (/\[\s*property\s+address\s*\]/i.test(text)) score += 3;
  if (/\bpromise\s+to\s+pay\b|in\s+return\s+for\s+a\s+loan|principal\s+amount/i.test(text)) score += 1;
  if (/\[\s*borrower\s*\]|\[\s*city\s*\]|\[\s*date\s*\]/i.test(text)) score += 0.5;
  return score;
}

const STREET_WORD_RE = /\b(st|street|ave|avenue|rd|road|dr|drive|blvd|boulevard|ln|lane|ct|court|way|ter|terrace|pl|place|cir|circle|hwy|highway|pkwy|parkway|trl|trail|loop|walk|manor|plaza|sq|square)\b\.?/i;

// A line that reads like a street address on its own (the Note prints it
// centered, with no name above it, so the defendant-name anchor doesn't apply).
// The house-number test requires whitespace after the number so a numbered
// paragraph ("1. BORROWER'S PROMISE TO PAY") can't pass for one.
function looksLikeAddressLine(s) {
  const t = (s || "").trim();
  if (t.length < 8 || t.length > 120) return false;
  if (!/^\d+[A-Za-z]?(?:-\d+[A-Za-z]?)?\s+\S/.test(t)) return false;
  if (/\[[^\]]*\]/.test(t)) return false;     // still a form label
  if (!/[A-Za-z]{3}/.test(t)) return false;
  return /\b\d{5}\b/.test(t) || t.includes(",") || STREET_WORD_RE.test(t);
}

// The property address on a Note page: the line printed directly above the
// "[Property Address]" label. Depending on how the PDF's text layer is ordered
// it can also land on that same line or just after it, so check around it.
function propertyAddressFromText(text) {
  const lines = (text || "").replace(/\r/g, "").split("\n").map((l) => l.replace(/\s{2,}/g, " ").trim());
  const marker = /\[\s*property\s+address\s*\]/i;
  for (let i = 0; i < lines.length; i++) {
    if (!marker.test(lines[i])) continue;
    const near = [lines[i].replace(marker, " ").trim()];
    for (let j = i - 1; j >= 0 && j >= i - 3; j--) near.push(lines[j]);
    for (let j = i + 1; j < lines.length && j <= i + 3; j++) near.push(lines[j]);
    for (const cand of near) {
      const hit = extractAnyFLAddress(cand) || (looksLikeAddressLine(cand) ? cand : "");
      if (hit && !isLegalDescription(hit)) return hit.replace(/\s{2,}/g, " ").trim();
    }
  }
  return "";
}

// When there is no Note page to read (not filed, not in this download, or the
// scan has no text layer), a foreclosure complaint still states the mortgaged
// property's address in its body. These are the phrasings it uses.
// Tried in order. The first group is only ever followed by the STREET address —
// it is the phrase a complaint uses to translate the legal description into one.
// The second group is weaker: "located at" can introduce either.
const COMPLAINT_ADDR_RE = [
  /\b(?:commonly\s+known\s+as|also\s+known\s+as|a\/k\/a|property\s+address(?:\s+is)?|with\s+an?\s+(?:street\s+)?address\s+of)\b[:\s]*/i,
  /\b(?:real\s+property\s+(?:located|situated)\s+at|property\s+(?:located|situated)\s+at|located\s+at)\b[:\s]*/i,
];

function propertyAddressFromComplaintText(text) {
  const T = (text || "").replace(/\r/g, "");
  for (const lead of COMPLAINT_ADDR_RE) {
    const re = new RegExp(lead.source + "([^\\n]{8,120})", "gi");
    let m;
    while ((m = re.exec(T))) {
      const tail = m[1].replace(/\s{2,}/g, " ").trim().replace(/[)."';]+$/, "");
      const hit = extractAnyFLAddress(tail) || (looksLikeAddressLine(tail) ? tail : "");
      if (hit && !isExcludedAddress(hit) && !isLegalDescription(hit)) return hit;
    }
  }
  return "";
}

// Flatten the downloaded originals into one page list. The ECA viewer serves one
// page per request, so a complaint arrives as N single-page PDFs; a direct
// download arrives as one N-page PDF. Both have to read as "the complaint,
// page 1..N", or the Note (several pages in) is never reached.
async function complaintPageList(originals) {
  const out = [];
  let error = "";
  for (let i = 0; i < (originals || []).length; i++) {
    const o = originals[i];
    if (!o || !o.buf || !o.buf.byteLength) continue;
    if (!isPdfBytesBuf(o.buf) && !/pdf/i.test(o.mime || "")) {
      out.push({ idx: i, page: 1, text: "", isPdf: false });
      continue;
    }
    let doc = null;
    try { doc = await pdfjsRun(() => pdfPageTexts(o.buf, 40), PDF_TEXT_MS, "pdf.js page text"); }
    catch (e) { error = error || String((e && e.message) || e); out.push({ idx: i, page: 1, text: "", isPdf: true }); continue; }
    for (let p = 0; p < doc.pages.length; p++) out.push({ idx: i, page: p + 1, text: doc.pages[p], isPdf: true });
  }
  return { pages: out, error };
}

// Locate the Note across the whole complaint: pages 4-7 first (where it nearly
// always is), then everywhere else. If the pages have a real text layer the
// address comes straight out of it and no model call is needed; otherwise we
// return which pages are worth rendering for a vision model.
async function noteFromComplaint(originals) {
  const out = { address: "", render: [], notePos: 0, numPages: 0, textChars: 0, bestScore: 0, error: "" };
  const { pages, error } = await complaintPageList(originals);
  out.error = error;
  out.numPages = pages.length;
  if (!pages.length) return out;
  out.textChars = pages.reduce((n, p) => n + p.text.replace(/\s+/g, "").length, 0);
  out.text = pages.map((p) => p.text).join("\n");

  // Score every page, with a thumb on the scale for the 4-7 window.
  const inWindow = (pos) => pos >= NOTE_FIRST_PAGE && pos <= NOTE_LAST_PAGE;
  const scored = pages
    .map((p, i) => ({ p, pos: i + 1, s: notePageScore(p.text) + (inWindow(i + 1) ? 1 : 0) }))
    .filter((x) => x.s >= 3)
    .sort((a, b) => b.s - a.s || a.pos - b.pos);

  for (const cand of scored) {
    const addr = propertyAddressFromText(cand.p.text);
    if (addr && !isExcludedAddress(addr)) { out.address = addr; out.notePos = cand.pos; out.via = "note-page"; return out; }
  }

  // No Note page we can read. The complaint body names the mortgaged property
  // too ("commonly known as …", "the property located at …") — take that.
  const fromBody = propertyAddressFromComplaintText(out.text);
  if (fromBody) { out.address = fromBody; out.via = "complaint-body"; return out; }

  // Nothing in the text — pick the pages to show the model: the Note page we
  // spotted (if any), the 4-7 window, and, with no Note in sight, an early page
  // carrying the complaint's own description of the property.
  out.notePos = scored.length ? scored[0].pos : 0;
  out.bestScore = scored.length ? scored[0].s : 0;
  const want = out.notePos ? [out.notePos] : [];
  for (let p = NOTE_FIRST_PAGE; p <= NOTE_LAST_PAGE; p++) if (!want.includes(p)) want.push(p);
  if (!out.notePos && !want.includes(2)) want.push(2);
  out.render = want.filter((pos) => pos >= 1 && pos <= pages.length)
    .slice(0, MAX_COMPLAINT_PAGES).map((pos) => pages[pos - 1]);
  if (!out.render.length) out.render = [pages[0]];
  return out;
}

// Generic fallback: the first "<num> <street>, <city>, FL <zip>" in the text.
function extractAnyFLAddress(text) {
  const T = (text || "").replace(/\r/g, "").replace(/\n/g, " ");
  const inlineRe = /\b\d{1,6}(?:-\d{1,6})?\s+[A-Za-z0-9.'#&\- ]+?,\s*[A-Za-z.'\- ]+?,?\s*(?:FL|FLA|FLORIDA)[\s.]*\d{5}(?:-\d{4})?/gi;
  const im = inlineRe.exec(T);
  return im ? im[0].replace(/\s{2,}/g, " ").trim() : "";
}

// --------------------------- render PDF pages to images ---------------------
// Vision models read scanned documents far more reliably from page images than
// from a PDF file input, so we rasterize the first pages with pdf.js.
function isPdfBytesBuf(buf) {
  const h = new Uint8Array(buf.slice(0, 4));
  return h[0] === 37 && h[1] === 80 && h[2] === 68 && h[3] === 70; // %PDF
}

// `pageNums` renders exactly those pages (used to jump to a Complaint's Note
// page); without it, the first `maxPages` pages.
async function renderOnePage(doc, p) {
  const page = await doc.getPage(p);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(1.5, 1250 / base.width); // smaller = faster, still legible
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext("2d");
  // White backdrop: a scan rendered onto transparency turns black as JPEG.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  // JPEG, not PNG — a full-page scan as PNG is several MB, and uploading a
  // handful of those is what pushed the vision call past its timeout.
  return canvas.toDataURL("image/jpeg", 0.82);
}

// Rasterizing is the slow half of pdf.js — a scanned page (JBIG2/CCITT) can take
// many seconds on its own. Each page therefore gets its OWN deadline and the
// loop keeps whatever it managed to render: one usable page beats losing all
// four to a single slow one, which is what a deadline around the whole loop did.
const PER_PAGE_RENDER_MS = 12000;

async function pdfToPageImages(buf, maxPages, pageNums, totalMs) {
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buf.slice(0)), isEvalSupported: false, useSystemFonts: false }).promise;
  try {
    const out = [];
    const cap = maxPages || 4;
    const list = (pageNums && pageNums.length)
      ? pageNums.filter((p) => p >= 1 && p <= doc.numPages).slice(0, cap)
      : Array.from({ length: Math.min(doc.numPages, cap) }, (_, i) => i + 1);
    const stopAt = Date.now() + (totalMs || 40000);
    const done = [];
    let error = "";
    for (const p of list) {
      if (Date.now() > stopAt) { error = error || `render budget spent after ${done.length}/${list.length} page(s)`; break; }
      try {
        out.push(await withDeadline(renderOnePage(doc, p), PER_PAGE_RENDER_MS, `pdf.js render p${p}`));
        done.push(p);
      } catch (e) { error = error || String((e && e.message) || e); }
    }
    return { images: out, numPages: doc.numPages, pages: done, requested: list, error };
  } finally {
    try { await doc.destroy(); } catch (_) {}
  }
}

// --------------------------- send to model ----------------------------------
async function openaiImages(key, dataUrls, model, promptText) {
  const content = [{ type: "input_text", text: promptText }];
  for (const u of dataUrls) content.push({ type: "input_image", image_url: u });
  const res = await postJsonWithRetry("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model: model || self.OPENAI_MODEL || "gpt-4o-mini",
      instructions: SYSTEM_INSTRUCTION,
      input: [{ role: "user", content }],
    }),
  }, "OpenAI");
  const data = await res.json();
  let text = data.output_text;
  if (!text && Array.isArray(data.output)) {
    text = data.output.flatMap((o) => o.content || []).map((c) => c.text || "").join("");
  }
  return text || "";
}

const GEMINI_NO_BLOCK = [
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" },
];

// Send multiple page images to Gemini in one request.
async function geminiImages(key, dataUrls, model, promptText) {
  const mdl = model || self.GEMINI_MODEL || "gemini-2.5-flash";
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(mdl) + ":generateContent?key=" + encodeURIComponent(key);
  const parts = dataUrls.map((u) => ({
    inline_data: { mime_type: (u.slice(5, u.indexOf(";")) || "image/png"), data: u.slice(u.indexOf(",") + 1) },
  }));
  parts.push({ text: promptText });
  const res = await postJsonWithRetry(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
      contents: [{ role: "user", parts }],
      generationConfig: { temperature: 0 }, safetySettings: GEMINI_NO_BLOCK,
    }),
  }, "Gemini");
  const data = await res.json();
  if (data.promptFeedback && data.promptFeedback.blockReason) {
    throw new Error("Gemini blocked the document (safety: " + data.promptFeedback.blockReason + ")");
  }
  const cand = data.candidates && data.candidates[0];
  const parts2 = (cand && cand.content && cand.content.parts) || [];
  return parts2.map((p) => p.text || "").join("");
}

// TIFF magic bytes (II*\0 little-endian or MM\0* big-endian). Court clerks serve
// documents as multi-page TIFFs, which the vision models can't read directly.
function isTiffBuf(buf) {
  const b = new Uint8Array(buf.slice(0, 4));
  return (b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) ||
    (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a);
}

// Decode every page of a (possibly multi-page) TIFF into PNG data URLs.
function tiffToPngDataUrls(buf) {
  if (!self.UTIF) return [];
  const out = [];
  try {
    const ifds = self.UTIF.decode(buf);
    for (const ifd of ifds) {
      try {
        self.UTIF.decodeImage(buf, ifd, ifds);
        const rgba = self.UTIF.toRGBA8(ifd);
        const w = ifd.width, h = ifd.height;
        if (!w || !h) continue;
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext("2d");
        const imgData = ctx.createImageData(w, h);
        imgData.data.set(rgba);
        ctx.putImageData(imgData, 0, 0);
        out.push(canvas.toDataURL("image/png"));
      } catch (_) {}
    }
  } catch (_) {}
  return out;
}

// Extract the defendant's address from a set of already-downloaded document
// pages (each is base64 of a PNG/JPEG/PDF/TIFF page). All pages are sent together
// so the model can find the address wherever it appears in the multi-page eSummons.
// A summons names the served party on page 1; later pages are exhibits. Cap what
// we upload so one fat document can't blow the time budget.
const MAX_MODEL_PAGES = 4;
// A complaint gets one more: the Note pages, plus an early page carrying the
// complaint's own description of the property when no Note page was identified.
const MAX_COMPLAINT_PAGES = 5;

async function extractFromPages(pages, defendant, mode) {
  const providers = await getProviders();
  if (!providers.length) return { address: "", error: "no AI key set — paste your OpenAI/Gemini key on the page" };
  const isComplaint = mode === "complaint";

  offStage("decoding downloaded pages");
  const originals = []; // the downloaded bytes, as they came off the wire
  for (const p of pages || []) {
    if (!p || !p.b64) continue;
    originals.push({ buf: b64ToBuf(p.b64), mime: p.mime || "" });
    // Drop the base64 as soon as it is decoded. A 60-page complaint held as both
    // base64 and ArrayBuffers is twice the memory for no reason, and everything
    // below reads `originals`.
    p.b64 = "";
  }

  const hasPdf = originals.some((o) => isPdfBytesBuf(o.buf) || /pdf/i.test(o.mime || ""));
  const hasOpenAI = providers.some((x) => x.provider === "openai");
  // Every path that fails contributes its reason; the caller gets all of them,
  // not just whichever failed first. (A pdf.js timeout used to mask the real
  // reason the fallback behind it didn't produce an answer either.)
  const errs = [];
  const addErr = (e) => { const s = (e || "").trim(); if (s && !errs.includes(s)) errs.push(s); };
  const allErrs = () => errs.join(" | ");

  // A Complaint is read locally first: find the Note page by its own page text,
  // and the property address is usually right there in the text layer, which
  // answers the whole question for free. Uploading a 60-page complaint to the
  // OCR endpoint and hoping the model finds the right page is the slower, lossier
  // way round. Falls through to the model with only the Note pages rendered.
  let note = null;
  if (isComplaint && hasPdf) {
    offStage("complaint: reading every page, looking for the Note");
    note = await noteFromComplaint(originals);
    if (note.address) {
      offStage("done");
      return { address: note.address, info: { via: note.via || "note-text", page: note.notePos, numPages: note.numPages } };
    }
    if (note.error) addErr(note.error);
    // The shape of the document explains most "NOT FOUND" answers: a 1-page
    // download has no Note in it at all, and 0 text chars means it is a scan.
    addErr(`complaint scan: ${note.numPages || "?"} page(s), ${note.textChars || 0} text chars, best NOTE-page score ${note.bestScore || 0}${note.notePos ? ` (p${note.notePos})` : ", no NOTE page in the text"}`);

    // The filing has a real text layer but no phrasing the patterns above
    // recognise. Ask the model over the TEXT of every page — the only path that
    // uses the WHOLE document: rendering and file upload are both capped at a
    // handful of pages, which on a 30-page filing is how the Note gets missed.
    if (note.textChars > 400 && note.text) {
      offStage(`model: reading the text of ${note.numPages} complaint page(s)`);
      try {
        const a = await askModelForAddressText(note.text, defendant, mode);
        if (a) {
          offStage("done");
          return { address: a, info: { via: "complaint-text-model", numPages: note.numPages } };
        }
        addErr(`no address in ${note.numPages} page(s) of complaint text — ${askModelForAddressText.lastError || "model returned nothing"}`);
      } catch (e) { addErr("complaint text: " + String((e && e.message) || e)); }
    }
  }

  // When we already hold a real PDF, upload it to OpenAI and let it OCR the file
  // directly. pdf.js rasterizing is both the slow path and the one that can wedge
  // the offscreen document (its worker), so it is no longer on the happy path.
  // For a Complaint this normally comes AFTER the local Note-page scan, because
  // that scan is what points at the right page — but when pdf.js is down there is
  // no scan and no local render to wait for, so it becomes the first move.
  // With the complaint arriving as one PDF per page, uploading "the first few
  // files" would upload pages 1-3 and never reach the Note. Upload the pages the
  // scan selected instead (for a single multi-page PDF this is that same file).
  const ocrItems = (isComplaint && note && note.render && note.render.length)
    ? Array.from(new Set(note.render.map((s) => s.idx))).map((i) => originals[i]).filter(Boolean)
    : originals;
  const ocrCap = isComplaint ? MAX_COMPLAINT_PAGES : MAX_OCR_FILES;

  const ocrFirst = hasPdf && hasOpenAI && (!isComplaint || pdfjsDown());
  if (ocrFirst) {
    offStage("openai file OCR: uploading the PDF");
    const ocr = await openaiFileOcr(ocrItems, defendant, mode, ocrCap);
    if (ocr.address) return ocr;
    addErr(ocr.error);
  }

  const prompt = buildPrompt(defendant, mode);
  const snip = (s) => (s || "").replace(/\s+/g, " ").trim().slice(0, 140);

  offStage("rendering pages locally");
  const images = [];
  // Leave room for the OCR fallback behind this; the outer deadline is only a
  // backstop for getDocument() itself hanging (pdf.js genuinely down).
  const renderBudget = () => Math.max(12000, Math.min(40000, remainingMs() - 60000));

  if (note && note.render && note.render.length) {
    // The Note scan already chose which pages matter, and those pages can live in
    // different originals (the viewer hands back one PDF per page). Render each
    // original once, asking only for the pages selected from it.
    const byOriginal = new Map();
    for (const sel of note.render) {
      if (!byOriginal.has(sel.idx)) byOriginal.set(sel.idx, []);
      byOriginal.get(sel.idx).push(sel.page);
    }
    for (const [idx, pageNums] of byOriginal) {
      const o = originals[idx];
      if (!o) continue;
      if (!isPdfBytesBuf(o.buf) && !/pdf/i.test(o.mime || "")) {
        const mime = /(png|jpe?g|webp|gif)/i.test(o.mime || "") ? o.mime : "image/png";
        images.push("data:" + mime + ";base64," + bufferToBase64(o.buf));
        continue;
      }
      try {
        const budget = renderBudget();
        const r = await pdfjsRun(() => pdfToPageImages(o.buf, MAX_COMPLAINT_PAGES, pageNums, budget), budget + 20000, "pdf.js render");
        images.push(...r.images);
        if (r.error) addErr(`rendered ${r.images.length}/${(r.requested || []).length} page(s): ${r.error}`);
      } catch (e) { addErr(String((e && e.message) || e)); }
    }
  } else {
    for (const o of originals) {
      if (isPdfBytesBuf(o.buf)) {
        // Guarded: a stuck pdf.js worker must not take the whole budget with it.
        try {
          const budget = renderBudget();
          const r = await pdfjsRun(() => pdfToPageImages(o.buf, MAX_MODEL_PAGES, null, budget), budget + 20000, "pdf.js render");
          images.push(...r.images);
          if (r.error) addErr(`rendered ${r.images.length}/${(r.requested || []).length} page(s): ${r.error}`);
        } catch (e) { addErr(String((e && e.message) || e)); }
      } else if (/tiff?/i.test(o.mime || "") || isTiffBuf(o.buf)) {
        const us = tiffToPngDataUrls(o.buf);
        if (us.length) images.push(...us);
      } else {
        const mime = /(png|jpe?g|webp|gif)/i.test(o.mime || "") ? o.mime : "image/png";
        images.push("data:" + mime + ";base64," + bufferToBase64(o.buf));
      }
      if (images.length >= MAX_MODEL_PAGES) break;
    }
  }
  if (!images.length) {
    if (!ocrFirst) {
      // Nothing decoded locally — hand the raw downloaded file to OpenAI's OCR.
      const ocr = await openaiFileOcr(ocrItems, defendant, mode, ocrCap);
      if (ocr.address) return ocr;
      addErr(ocr.error);
    }
    // Gemini reads a PDF file natively (all pages, with its own OCR), so a
    // pdf.js that won't start does not have to end the read for a Gemini key.
    // Only when the document IS one file, though: a viewer that returned 30
    // single-page PDFs would otherwise be "read" from page 1 alone, which is
    // worth nothing — for that shape the text path above is the one that sees
    // the whole filing.
    const gem = providers.find((x) => x.provider === "gemini");
    const pdfs = originals.filter((o) => isPdfBytesBuf(o.buf) || /pdf/i.test(o.mime || ""));
    const pdf = pdfs.length === 1 ? pdfs[0] : null;
    if (gem && pdfs.length > 1) addErr(`skipped the direct-PDF read: the document came back as ${pdfs.length} single-page files`);
    if (gem && pdf) {
      offStage("gemini: reading the PDF file directly");
      try {
        const raw = await geminiInline(gem.key, bufferToBase64(pdf.buf), "application/pdf", self.GEMINI_MODEL || "gemini-2.5-flash", prompt);
        const addr = cleanAddress(raw);
        if (addr) return { address: addr, info: { via: "gemini-pdf" } };
        addErr(isRefusal(raw) ? "gemini refused this public record (safety filter)" : `gemini found no address (model said: "${snip(raw)}")`);
      } catch (e) { addErr("gemini: " + String((e && e.message) || e)); }
    }
    offStage("done");
    return { address: "", error: "no readable document pages (decoded 0 images); " + allErrs() };
  }

  // A complaint captured as one IMAGE per page (no PDF to page-select from, so
  // the Note scan never ran): window to the 4th-7th page, where the Note sits.
  let send = images.slice(0, isComplaint ? MAX_COMPLAINT_PAGES : MAX_MODEL_PAGES);
  if (isComplaint && !note && images.length >= NOTE_FIRST_PAGE + 1) {
    send = images.slice(NOTE_FIRST_PAGE - 1, NOTE_LAST_PAGE);
  }
  offStage(`model: reading ${send.length} rendered page(s)`);
  let lastErr = "";
  const askImages = (provider, key, p) => (provider === "gemini"
    ? geminiImages(key, send, self.GEMINI_MODEL || "gemini-2.5-flash", p)
    : openaiImages(key, send, self.OPENAI_MODEL || "gpt-4o-mini", p));
  for (const { provider, key } of providers) {
    try {
      let raw = await askImages(provider, key, prompt);
      if (!cleanAddress(raw) && isLegalDescription(raw)) raw = await askImages(provider, key, prompt + LEGAL_RETRY);
      const addr = cleanAddress(raw);
      if (addr) return { address: addr, info: { via: "model-pages", pages: send.length } };
      lastErr = isRefusal(raw)
        ? `${provider} refused this public record (safety filter)`
        : isLegalDescription(raw)
          ? `${provider} returned the legal description, not a street address`
          : `${provider} found no address (model said: "${snip(raw)}")`;
    } catch (e) { lastErr = `${provider}: ${String(e.message || e)}`; }
  }
  addErr(lastErr);
  // Still nothing from the locally-rendered images — upload the file itself and
  // let OpenAI OCR it server-side (skipped if that already ran first for a PDF).
  if (!ocrFirst) {
    offStage("openai file OCR: uploading the rendered pages");
    const ocr = await openaiFileOcr(ocrItems, defendant, mode, ocrCap);
    if (ocr.address) return ocr;
    addErr(ocr.error);
  }
  offStage("done");
  return { address: "", error: `${lastErr} [${images.length} page(s)] | ${allErrs()}` };
}

// --------------------------- OpenAI file OCR (last resort) -------------------
// Every path above reads the document LOCALLY first (pdf.js text, pdf.js page
// rasterizing, TIFF decode) and only then sends pixels. When that comes back
// with no address — a scan pdf.js can't rasterize, an unusual format, a page
// image too small to read — upload the downloaded FILE ITSELF to OpenAI and let
// the model OCR it server-side, which is far more tolerant of bad scans.

function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(",");
  const mime = dataUrl.slice(5, dataUrl.indexOf(";")) || "image/png";
  const bin = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

// OpenAI accepts PDF/PNG/JPEG/WEBP/GIF. Anything else (TIFF above all) is
// converted to PNG pages before upload.
function uploadablesFromBuffer(buf, mime, stem) {
  const out = [];
  const name = stem || "summons"; // the model sees the filename — call it what it is
  if (isPdfBytesBuf(buf) || /pdf/i.test(mime || "")) {
    out.push({ blob: new Blob([buf], { type: "application/pdf" }), name: name + ".pdf", image: false });
    return out;
  }
  if (/tiff?/i.test(mime || "") || isTiffBuf(buf)) {
    const urls = tiffToPngDataUrls(buf);
    urls.slice(0, 8).forEach((u, i) => out.push({ blob: dataUrlToBlob(u), name: `${name}-p${i + 1}.png`, image: true }));
    return out;
  }
  const m = /(png|jpe?g|webp|gif)/i.test(mime || "") ? mime : "image/png";
  const ext = (m.split("/")[1] || "png").replace("jpeg", "jpg");
  out.push({ blob: new Blob([buf], { type: m }), name: name + "." + ext, image: true });
  return out;
}

// Images must be uploaded with purpose "vision" to be usable as input_image;
// PDFs go up as "user_data" for input_file. If a purpose is rejected, retry with
// the other one rather than losing the document.
async function openaiUploadFile(key, blob, filename, purpose) {
  const send = async (p) => {
    const fd = new FormData();
    fd.append("purpose", p);
    fd.append("file", blob, filename);
    const res = await postJsonWithRetry("https://api.openai.com/v1/files", {
      method: "POST", headers: { Authorization: "Bearer " + key }, body: fd,
    }, "OpenAI file upload");
    return await res.json();
  };
  let data;
  try { data = await send(purpose); }
  catch (e) { data = await send(purpose === "vision" ? "user_data" : "vision"); }
  if (!data || !data.id) throw new Error("OpenAI file upload returned no file id");
  return data.id;
}

async function openaiDeleteFile(key, fileId) {
  try {
    await fetch("https://api.openai.com/v1/files/" + encodeURIComponent(fileId), {
      method: "DELETE", headers: { Authorization: "Bearer " + key },
    });
  } catch (_) { /* best effort — uploads expire on their own */ }
}

// Ask the model about already-uploaded files (server-side OCR, all pages).
async function openaiAskFiles(key, files, model, promptText) {
  const content = files.map((f) => (f.image
    ? { type: "input_image", file_id: f.id }
    : { type: "input_file", file_id: f.id }));
  content.push({ type: "input_text", text: promptText });
  const res = await postJsonWithRetry("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model: model || self.OPENAI_OCR_MODEL || self.OPENAI_MODEL || "gpt-4o",
      instructions: SYSTEM_INSTRUCTION,
      input: [{ role: "user", content }],
    }),
  }, "OpenAI OCR");
  const data = await res.json();
  let text = data.output_text;
  if (!text && Array.isArray(data.output)) {
    text = data.output.flatMap((o) => o.content || []).map((c) => c.text || "").join("");
  }
  return text || "";
}

// The whole OCR fallback must fit inside the caller's per-document budget
// (DOC_READ_TIMEOUT_MS in background.js), so it works to a deadline: uploads
// stop when time runs short and the excluded-address retry is skipped rather
// than blowing the budget and losing the answer we already have.
const OCR_BUDGET_MS = 100000;
const MAX_OCR_FILES = 3;

// items: [{ buf, mime }] — the downloaded document (one entry per captured page
// or one entry for the whole PDF). Returns { address, error }.
async function openaiFileOcr(items, defendant, mode, maxFiles) {
  const providers = await getProviders();
  const p = providers.find((x) => x.provider === "openai");
  if (!p) return { address: "", error: "OpenAI file OCR needs an OpenAI API key" };
  const deadline = Date.now() + Math.min(OCR_BUDGET_MS, Math.max(0, remainingMs() - 2000));
  if (deadline - Date.now() < 15000) return { address: "", error: "OpenAI file OCR: not enough time left in the budget" };

  const cap = maxFiles || MAX_OCR_FILES;
  const uploadables = [];
  for (const it of items || []) {
    if (!it || !it.buf || !it.buf.byteLength) continue;
    try { uploadables.push(...uploadablesFromBuffer(it.buf, it.mime, mode === "complaint" ? "complaint" : "summons")); } catch (_) {}
    if (uploadables.length >= cap) break;
  }
  if (!uploadables.length) return { address: "", error: "OpenAI file OCR: nothing uploadable" };

  const model = self.OPENAI_OCR_MODEL || self.OPENAI_MODEL || "gpt-4o";
  const files = [];
  try {
    for (const u of uploadables.slice(0, cap)) {
      if (files.length && Date.now() > deadline - 45000) break; // keep time to ask
      offStage(`openai file OCR: uploading ${u.name} (${Math.round(u.blob.size / 1024)}kB)`);
      const id = await openaiUploadFile(p.key, u.blob, u.name, u.image ? "vision" : "user_data");
      files.push({ id, image: u.image });
    }
    if (!files.length) return { address: "", error: "OpenAI file OCR: upload ran out of time" };
    const prompt = buildPrompt(defendant, mode);
    offStage(`openai file OCR: asking ${model} about ${files.length} file(s)`);
    let raw = await openaiAskFiles(p.key, files, model, prompt);
    if (!cleanAddress(raw) && isLegalDescription(raw) && Date.now() < deadline - 30000) {
      raw = await openaiAskFiles(p.key, files, model, prompt + LEGAL_RETRY);
    }
    let addr = cleanAddress(raw);
    if (addr && isExcludedAddress(addr) && Date.now() < deadline - 30000) {
      raw = await openaiAskFiles(p.key, files, model, prompt +
        "\n\nIMPORTANT: \"" + addr + "\" is a court/attorney/plaintiff address, NOT the defendant's. " +
        "Do not return it. Find the DIFFERENT street address printed for the defendant. If there is " +
        "no other address, reply NOT FOUND.");
      addr = cleanAddress(raw);
      if (addr && isExcludedAddress(addr)) addr = "";
    }
    if (addr) return { address: addr, info: { via: "openai-file-ocr", files: files.length, model } };
    if (isLegalDescription(raw)) return { address: "", error: "OpenAI file OCR returned the legal description, not a street address" };
    const snip = (raw || "").replace(/\s+/g, " ").trim().slice(0, 140);
    return { address: "", error: `OpenAI file OCR found no address (model said: "${snip}")` };
  } catch (e) {
    return { address: "", error: "OpenAI file OCR: " + String(e.message || e) };
  } finally {
    for (const f of files) await openaiDeleteFile(p.key, f.id);
  }
}

// A 30-page complaint runs to ~30k characters; the old 16k cut dropped the back
// half of the filing, which is exactly where the Note exhibit sits.
const MAX_TEXT_CHARS = 60000;

async function openaiText(key, text, promptText) {
  const res = await postJsonWithRetry("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model: self.OPENAI_MODEL || "gpt-4o-mini", temperature: 0,
      messages: [{ role: "system", content: promptText }, { role: "user", content: "DOCUMENT:\n" + text.slice(0, MAX_TEXT_CHARS) }],
    }),
  }, "OpenAI");
  const data = await res.json();
  return (data.choices?.[0]?.message?.content || "").trim();
}

async function geminiText(key, text, promptText) {
  const model = self.GEMINI_MODEL || "gemini-2.5-flash";
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(key);
  const res = await postJsonWithRetry(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
      contents: [{ role: "user", parts: [{ text: promptText + "\n\nDOCUMENT:\n" + text.slice(0, MAX_TEXT_CHARS) }] }],
      generationConfig: { temperature: 0 },
      safetySettings: GEMINI_NO_BLOCK,
    }),
  }, "Gemini");
  const data = await res.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  return parts.map((p) => p.text || "").join("");
}

// Send the raw document (PDF or image) to Gemini via inline_data — Gemini reads
// PDFs natively (all pages, with OCR), so no rasterizing needed.
async function geminiInline(key, base64, mime, model, promptText) {
  const mdl = model || self.GEMINI_MODEL || "gemini-2.5-flash";
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(mdl) + ":generateContent?key=" + encodeURIComponent(key);
  const res = await postJsonWithRetry(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
      contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime, data: base64 } }, { text: promptText }] }],
      generationConfig: { temperature: 0 },
      safetySettings: GEMINI_NO_BLOCK,
    }),
  }, "Gemini");
  const data = await res.json();
  if (data.promptFeedback && data.promptFeedback.blockReason) {
    throw new Error("Gemini blocked the document (safety: " + data.promptFeedback.blockReason + ")");
  }
  const cand = data.candidates && data.candidates[0];
  if (cand && cand.finishReason && cand.finishReason !== "STOP" && !(cand.content && cand.content.parts)) {
    throw new Error("Gemini returned no content (finishReason: " + cand.finishReason + ")");
  }
  const parts = (cand && cand.content && cand.content.parts) || [];
  return parts.map((p) => p.text || "").join("");
}

async function askModelForAddress(buf, mime, defendant, mode) {
  const providers = await getProviders();
  if (!providers.length) throw new Error("no AI key set — paste your OpenAI or Gemini key on the page");

  const prompt = buildPrompt(defendant, mode);
  const isPdf = /pdf/.test(mime || "") || isPdfBytesBuf(buf);
  const docMime = isPdf ? "application/pdf" : (/(png|jpe?g|webp|gif)/i.test(mime || "") ? mime : "image/png");
  const base64 = bufferToBase64(buf); // for the Gemini direct path
  let images = null; // rendered lazily, only if OpenAI is actually used

  const ask = async (provider, key, promptText) => {
    let raw;
    if (provider === "gemini") {
      raw = await geminiInline(key, base64, docMime, self.GEMINI_MODEL || "gemini-2.5-flash", promptText);
      const addr = cleanAddress(raw);
      if (!addr && isRefusal(raw)) throw new Error("Gemini refused this public record (safety filter)");
      return { addr, raw };
    }
    if (!images) {
      // For a Complaint, render the pages the Note lives on rather than the front matter.
      const want = mode === "complaint"
        ? Array.from({ length: NOTE_LAST_PAGE - NOTE_FIRST_PAGE + 1 }, (_, i) => NOTE_FIRST_PAGE + i)
        : null;
      try { images = (await pdfjsRun(() => pdfToPageImages(buf, 6, want), PDF_RENDER_MS, "pdf.js render")).images; }
      catch (_) { images = ["data:" + docMime + ";base64," + base64]; }
    }
    raw = await openaiImages(key, images, self.OPENAI_MODEL || "gpt-4o-mini", promptText);
    const addr = cleanAddress(raw);
    if (!addr && isRefusal(raw)) throw new Error("OpenAI refused this public record (safety filter)");
    return { addr, raw };
  };

  const snip = (s) => (s || "").replace(/\s+/g, " ").trim().slice(0, 140);
  let lastErr = "";
  for (const { provider, key } of providers) {
    let res, threw = false;
    try {
      res = await ask(provider, key, prompt);
      if (!res.addr && isLegalDescription(res.raw)) res = await ask(provider, key, prompt + LEGAL_RETRY);
      if (res.addr && isExcludedAddress(res.addr)) {
        const retryPrompt = prompt +
          "\n\nIMPORTANT: \"" + res.addr + "\" is a court/attorney/plaintiff address, NOT the defendant's. " +
          "Do not return it. Find the DIFFERENT street address printed for the defendant. If there is " +
          "no other address, reply NOT FOUND.";
        const res2 = await ask(provider, key, retryPrompt);
        res = { addr: (res2.addr && !isExcludedAddress(res2.addr)) ? res2.addr : "", raw: res2.raw };
      }
    } catch (e) { threw = true; lastErr = `${provider}: ${String(e.message || e)}`; }
    if (!threw) {
      if (res.addr) return res.addr;
      // Non-refusal but no address — surface what the model actually said.
      throw new Error(isLegalDescription(res.raw)
        ? `${provider} returned the legal description, not a street address`
        : `${provider} found no address (model said: "${snip(res.raw)}")`);
    }
  }
  throw new Error(lastErr || "no address found");
}

async function askModelForAddressText(text, defendant, mode) {
  const providers = await getProviders();
  if (!providers.length) throw new Error("no AI key configured");
  const prompt = buildPrompt(defendant, mode);
  const ask = (provider, key, p) => (provider === "gemini" ? geminiText(key, text, p) : openaiText(key, text, p));
  let lastErr = "";
  for (const { provider, key } of providers) {
    try {
      let raw = await ask(provider, key, prompt);
      // The legal description sits inches from the street address in the text,
      // so a model that grabs the wrong one usually gets it right when told.
      if (!cleanAddress(raw) && isLegalDescription(raw)) {
        raw = await ask(provider, key, prompt + LEGAL_RETRY);
      }
      const addr = cleanAddress(raw);
      if (addr && !isExcludedAddress(addr)) return addr;
      lastErr = isLegalDescription(raw)
        ? `${provider} returned the legal description, not a street address`
        : `${provider} read the text and said: "${(raw || "").replace(/\s+/g, " ").trim().slice(0, 120)}"`;
    } catch (e) { lastErr = `${provider}: ${String((e && e.message) || e)}`; }
  }
  // The caller decides whether an empty answer is fatal; it should still be able
  // to say WHICH provider said what, so hang the reason off the function.
  askModelForAddressText.lastError = lastErr;
  return "";
}

function stripHtml(html) {
  return (html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

// A viewer page often embeds the real document (pdf/tiff/image) via src/href.
function findEmbeddedDocUrl(html, baseUrl) {
  const m = html.match(/(?:src|href|data|value)\s*=\s*["']([^"']+\.(?:pdf|tiff?|png|jpe?g))(?:\?[^"']*)?["']/i);
  if (m) { try { return new URL(m[1], baseUrl).href; } catch (_) { return ""; } }
  return "";
}

function b64ToBuf(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

// Try the cheap local text path on a PDF buffer; returns "" if nothing solid.
function addressFromPdfText(text, defendant) {
  const hit = extractDefendantAddressFromText(text, defendant);
  if (hit && !isExcludedAddress(hit)) return hit;
  return "";
}

// Get the address from document bytes we already have (PDF or image). Used when
// the document had to be captured from a viewer tab rather than fetched.
async function extractFromBuffer(buf, mime, defendant, mode) {
  const isPdfBytes = isPdfBytesBuf(buf);
  const { provider, key } = await getAIConfig();
  const hasKey = !!(key && !key.startsWith("PASTE_"));
  const info = { mime, bytes: buf.byteLength, isPdf: isPdfBytes, provider, hasKey };

  // A Complaint answers itself from its own text layer when it has one: find the
  // Note page, read the address printed above "[Property Address]".
  if (mode === "complaint" && (isPdfBytes || /pdf/.test(mime || ""))) {
    const r = await noteFromComplaint([{ buf, mime }]);
    if (r.address) return { address: r.address, info: { ...info, via: r.via || "note-text", page: r.notePos } };
    info.notePage = r.notePos;
  }

  let localText = "";
  if (/pdf/.test(mime || "") || isPdfBytes) {
    try { localText = await pdfjsRun(() => pdfBufferToText(buf), PDF_TEXT_MS, "pdf.js text"); }
    catch (_) { /* scanned, or pdf.js is down — the model paths still apply */ }
  }
  // With a key, ask the model first (most accurate for matching the defendant).
  if (hasKey) {
    try {
      const a = await askModelForAddress(buf, mime || "application/pdf", defendant, mode);
      if (a) return { address: a, info: { ...info, via: "model" } };
    } catch (e) { info.modelError = String(e.message || e); }
  }
  // Local text fallback.
  const local = mode === "complaint"
    ? propertyAddressFromText(localText) || propertyAddressFromComplaintText(localText) || extractAnyFLAddress(localText)
    : addressFromPdfText(localText, defendant) || extractAnyFLAddress(localText);
  if (local) return { address: local, info: { ...info, via: "pdf-text" } };
  if (!hasKey) return { address: "", error: "no AI key set — paste your OpenAI/Gemini key on the page", info };
  // Last resort: upload the file to OpenAI and let it OCR the document.
  const ocr = await openaiFileOcr([{ buf, mime }], defendant, mode);
  if (ocr.address) return { address: ocr.address, info: { ...info, ...ocr.info } };
  const diag = ` [doc ${info.mime || "?"}, ${info.bytes || 0}b, text ${(localText || "").length} chars]`;
  return { address: "", error: (info.modelError || `${provider} read the document but found no address`) + diag + " | " + (ocr.error || ""), info };
}

// --------------------------- entry point ------------------------------------
// Returns { address, error, info }. address "" with an error string explains why.
async function extractAddress(url, defendant, mode, depth = 0) {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403 ? " (login required?)" : "";
    return { address: "", error: `document download failed: HTTP ${res.status}${hint}`, info: { httpStatus: res.status } };
  }
  const mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const buf = await res.arrayBuffer();
  const isPdfBytes = isPdfBytesBuf(buf);
  const { provider, key } = await getAIConfig();
  const hasKey = !!(key && !key.startsWith("PASTE_"));
  const info = { mime, bytes: buf.byteLength, isPdf: isPdfBytes, provider, hasKey, depth };

  // ---- HTML page: the link returned a web page, not the document ------------
  if (/html/.test(mime) && !isPdfBytes) {
    const html = new TextDecoder("utf-8").decode(buf);
    const visible = stripHtml(html);
    const hit = extractDefendantAddressFromText(visible, defendant);
    if (hit && !isExcludedAddress(hit)) return { address: hit, info };
    if (depth < 1) {
      const docUrl = findEmbeddedDocUrl(html, url);
      if (docUrl && docUrl !== url) return await extractAddress(docUrl, defendant, mode, depth + 1);
    }
    const isShell = /app-root|ng-version|<app-/i.test(html) || visible.replace(/\s+/g, "").length < 200;
    if (isShell) {
      return { address: "", error: "download was an HTML page (app shell); capturing document from a tab", info };
    }
    const looksLikeLogin = /login|sign in|register|not authorized|access denied/i.test(visible.slice(0, 2000));
    if (!hasKey) {
      return { address: "", error: `download was an HTML page${looksLikeLogin ? " (login required?)" : ""}; set an AI key to read it`, info };
    }
    try {
      const a = await askModelForAddressText(visible, defendant, mode);
      if (a && !isRefusal(a)) return { address: a, info };
      return { address: "", error: `download was an HTML page${looksLikeLogin ? " (login required?)" : ""}; capturing document from a tab`, info };
    } catch (e) { return { address: "", error: String(e.message || e), info }; }
  }

  // ---- PDF / image: model first (most accurate), then local text -----------
  // Except for a Complaint, where the Note page's own text layer is both cheaper
  // and more reliable than asking a model to find the right page.
  if (mode === "complaint" && (isPdfBytes || /pdf/.test(mime))) {
    const r = await noteFromComplaint([{ buf, mime }]);
    if (r.address) return { address: r.address, info: { ...info, via: r.via || "note-text", page: r.notePos } };
    info.notePage = r.notePos;
  }
  let localText = "";
  if (/pdf/.test(mime) || isPdfBytes) {
    try { localText = await pdfjsRun(() => pdfBufferToText(buf), PDF_TEXT_MS, "pdf.js text"); }
    catch (_) { /* scanned, or pdf.js is down — the model paths still apply */ }
  }
  if (hasKey) {
    try {
      const a = await askModelForAddress(buf, mime, defendant, mode);
      if (a) return { address: a, info: { ...info, via: "model" } };
    } catch (e) { info.modelError = String(e.message || e); }
  }
  const local = mode === "complaint"
    ? propertyAddressFromText(localText) || propertyAddressFromComplaintText(localText) || extractAnyFLAddress(localText)
    : addressFromPdfText(localText, defendant) || extractAnyFLAddress(localText);
  if (local) return { address: local, info: { ...info, via: "pdf-text" } };
  if (!hasKey) return { address: "", error: "no AI key set — paste your OpenAI/Gemini key on the page", info };
  // Last resort: upload the downloaded file to OpenAI and let it OCR the document.
  const ocr = await openaiFileOcr([{ buf, mime }], defendant, mode);
  if (ocr.address) return { address: ocr.address, info: { ...info, ...ocr.info } };
  const diag = ` [doc ${info.mime || "?"}, ${info.bytes || 0}b, text ${(localText || "").length} chars]`;
  return { address: "", error: (info.modelError || `${provider} read the document but found no address`) + diag + " | " + (ocr.error || ""), info };
}

// Diagnostic: download the URL and report exactly what came back, plus the
// address-extraction result. Used by the "Test document URL" button.
async function debugDoc(url, defendant) {
  const out = { url, defendant: defendant || "" };
  try {
    const res = await fetch(url, { credentials: "include" });
    out.httpStatus = res.status;
    out.mime = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const buf = await res.arrayBuffer();
    out.bytes = buf.byteLength;
    const head = new Uint8Array(buf.slice(0, 5));
    out.isPdf = head[0] === 37 && head[1] === 80 && head[2] === 68 && head[3] === 70; // %PDF
    if (!out.isPdf) out.snippet = new TextDecoder("utf-8").decode(buf.slice(0, 700)).replace(/\s+/g, " ");
    else out.snippet = "[PDF bytes]";
    const cfg = await getAIConfig();
    out.provider = cfg.provider;
    out.hasKey = !!(cfg.key && !cfg.key.startsWith("PASTE_"));
  } catch (e) { out.fetchError = String(e.message || e); }
  try {
    const r = await extractAddress(url, defendant);
    out.address = r.address;
    out.extractError = r.error;
    out.via = r.info && r.info.via;
  } catch (e) { out.extractError = String(e.message || e); }
  return out;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return;
  if (msg.aiConfig) MSG_AI_CONFIG = msg.aiConfig; // key/provider passed from the page
  DEADLINE = Date.now() + (msg.budgetMs || 150000); // caller's wall-clock budget
  if (msg.type === "EXTRACT_ADDRESS") {
    (async () => {
      try { sendResponse(await extractAddress(msg.url, msg.defendant, msg.mode)); }
      catch (e) { sendResponse({ address: "", error: String((e && e.message) || e) }); }
    })();
    return true;
  }
  if (msg.type === "DEBUG_DOC") {
    (async () => { sendResponse(await debugDoc(msg.url, msg.defendant)); })();
    return true;
  }
  if (msg.type === "EXTRACT_ADDRESS_PAGES") {
    (async () => {
      try { sendResponse(await extractFromPages(msg.pages, msg.defendant, msg.mode)); }
      catch (e) { sendResponse({ address: "", error: String((e && e.message) || e) }); }
    })();
    return true;
  }
  if (msg.type === "EXTRACT_ADDRESS_BYTES") {
    (async () => {
      try { sendResponse(await extractFromBuffer(b64ToBuf(msg.b64), msg.mime || "application/pdf", msg.defendant, msg.mode)); }
      catch (e) { sendResponse({ address: "", error: String((e && e.message) || e) }); }
    })();
    return true;
  }
});
