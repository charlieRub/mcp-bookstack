# Security

Please report vulnerabilities privately through **Security > Report a vulnerability** in this repository, not in a public issue. Include the version, the configuration without secrets, and the steps to reproduce.

Only the latest version receives fixes. The project has automated tests, including hostile input, and version 0.6.2 was reviewed by AI agents and attacked as a black box (access, protocol, hostile input, writes and load). It has not been audited by an independent firm.

Never publish `mcp.env`: it contains the BookStack token and the Bearer token, and it is already in `.gitignore`.

**Shared BookStack API token.** The server authenticates to BookStack using a single API token. Every user allowed to call the MCP server can read any page that token can read, regardless of their individual BookStack role. Restrict access to the MCP server at the client/gateway layer (e.g., Open WebUI group permissions or `BOOKSTACK_WRITE_USERS`) and scope the BookStack token to the minimum required books.

**Write confirmation guarantees.**
- With **MCP Elicitation** (Open WebUI `0.13+`, or `stdio` clients supporting elicitation, enforced via `BOOKSTACK_REQUIRE_FORM=true`), the server opens a signed confirmation form directly with the user and will not write unless the user explicitly accepts.
- Without Elicitation (e.g., Open WebUI `0.8.x`, `BOOKSTACK_REQUIRE_FORM=false`), the server verifies that `apply_change` runs in a *subsequent* user message from the same user and chat (preventing same-turn self-confirmation), but it cannot inspect the natural-language text of that message.

**Shelves with restricted books.** When a new book is placed on a shelf, BookStack's API replaces the shelf's whole book list. The token's user must be able to see every book on the shelves where it may create books; any book it cannot see would be taken off that shelf (the book itself is not deleted).
