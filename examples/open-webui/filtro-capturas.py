"""
title: Capturas para BookStack
description: Entrega al MCP de BookStack las capturas adjuntas en el chat, para poder subirlas a la wiki cuando la persona acepte el cambio.
version: 1.0.3
"""
# Actúa solo en el modelo «Asistente BookStack».
# Envía cada imagen del chat al MCP, con la misma clave que ya usa la conexión, y le dice al modelo su número (adjunto:N).
# Antes la abre y la vuelve a dibujar desde sus píxeles: no pasa nada de lo que el archivo original llevara dentro
# (metadatos, ubicación, datos añadidos o código). El MCP la comprueba otra vez por su cuenta.
# Dice quién la envía igual que Open WebUI: con FORWARD_USER_INFO_HEADER_JWT_SECRET, en un JWT firmado; sin él, con su correo.
# No guarda nada ni sube nada a BookStack: eso lo hace el MCP, y solo si la persona acepta. Si falla, el chat sigue igual.
import asyncio
import base64
from collections import OrderedDict
import hashlib
import io
import json
import logging
import time

import aiohttp
import jwt
from open_webui import env
from PIL import Image, ImageOps

log = logging.getLogger(__name__)
CORREO = getattr(env, 'FORWARD_USER_INFO_HEADER_USER_EMAIL', 'X-OpenWebUI-User-Email')
JWT = getattr(env, 'FORWARD_USER_INFO_HEADER_JWT', 'X-OpenWebUI-User-Jwt')
JWT_SECRETO = getattr(env, 'FORWARD_USER_INFO_HEADER_JWT_SECRET', None)
JWT_VIGENCIA_S = getattr(env, 'FORWARD_USER_INFO_HEADER_JWT_EXPIRES_SECONDS', 300)
CHAT = getattr(env, 'FORWARD_SESSION_INFO_HEADER_CHAT_ID', 'X-OpenWebUI-Chat-Id')
MAX_BYTES = 8 * 1024 * 1024
MAX_PIXELES = 50_000_000  # se mira en la cabecera, antes de descomprimir
LADO = 4096  # una captura mayor se reduce
MAX_CAPTURAS = 60  # por petición: las que admite el MCP en un chat
PRESUPUESTO_TOTAL_S = 18.0  # plazo total por mensaje para no bloquear el chat si el MCP tarda
PLAZO_POR_CAPTURA_S = 10.0  # plazo máximo por captura individual
CACHE_MAX = 512
CACHE_TTL_S = 3600.0
# Abrir una imagen de 50 millones de píxeles ocupa cientos de MB: de dos en dos, aunque escriban muchas personas a la vez.
TURNO = asyncio.Semaphore(2)
# Recuerda capturas ya entregadas en este proceso: (correo, chat, sha256) -> (n, instante).
_CACHE: OrderedDict[tuple[str, str, str], tuple[int, float]] = OrderedDict()


def _cache_get(clave_cache: tuple[str, str, str]) -> int | None:
    item = _CACHE.get(clave_cache)
    if not item:
        return None
    n, ts = item
    if time.monotonic() - ts > CACHE_TTL_S:
        _CACHE.pop(clave_cache, None)
        return None
    _CACHE.move_to_end(clave_cache)
    return n


def _cache_put(clave_cache: tuple[str, str, str], n: int) -> None:
    _CACHE[clave_cache] = (n, time.monotonic())
    _CACHE.move_to_end(clave_cache)
    while len(_CACHE) > CACHE_MAX:
        _CACHE.popitem(last=False)


def identidad(user):
    """Cabecera que dice quién envía la captura. Si hay secreto y no se puede firmar, falla: nunca se pasa al correo sin firmar."""
    correo = user['email'].strip().lower()
    if not JWT_SECRETO:
        return {CORREO: correo}
    ahora = int(time.time())
    datos = {
        'sub': str(user.get('id') or ''),
        'email': correo,
        'name': str(user.get('name') or ''),
        'role': str(user.get('role') or ''),
        'iss': 'open-webui',
        'iat': ahora,
        'exp': ahora + JWT_VIGENCIA_S,
    }
    return {JWT: jwt.encode(datos, JWT_SECRETO, algorithm='HS256')}


def redibujar(datos):
    """PNG nuevo hecho solo con los píxeles; JPEG si es una foto que en PNG no cabría. Lanza un error si no es una imagen normal."""
    with Image.open(io.BytesIO(datos), formats=('PNG', 'JPEG', 'WEBP', 'GIF')) as im:
        if im.width * im.height > MAX_PIXELES:
            raise ValueError('demasiado grande')
        im.load()
        im = ImageOps.exif_transpose(im)  # las fotos del móvil dicen aparte cómo girarlas
        transparente = 'A' in im.getbands() or 'transparency' in im.info
        im = im.convert('RGBA' if transparente else 'RGB')
    im.thumbnail((LADO, LADO))
    limpia = Image.frombytes(im.mode, im.size, im.tobytes())
    sale = io.BytesIO()
    limpia.save(sale, 'PNG')
    if sale.tell() <= MAX_BYTES:
        return 'image/png', sale.getvalue()
    sale = io.BytesIO()
    limpia.convert('RGB').save(sale, 'JPEG', quality=88)
    return 'image/jpeg', sale.getvalue()


