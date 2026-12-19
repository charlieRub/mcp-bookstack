# Procedencia e inspiración

Implementación nueva de la API de consulta de BookStack sobre el SDK oficial de MCP v2. No se ha concatenado ni copiado el código de los dos conectores en una distribución única; se han reunido sus capacidades de consulta, contrastándolas con sus pruebas y contratos de API.

Referencias estudiadas:

- ttpears/bookstack-mcp 5.7.1, revisión `93b71af16713425e63295066ec0fd13aa7436119`: lectura por defecto, fallback Markdown, recursos, prompts y límites. Licencia MIT del proyecto original.
- pnocera/bookstack-mcp-server 2.1.1, revisión `ae27f476f08ec95fee750b1d111af814977e93f4`: cobertura del modelo de BookStack y exportaciones. Licencia MIT del proyecto original.
- SDK oficial MCP: transporte, negociación, validación, cancelación y pruebas por proceso.
- GitHub MCP, Playwright MCP, Context7 y Filesystem MCP: patrones documentados en `docs/INSPIRACION.md`.

Las dependencias conservan sus propias licencias. El inventario exacto está en `package-lock.json`. La licencia del código nuevo de esta entrega es MIT; esta atribución no es una certificación de seguridad de ninguno de los proyectos citados.
