// =============================================================================
//  AI ADDRESS LOOKUP
//  Enter your OpenAI (or Google Gemini) API key on the extension's page — that
//  key is stored on this device. For each filtered defendant the extension opens
//  the defendant's eSummons Issuance document; the document's text is read
//  locally first and scanned for the address printed under the defendant's name.
//  If that pattern isn't found, the document is sent to your provider with the
//  question "What is the address of <defendant>?" and the returned address is
//  used.
//
//  You can also paste an OpenAI key here instead of on the page if you prefer.
//  Leave it as PASTE_... (or empty) to rely on the page key / pattern matching.
// =============================================================================
self.OPENAI_API_KEY = "PASTE_YOUR_OPENAI_API_KEY_HERE";

// Which model to ask. gpt-4o-mini (OpenAI) and gemini-2.5-flash (Gemini) are
// both fast and inexpensive for pulling one address out of an eSummons document.
self.OPENAI_MODEL = "gpt-4o-mini";
self.GEMINI_MODEL = "gemini-2.5-flash";

// Last-resort OCR model. When every local read (pdf.js text, locally rendered
// page images) comes back with no address, the downloaded FILE ITSELF is
// uploaded to OpenAI (Files API) and this model OCRs it server-side. A stronger
// model is worth it here because it only runs on the documents that failed.
self.OPENAI_OCR_MODEL = "gpt-4o";

// =============================================================================
//  BLOCKED ADDRESSES — never the defendant's address (clerk / court / attorney /
//  plaintiff office addresses that show up in the filings). If the model returns
//  one of these, it's rejected and the model is asked for a different address.
//  Add more here as you find them (matching ignores punctuation / "Florida" vs
//  "FL").
// =============================================================================
self.EXCLUDED_ADDRESSES = [];

// =============================================================================
//  ZILLOW RESIDENCE CHECK — after the addresses are read, each distinct one is
//  searched on Zillow in a background tab (your own browser session) and kept
//  only if Zillow shows it as a place someone lives. This is what filters out
//  law-firm/office addresses like "400 W Bay St Ste 1015, Jacksonville".
//
//  Zillow uses bot detection, so a lookup can come back as a challenge page
//  instead of data. That is treated as INCONCLUSIVE and the address is KEPT
//  (with a note) — an address is only dropped when Zillow gives a clear answer
//  that the place is not a residence. Set to false to skip the check entirely.
// =============================================================================
self.ZILLOW_CHECK = true;