async def leer(respuesta, maximo):
    """Cuerpo de la respuesta, cortando en cuanto pasa del máximo: no se confía en Content-Length."""
    datos = bytearray()
    async for trozo in respuesta.content.iter_chunked(65536):
        datos += trozo
        if len(datos) > maximo:
            raise ValueError('respuesta demasiado grande')
    return bytes(datos)


async def conexion(request):
    """Dirección y clave del MCP: las de la conexión «bookstack» de Open WebUI, sin copiarlas aquí."""
    try:
        from open_webui.models.config import Config

        todas = await Config.get('tool_server.connections', [])
    except Exception:  # versiones anteriores
        todas = request.app.state.config.TOOL_SERVER_CONNECTIONS
    for c in todas or []:
        c = c if isinstance(c, dict) else c.model_dump()
        if (c.get('info') or {}).get('id') == 'bookstack' and c.get('url', '').startswith(('https://', 'http://')) and c['url'].rstrip('/').endswith('/mcp'):
            return c['url'].rstrip('/')[: -len('/mcp')] + '/adjuntos', c.get('key') or ''
    return None, None


class Filter:
    async def inlet(self, body: dict, __user__: dict = None, __metadata__: dict = None, __request__=None) -> dict:
        try:
            await self.entregar(body, __user__ or {}, (__metadata__ or {}).get('chat_id') or '', __request__)
        except Exception as e:
            log.warning('Capturas para BookStack: no se han podido entregar (%s)', type(e).__name__)
        return body

    async def entregar(self, body, user, chat, request):
        mensajes = [m for m in body.get('messages', []) if m.get('role') == 'user' and isinstance(m.get('content'), list)]
        if not chat or not user.get('email') or not any(p.get('type') == 'image_url' for m in mensajes for p in m['content']):
            return
        url, clave = await conexion(request)
        if not url:
            return
        limite = time.monotonic() + PRESUPUESTO_TOTAL_S
        quedan = MAX_CAPTURAS
        async with aiohttp.ClientSession(trust_env=False) as http:
            for m in mensajes:
                contenido = m['content']
                partes = []
                for idx, p in enumerate(contenido):
                    partes.append(p)
                    if p.get('type') != 'image_url':
                        continue
                    # Si un turno anterior ya etiquetó esta imagen, no duplicamos la etiqueta ni la reenviamos.
                    sig = contenido[idx + 1] if idx + 1 < len(contenido) else None
                    if (
                        isinstance(sig, dict)
                        and sig.get('type') == 'text'
                        and str(sig.get('text', '')).startswith('[La captura anterior es adjunto:')
                    ):
                        continue
                    if quedan <= 0:
                        continue
                    quedan -= 1
                    restante = limite - time.monotonic()
                    if restante <= 0.5:
                        log.warning('Capturas para BookStack: plazo total agotado, se omiten capturas restantes')
                        continue
                    n = await self.enviar(http, url, clave, user, chat, p, min(PLAZO_POR_CAPTURA_S, restante))
                    if n:
                        partes.append({'type': 'text', 'text': f'[La captura anterior es adjunto:{n}]'})
                m['content'] = partes

    async def enviar(self, http, url, clave, user, chat, parte, plazo_s):
        dato = parte.get('image_url')
        dato = dato.get('url', '') if isinstance(dato, dict) else str(dato or '')
        if not dato.startswith('data:image/') or ';base64,' not in dato or len(dato) > MAX_BYTES * 4:
            return None
        clave_cache = (user['email'].strip().lower(), chat, hashlib.sha256(dato.encode('ascii', 'ignore')).hexdigest())
        cached = _cache_get(clave_cache)
        if cached is not None:
            return cached
        try:
            async with TURNO:
                tipo, datos = await asyncio.to_thread(redibujar, base64.b64decode(dato.split(';base64,', 1)[1]))
        except Exception as e:
            log.warning('Capturas para BookStack: imagen descartada (%s)', type(e).__name__)
            return None
        try:
            cabeceras = {'Authorization': f'Bearer {clave}', 'Content-Type': tipo, CHAT: chat, **identidad(user)}
            timeout = aiohttp.ClientTimeout(total=plazo_s)
            async with http.post(url, data=datos, headers=cabeceras, allow_redirects=False, timeout=timeout) as r:
                if r.status != 200:
                    log.warning('Capturas para BookStack: el MCP respondió HTTP %s', r.status)
                    return None
                n = int(json.loads(await leer(r, 4096))['n'])
                _cache_put(clave_cache, n)
                return n
        except Exception as e:
            log.warning('Capturas para BookStack: error al enviar imagen (%s)', type(e).__name__)
            return None
