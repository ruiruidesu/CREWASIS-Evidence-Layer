"""Stateless analysis service, called only by the platform's job worker.

Every request carries the data it needs and gets results back; nothing is
stored here. Collection and the two model steps live behind the same token as
the offline analysis, and the frozen section 10/11 formulas are imported
unchanged from `intelligence/`.
"""

import functools
import hmac
import json
import os
import re
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from api.contracts import CompetitorObservation, Evidence, Recommendation, Signal
from intelligence.drivers import NEGATIVE_DRIVER_TYPES, VALID_DRIVER_TYPES, evaluate_durability
from intelligence.recommendations import score_action
from intelligence.scoring_note import scoring_note
from intelligence.simulation import (
    calculate_simulation_inputs,
    run_monte_carlo_simulation,
    synthesize_confidence,
    synthesize_information_priority,
)
from intelligence.velocity import evaluate_competitor_evidence
from scripts import safe_http
from scripts.collect_review_cadence import measure_cadence
from scripts.collect_reviews import collect_reviews_for_brand, merge_review_evidence
from scripts.collect_shopify_signals import inspect_store, merge_pricing_evidence
from scripts.extract_drivers import extract_drivers_live
from scripts.generate_recommendations import generate_recommendations_live
from scripts.llm import LLMNotConfigured, LLMRejected, LLMUnavailable

MODEL = os.environ.get("ANTHROPIC_MODEL") or "claude-sonnet-5"
ITERATIONS = 10_000


@asynccontextmanager
async def lifespan(_app):
    if len(os.environ.get("ENGINE_TOKEN", "")) < 24:
        raise RuntimeError("ENGINE_TOKEN must be set to at least 24 characters")
    safe_http.install()
    yield


def require_token(x_engine_token: str = Header(default="")):
    expected = os.environ.get("ENGINE_TOKEN", "")
    if not expected or not hmac.compare_digest(x_engine_token.encode(), expected.encode()):
        raise HTTPException(status_code=401, detail="unauthorized")


