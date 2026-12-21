# Security

Please report vulnerabilities privately through **Security > Report a vulnerability** in this repository, not in a public issue. Include the version, the configuration without secrets, and the steps to reproduce.

Only the latest version receives fixes. The project has automated tests, including hostile input, and version 0.6.0 was reviewed by AI agents and attacked as a black box (access, protocol, hostile input, writes and load). It has not been audited by an independent firm.

Never publish `mcp.env`: it contains the BookStack token and the Bearer token, and it is already in `.gitignore`.

**Shelves with restricted books.** When a new book is placed on a shelf, BookStack's API replaces the shelf's whole book list. The token's user must be able to see every book on the shelves where it may create books; any book it cannot see would be taken off that shelf (the book itself is not deleted).
