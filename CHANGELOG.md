# Changelog

## 0.7.1 (2026-12-22)

**Before you upgrade**
- `BOOKSTACK_USER_TOKENS_FILE` now implies `BOOKSTACK_REQUIRE_USER_TOKEN=true`: people who are not in the file get `USER_TOKEN_REQUIRED` instead of the shared token. Set it to `false` explicitly to keep the old behavior; the server logs a warning at startup.
- A file with the same email written twice is now rejected. Before, the last entry won silently. Run `tokens check` before upgrading.
- `stdio` mode does not start with `BOOKSTACK_USER_TOKENS_FILE` set, unless strict mode is turned off explicitly.

**New**
- `node src/cli.mjs tokens set | remove | list | check` manages the user token file: hidden prompt or standard input, live check against BookStack, atomic replacement with mode `0600`, duplicate detection, and secrets never printed.
- `MCP_USER_JWT_SECRET` verifies Open WebUI's signed `X-OpenWebUI-User-Jwt` (HS256 only, `iss`, `exp`, `iat`, `nbf`). When set, plain user headers are no longer accepted (`INVALID_IDENTITY`).
- `BOOKSTACK_USER_TOKEN_HELP` adds your own text to `USER_TOKEN_REQUIRED`.
- `filtro-capturas.py` `1.0.3` signs its requests when Open WebUI has `FORWARD_USER_INFO_HEADER_JWT_SECRET`.

**Fixed**
- `deshacer` is tied to the BookStack token that made the change, like proposals.
- `POST /adjuntos` requires a personal token in strict mode and rejects a malformed `X-BookStack-Token`.
- Token file errors say whether the file is missing, too open, unreadable or not valid JSON. `--config` warns about them.
- When BookStack is overloaded, the last list of visible pages is used for up to two more minutes instead of sending everyone to BookStack's search. `user_view_stale` and `user_view_degraded` log it, including views that do not fit in memory.
- A 403 from BookStack now says whether the token expired, the account has no API access or it lacks permission, in every BookStack language.
- With personal tokens, tool descriptions and errors no longer list the IDs of books the person cannot see.
- BookStack `25.11` and later keep books you cannot see when a shelf is updated; comments and docs said otherwise.

## 0.7.0 (2026-12-22)

- **Per-user BookStack tokens (read & write isolation):**
  - `BOOKSTACK_USER_TOKENS_FILE`: mode-`0600` JSON file mapping `email -> "token_id:token_secret"` (hot-reloaded on `mtime` change without container restart).
  - `BOOKSTACK_ALLOW_USER_TOKEN_HEADER`: accepts per-request `X-BookStack-Token: <token_id>:<token_secret>` header (strict ASCII validation, never logged).
  - `BOOKSTACK_REQUIRE_USER_TOKEN`: rejects requests without a valid per-user token (`USER_TOKEN_REQUIRED`), never falling back to the shared token.
  - Per-user filtered index views (`src/user-index.mjs`): `search`, `cobertura`, typo corrections, `wiki_map`, `tambien_en`, and `paginas_relacionadas` only include pages visible to that user's BookStack token (transcluded `{{@N}}` content from the shared index is excluded from personal views).
  - Writes run with the user's own BookStack API token so BookStack enforces real per-user permissions and attributes revisions directly to that user.

## 0.6.2 (2026-12-22)

- **Critical WYSIWYG fix (`raw_html`):** visual-editor edits and `deshacer` now read and edit BookStack's `raw_html` source instead of rendered `html`. BookStack page transclusions (`{{@N}}`) are preserved instead of flattened, preventing restricted included pages from leaking into edited pages. Attempting to edit text that belongs to a transcluded page returns a clear `INCLUDED_CONTENT` error pointing to the source page ID.
- **Classic `stdio` elicitation:** clients on `stdio` that advertise `elicitation` capability now receive the server's confirmation form (`formAvailable` falls back to `server.server.getClientCapabilities()?.elicitation`).
- **Additional notices:** `search` results flag pages containing CSS-hidden text (`aviso_texto_oculto`), and `propose_page_update` / `propose_new_page` warn when introducing external image URLs (`imagenes_externas` / `aviso_imagenes_externas`).
- **Open WebUI filter (`filtro-capturas.py` `1.0.2`):** caches already-uploaded chat attachments by `(user, chat, sha256)` to avoid re-encoding/re-uploading previous images on every message, and enforces an 18 s total time budget per turn.
- **Installer (`actualizar.sh`) & docs:** verifies image SHA-256 and waits for the MCP container's Docker `healthy` status; unifies version `0.6.2` across server, image, and package; fixes `README` defaults (`BOOKSTACK_REQUIRE_FORM=false`, `--http`, sequential batch behavior) and documents the single-token and confirmation models in `SECURITY.md`.

