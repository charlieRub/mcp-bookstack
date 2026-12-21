# src/mcp-handler.mjs

- maxBodyBytes · function · L16-L16 — maxBodyBytes = config
- deny · function · L19-L25 — function deny(res, status, message)
- checkRequest · function · L28-L35 — function checkRequest(req, hosts, {path = '/mcp', type = /^application\/json(?:;|$)/i} = {})
- logRejection · function · L38-L45 — logRejection = (audit, req, [status, reason])
- createMcpHttpHandler · function · L51-L124 — function createMcpHttpHandler(config, {audit, auditRequest = audit, maxActive})
- handle · method · L65-L75 — async handle(req, res)
- receiveAttachment · method · L77-L112 — async receiveAttachment(req, res)
- reject · function · L85-L88 — reject = (...reason)
- close · method · L113-L122 — async close(server)
