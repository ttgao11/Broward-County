# Broward Clerk ECA Case Scraper — Chrome Extension

Searches the **Broward County Clerk Case Search (ECA)** by **business name** and a
filing-date range, opens each case, reads its **defendants** and each defendant's
**eSummons document** for the defendant's address, and shows the results in a
**copy-paste-ready table**. You paste them into your spreadsheet yourself — **no
Google sign-in / OAuth.**

The extension opens its own page in a tab. You type the search there, click **Run
search**, clear the site's captcha wall if it ever asks, and it produces a block you
copy into your sheet at **A3**:

| Column | Value |
|--------|-------|
| **A** | Case Number (e.g. `CACE26009858`) |
| **B** | Case Style (e.g. `LAKEVIEW LOAN SERVICING LLC Plaintiff vs. Tamara C Arencibia, et al Defendant`) |
| **C** | Defendant name(s), filtered (e.g. `Arencibia, Tamara C`) |
| **D** | Defendant's address (from the eSummons document, via your OpenAI key) |

Your spreadsheet's **A1 / B1 / C1** hold the search inputs (Business Name / Date
From / Date To); the same three values go in the extension's Search box.

### What it does, step by step

1. Opens `…/Web2/CaseSearchECA/Index/?AccessLevel=ANONYMOUS`, switches to the
   **Business Name** tab, fills the Business Name + Date From + Date To.