## 0.6.1 (2026-12-21)

- Index memory: the limit only counted pages, so a wiki with dense pages could exhaust the 384 MB heap of the image and crash in a loop. When the index would take more than 80% of the heap it is dropped, BookStack search is used instead and the log (`index_too_large`) explains how to give it more memory.
- WYSIWYG pages: `tambien_en` now also lists the other pages that still contain the commands (code blocks) a proposal removes.
- WYSIWYG pages: `replace_text` finds text copied from `read_page` even when bold or code sits in the middle of it. Only the word that differs is changed and the formatting stays. If the change spans several formatted pieces, the error says so instead of claiming the text is not there.
- WYSIWYG pages: `append_to_section` warns when the text ends up inside the last subsection, as it already did for Markdown pages.
- Log: `chat_image` (POST /adjuntos) includes `duration_ms`.

## Unreleased security fixes (2026-12-21)

- Active HTML is also detected when split across lines, hidden behind quotes, entities or fake code fences, and in `iframe`, `meta`, `form`, `style`, `link` and `animate`. `replace_text` checks the resulting HTML.
- Unicode variation selectors and other invisible fillers are stripped; `read_page` warns about text hidden with CSS (`aviso_texto_oculto`).
- The confirmation form shows the real host of links with user info or without a scheme, and bidirectional control characters are neither shown nor saved.
- Rejected requests close their connection, timeouts are enforced every 2 s, and rejection logging is capped at 120 lines per minute.
- Logs carry no terminal control characters, internal error messages or API keys. `huecos.jsonl` is kept at mode 0600 and capped at 20 MB.
- A `BOOKSTACK_HTTP_CONFIG_FILE` that contains the token must have mode 600. API keys must be printable ASCII.
- Docker Hub, DigitalOcean, age and Office webhook secrets are detected.
- `filtro-capturas.py` limits response size, images per request and concurrent decoding.

## 0.6.0 (2026-12-20)

