"""
What stands between the internet and this service's paid APIs. Same rules, reasons
and replies as realtime-proxy/byte-backend-security.mjs; keep the two in step.

  App key   X-Byte-App-Key must match BYTE_APP_API_KEY.
  Sign-in   Authorization: Bearer must hold a valid Supabase access token. It's
            checked here with Supabase's public keys, not by calling Supabase.
  Limit     Each signed-in user gets so many calls a minute.

REQUIRE_APP_AUTH decides what a failed check does. Unless it's true, the failure
is logged and the request goes ahead, so the server can be updated before the app.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import math
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from urllib.parse import urlsplit

import jwt
import requests

# uvicorn sets this logger up, so these lines reach Render's log.
logger = logging.getLogger("uvicorn.error")

# Supabase caches its key list for 10 minutes, so asking sooner is pointless.
KEY_REFRESH_S = 10 * 60
# Tokens with a made-up key ID can cause one extra fetch per this long.
UNKNOWN_KEY_COOLDOWN_S = 30
# Until the first load works, each retry may be this soon.
FIRST_LOAD_COOLDOWN_S = 1
KEY_FETCH_TIMEOUT_S = 3
# Slack for two clocks that disagree a little.
CLOCK_TOLERANCE_S = 30
MAX_TOKEN_LENGTH = 8192
PUBLIC_KEY_ALGORITHMS = ("ES256", "RS256")

# Without a verified user, requests are counted by IP address. Phones on one mobile
# network can share an address, so it gets this many users' worth.
SHARED_IP_ALLOWANCE = 10

# Problems with this server's setup, as opposed to the caller's request.
SERVER_PROBLEMS = {
    "app_key_not_configured",
    "sign_in_check_not_configured",
    "signing_keys_unavailable",
    "sign_in_check_failed",
}


@dataclass
class Rejection:
    status: int
    body: dict[str, str]


@dataclass
class Verdict:
    """`headers` go on the response either way."""

    headers: dict[str, str]
    rejection: Rejection | None


class SignInProblem(Exception):
    """The message is one of the reason codes in the log."""


def _fetch_json(url: str) -> dict:
    response = requests.get(url, timeout=KEY_FETCH_TIMEOUT_S)
    response.raise_for_status()
    return response.json()


class TokenVerifier:
    """Checks Supabase access tokens without calling Supabase."""

    def __init__(
        self,
        supabase_url: str,
        jwt_secret: str = "",
        fetch_keys: Callable[[str], dict] = _fetch_json,
        now: Callable[[], float] = time.monotonic,
    ) -> None:
        origin = _project_origin(supabase_url)
        self.is_configured = bool(origin)
        self._issuer = f"{origin}/auth/v1"
        self._jwt_secret = jwt_secret
        self._fetch_keys = fetch_keys
        self._now = now
        self._keys: dict[str, jwt.PyJWK] = {}
        self._has_loaded = False
        self._last_attempt = float("-inf")
        self._loading = threading.Lock()

    def start(self) -> None:
        """Loads the keys now and keeps them fresh, away from any request."""
        if self.is_configured:
            threading.Thread(target=self._refresh_forever, name="signing-keys", daemon=True).start()

    def _refresh_forever(self) -> None:
        while True:
            with self._loading:
                self._load_keys()
            time.sleep(KEY_REFRESH_S)

    def _load_keys(self) -> None:
        self._last_attempt = self._now()
        try:
            found = self._fetch_keys(f"{self._issuer}/.well-known/jwks.json")["keys"]
            keys = [jwt.PyJWK(key) for key in found if key.get("kty") in ("EC", "RSA") and key.get("kid")]
            self._keys = {key.key_id: key for key in keys if key.algorithm_name in PUBLIC_KEY_ALGORITHMS}
            self._has_loaded = True
        except Exception as error:  # The keys we already have stay in use.
            logger.warning("[byte-auth] couldn't load Supabase's signing keys: %s", type(error).__name__)

    def _find_key(self, key_id: str | None) -> jwt.PyJWK | None:
        if key_id not in self._keys:
            # Waits if a load is under way, then only loads again if that didn't help.
            with self._loading:
                cooldown = UNKNOWN_KEY_COOLDOWN_S if self._has_loaded else FIRST_LOAD_COOLDOWN_S
                if key_id not in self._keys and self._now() - self._last_attempt >= cooldown:
                    self._load_keys()
        return self._keys.get(key_id)

    def verify(self, token: str) -> str:
        """The signed-in user's ID. Raises SignInProblem."""
        if not token:
            raise SignInProblem("token_missing")
        if not self.is_configured:
            raise SignInProblem("sign_in_check_not_configured")
        if len(token) > MAX_TOKEN_LENGTH:
            raise SignInProblem("token_malformed")
        try:
            # Not trusted yet: only used to pick a key and to turn away tokens from elsewhere.
            header = jwt.get_unverified_header(token)
            if jwt.decode(token, options={"verify_signature": False}).get("iss") != self._issuer:
                raise SignInProblem("token_wrong_project")
            algorithm = header.get("alg")
            claims = jwt.decode(
                token,
                self._key_for(algorithm, header.get("kid")),
                algorithms=[algorithm],
                audience="authenticated",
                issuer=self._issuer,
                leeway=CLOCK_TOLERANCE_S,
                # Not `iat`: if this server's clock ran slow, it would refuse brand-new tokens.
                options={"require": ["exp", "aud", "sub"], "verify_iat": False},
            )
        except jwt.ExpiredSignatureError:
            raise SignInProblem("token_expired") from None
        except jwt.ImmatureSignatureError:
            raise SignInProblem("token_not_yet_valid") from None
        except jwt.InvalidSignatureError:
            raise SignInProblem("token_bad_signature") from None
        except (jwt.InvalidAudienceError, jwt.exceptions.InvalidSubjectError):
            raise SignInProblem("token_not_a_user") from None
        except jwt.MissingRequiredClaimError as error:
            raise SignInProblem("token_malformed" if error.claim == "exp" else "token_not_a_user") from None
        except jwt.PyJWTError:
            raise SignInProblem("token_malformed") from None
        # The project's anon key is a signed token as well, but it isn't a person.
        if not claims["sub"]:
            raise SignInProblem("token_not_a_user")
        return claims["sub"]

    def _key_for(self, algorithm: object, key_id: str | None) -> object:
        """Each algorithm gets only its own kind of key, so a token can't pick one that misuses it."""
        if algorithm == "HS256" and self._jwt_secret:
            return self._jwt_secret
        if algorithm not in PUBLIC_KEY_ALGORITHMS:
            raise SignInProblem("token_unsupported_algorithm")
        known = self._find_key(key_id)
        if known is None:
            raise SignInProblem("token_unknown_key" if self._has_loaded else "signing_keys_unavailable")
        if known.algorithm_name != algorithm:
            raise SignInProblem("token_unsupported_algorithm")
        return known.key


