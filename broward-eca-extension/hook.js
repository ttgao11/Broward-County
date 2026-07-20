// Runs in the PAGE's own JS context (world: MAIN) at document_start.
//
// Two jobs:
//  1. Wrap window.open so we capture the document URL the eSummons icon opens (a
//     scripted click has no user activation, so the popup is blocked — but the
//     call still runs and we read its URL).
//  2. Capture PDF response bodies the page fetches (some document viewers load
//     the real PDF via fetch/XHR after they boot). We post the bytes to the
//     isolated content script so the extension can read the document.
(function () {
  if (window.__bwHookInstalled) return;
  window.__bwHookInstalled = true;

  function post(obj) { try { window.postMessage(obj, "*"); } catch (e) {} }
  function abToB64(buf) {
    const b = new Uint8Array(buf);
    let s = ""; const c = 0x8000;
    for (let i = 0; i < b.length; i += c) s += String.fromCharCode.apply(null, b.subarray(i, i + c));
    return btoa(s);
  }
  function isPdfBuf(buf) {
    const h = new Uint8Array(buf.slice(0, 4));
    return h[0] === 37 && h[1] === 80 && h[2] === 68 && h[3] === 70; // %PDF
  }
  function reportPdf(buf, url) {
    try { if (isPdfBuf(buf)) post({ __bwPdf: abToB64(buf), __bwPdfUrl: url || "" }); } catch (e) {}
  }

  // --- fill the business form via jQuery/Kendo (runs in page context) ---
  // The content script (isolated world) can't reach the page's jQuery/Kendo, so
  // it posts {__bwFill:{...}} and we set the values the way the page's own code
  // would — including the Kendo date pickers and the formValidation revalidation.
  function mmddyyyyToDate(s) {
    const m = (s || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    return m ? new Date(+m[3], +m[1] - 1, +m[2]) : null;
  }
  window.addEventListener("message", function (e) {
    if (e.source !== window || !e.data || !e.data.__bwFill) return;
    const f = e.data.__bwFill;
    try {
      const $ = window.jQuery || window.$;
      if ($ && $("#BusiName").length) {
        if (f.busiName != null) $("#BusiName").val(f.busiName).trigger("input").trigger("change");
        const setDate = (id, val) => {
          if (!val) return;
          const dp = $("#" + id).data("kendoDatePicker");
          const d = mmddyyyyToDate(val);
          if (dp) dp.value(d || val); else $("#" + id).val(val);
          $("#" + id).trigger("change");
        };
        setDate("filingDateOnOrAfterB", f.fromDate);
        setDate("filingDateOnOrBeforeB", f.toDate);
        try {
          const fv = $("#businessSearchForm").data("formValidation");
          if (fv) {
            ["BusiName", "filingDateOnOrAfterB", "filingDateOnOrBeforeB"].forEach((nm) => {
              try { fv.revalidateField(nm); } catch (_) {}
            });
          }
        } catch (_) {}
        post({ __bwFillDone: true, via: "jquery" });
        return;
      }
    } catch (err) {}
    post({ __bwFillDone: true, via: "none" });
  });

  // --- window.open -> document URL ---
  const origOpen = window.open;
  window.open = function (url) {
    if (url) post({ __bwDocOpen: String(url) });
    try { return origOpen.apply(this, arguments); } catch (e) { return null; }
  };

  // --- fetch -> capture PDF responses (non-destructive: clone before reading) ---
  const ofetch = window.fetch;
  if (ofetch) {
    window.fetch = function () {
      return ofetch.apply(this, arguments).then((resp) => {
        try {
          const ct = (resp.headers && resp.headers.get && resp.headers.get("content-type")) || "";
          post({ __bwNet: { u: resp.url || "", ct: ct, st: resp.status, via: "fetch" } });
          if (/application\/pdf|octet-stream/i.test(ct)) {
            resp.clone().arrayBuffer().then((b) => reportPdf(b, resp.url)).catch(() => {});
          }
        } catch (e) {}
        return resp;
      });
    };
  }

  // --- XHR -> capture PDF responses (prototype override; only adds a listener) ---
  const XP = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (XP && XP.send && !XP.__bwWrapped) {
    XP.__bwWrapped = true;
    const oOpen = XP.open, oSend = XP.send;
    XP.open = function (m, u) { this.__bwUrl = u; return oOpen.apply(this, arguments); };
    XP.send = function () {
      this.addEventListener("load", function () {
        try {
          const ct = (this.getResponseHeader && this.getResponseHeader("content-type")) || "";
          post({ __bwNet: { u: this.responseURL || this.__bwUrl || "", ct: ct, st: this.status, via: "xhr" } });
          if (!/application\/pdf|octet-stream/i.test(ct)) return;
          const r = this.response;
          if (r instanceof ArrayBuffer) reportPdf(r, this.responseURL || this.__bwUrl);
          else if (r && typeof Blob !== "undefined" && r instanceof Blob) {
            r.arrayBuffer().then((b) => reportPdf(b, this.responseURL || this.__bwUrl)).catch(() => {});
          }
        } catch (e) {}
      });
      return oSend.apply(this, arguments);
    };
  }
})();
