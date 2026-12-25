"""
Meal-parse HTTP service: transcript -> MealItem[] for the Byte app.

Debug: set MEAL_PARSE_DEBUG=1, then POST /meal-parse/debug with the same body as /meal-parse
to get { "items", "trace" } showing OpenAI lines, USDA resolution, fallbacks, and legacy segments.

Run: uvicorn meal_parse_server:app --reload --port 8787
App: VITE_MEAL_PARSE_URL=/meal-parse

This module loads `dev.env` then `.env` from this directory via python-dotenv so OPENAI_API_KEY
and USDA_API_KEY work even when uvicorn is started without the npm shell sourcing those files.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

_env_dir = Path(__file__).resolve().parent
load_dotenv(_env_dir / "dev.env")
load_dotenv(_env_dir / ".env", override=True)

import requests
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from fdc_nutrition import (
    legacy_phrase_parse,
    legacy_phrase_parse_with_trace,
    legacy_single_from_query,
    resolve_fdc_id,
    scaled_item_for_line,
    split_phrases,
)
from openai_extract import ExtractedLine, extract_meal_structured
from usda_api import USDAAPI

logger = logging.getLogger(__name__)
logger.info(
    "Meal-parse env: dotenv loaded from %s (dev.env + .env; .env overrides)",
    _env_dir,
)


_DEV_CORS_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:4173",
    "http://127.0.0.1:4173",
]
_RATE_BUCKETS: dict[str, deque[float]] = defaultdict(deque)


def _is_production() -> bool:
    env = (os.getenv("NODE_ENV") or os.getenv("ENV") or "").strip().lower()
    return (
        env == "production"
        or os.getenv("RENDER", "").strip().lower() == "true"
        or os.getenv("BYTE_REQUIRE_APP_KEY", "").strip() == "1"
    )


def _parse_cors_origins() -> list[str]:
    """Comma-separated origins. Never defaults to wildcard *; native clients send no Origin."""
    raw = (os.getenv("MEAL_PARSE_CORS_ORIGINS") or os.getenv("ALLOWED_ORIGINS") or "").strip()
    if raw and raw != "*":
        parts = [o.strip() for o in raw.split(",") if o.strip() and o.strip() != "*"]
        if parts:
            return parts
    if _is_production():
        return []
    return list(_DEV_CORS_ORIGINS)


def _configured_app_api_key() -> str:
    return (os.getenv("BYTE_APP_API_KEY") or "").strip()


def _timing_safe_equal(provided: str, expected: str) -> bool:
    left = hashlib.sha256(provided.encode("utf-8")).digest()
    right = hashlib.sha256(expected.encode("utf-8")).digest()
    return hmac.compare_digest(left, right)


def _client_ip(request: Request) -> str:
    nf = (request.headers.get("x-nf-client-connection-ip") or "").strip()
    if nf:
        return nf
    real_ip = (request.headers.get("x-real-ip") or "").strip()
    if real_ip:
        return real_ip
    forwarded = (request.headers.get("x-forwarded-for") or "").strip()
    if forwarded:
        first = forwarded.split(",")[0].strip()
        if first:
            return first
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def _rate_limit_window_s() -> float:
    raw = os.getenv("BYTE_RATE_LIMIT_WINDOW_MS", "").strip()
    try:
        ms = int(raw) if raw else 60_000
    except ValueError:
        ms = 60_000
    return max(1.0, ms / 1000.0)


def _meal_parse_rate_limit_max() -> int:
    raw = os.getenv("BYTE_MEAL_PARSE_RATE_LIMIT_MAX", "").strip()
    try:
        n = int(raw) if raw else 30
    except ValueError:
        n = 30
    return max(1, n)


def _enforce_app_key(request: Request) -> JSONResponse | None:
    expected = _configured_app_api_key()
    if not expected:
        if _is_production():
            return JSONResponse(
                status_code=503,
                content={"error": "Server misconfiguration: BYTE_APP_API_KEY is not set"},
            )
        return None
    provided = (request.headers.get("x-byte-app-key") or "").strip()
    if not provided or not _timing_safe_equal(provided, expected):
        return JSONResponse(status_code=401, content={"error": "Unauthorized"})
    return None


def _enforce_rate_limit(request: Request) -> JSONResponse | None:
    window_s = _rate_limit_window_s()
    max_hits = _meal_parse_rate_limit_max()
    now = time.time()
    bucket = _RATE_BUCKETS[_client_ip(request)]
    cutoff = now - window_s
    while bucket and bucket[0] <= cutoff:
        bucket.popleft()
    if len(bucket) >= max_hits:
        retry_after = max(1, int(window_s - (now - bucket[0])) if bucket else int(window_s))
        return JSONResponse(
            status_code=429,
            content={"error": "Too Many Requests"},
            headers={"Retry-After": str(retry_after)},
        )
    bucket.append(now)
    return None


def _guard_meal_parse(request: Request) -> JSONResponse | None:
    denied = _enforce_app_key(request)
    if denied is not None:
        return denied
    return _enforce_rate_limit(request)


app = FastAPI(title="Byte USDA meal-parse")
app.add_middleware(
    CORSMiddleware,
    allow_origins=_parse_cors_origins(),
    allow_credentials=False,
    allow_methods=["POST", "OPTIONS", "GET"],
    allow_headers=["Content-Type", "X-Byte-App-Key", "Accept"],
)


class TranscriptBody(BaseModel):
    transcript: str = Field(..., min_length=1, max_length=4096)


def _process_openai_lines(
    api: USDAAPI,
    lines: list[ExtractedLine],
    trace_steps: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for i, line in enumerate(lines):
        step: dict[str, Any] = {"index": i, "line": line.model_dump()}
        row: dict[str, Any] | None = None
        try:
            fid = resolve_fdc_id(api, line)
        except requests.exceptions.RequestException as e:
            step["resolve_error"] = str(e)
            fid = None
        step["resolved_fdc_id"] = fid

        if fid is not None:
            row = scaled_item_for_line(api, line, fid)
        step["scaled_from_openai"] = row

        if row is None:
            fb, reason = legacy_single_from_query(
                api,
                (line.usda_query or line.name or "").strip(),
                servings=line.servings,
                grams=line.grams,
                display_name=line.name,
            )
            step["fallback_search"] = {"used": fb is not None, "reason": reason, "query": (line.usda_query or line.name or "").strip()}
            row = fb

        step["final_item"] = row
        if trace_steps is not None:
            trace_steps.append(step)
        if row:
            items.append(row)
    return items


def _empty_meal_parse_hint(*, openai_lines: int, openai_error: str | None = None) -> str:
    parts: list[str] = []
    if not os.getenv("OPENAI_API_KEY", "").strip():
        parts.append("Set OPENAI_API_KEY on the meal-parse server for reliable multi-item parsing.")
    elif openai_lines == 0:
        if openai_error:
            parts.append(f"OpenAI extraction failed: {openai_error[:380]}")
        else:
            parts.append("OpenAI returned no food lines for this transcript.")
    else:
        parts.append(
            "OpenAI returned lines but every USDA lookup failed—check USDA_API_KEY "
            "(invalid or placeholder keys often get HTTP 429 from FoodData Central)."
        )
    parts.append("Restart uvicorn after editing api-testing/USDA-API/.env.")
    return " ".join(parts)


@app.post("/meal-parse")
def meal_parse(request: Request, body: TranscriptBody) -> dict[str, Any]:
    denied = _guard_meal_parse(request)
    if denied is not None:
        return denied  # type: ignore[return-value]

    key = os.getenv("USDA_API_KEY", "").strip()
    if not key:
        raise HTTPException(status_code=503, detail="USDA_API_KEY is not set on the server")

    raw = body.transcript.strip()
    api = USDAAPI(key)

    openai_line_count = 0
    openai_error: str | None = None
    if os.getenv("OPENAI_API_KEY", "").strip():
        try:
            lines = extract_meal_structured(raw)
        except Exception as e:
            logger.warning("OpenAI extract failed: %s", e)
            lines = []
            openai_error = str(e)

        openai_line_count = len(lines)
        if lines:
            items = _process_openai_lines(api, lines, trace_steps=None)
            if items:
                return {"items": items}

    try:
        legacy = legacy_phrase_parse(api, raw)
    except requests.exceptions.RequestException as e:
        raise HTTPException(status_code=502, detail=str(e)) from e

    if legacy:
        return {"items": legacy}
    if raw:
        return {
            "items": [],
            "hint": _empty_meal_parse_hint(openai_lines=openai_line_count, openai_error=openai_error),
        }
    return {"items": []}


@app.post("/meal-parse/debug")
def meal_parse_debug(request: Request, body: TranscriptBody) -> dict[str, Any]:
    """Returns items plus a trace. Enable with MEAL_PARSE_DEBUG=1 on the server."""
    denied = _guard_meal_parse(request)
    if denied is not None:
        return denied  # type: ignore[return-value]

    if os.getenv("MEAL_PARSE_DEBUG", "").strip() != "1":
        raise HTTPException(
            status_code=404,
            detail="Disabled. Set MEAL_PARSE_DEBUG=1 in the meal-parse server environment, restart uvicorn, POST again.",
        )

    key = os.getenv("USDA_API_KEY", "").strip()
    if not key:
        raise HTTPException(status_code=503, detail="USDA_API_KEY is not set on the server")

    raw = body.transcript.strip()
    api = USDAAPI(key)
    trace: dict[str, Any] = {
        "transcript": raw,
        "openai_configured": bool(os.getenv("OPENAI_API_KEY", "").strip()),
        "segments_if_legacy": split_phrases(raw),
    }

    lines: list[ExtractedLine] = []
    if trace["openai_configured"]:
        try:
            lines = extract_meal_structured(raw)
            trace["openai_ok"] = True
            trace["openai_lines"] = [ln.model_dump() for ln in lines]
        except Exception as e:
            trace["openai_ok"] = False
            trace["openai_error"] = str(e)

    items: list[dict[str, Any]] = []
    if lines:
        steps: list[dict[str, Any]] = []
        items = _process_openai_lines(api, lines, trace_steps=steps)
        trace["pipeline"] = "openai_plus_fallback_per_line"
        trace["steps"] = steps
    else:
        try:
            items, leg_trace = legacy_phrase_parse_with_trace(api, raw)
        except requests.exceptions.RequestException as e:
            raise HTTPException(status_code=502, detail=str(e)) from e
        trace["pipeline"] = "legacy_only"
        trace["steps"] = leg_trace

    trace["item_count"] = len(items)
    return {"items": items, "trace": trace}