2. **Challenge wall** — the site now fronts the search with **Cloudflare
   Turnstile**, which clears itself and just shows *"Success!"*; there is
   nothing to click. The extension gives it ~15s, then submits the search
   regardless, and only stops to ask you if the widget is showing an actual
   error. If the site ever falls back to Google's **reCAPTCHA** checkbox, the
   old behaviour still applies: it waits (status: *"solve the 'I'm not a robot'
   captcha…"*) up to 3 minutes for you to click it.
3. On the results list it reads every case row (Case Number + Case Style).
4. For each case it opens the case page and, in **Party(ies)**, collects every
   **Defendant** name that does **not** contain *Association, Bank, Unknown,
   Parties, INC,* or *Tenant* (e.g. `Arencibia, Tamara C`).
5. In **Event(s) & Document(s)** it finds that defendant's **eSummons Issuance**
   row and opens its document (the green view/pages icon).
6. It sends the document to your **OpenAI** key with the question *"what is this
   defendant's address?"* and puts the returned address in column D.
   If that still comes back blank (a scan the local PDF reader can't rasterize,
   a TIFF, an odd viewer format), the **downloaded file itself is uploaded to
   OpenAI** (Files API) and OCR'd server-side by `OPENAI_OCR_MODEL`
   (`gpt-4o` by default, set in `config.js`) as a last resort. The uploaded file
   is deleted from OpenAI right after the answer comes back.
7. **Complaint fallback** — if the case has **no eSummons** (nothing matched, not
   even the case-style fallback name), or the summons it found yields no address,
   it opens the **Complaint (eFiled)** from the docket instead. Filed with the
   complaint is the promissory **NOTE**, and the property address is printed on
   it directly above the `[Property Address]` label. The reader looks for the
   NOTE on the **4th–7th page** first (then anywhere else in the filing), reads
   the address off that page's text layer when the PDF has one — no model call
   needed — and otherwise sends just those pages to the model. If the filing has
   no NOTE at all, it falls back to the address the complaint itself states
   (*"commonly known as …"*, *"the real property located at …"*). Rows filled
   this way are marked *"from the Complaint (Note page)"* in the address note.

   If the docket has **no row that looks like a complaint**, it tries the
   docket's other documents instead — a **Lis Pendens**, mortgage or foreclosure
   filing names the same property — ranked complaint → property-naming filing →
   docket order. When nothing on the docket carries a document at all, the error
   says so with the row counts and the document labels it did see, so a case
   with unrecognised labels can be told apart from one with no documents.

   **Note on paging:** the ECA viewer (`PDF.aspx`) serves **one page per
   request** — it is a toolbar with First/Next around a single-page embed — so
   the extension walks the pages itself (up to 30) and stitches them into one
   document before looking for the NOTE. Without that it only ever saw page 1,
   which is the cover page of the complaint.
8. Repeats for every case, streaming rows into the table as it goes.

---

## Setup (about 1 minute)

1. Open `chrome://extensions`, turn on **Developer mode** (top right).
2. Click **Load unpacked** and select this `broward-eca-extension` folder.
3. Get an **OpenAI API key** (https://platform.openai.com/api-keys). *(Optional:
   a Gemini key from https://aistudio.google.com/apikey works as a fallback and
   tends to refuse court records less often.)*

There is no Google Cloud project, OAuth client, or consent screen.

## Using it

1. Click the extension's toolbar icon → its page opens in a new tab.
2. Paste your **OpenAI API key** (stored locally on this device).
3. Enter the **Business Name** (A1), **Date From** (B1) and **Date To** (C1).
4. Click **Run search**. A Broward tab opens and the form is filled.
5. The Cloudflare check clears on its own — only step in if the status asks you
   to. **Keep that tab in front** — the extension drives the live page.
6. Progress shows on the extension's page; rows stream in as cases are read.
7. When it's done, click **Copy to clipboard**, then in your sheet click cell
   **A3** and paste. Values land in columns A, B, C and D.

> The on-page table is also there to eyeball; the copy box is plain tab-separated
> text so it pastes straight into the grid.

---

## How it works / files

```
manifest.json     MV3 manifest (offscreen + Broward/OpenAI/Gemini hosts; no identity)
config.js         AI model names (+ optional OpenAI key, blocked-address list)
background.js     opens the page, drives the search/results/case flow, reads docs
content.js        drives the Broward site (search, captcha wait, results, case, docs)
hook.js           page-context: fills the Kendo form, captures window.open + PDFs
offscreen.js      pdf.js text extraction + defendant-address pattern-match + AI
offscreen.html    host page for the offscreen document reader
app.html / app.js the extension's page: inputs, live status, copy-paste table
vendor/           pdf.js (pdf.min.mjs, pdf.worker.min.mjs)
```

The search form fields are confirmed from the live page (`#BusiName`,
`#filingDateOnOrAfterB`, `#filingDateOnOrBeforeB`, `#businessSearchForm`,
captcha container `RecaptchaField2`, which now holds a Cloudflare Turnstile
widget rather than a reCAPTCHA). The **results table**, **case page** (Party(ies),
Event(s) & Document(s)) and the **eSummons document icon** are matched by their
on-screen labels from the screenshots, because those pages are behind the
captcha and couldn't be inspected directly. If one of those steps comes back
blank, use the troubleshooting tools below to send me the real HTML and I'll pin
the selectors exactly. Everything site-specific lives in the `SEL` object at the
top of **`content.js`**.

Because the site is server-rendered (each step is a full page load) and the case
pages require the in-session referrer, the extension drives one tab like a person
would: search → results → open a case → read it → **browser Back** to the
results → next case. If the browser ever shows a *"confirm form resubmission"*
prompt instead of restoring the results list, the run stops with a message.

## If a column comes back blank

The status line on the page tells you which step had trouble. To fix a selector
precisely:

1. In the Broward tab, open the page that misbehaved (the **results list**, or
   one **case page** with Event(s) & Document(s) showing).
2. On the extension page, expand **Troubleshooting** and click **Capture Broward
   page** (or **Capture document open** to test the eSummons icon).
3. Copy the box and send it over — it reports exactly what the page looks like so
   the matching can be tuned.

**Test document URL**: paste one of the column-D *Document* links to see exactly
what its download returns (PDF vs HTML/login page) and the address result.

The document is read with your Broward session cookies. If the eSummons opens
through a JS viewer instead of a direct PDF link, the extension captures the PDF
from the viewer tab automatically; that path may still need a tweak per how
Broward serves the document.
