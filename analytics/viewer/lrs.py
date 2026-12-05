"""Lectura xAPI desde servidor, con paginación y recursos acotados.

No aplica filtros temporales del LRS: el visor debe seleccionar partidas después
de recuperar sus eventos. Conserva los IDs y las repeticiones para que la capa de
transformación pueda deduplicar statements sin eliminar acciones legítimas.
"""

from __future__ import annotations

import base64
import http.client
import ipaddress
import json
import math
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request


class LRSError(RuntimeError):
    """Error de lectura o límite alcanzado; su mensaje no contiene datos del LRS."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise LRSError("El LRS intentó una redirección; la consulta se ha detenido.")


def _positive_number(value, name):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise LRSError(f"Configuración LRS inválida: {name} debe ser positivo.")
    if not math.isfinite(value) or value <= 0:
        raise LRSError(f"Configuración LRS inválida: {name} debe ser positivo.")
    return value


def _positive_integer(value, name):
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise LRSError(f"Configuración LRS inválida: {name} debe ser un entero positivo.")
    return value


def _parse_url(url):
    if not isinstance(url, str) or not url or len(url) > 8192:
        raise LRSError("URL del LRS inválida.")
    if any(ord(char) <= 32 or ord(char) == 127 for char in url) or "\\" in url:
        raise LRSError("URL del LRS inválida.")
    try:
        parsed = urllib.parse.urlsplit(url)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError:
        raise LRSError("URL del LRS inválida.") from None
    if (
        parsed.scheme not in ("http", "https")
        or not hostname
        or "%" in hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.fragment
    ):
        raise LRSError("URL del LRS inválida.")
    path = parsed.path
    if "%" in path or "//" in path or any(part in (".", "..") for part in path.split("/")):
        raise LRSError("Ruta del LRS inválida.")
    if parsed.scheme == "http":
        try:
            loopback = ipaddress.ip_address(hostname).is_loopback
        except ValueError:
            loopback = hostname.lower() == "localhost"
        if not loopback and hostname.lower() != "lrs":
            raise LRSError("El LRS remoto requiere HTTPS; HTTP solo se permite en local o en Compose.")
    origin = (parsed.scheme, hostname.lower(), port or (443 if parsed.scheme == "https" else 80))
    return parsed, origin


class LRSClient:
    """Cliente de solo lectura para una URL base xAPI (por ejemplo, /xapi).

    Los límites son deliberadamente explícitos. Si falta alguna página o se
    supera un límite, falla la consulta completa: nunca devuelve una muestra
    truncada como si fuese el resultado completo.
    """

    def __init__(
        self,
        endpoint,
        key,
        secret,
        *,
        timeout=10,
        page_size=1000,
        max_pages=100,
        max_events=100_000,
        max_response_bytes=8 * 1024 * 1024,
        max_total_bytes=32 * 1024 * 1024,
        max_total_seconds=30,
    ):
        parsed, self._origin = _parse_url(endpoint)
        if parsed.query:
            raise LRSError("La URL base del LRS no debe contener parámetros.")
        if (
            not isinstance(key, str)
            or not isinstance(secret, str)
            or not key
            or not secret
            or ":" in key
            or any(char in key + secret for char in ("\r", "\n"))
        ):
            raise LRSError("La configuración de autenticación del LRS es inválida o está incompleta.")
        self.timeout = _positive_number(timeout, "timeout")
        self.max_total_seconds = _positive_number(max_total_seconds, "max_total_seconds")
        self.page_size = _positive_integer(page_size, "page_size")
        if self.page_size > 1000:
            raise LRSError("Configuración LRS inválida: page_size no puede superar 1000.")
        self.max_pages = _positive_integer(max_pages, "max_pages")
        self.max_events = _positive_integer(max_events, "max_events")
        self.max_response_bytes = _positive_integer(max_response_bytes, "max_response_bytes")
        self.max_total_bytes = _positive_integer(max_total_bytes, "max_total_bytes")
        path = parsed.path.rstrip("/")
        self._statements_path = path if path.endswith("/statements") else path + "/statements"
        self._statements_url = urllib.parse.urlunsplit(
            (parsed.scheme, parsed.netloc, self._statements_path, "", "")
        )
        auth = base64.b64encode(f"{key}:{secret}".encode("utf-8")).decode("ascii")
        self._headers = {
            "Authorization": "Basic " + auth,
            "X-Experience-API-Version": "1.0.3",
            "Accept": "application/json",
            "Accept-Encoding": "identity",
        }
        # No proxy heredado del entorno ni redirecciones con credenciales.
        self._opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            _NoRedirect(),
            urllib.request.HTTPSHandler(context=ssl.create_default_context()),
        )

    def _validate_page_url(self, url):
        parsed, origin = _parse_url(url)
        path = parsed.path.rstrip("/")
        more_path = self._statements_path + "/more"
        if origin != self._origin or not (
            path == self._statements_path or path == more_path or path.startswith(more_path + "/")
        ):
            raise LRSError("La paginación del LRS apunta fuera del origen o ruta permitidos.")
        return url

    def _remaining_seconds(self, deadline):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise LRSError("Se ha superado el límite de tiempo total de consulta al LRS.")
        return remaining

    def _read_body(self, response, remaining_bytes, deadline):
        content_type = response.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if content_type != "application/json":
            raise LRSError("El LRS devolvió un tipo de respuesta inesperado.")
        encoding = response.headers.get("Content-Encoding", "identity").strip().lower()
        if encoding not in ("", "identity"):
            raise LRSError("El LRS devolvió una codificación de respuesta no admitida.")
        length = response.headers.get("Content-Length")
        if length is not None:
            try:
                length = int(length)
            except (TypeError, ValueError):
                raise LRSError("El LRS devolvió una longitud de respuesta inválida.") from None
            if length < 0:
                raise LRSError("El LRS devolvió una longitud de respuesta inválida.")
            if length > self.max_response_bytes:
                raise LRSError("Se ha superado el límite de bytes por página del LRS.")
            if length > remaining_bytes:
                raise LRSError("Se ha superado el límite de bytes totales del LRS.")
        limit = min(self.max_response_bytes, remaining_bytes)
        reader = getattr(response, "read1", response.read)
        body = bytearray()
        while True:
            self._remaining_seconds(deadline)
            chunk = reader(min(64 * 1024, limit - len(body) + 1))
            self._remaining_seconds(deadline)
            if not chunk:
                break
            body.extend(chunk)
            if len(body) > limit:
                if len(body) > remaining_bytes:
                    raise LRSError("Se ha superado el límite de bytes totales del LRS.")
                raise LRSError("Se ha superado el límite de bytes por página del LRS.")
        if length is not None and len(body) != length:
            raise LRSError("El LRS devolvió una respuesta incompleta o de longitud incorrecta.")
        return bytes(body)

    def _fetch_page(self, url, remaining_bytes, deadline):
        request = urllib.request.Request(url, headers=self._headers, method="GET")
        timeout = min(self.timeout, self._remaining_seconds(deadline))
        try:
            with self._opener.open(request, timeout=timeout) as response:
                if response.getcode() != 200:
                    raise LRSError("El LRS devolvió un estado HTTP inesperado.")
                self._validate_page_url(response.geturl())
                body = self._read_body(response, remaining_bytes, deadline)
        except urllib.error.HTTPError as error:
            code = error.code
            error.close()
            raise LRSError(f"El LRS devolvió HTTP {code}; no se pudo completar la consulta.") from None
        except (urllib.error.URLError, OSError, TimeoutError, ValueError, http.client.HTTPException):
            raise LRSError("No se pudo completar la conexión con el LRS.") from None
        try:
            def reject_constant(_value):
                raise ValueError
            page = json.loads(body.decode("utf-8-sig"), parse_constant=reject_constant)
        except (ValueError, UnicodeError, RecursionError):
            raise LRSError("El LRS devolvió un documento JSON inválido.") from None
        if not isinstance(page, dict) or not isinstance(page.get("statements"), list):
            raise LRSError("La página del LRS no contiene una lista de statements válida.")
        if any(not isinstance(statement, dict) for statement in page["statements"]):
            raise LRSError("La página del LRS contiene statements inválidos.")
        if not isinstance(page.get("more", ""), str):
            raise LRSError("La página del LRS contiene un cursor de paginación inválido.")
        self._remaining_seconds(deadline)
        return page, len(body)

    def fetch_statements(self) -> list[dict]:
        """Recupera todas las páginas admitidas o falla sin devolver datos parciales."""
        deadline = time.monotonic() + self.max_total_seconds
        query = urllib.parse.urlencode({"limit": self.page_size, "ascending": "true"})
        url = self._statements_url + "?" + query
        visited = set()
        statements = []
        total_bytes = 0
        pages = 0
        while url:
            self._remaining_seconds(deadline)
            if pages >= self.max_pages:
                raise LRSError("Se ha superado el límite de páginas del LRS.")
            self._validate_page_url(url)
            if url in visited:
                raise LRSError("El LRS ha repetido un cursor de paginación; la consulta se ha detenido.")
            visited.add(url)
            page, size = self._fetch_page(url, self.max_total_bytes - total_bytes, deadline)
            total_bytes += size
            pages += 1
            if len(statements) + len(page["statements"]) > self.max_events:
                raise LRSError("Se ha superado el límite de eventos del LRS.")
            statements.extend(page["statements"])
            more = page.get("more", "")
            if more:
                # Validar también la referencia sin normalizar: urljoin eliminaría
                # segmentos '..' o controles que no deben aceptarse de un cursor.
                if len(more) > 8192 or any(ord(char) <= 32 or ord(char) == 127 for char in more) or "\\" in more:
                    raise LRSError("El cursor de paginación del LRS es inválido.")
                try:
                    raw_path = urllib.parse.urlsplit(more).path
                    if "%" in raw_path or any(part in (".", "..") for part in raw_path.split("/")):
                        raise LRSError("La ruta de paginación del LRS es inválida.")
                    url = self._validate_page_url(urllib.parse.urljoin(url, more))
                except ValueError:
                    raise LRSError("El cursor de paginación del LRS es inválido.") from None
            else:
                url = ""
        return statements
