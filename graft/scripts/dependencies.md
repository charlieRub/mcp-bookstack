# scripts/dependencies.mjs

- evaluateAudit · function · L4-L30 — function evaluateAudit(report, exitCode)
- evaluateOutdated · function · L31-L46 — function evaluateOutdated(report, exitCode)
- checkDependencies · function · L47-L74 — function checkDependencies( run = args => spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', timeout: 45000, maxBuffer: 2097152, }), )
- command · function · L56-L65 — function command(args)
