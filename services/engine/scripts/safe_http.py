"""Outbound HTTP for the collectors, restricted to public web hosts.

Storefront domains are typed in by customers. Fetching them as-is from a
server would let anyone probe the private network the server sits in (cloud
metadata, databases, this service itself). Every connection therefore resolves
the name once, refuses any non-public address, and connects to that same
address, so a DNS answer that changes between check and use gains nothing.
Redirects go through the same path because each hop opens a new connection.
"""

import functools
import http.client
import io
import ipaddress
import re
import socket
import threading
import time
import urllib.request
from contextlib import contextmanager
from urllib.response import addinfourl

MAX_BYTES = 8 * 1024 * 1024
MAX_SECONDS = 30
_NAT64 = ipaddress.ip_network("64:ff9b::/96")  # Counts as global but reaches private IPv4.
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
        address = ipaddress.ip_address(info[4][0].split("%")[0])
        if not address.is_global or address in _NAT64:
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


class _Fetch:
    """One request with a limit on its whole duration.

    Socket timeouts restart with every byte received, so a server that sends
    one byte every few seconds could hold a thread for hours. When the time is
    up this shuts the connection down, which ends whatever read is waiting.
    """

    def __init__(self, seconds: float):
        self.expired = False
        self._sockets: list = []
        self._lock = threading.Lock()
        self._timer = threading.Timer(seconds, self._expire)
        self._timer.daemon = True

    def __enter__(self):
        self._timer.start()
        return self

    def __exit__(self, *_exc):
        self._timer.cancel()

    def watch(self, sock):
        with self._lock:
            self._sockets.append(sock)
            if self.expired:
                self._shut(sock)
        return sock

    def _expire(self):
        with self._lock:
            self.expired = True
            for sock in self._sockets:
                self._shut(sock)

    @staticmethod
    def _shut(sock):
        try:
            # The plain socket's method: SSLSocket.shutdown would also drop its TLS state mid-read.
            socket.socket.shutdown(sock, socket.SHUT_RDWR)
        except OSError:
            pass


class _HTTPConnection(http.client.HTTPConnection):
    def __init__(self, *args, fetch: _Fetch, **kwargs):
        super().__init__(*args, **kwargs)
        self._fetch = fetch

    def connect(self):
        self.sock = self._fetch.watch(_connect(self.host, self.port, self.timeout))


class _HTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, *args, fetch: _Fetch, **kwargs):
        super().__init__(*args, **kwargs)
        self._fetch = fetch

    def connect(self):
        raw = _connect(self.host, self.port, self.timeout)
        # Watched before the handshake, which a hostile server can also drag out.
        self.sock = self._fetch.watch(
            self._context.wrap_socket(raw, server_hostname=self.host, do_handshake_on_connect=False))
        self.sock.do_handshake()


def _fetch(handler, connection, req, **options):
    left = getattr(_job, "ends", float("inf")) - time.monotonic()
    if left <= 0:
        raise TimeoutError("no time left for more requests")
    with _Fetch(min(MAX_SECONDS, left)) as fetch:
        try:
            response = handler.do_open(functools.partial(connection, fetch=fetch), req, **options)
            body = response.read(MAX_BYTES + 1)
            response.close()
        except Exception as exc:
            if fetch.expired:
                raise TimeoutError("the website took too long to answer") from exc
            raise
        if fetch.expired:  # A cut connection can look like a normal end of the page.
            raise TimeoutError("the website took too long to answer")
    if response.code in (401, 403, 429):
        getattr(_job, "refused", set()).add(req.host.lower())
    if len(body) > MAX_BYTES:
        raise OSError("response is too large")
    wrapped = addinfourl(io.BytesIO(body), response.headers, response.url, response.code)
    wrapped.msg = response.reason
    return wrapped


class _HTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return _fetch(self, _HTTPConnection, req)


class _HTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return _fetch(self, _HTTPSConnection, req, context=self._context)


_job = threading.local()


@contextmanager
def time_limit(seconds: float):
    """Requests made by this thread inside the block fail once the time is used up."""
    _job.ends, _job.refused = time.monotonic() + seconds, set()
    try:
        yield
    finally:
        del _job.ends, _job.refused


def refused(domain: str) -> bool:
    """Whether this website turned a request of the current job away (401, 403 or 429)."""
    return any(host.removeprefix("www.") == domain.removeprefix("www.") for host in getattr(_job, "refused", ()))


def build_opener() -> urllib.request.OpenerDirector:
    # An empty ProxyHandler: an environment proxy would connect on our behalf
    # and skip the address check. Only http(s) handlers are installed, so
    # file:// and ftp:// URLs (also via redirect) have nothing to open them.
    opener = urllib.request.OpenerDirector()
    for handler in (
        urllib.request.ProxyHandler({}), _HTTPHandler(), _HTTPSHandler(),
        urllib.request.HTTPRedirectHandler(), urllib.request.HTTPDefaultErrorHandler(),
        urllib.request.HTTPErrorProcessor(), urllib.request.UnknownHandler(),
    ):
        opener.add_handler(handler)
    return opener


def install() -> None:
    """Make every urllib.request.urlopen() in this process go through the check."""
    urllib.request.install_opener(build_opener())
