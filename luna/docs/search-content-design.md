# Searching document contents and photos

Every search bar that searches files or photos — universal file search, a folder's search, the Shared page's search, and Photos — also finds files by the words inside them, by what their text is about, and photos by what they show. Each keeps its own scope: the same drives, folders, filters and access checks. The 404 page's "Search for a file" button opens universal search. There is no separate search and no new settings. Code: `crates/lunad/src/files/content/`.

## What is searched

| Part | Finds | How | Runs |
|---|---|---|---|
| Words inside files | Documents, PDFs, spreadsheets, e-books, old Office files | Rust parsers in a sandboxed `lunad __extract` worker; `pdftotext` for PDFs | Every Luna |
| Text in pictures (OCR) | Scans, screenshots, scanned PDFs, photos of documents | Tesseract, English only | Every Luna |
| Meaning | Text that's about what was typed in other words ("lease" finds a tenancy agreement) | Model2Vec potion-base-8M, in-process | Every Luna with the models pack |
| Photo content | Photos and videos (by thumbnail) that show what was typed | TinyCLIP in `luna-clip` workers | Lunas with at least 1.5 GB of memory |
| People | Photos of a person whose name was typed, when People in Photos is on | Names from the house `people` table matched against linked face groups; no model pass at search time | Every Luna with People in Photos on |

Results are grouped under headings for how they matched: Best match, then Names, Similar names, Found in the text, Close in meaning and Seen in photos, with Emails last. Content and meaning matches show the passage that matched; snippets are read only after the access check passes. Folder and Shared page searches run the same ranked passes within the current folder's rows or the Shared page's active tab: a deeper match promotes to its immediate child folder or shared subject and never becomes a row of its own.

Search runs in two passes. While someone types, the quick pass matches names and text (and, in Photos, dates, places and filters). Person names in People in Photos join the name pass, without waiting for a model. After a short pause the full pass adds meaning, text read from photos, and what photos show. Photo free-text results are ranked and grouped by match reason (name, person, text in photo, meaning, what the photo shows, place/date/filters), with that reason on each tile and a short snippet for content or meaning matches. A Photos query that is only a date, place or filter keeps the normal timeline order.

## Storage and lifecycle

Everything is stored in each drive's own database next to the file index: `content_docs` and `content_fts` (FTS5, porter stemming) for text, `content_vecs` for passage vectors, and `photo_vecs` for photo vectors. An encrypted drive's text therefore stays inside its encryption. Rows are keyed by path and checked against the file index's (or gallery's) size and time, so changed or deleted files never match on stale text. A full drive read drops rows for files that are gone.

A background reader follows the name indexer. It reads new or changed files one at a time, documents first and newest first. It waits when free memory drops below 320 MiB and stops when a drive goes away. The indexing pill in file search says when contents are still being indexed. Read-only drives are searched but never read into. Hidden folders and Luna's own folders are never read. Password-protected files are recorded as such, not as failures. Per-file limits on input size, time, memory and output (1 MB of text) apply; zip entries inflate through caps.

OCR reads PNG/TIFF/BMP/WebP images, JPEGs without camera details, and PDF pages that have no text layer (the first 30 pages, at 200 dpi). A camera photo is read when photo search judges that it shows a document; where photo search is not installed or the box has too little memory, it is read like any other image. The judgement uses the best of seven document prompts minus the best of seven plain-photo prompts, above 0.03. On Flickr8k, which has no documents, 99% of photos scored at most 0.02; synthetic receipts, pages and screenshots scored 0.063–0.082. This hasn't been checked on real phone photos of documents.

## Models and measurements

