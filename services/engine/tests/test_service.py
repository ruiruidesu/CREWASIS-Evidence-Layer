"""The stateless analysis service used by the platform's worker."""

import json
import socket
import urllib.request
from pathlib import Path
from types import SimpleNamespace

import anthropic
import httpx2
import pytest
from fastapi.testclient import TestClient

import service.main as service
from scripts import llm, safe_http

ROOT = Path(__file__).resolve().parent.parent
RIDGE = ROOT / "projects" / "ridge-wallet"
TOKEN = "t" * 32
AUTH = {"X-Engine-Token": TOKEN}


def _load(rel):
    return json.loads((RIDGE / rel).read_text())


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setenv("ENGINE_TOKEN", TOKEN)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.setattr(safe_http, "install", lambda: None)
    with TestClient(service.app, raise_server_exceptions=False) as c:
        yield c


@pytest.fixture
def ridge():
    return {
        "brand": "Ridge Wallet", "category": "Minimalist EDC Wallet (DTC)", "action": "Test durability",
        "topic": "ridge_wallet", "evidence": _load("data/evidence.json"), "drivers": _load("data/drivers.json"),
        "peers": [p["competitor"] for p in _load("fixtures/peer_config.json")["peers"]],
        "candidates": [{"id": f"r{i}", "action": r["action"], "evidence_ids": r["evidence_ids"]}
                       for i, r in enumerate(_load("data/recommendations.json")["recommendations"])],
    }


def test_refuses_to_start_without_a_real_token(monkeypatch):
    monkeypatch.setenv("ENGINE_TOKEN", "short")
    with pytest.raises(RuntimeError):
        with TestClient(service.app):
            pass


@pytest.mark.parametrize("path", ["collect/pricing", "collect/reviews", "collect/cadence", "drivers", "recommendations", "analyze"])
def test_every_route_needs_the_token(client, path):
    assert client.post(f"/v1/{path}", json={}).status_code == 401
    assert client.post(f"/v1/{path}", json={}, headers={"X-Engine-Token": "wrong"}).status_code == 401


def test_analyze_scores_match_the_original_api(client, ridge):
    from api.main import get_recommendations
    original = {r["action"]: r for r in get_recommendations(source="real", project="ridge-wallet")["recommendations"]}
    ridge["cadence"] = _load("data/peer_review_cadence.json")
    body = client.post("/v1/analyze", json=ridge, headers=AUTH).json()
    assert body["iterations"] == 10_000 and len(body["candidates"]) == 3
    for sent, got in zip(ridge["candidates"], body["candidates"]):
        want = original[sent["action"]]
        assert got["simulation"]["expected"] == want["expected_lift"]
        assert got["simulation"]["range_80"] == list(want["range_80"])
        assert got["simulation"]["downside"] == want["downside"]
        assert got["confidence"] == want["confidence"]
        assert got["imputed_inputs"] == want["imputed_inputs"]


def test_analyze_reports_imputed_input_and_undeclared_stage(client, ridge):
    ridge["drivers"] = []
    body = client.post("/v1/analyze", json=ridge, headers=AUTH).json()
    assert body["imputed_inputs"] == ["audience_relevance"]
    assert body["trend_stage"] is None


def test_model_steps_say_when_no_key_is_configured(client, ridge):
    payload = {k: ridge[k] for k in ("brand", "category", "action", "evidence", "drivers", "peers")}
    for path in ("drivers", "recommendations"):
        res = client.post(f"/v1/{path}", json=payload, headers=AUTH)
        assert res.status_code == 503
        assert res.json()["code"] == "llm_not_configured" and res.json()["retryable"] is False


def _collect_body(**extra):
    return {"brand": "Acme", "websiteUrl": "https://acme.com/shop",
            "peers": [{"competitor": "rival", "websiteUrl": "rival.com"}, {"competitor": "nosite"}], **extra}