app = FastAPI(title="CREWASIS analysis engine", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def _error(status: int, code: str, exc: Exception, retryable: bool):
    return JSONResponse(status_code=status, content={"code": code, "message": str(exc), "retryable": retryable})


@app.exception_handler(LLMNotConfigured)
async def _not_configured(_r: Request, exc: LLMNotConfigured):
    return _error(503, "llm_not_configured", exc, False)


@app.exception_handler(LLMUnavailable)
async def _unavailable(_r: Request, exc: LLMUnavailable):
    return _error(503, "llm_unavailable", exc, True)


@app.exception_handler(LLMRejected)
async def _rejected(_r: Request, exc: LLMRejected):
    return _error(422, "llm_rejected", exc, False)


@app.exception_handler(ValueError)
async def _bad_value(_r: Request, exc: ValueError):
    return _error(422, "invalid_input", exc, False)


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class PeerIn(Strict):
    competitor: str = Field(min_length=1, max_length=120)
    websiteUrl: Optional[str] = Field(default=None, max_length=300)


class CollectIn(Strict):
    brand: str = Field(min_length=1, max_length=120)
    websiteUrl: str = Field(max_length=300)
    peers: list[PeerIn] = Field(max_length=5)
    evidence: list[Evidence] = Field(default_factory=list, max_length=500)


class DriverIn(Strict):
    name: str
    type: str
    description: str
    evidence_ids: list[str] = Field(default_factory=list)
    evidence_count: int
    weight: float = Field(ge=0, le=1)


class ModelIn(Strict):
    brand: str = Field(min_length=1, max_length=120)
    category: str = Field(min_length=1, max_length=200)
    action: str = Field(default="", max_length=1000)
    evidence: list[Evidence] = Field(max_length=500)
    drivers: list[DriverIn] = Field(default_factory=list, max_length=50)
    peers: list[str] = Field(default_factory=list, max_length=5)


class CandidateIn(BaseModel):
    model_config = ConfigDict(extra="allow")
    id: str
    action: str
    evidence_ids: list[str]


class AnalyzeIn(ModelIn):
    topic: str = Field(min_length=1, max_length=120)
    trendStage: Optional[Literal["emerging", "accelerating", "mainstream", "saturating", "declining"]] = None
    observations: list[CompetitorObservation] = Field(default_factory=list, max_length=5000)
    cadence: Optional[dict] = None
    candidates: list[CandidateIn] = Field(default_factory=list, max_length=20)


def _domains(body: CollectIn) -> dict:
    client_key = re.sub(r"[^a-z0-9]+", "_", body.brand.lower()).strip("_") or "client"
    domains = {f"client:{client_key}": {
        "domain": safe_http.clean_domain(body.websiteUrl), "role": "client_brand", "name": body.brand}}
    for p in body.peers:
        if p.websiteUrl:
            domains[p.competitor] = {
                "domain": safe_http.clean_domain(p.websiteUrl), "role": "competitor_peer", "name": p.competitor}
    return domains


def _coverage(body: CollectIn, domains: dict, found: set[str]) -> list[dict]:
    rows = [{"name": d["name"], "domain": d["domain"], "collected": d["name"] in found,
             "refused": d["name"] not in found and safe_http.refused(d["domain"])} for d in domains.values()]
    rows += [{"name": p.competitor, "domain": None, "collected": False, "refused": False} for p in body.peers if not p.websiteUrl]
    return rows


def _limited(seconds: float):
    """Shorter than the caller's own timeout, so an abandoned request does not keep running."""
    def wrap(endpoint):
        @functools.wraps(endpoint)
        def run(*args, **kwargs):
            with safe_http.time_limit(seconds):
                return endpoint(*args, **kwargs)
        return run
    return wrap


@app.get("/health")
async def health():  # async: answers even when every worker thread is busy
    return {"ok": True, "llm": bool(os.environ.get("ANTHROPIC_API_KEY"))}


@app.post("/v1/collect/pricing", dependencies=[Depends(require_token)])
@_limited(100)
def collect_pricing(body: CollectIn):
    domains = _domains(body)
    summaries = {}
    for key, info in domains.items():
        summaries[key] = {**inspect_store(info["domain"], info["name"]), "_role": info["role"]}
    found = {s["name"] for s in summaries.values() if s["best_sellers"]}
    evidence = [e.model_dump() for e in body.evidence]
    # A snapshot in which no store published a price holds no facts, and
    # evidence_strength would still count it as a record.
    if found:
        merge_pricing_evidence(evidence, summaries)
    return {"evidence": evidence, "coverage": _coverage(body, domains, found)}


@app.post("/v1/collect/reviews", dependencies=[Depends(require_token)])
@_limited(200)
def collect_reviews(body: CollectIn):
    domains = _domains(body)
    collected = [r for d in domains.values() if (r := collect_reviews_for_brand(d["domain"], d["name"]))]
    evidence = [e.model_dump() for e in body.evidence]
    if collected:
        merge_review_evidence(evidence, domains, collected)
    return {"evidence": evidence, "coverage": _coverage(body, domains, {r["brand_name"] for r in collected})}


@app.post("/v1/collect/cadence", dependencies=[Depends(require_token)])
@_limited(250)
def collect_cadence(body: CollectIn):
    domains = _domains(body)
    cadence = measure_cadence(domains, body.brand)
    peers = [d for d in _coverage(body, domains, set(cadence["peers"])) if d["name"] != body.brand]
    return {"cadence": cadence, "coverage": peers}


@app.post("/v1/drivers", dependencies=[Depends(require_token)])
def drivers(body: ModelIn):
    kept, rejected = extract_drivers_live(
        body.brand, body.category, body.action, body.evidence, model=MODEL, backend="api")
    return {"drivers": kept, "rejected": rejected, "model": MODEL}


@app.post("/v1/recommendations", dependencies=[Depends(require_token)])
def recommendations(body: ModelIn):
    kept, rejected = generate_recommendations_live(
        body.brand, body.category, body.evidence, [d.model_dump() for d in body.drivers],
        body.peers, model=MODEL, backend="api")
    return {"recommendations": kept, "rejected": rejected, "model": MODEL}


def _peer_evidence(body: AnalyzeIn):
    if body.cadence is None:
        return evaluate_competitor_evidence(body.observations, body.peers, body.topic)
    # The engine reads cadence from a file; keep that code as it is.
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "cadence.json"
        path.write_text(json.dumps(body.cadence))
        return evaluate_competitor_evidence(body.observations, body.peers, body.topic, cadence_path=path)


@app.post("/v1/analyze", dependencies=[Depends(require_token)])
def analyze(body: AnalyzeIn):
    all_drivers = [d.model_dump() for d in body.drivers]
    for d in all_drivers:
        if d["type"] not in VALID_DRIVER_TYPES:
            raise ValueError(f"unknown driver type {d['type']!r}")
    # hazra_score and trend_stage are contract fields that no formula reads.
    # The stage is only reported back when a person declared it.
    base = Recommendation(
        recommendation_id="project", action=body.action, category=body.category, brand=body.brand,
        hazra_score=0, signal=Signal(topic=body.topic, trend_stage=body.trendStage or "emerging"))
    peers = _peer_evidence(body)
    inputs = calculate_simulation_inputs(base, body.evidence, peers, all_drivers)
    has_demand = any(d["type"] == "demand_driver" for d in all_drivers)
    scored = []
    for c in body.candidates:
        r = score_action(base, c.action, c.evidence_ids, body.evidence, all_drivers, peers, iterations=ITERATIONS)
        r["id"] = c.id
        for key in ("simulation", "confidence", "inputs"):
            if key in r:
                r[key] = r[key].model_dump()
        scored.append(r)
    return {
        "iterations": ITERATIONS,
        "inputs": inputs.model_dump(),
        "imputed_inputs": [] if has_demand else ["audience_relevance"],
        "simulation": run_monte_carlo_simulation(inputs, body.evidence, iterations=ITERATIONS).model_dump(),
        "confidence": synthesize_confidence(inputs).model_dump(),
        "durability": evaluate_durability(body.evidence).model_dump(by_alias=True),
        "information_priority": synthesize_information_priority(inputs, all_drivers).model_dump(),
        "competitor_evidence": peers.model_dump(),
        "trend_stage": body.trendStage,
        "risk_count": sum(d["type"] in NEGATIVE_DRIVER_TYPES for d in all_drivers),
        "candidates": scored,
        "scoring_note": scoring_note(scored, body.evidence),
    }
