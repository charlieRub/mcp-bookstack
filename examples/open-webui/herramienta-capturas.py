"""
title: Capturas de BookStack
description: Enseña al modelo una captura de una página de BookStack (para Open WebUI 0.8.x, que no pasa al modelo las imágenes de las herramientas MCP).
version: 1.0.1
"""
# Pide la captura al mismo MCP de BookStack, con la misma dirección y clave que ya tiene la conexión «bookstack»
# de Open WebUI (no se copia aquí ningún secreto), y la devuelve como data:image/…;base64. Open WebUI 0.8.x solo
# le pasa al modelo las imágenes que llegan así. Solo lee: no cambia nada en BookStack.
# Uso: Espacio de trabajo → Herramientas → + → pegar este archivo → Guardar. En el modelo «Asistente BookStack»,
# marca esta herramienta además de la de BookStack. Hace falta un modelo con visión.
import json
import logging
import re
from urllib.parse import quote

import aiohttp
from open_webui import env

log = logging.getLogger(__name__)
MAX_BYTES = 8 * 1024 * 1024
MAX_RESPUESTA = MAX_BYTES * 4 // 3 + 512 * 1024  # la captura en base64 y sus datos
TIPOS = ('image/png', 'image/jpeg', 'image/gif', 'image/webp')  # nunca SVG: puede llevar código
CABECERAS = {
    'email': getattr(env, 'FORWARD_USER_INFO_HEADER_USER_EMAIL', 'X-OpenWebUI-User-Email'),
    'name': getattr(env, 'FORWARD_USER_INFO_HEADER_USER_NAME', 'X-OpenWebUI-User-Name'),
    'id': getattr(env, 'FORWARD_USER_INFO_HEADER_USER_ID', 'X-OpenWebUI-User-Id'),
    'role': getattr(env, 'FORWARD_USER_INFO_HEADER_USER_ROLE', 'X-OpenWebUI-User-Role'),
}
CHAT = getattr(env, 'FORWARD_SESSION_INFO_HEADER_CHAT_ID', 'X-OpenWebUI-Chat-Id')
MENSAJE = getattr(env, 'FORWARD_SESSION_INFO_HEADER_MESSAGE_ID', 'X-OpenWebUI-Message-Id')


async def leer(respuesta, maximo):
    """Cuerpo de la respuesta, cortando en cuanto pasa del máximo: no se confía en Content-Length."""
    datos = bytearray()
    async for trozo in respuesta.content.iter_chunked(65536):
        datos += trozo
        if len(datos) > maximo:
            raise ValueError('respuesta demasiado grande')
    return bytes(datos)


async def conexion(request):
    """Dirección y clave del MCP: las de la conexión «bookstack» de Open WebUI."""
    try:
        from open_webui.models.config import Config

        todas = await Config.get('tool_server.connections', [])
    except Exception:  # versiones anteriores
        todas = request.app.state.config.TOOL_SERVER_CONNECTIONS
    for c in todas or []:
        c = c if isinstance(c, dict) else c.model_dump()
        if (c.get('info') or {}).get('id') == 'bookstack' and c.get('url', '').startswith(('https://', 'http://')) and c['url'].rstrip('/').endswith('/mcp'):
            return c['url'].rstrip('/'), c.get('key') or ''
    return None, None


class Tools:
    async def ver_captura(
        self, page_id: int, index: int = 0, __user__: dict = None, __metadata__: dict = None, __request__=None
    ) -> str:
        """
        Muestra una captura de una página de BookStack para poder describir lo que se ve en ella.
        Úsala cuando la persona pregunte qué aparece en una captura o haga falta leer un dato de la imagen.
        :param page_id: id de la página de BookStack (el que devuelven search o read_page).
        :param index: número de la captura en la página, empezando por 0 (el orden de read_page).
        """
        url, clave = await conexion(__request__)
        if not url:
            return 'No encuentro la conexión «bookstack» en Open WebUI: no puedo ver la captura.'
        user, meta = __user__ or {}, __metadata__ or {}
        cab = {'Authorization': f'Bearer {clave}', 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream'}
        for k, h in CABECERAS.items():
            if user.get(k):
                # El nombre puede llevar tildes, que no caben en una cabecera: va codificado, como lo envía Open WebUI.
                cab[h] = quote(str(user[k]), safe=' ') if k == 'name' else str(user[k])
        if meta.get('chat_id'):
            cab[CHAT] = str(meta['chat_id'])
        if meta.get('message_id'):
            cab[MENSAJE] = str(meta['message_id'])
        try:
            pid, idx = int(page_id), int(index)
            if pid < 1 or idx < 0:
                raise ValueError
        except (TypeError, ValueError):
            return 'Parámetros inválidos: page_id debe ser un entero positivo e index un entero >= 0.'
        cuerpo = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                  'params': {'name': 'get_image', 'arguments': {'page_id': pid, 'index': idx}}}
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30), trust_env=False) as http:
                async with http.post(url, json=cuerpo, headers=cab, allow_redirects=False) as r:
                    if r.status != 200:
                        return f'El MCP de BookStack respondió HTTP {r.status}: no puedo ver la captura.'
                    texto = (await leer(r, MAX_RESPUESTA)).decode('utf-8', 'replace')
        except Exception as e:
            log.warning('Capturas de BookStack: %s', type(e).__name__)
            return 'No he podido conectar con el MCP de BookStack para ver la captura.'
        # Streamable HTTP: JSON directo o uno o varios eventos SSE «data: {...}»
        candidatos = [l[6:] for l in texto.splitlines() if l.startswith('data: ')] or [texto]
        res = None
        for c in candidatos:
            try:
                obj = json.loads(c)
            except ValueError:
                continue
            if isinstance(obj, dict) and ('result' in obj or 'error' in obj):
                res = obj
                break
        if res is None:
            return 'Respuesta no válida del MCP de BookStack.'
        if res.get('error'):
            return 'El MCP de BookStack no ha devuelto la captura: ' + str(res['error'].get('message', ''))[:300]
        partes = (res.get('result') or {}).get('content') or []
        img = next((p for p in partes if p.get('type') == 'image' and p.get('mimeType') in TIPOS), None)
        if not img or len(img.get('data', '')) > MAX_BYTES * 4 // 3 + 4 or not re.fullmatch(r'[A-Za-z0-9+/]+={0,2}', img.get('data', '')):
            aviso = next((p.get('text', '') for p in partes if p.get('type') == 'text'), '')
            return 'No hay captura que enseñar. ' + aviso[:500]
        # Open WebUI 0.8.x pasa al modelo, como imagen, una respuesta que empiece por data:image/
        return f"data:{img['mimeType']};base64,{img['data']}"
