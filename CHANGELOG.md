# Changelog

## Unreleased

- `wiki_map`: the wiki tree (shelves → books → chapters) with page counts, what is editable and, with `topic`, where similar pages already are. It gives facts; the model decides where new content goes and the person confirms.
- `propose_new_page` also creates books and shelves, or a page with its new chapter and book in one proposal. A new book is added to its shelf without removing the others. Existing chapters, books and shelves are never duplicated (case and accents ignored); similar names produce a warning.
- `BOOKSTACK_WRITE_SHELVES` and `BOOKSTACK_WRITE_ALL` widen the write scope beyond `BOOKSTACK_WRITE_BOOKS`.
- Confirmation form: when the client supports MCP elicitation (Open WebUI does), `apply_change` asks the person to accept the change in a form written by the server. `BOOKSTACK_CONFIRM_FORM=false` turns it off.
- Search: short but relevant pages are no longer buried by the thin-page penalty; it now lowers their rank in each list instead of scaling the fused score.
- Hardening: hidden characters and HTML comments are stripped from page text given to the model; embeddings and reranker URLs must use HTTPS outside localhost or a container network; `MCP_HOST` defaults to `127.0.0.1` outside Docker; Bearer scheme is case-insensitive; unexpected errors are logged with their cause.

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