- **Meaning:** potion-base-8M (MIT, revision `bf8b056`). Rust tokenizer and int8 table; cosine against the `model2vec` library is ≥ 0.99996 on six test texts. Text is cut into passages of about 60 words (at most 48 per file). A file matches when its best passage reaches cosine 0.38. On household-style passages, right matches scored 0.42–0.59 and the closest wrong ones up to 0.32.
- **Photos:** TinyCLIP-ViT-40M-32-Text-19M-LAION400M (MIT), community ONNX export `737108a`, with an int8 image encoder and a float32 text encoder (int8 text costs this model 15 points of recall; int8 images under 1). The encoders are cut out at build time and pinned by sha256 in `scripts/build-models-pack.sh`. Chosen over the earlier TinyCLIP-8M for 54% instead of 40% first-place recall at about half the indexing time on the test PC; the comparison, and why MobileCLIP2 is out (research-only weights licence), is in [research/tinyclip/model-comparison.md](research/tinyclip/model-comparison.md).
  - **Why a separate program:** lunad is a static musl binary and can't load ONNX Runtime, so the encoders run in `os/clip/luna-clip.cpp`. It is linked against Alpine 3.24's onnxruntime 1.24.4, sandboxed as `nobody` with a 768 MiB address-space cap, and fed tensors over a pipe.
  - **Parity:** that runtime reproduced the Python text vectors exactly (cosine 1.0). Its int8 image vectors differ slightly from onnxruntime 1.32's (cosine 0.993 to 0.995), as dynamic int8 quantization does between versions, so the match rule below was calibrated on the worker's own vectors. The tokenizer file is identical to the 8M model's, and the Rust CLIP tokenizer matches Hugging Face `tokenizers` on 1,008 texts.
  - **Match rule:** a photo matches at cosine ≥ 0.25 and within 0.07 of the drive's best match. On Flickr8k that keeps the captioned photo for 91% of captions, with about 12 photos returned per 1,000. This model's cosines run lower than the 8M model's but separate real matches from unrelated queries better (80% of 30 off-topic queries find nothing; the 8M model's cut-off let 47% through). The document check uses a margin of 0.02: no Flickr8k photo reached it, and 92% of 40 synthetic documents did.
  - **Memory:** the image worker peaks at about 75 MiB and the text worker at about 295 MiB; both load under a 512 MiB address-space cap. The text worker only starts with 448 MiB free.
  - **Worker lifetime:** the image worker stops 60 s after use and the text worker 5 minutes after a search. Three failures in a row pause photo search for 30 minutes.
- **Packaging:** the models ship in the OS image (`models-pack`, built by `scripts/build-models-pack.sh`, unpacked to `/usr/share/luna/models`). `luna-clip`, Tesseract, poppler and onnxruntime are part of the root filesystem. Nothing is downloaded at run time, and no file or image data leaves Luna.

## Health check

Four rows in the system check: `search_inside` (the PDF and OCR tools), `meaning_search`, `photo_search`, and `people_photos` for People in photos. A missing model or tool is a warning that says what still works. Photo search and People in photos being off because the box has too little memory are reported as a pass with that explanation; People in photos being turned off by an Admin is also a pass and keeps existing faces and names. A paused photo search or People in photos is a warning that includes its last error.

The 512 MB / 1 GB core baseline keeps meaning search and OCR on 1 GB; photo content search (TinyCLIP) remains deliberately off below 1.5 GB total RAM because the float32 text encoder needs about 295 MiB resident. It is the one model-backed search feature deferred at the 1 GB tier.

## Not yet measured

- Speed and memory on a Wyse 3040 (Atom, 2 GB) under real libraries: extraction, OCR, meaning embedding, photo indexing, and query latency with many passages or photos per drive.
- Whether the 0.38 meaning and 0.25/0.07 photo cut-offs suit real household files (calibrated on small sets).
- Whether the "shows a document" check works on real phone photos of receipts and letters (calibrated on synthetic documents only).
- Photo indexing speed on a Wyse 3040 for the 40M model, whose int8 image encoder relies on int8 kernels that may be slower without AVX.
- Whether the OS image with the added packages and models still fits the 2,048 MiB slot. The float32 text encoder adds about 155 MiB over the 8M model's int8 one, and float weights compress poorly. The image build reports this.