def test_pricing_refreshes_its_record_and_reports_coverage(client, monkeypatch):
    def store(domain, name):
        items = [] if name == "rival" else [{"title": "Thing", "min_price": 5.0, "max_price": 6.0}]
        return {"name": name, "domain": domain, "total_products": len(items), "best_sellers": items}
    monkeypatch.setattr(service, "inspect_store", store)
    first = client.post("/v1/collect/pricing", json=_collect_body(), headers=AUTH).json()
    again = client.post("/v1/collect/pricing", json=_collect_body(evidence=first["evidence"]), headers=AUTH).json()
    assert len(first["evidence"]) == len(again["evidence"]) == 1
    assert {c["name"]: c["collected"] for c in again["coverage"]} == {"Acme": True, "rival": False, "nosite": False}


def test_pricing_without_any_price_adds_no_evidence(client, monkeypatch):
    monkeypatch.setattr(service, "inspect_store", lambda d, n: {"name": n, "domain": d, "total_products": 0, "best_sellers": []})
    assert client.post("/v1/collect/pricing", json=_collect_body(), headers=AUTH).json()["evidence"] == []


@pytest.mark.parametrize("url", ["http://127.0.0.1", "localhost", "169.254.169.254", "https://user@evil.com", "acme.com:6379", "file:///etc/passwd", "redis"])
def test_collect_rejects_addresses_that_are_not_websites(client, url):
    res = client.post("/v1/collect/pricing", json=_collect_body(websiteUrl=url), headers=AUTH)
    assert res.status_code == 422, url


@pytest.mark.parametrize("ip", ["127.0.0.1", "10.0.0.5", "169.254.169.254", "192.168.1.1", "100.64.0.1", "::1", "fd00::1", "::ffff:10.0.0.5"])
def test_public_name_pointing_at_a_private_address_is_blocked(monkeypatch, ip):
    family = socket.AF_INET6 if ":" in ip else socket.AF_INET
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: [(family, socket.SOCK_STREAM, 6, "", (ip, 443))])
    monkeypatch.setattr(socket, "socket", lambda *a: pytest.fail("connected to a private address"))
    with pytest.raises(OSError):
        safe_http.build_opener().open("https://innocent.example.com/", timeout=2)


def test_only_web_urls_can_be_opened():
    with pytest.raises(urllib.request.URLError):
        safe_http.build_opener().open("file:///etc/hosts")


class _FakeAnthropic:
    def __init__(self, response=None, error=None):
        self.messages, self._response, self._error = self, response, error

    def create(self, **kwargs):
        self.kwargs = kwargs
        if self._error:
            raise self._error
        return self._response


def _call(fake):
    tool = {"name": "x", "input_schema": {"type": "object", "properties": {"a": {"type": "array", "items": {"type": "object"}}}}}
    return llm.AnthropicClient(fake).messages.create(model="m", messages=[], tools=[tool], tool_choice={"type": "tool"})


def test_llm_adapter_uses_structured_output():
    fake = _FakeAnthropic(SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text='{"a": []}')]))
    assert _call(fake).content[0].input == {"a": []}
    schema = fake.kwargs["output_config"]["format"]["schema"]
    assert schema["additionalProperties"] is False and schema["properties"]["a"]["items"]["additionalProperties"] is False
    assert "tool_choice" not in fake.kwargs


@pytest.mark.parametrize("status,cls,want", [
    (401, anthropic.AuthenticationError, llm.LLMNotConfigured), (429, anthropic.RateLimitError, llm.LLMUnavailable),
    (529, anthropic.InternalServerError, llm.LLMUnavailable), (400, anthropic.BadRequestError, llm.LLMRejected)])
def test_llm_errors_are_sorted_into_retry_or_not(status, cls, want):
    response = httpx2.Response(status, request=httpx2.Request("POST", "https://api.anthropic.com"))
    with pytest.raises(want):
        _call(_FakeAnthropic(error=cls("x", response=response, body=None)))


@pytest.mark.parametrize("stop,text", [("refusal", ""), ("max_tokens", '{"a"'), ("end_turn", "not json")])
def test_llm_unusable_answers_are_rejected(stop, text):
    with pytest.raises(llm.LLMRejected):
        _call(_FakeAnthropic(SimpleNamespace(stop_reason=stop, content=[SimpleNamespace(type="text", text=text)])))
