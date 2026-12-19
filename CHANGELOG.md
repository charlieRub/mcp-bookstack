# Changelog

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
