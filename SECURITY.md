# Security

Please report vulnerabilities privately through **Security > Report a vulnerability** in this repository, not in a public issue. Include the version, the configuration without secrets, and the steps to reproduce.

Only the latest version receives fixes. The project has automated tests, including hostile input, but it has not had an external security audit.

Never publish `mcp.env`: it contains the BookStack token and the Bearer token, and it is already in `.gitignore`.