class RateLimiter:
    """Counts calls per key in fixed windows, in memory: a restart starts over."""

    def __init__(self, window_s: float, now: Callable[[], float] = time.monotonic) -> None:
        self._window_s = window_s
        self._now = now
        self._windows: dict[str, tuple[int, float]] = {}
        self._next_sweep = 0.0
        self._lock = threading.Lock()

    def retry_after(self, key: str, limit: int) -> int:
        """Counts this call. 0 if it's within the limit, else how many seconds to wait."""
        with self._lock:
            now = self._now()
            if now >= self._next_sweep:
                self._next_sweep = now + self._window_s
                self._windows = {k: window for k, window in self._windows.items() if now < window[1]}
            count, resets_at = self._windows.get(key, (0, 0.0))
            if now >= resets_at:
                count, resets_at = 0, now + self._window_s
            self._windows[key] = (count + 1, resets_at)
        return 0 if count < limit else max(1, math.ceil(resets_at - now))


class BackendGuard:
    """Create one per process and keep it: it holds the signing keys and counts."""

    def __init__(
        self,
        env: Mapping[str, str],
        fetch_keys: Callable[[str], dict] = _fetch_json,
        now: Callable[[], float] = time.monotonic,
    ) -> None:
        self._is_enforced = _env_flag(env, "REQUIRE_APP_AUTH")
        self._app_key = env.get("BYTE_APP_API_KEY", "").strip()
        self._verifier = TokenVerifier(
            env.get("SUPABASE_URL", ""), env.get("SUPABASE_JWT_SECRET", "").strip(), fetch_keys, now
        )
        self._limiter = RateLimiter(_env_count(env, "BYTE_RATE_LIMIT_WINDOW_MS", 60_000, minimum=1_000) / 1000, now)
        # Reviewing one meal can send a call per ingredient, all at once.
        self._limit = _env_count(env, "BYTE_MEAL_PARSE_RATE_LIMIT_MAX", 60)
        self._has_seen_valid_request = False

    def start(self) -> None:
        """Says how it's set up and loads the signing keys early."""
        if self._is_enforced:
            logger.info("[byte-auth] REQUIRE_APP_AUTH=true: requests without a valid app key and sign-in are rejected")
        else:
            logger.info("[byte-auth] REQUIRE_APP_AUTH=false: problems are logged, nothing is rejected")
        ready = {"BYTE_APP_API_KEY": self._app_key, "SUPABASE_URL": self._verifier.is_configured}
        missing = [name for name, is_ready in ready.items() if not is_ready]
        if missing:
            effect = "every request will be rejected" if self._is_enforced else "no request can pass the check"
            logger.warning("[byte-auth] %s missing or invalid, so %s", " and ".join(missing), effect)
        self._verifier.start()

    def check(self, route: str, headers: Mapping[str, str], ip: str) -> Verdict:
        """Decides whether a request may go ahead. `headers` must ignore case; `ip` must come
        from a header the host sets itself, never one the caller could."""
        started = time.perf_counter()
        problems: list[str] = []
        app_key_problem = self._app_key_problem(headers.get("x-byte-app-key", "").strip())
        if app_key_problem:
            problems.append(app_key_problem)
        user_id = None
        try:
            user_id = self._verifier.verify(_bearer_token(headers.get("authorization", "")))
        except SignInProblem as problem:
            problems.append(str(problem))
        except Exception as error:
            logger.error("[byte-auth] sign-in check failed: %s", type(error).__name__)
            problems.append("sign_in_check_failed")

        response_headers: dict[str, str] = {}
        rejection = _rejection_for(problems) if self._is_enforced else None
        if rejection is None:
            caller, limit = (
                (f"user:{user_id}", self._limit) if user_id else (f"ip:{ip}", self._limit * SHARED_IP_ALLOWANCE)
            )
            wait_s = self._limiter.retry_after(caller, limit)
            if wait_s:
                rejection = Rejection(
                    429, {"error": "Too many requests. Wait a moment and try again.", "code": "rate_limited"}
                )
                response_headers["Retry-After"] = str(wait_s)
                logger.warning("[byte-auth] over the meal limit: %s", route)
        # How long this check took, in milliseconds.
        response_headers["Server-Timing"] = f"auth;dur={(time.perf_counter() - started) * 1000:.2f}"

        if problems:
            # The client name tells an old app build from a stranger's script.
            client = json.dumps(headers.get("user-agent", "")[:80])
            action = "rejected" if self._is_enforced else "would reject"
            logger.warning("[byte-auth] %s %s: %s (%s)", action, route, ", ".join(problems), client)
        elif not self._has_seen_valid_request:
            self._has_seen_valid_request = True
            logger.info("[byte-auth] first request since startup with a valid app key and sign-in: %s", route)
        return Verdict(response_headers, rejection)

    def _app_key_problem(self, given: str) -> str | None:
        if not self._app_key:
            return "app_key_not_configured"
        if not given:
            return "app_key_missing"
        return None if _same_text(given, self._app_key) else "app_key_wrong"


