# KVO Dokumendi kontroll (GR Document checker)

Static web app: upload one or more scanned delivery notes (saatelehed) and the matching purchase order PDF(s).
It OCRs the note in the browser, checks the note's own totals and EAN check digits,
compares it line by line with the order, and exports an Excel sheet with scannable
EAN-13 barcodes (customer order number as Code128 at the top).

Nothing is uploaded anywhere: OCR (Tesseract: Estonian, English, Finnish, German), PDF reading (pdf.js),
Excel (ExcelJS) and barcodes (JsBarcode) all run locally in the browser from files in `lib/`.
No CDNs, no external requests.

Checks are saved automatically in the browser's own storage (IndexedDB) on this computer, with
corrections, ticks and notes; the floppy disk button lists them to open or delete. Clicking a
delivery note line shows that spot on the scanned page, and the scan can be downloaded as a
searchable PDF (page images with the OCR text as an invisible layer). `help.html` explains every
box and button.

## Hosting on GitHub Pages
1. Put these files at the root of a repository (public, or private with a paid plan).
2. Settings → Pages → Source: "Deploy from a branch", branch `main`, folder `/ (root)`.
3. Open `https://<user>.github.io/<repo>/`.

The app must be served over http(s); opening `index.html` straight from disk will not work
(browsers block ES modules and web workers on `file://`). For a local test: `npx serve .`

## How matching works
1. EAN on the note = EAN on the order (OCR slips of one digit are repaired against the order's EANs).
2. Otherwise the supplier code (e.g. `123456A789`) = the `[code]` on the order.
3. Otherwise a name similarity match; these lines are always highlighted for checking.
Several notes and orders can be processed together: pages are split into notes by the note number
(each PDF file starts a new note), each note's printed totals are checked on its own, and the whole batch is
compared with all uploaded orders. An article on several orders is booked to the order printed on that note
first, then to the order that still has quantity open. The order PDF is optional.
Yellow lines need a human look. Quantities, EANs and the linked order line can be edited on screen before exporting.

Long scans are handled too: pages printed sideways are turned automatically, and when a bundle holds both
invoice pages and a packing list, the invoice pages are skipped (and exact repeat pages are left out).
On packing lists the "packages × per package" figure is used to catch misread quantities.

Invoices, credit/debit notes, complaint letters (missing or extra goods) and damaged goods reports can be
added in the third box. For every product in such a document the app shows where it is on the delivery note,
what was ordered and delivered, what the document says, and whether the delivery note agrees. A switch shows
only the products named in the documents. The Excel file gets a "Dokumendid" sheet.

Goods receipt exports (.xlsx or .csv, one or more files) can be added in the fourth box. The app finds the
material (our code) and quantity columns, leaves out reversed postings (and the documents that reversed them), counts a posting that is in two files
once, and shows per product: ordered, on the delivery note, and received. The Excel file gets a "Vastuvõtt" sheet.

The interface is in English or Estonian (flags at the top right; the choice is remembered in the browser).
The Excel file and the line notes are always in Estonian.

## Files
- `core.js` – order parsing, note parsing, reconciliation (pure functions)
- `preprocess.js` – removes table lines from the scan before OCR
- `xlsx.js` – Excel export
- `i18n.js` – interface texts (English, Estonian)
- `store.js` – saved checks (IndexedDB, this computer only)
- `pdfout.js` – searchable PDF of the scan
- `help.html`, `help.js` – how-to page
- `app.js`, `index.html`, `style.css` – UI
- `lib/` – vendored libraries and OCR language data