- Search: an exact page title comes first, identifiers match without their separator (“sw07” finds “SW-07”), one-letter typos in long words are corrected and multi-word synonyms are applied. Corrections are reported in `corregido`.
- `read_page` returns up to 20,000 characters by default (was 6,000). When something is left, `falta_por_leer` says how much and how to continue.
- Screenshots: image paths that do not exist in the BookStack gallery are replaced by a visible “Captura pendiente” mark instead of a broken image. `attached_images` keeps the number of marks in line with what the person attached.
- `append_to_section` warns when the text would end up inside the last subsection; `al_principio=true` puts it right below the section title.
- Adding a table row whose first cell already exists is allowed, but the proposal warns about it.
- `propuesta_repetida` tells a model that keeps rebuilding the same valid proposal to show it.
- `wiki_map`: the wiki tree (shelves → books → chapters) with page counts, what is editable and, with `topic`, where similar pages already are. It gives facts; the model decides where new content goes and the person confirms.
- `propose_new_page` also creates books and shelves, or a page with its new chapter and book in one proposal. A new book is added to its shelf without removing the others. Existing chapters, books and shelves are never duplicated (case and accents ignored); similar names produce a warning.
- `BOOKSTACK_WRITE_SHELVES` and `BOOKSTACK_WRITE_ALL` widen the write scope beyond `BOOKSTACK_WRITE_BOOKS`.
- Confirmation form: when the client supports MCP elicitation (Open WebUI does), `apply_change` asks the person to accept the change in a form written by the server. `BOOKSTACK_CONFIRM_FORM=false` turns it off.
- Search: short but relevant pages are no longer buried by the thin-page penalty; it now lowers their rank in each list instead of scaling the fused score.
- Hardening: hidden characters and HTML comments are stripped from page text given to the model; embeddings and reranker URLs must use HTTPS outside localhost or a container network; `MCP_HOST` defaults to `127.0.0.1` outside Docker; Bearer scheme is case-insensitive; unexpected errors are logged with their cause.
- The server never cuts the agent off. `hay_mas` says how many other sections of a page match and how to read them; `sin_novedad` says when a search brought nothing new. Results are always returned in full and the agent decides whether to keep searching.
- `cobertura` says `sin_documentar` only when what is being asked is missing, and `parcial` when a single word is. Ordinary verbs at the start of a question are no longer taken for product names.
- Nothing is shortened silently: truncated descriptions, tags, related pages, headings and screenshots are marked or counted. Pages with only screenshots can be found, and pages the index could not read are listed.
- `search` accepts 2,000 characters (was 300).
- `get_image` tells the model to say so if it cannot see the picture instead of guessing values.
- Replacing an outdated procedure: `replace_section` with `hasta` swaps a whole run of sections (step 1 to step 6) for a new procedure, even a shorter one. The proposal and the form say which sections and screenshots disappear; the rest of the page and its change log stay.
- `tambien_en` lists other pages that still contain commands a proposal removes.
- A change-log row written by the model is no longer rejected: its description is used, and the server sets the date and author.
- **Who can use it, enforced by the server:** `BOOKSTACK_ALLOWED_USERS` and `BOOKSTACK_WRITE_USERS`. Checked on every call, chat administrators included; unidentified callers are refused.
- **`BOOKSTACK_REQUIRE_FORM=true`:** nothing is saved unless the person accepts it in the chat's form.
- **Screenshots from the chat:** with the Open WebUI filter in `examples/open-webui`, attached images reach the server (`POST /adjuntos`), the model places them as `![…](adjunto:N)`, and they are uploaded to BookStack on acceptance. Only PNG and JPEG, checked and rebuilt without metadata or appended data. Off by default (`BOOKSTACK_CHAT_IMAGES`).
- **External code review:** per-chat memory cap for screenshots, permissions checked before receiving them, per-person proposal quota, unclosed and `--!>` HTML comments hidden from the model, sanitized descriptions, and a cap on chained corrections.
- **nginx:** the template accepts screenshots up to 8 MB (it used to cut at 1 MB).
- **A new book or chapter sent with page text** no longer drops that text silently: the server explains how to create it with its page.
- **Repeated or out-of-order steps** left by an update are pointed out before the proposal is made.
- **Correcting a proposal keeps the rest of it:** `corrige` adds the adjustment to the unsaved proposal, and the server points out when a new proposal would drop earlier changes.
- The form appears when the person asks for the change, not when they only ask how it would look.
- `propose_page_update` with `deshacer=true` undoes the last change that person saved on a page (text, title, tags and chapter), with confirmation and only if nobody edited it afterwards.
- `aviso_persona`: what the person should know before accepting is shown in the confirmation form, labelled as coming from the assistant. For a new page the form also lists its sections and similar pages.
- A proposal warns when it leaves a gap in the step numbering.
- Closing the confirmation form, or a form that never showed up, is no longer reported as the person rejecting the change. The form lists up to 12 changes and counts the rest.
- Content that would run in the reader's browser (`<script>`, `onerror=`, `javascript:`) is rejected unless it is inside a code block. The author's name is stored without HTML tags.
- Docker Compose: log rotation (50 MB at most) and a process limit.

## 0.5.1 (2026-12-19)

First public release.

- Tools: `search`, `read_page`, `list_content`, `get_image`, `report_missing_doc` and, when writing is enabled, `propose_page_update`, `propose_new_page` and `apply_change`.
- Section-level search (BM25F) with an exact-identifier boost and a `cobertura` field that reports the parts of a question that appear on no page. Optional semantic search through any OpenAI-compatible or Ollama embeddings endpoint.
- Writes in two steps: a proposal with a preview and warnings, then `apply_change` after the person confirms in a later message. Proposals are tied to the person who asked for them, are not applied if the page changed meanwhile, and every write adds a change-log entry with date, author, ticket and how to undo it.
- Traceability: the ticket goes into the page's change log, the BookStack revision note and the server's audit log. `BOOKSTACK_TICKET_PATTERN` makes it mandatory in a given format.
- A batch `apply_change` reserves all its proposals and takes all their locks before writing. An edit made directly in BookStack while a change is being saved is detected and reported.
- Forgiving inputs where models often slip: `read_page` takes an ID as a number, as text or as a list; `propose_new_page` replaces a change log written by the model with the server's own.
- Embeddings and reranker responses are read with a size limit, even without Content-Length.
- `BOOKSTACK_INDEX_MAX_PAGES` caps the in-memory index; larger wikis fall back to BookStack's own search.
- Streamable HTTP with a Bearer token and allowed host names, or stdio for desktop clients.
- Docker image in two stages, pinned base image, no npm at runtime, read-only file system, no capabilities.
