"""Hostile websites must not be able to hold the service up."""

import socket
import threading
import time
import urllib.error

import pytest

from scripts import safe_http
from scripts.collect_reviews import _extract_myshopify_domain, clean_html


def _site(monkeypatch, handler):
    """A real local server that every hostname leads to."""
    server = socket.create_server(("127.0.0.1", 0))

    def serve():
        try:
            conn, _ = server.accept()
            conn.recv(4096)
            handler(conn)
            conn.close()
        except OSError:
            pass  # The client hung up, which is the point.

    threading.Thread(target=serve, daemon=True).start()
    monkeypatch.setattr(safe_http, "_connect", lambda _h, _p, t: socket.create_connection(server.getsockname(), t))
    return server


def _drip(start: bytes):
    def handler(conn):
        conn.sendall(start)
        for _ in range(100):
            conn.sendall(b"a")
            time.sleep(0.1)
    return handler


@pytest.mark.parametrize("start", [
    b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n",
    b"HTTP/1.1 200 OK\r\n\r\n",
    b"HTTP/1.1 200 OK\r\nX-Slow: ",
], ids=["body", "body without length", "headers"])
def test_a_slow_drip_ends_at_the_total_limit(monkeypatch, start):
    monkeypatch.setattr(safe_http, "MAX_SECONDS", 0.6)
    with _site(monkeypatch, _drip(start)):
        began = time.monotonic()
        with pytest.raises((TimeoutError, urllib.error.URLError)):
            safe_http.build_opener().open("http://shop.example/", timeout=5)
        assert time.monotonic() - began < 3


def test_a_slow_tls_handshake_ends_at_the_total_limit(monkeypatch):
    monkeypatch.setattr(safe_http, "MAX_SECONDS", 0.6)
    with _site(monkeypatch, _drip(b"\x16\x03\x03\x40\x00")):
        began = time.monotonic()
        with pytest.raises((TimeoutError, urllib.error.URLError)):
            safe_http.build_opener().open("https://shop.example/", timeout=5)
        assert time.monotonic() - began < 3


def test_a_normal_page_is_read_in_full(monkeypatch):
    page = b"x" * 300_000
    with _site(monkeypatch, lambda c: c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 300000\r\n\r\n" + page)):
        with safe_http.build_opener().open("http://shop.example/", timeout=5) as response:
            assert response.status == 200 and response.read() == page


def test_the_job_limit_covers_all_requests_together(monkeypatch):
    with safe_http.time_limit(0):
        with pytest.raises(TimeoutError):
            safe_http.build_opener().open("http://shop.example/")
    with _site(monkeypatch, lambda c: c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")):
        assert safe_http.build_opener().open("http://shop.example/", timeout=5).read() == b"ok"


def test_nat64_addresses_are_refused(monkeypatch):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *_a, **_k: [
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("64:ff9b::a00:1", 443, 0, 0))])
    with pytest.raises(safe_http.BlockedAddress):
        safe_http._public_address("shop.example", 443)


@pytest.mark.parametrize("page", ["a" * 2_000_000, "a-" * 1_000_000, "<" * 2_000_000, "<a" * 1_000_000])
def test_scanning_a_hostile_page_takes_linear_time(page):
    began = time.monotonic()
    _extract_myshopify_domain(page)
    clean_html(page)
    assert time.monotonic() - began < 5


def test_the_shop_domain_is_still_found():
    assert _extract_myshopify_domain('Shopify.shop = "ekster.myshopify.com";') == "ekster.myshopify.com"
    assert clean_html("<p>Great <b>wallet</b></p>") == "Great wallet"


@pytest.mark.parametrize("status,expected", [(429, True), (403, True), (404, False)])
def test_a_refusal_is_told_apart_from_missing_data(monkeypatch, status, expected):
    with safe_http.time_limit(5):
        with _site(monkeypatch, lambda c: c.sendall(f"HTTP/1.1 {status} X\r\nContent-Length: 0\r\n\r\n".encode())):
            with pytest.raises(urllib.error.HTTPError):
                safe_http.build_opener().open("http://www.shop.example/", timeout=5)
        assert safe_http.refused("shop.example") is expected
        assert not safe_http.refused("other.example")
    assert not safe_http.refused("shop.example")
