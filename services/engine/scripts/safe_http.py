"""Outbound HTTP for the collectors, restricted to public web hosts.

Storefront domains are typed in by customers. Fetching them as-is from a
server would let anyone probe the private network the server sits in (cloud
metadata, databases, this service itself). Every connection therefore resolves
the name once, refuses any non-public address, and connects to that same
address, so a DNS answer that changes between check and use gains nothing.
Redirects go through the same path because each hop opens a new connection.
"""

import http.client
import io
import ipaddress
import re
import socket
import urllib.request
from urllib.response import addinfourl

MAX_BYTES = 8 * 1024 * 1024
_HOST_RE = re.compile(r"^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$")


class BlockedAddress(OSError):
    """The host is not a public web host."""


def clean_domain(value: str) -> str:
    """'https://Ekster.com/shop' -> 'ekster.com'. Raises ValueError if it is
    not a plain public host name (no IPs, ports, credentials or localhost)."""
    host = re.sub(r"^https?://", "", value.strip().lower()).split("/")[0].split("?")[0]
    if not _HOST_RE.match(host):
        raise ValueError(f"not a valid website domain: {value!r}")
    return host


def _public_address(host: str, port: int) -> tuple:
    infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    if not infos:
        raise BlockedAddress(f"{host} did not resolve")
    for info in infos:
        if not ipaddress.ip_address(info[4][0].split("%")[0]).is_global:
            raise BlockedAddress(f"{host} resolves to a non-public address")
    return infos[0]


def _connect(host: str, port: int, timeout) -> socket.socket:
    if port not in (80, 443):
        raise BlockedAddress(f"port {port} is not allowed")
    family, kind, proto, _, addr = _public_address(host, port)
    sock = socket.socket(family, kind, proto)
    if isinstance(timeout, (int, float)):
        sock.settimeout(timeout)
    try:
        sock.connect(addr)
    except OSError:
        sock.close()
        raise
    return sock


class _HTTPConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = _connect(self.host, self.port, self.timeout)


class _HTTPSConnection(http.client.HTTPSConnection):
    def connect(self):
        raw = _connect(self.host, self.port, self.timeout)
        self.sock = self._context.wrap_socket(raw, server_hostname=self.host)


class _HTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(_HTTPConnection, req)


class _HTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_HTTPSConnection, req, context=self._context)


class _SizeLimit(urllib.request.BaseHandler):
    """Reads the body here so that an oversized one is refused, not buffered."""

    handler_order = 900  # before HTTPErrorProcessor

    def http_response(self, request, response):
        body = response.read(MAX_BYTES + 1)
        response.close()
        if len(body) > MAX_BYTES:
            raise OSError("response is too large")
        wrapped = addinfourl(io.BytesIO(body), response.headers, response.url, response.code)
        wrapped.msg = response.reason
        return wrapped

    https_response = http_response


def build_opener() -> urllib.request.OpenerDirector:
    # An empty ProxyHandler: an environment proxy would connect on our behalf
    # and skip the address check. Only http(s) handlers are installed, so
    # file:// and ftp:// URLs (also via redirect) have nothing to open them.
    opener = urllib.request.OpenerDirector()
    for handler in (
        urllib.request.ProxyHandler({}), _HTTPHandler(), _HTTPSHandler(), _SizeLimit(),
        urllib.request.HTTPRedirectHandler(), urllib.request.HTTPDefaultErrorHandler(),
        urllib.request.HTTPErrorProcessor(), urllib.request.UnknownHandler(),
    ):
        opener.add_handler(handler)
    return opener


def install() -> None:
    """Make every urllib.request.urlopen() in this process go through the check."""
    urllib.request.install_opener(build_opener())