def _rejection_for(problems: list[str]) -> Rejection | None:
    """The apps may show `error` to the user. `code` is for them to act on."""
    if not problems:
        return None
    code = next((problem for problem in problems if problem not in SERVER_PROBLEMS), None)
    if code is None:
        return Rejection(503, {"error": "BYTE is having trouble. Try again soon.", "code": "server_not_ready"})
    error = "Update BYTE to the latest version." if code.startswith("app_key") else "Sign in to BYTE again."
    return Rejection(401, {"error": error, "code": code})


def _project_origin(raw: str) -> str:
    """The project's https origin, or "" if the setting is missing or unusable."""
    value = raw.strip()
    if not value:
        return ""
    try:
        url = urlsplit(value if "://" in value else f"https://{value}")
        is_local = url.hostname in ("localhost", "127.0.0.1")
        return f"{url.scheme}://{url.netloc}" if url.hostname and (url.scheme == "https" or is_local) else ""
    except ValueError:
        return ""


def _bearer_token(value: str) -> str:
    scheme, _, token = value.strip().partition(" ")
    return token.strip() if scheme.lower() == "bearer" else ""


def _same_text(a: str, b: str) -> bool:
    """Takes the same time whether the strings differ at the first character or the last."""
    return hmac.compare_digest(hashlib.sha256(a.encode()).digest(), hashlib.sha256(b.encode()).digest())


def _env_flag(env: Mapping[str, str], name: str) -> bool:
    raw = env.get(name, "").strip().lower()
    if raw not in ("", "true", "1", "false", "0"):
        logger.warning("[byte-auth] %s=%s is neither true nor false; using false", name, json.dumps(raw))
    return raw in ("true", "1")


def _env_count(env: Mapping[str, str], name: str, fallback: int, minimum: int = 1) -> int:
    raw = env.get(name, "").strip()
    if not raw:
        return fallback
    try:
        value = int(raw)
        if value >= minimum:
            return value
    except ValueError:
        pass
    logger.warning(
        "[byte-auth] %s=%s is not a whole number of at least %d; using %d", name, json.dumps(raw), minimum, fallback
    )
    return fallback
