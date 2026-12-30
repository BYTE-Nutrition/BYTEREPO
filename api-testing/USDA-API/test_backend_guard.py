"""Run from this folder: python -m unittest"""

from __future__ import annotations

import os
import time
import unittest
from unittest import mock

import jwt
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from starlette.datastructures import Headers

from backend_guard import BackendGuard

PROJECT_URL = "https://example-project.supabase.co"
APP_KEY = "test-app-key"
USER_ID = "00000000-0000-4000-8000-000000000001"


class Key:
    """A made-up signing key."""

    def __init__(self, key_id: str, algorithm: str = "ES256") -> None:
        self.key_id = key_id
        self.algorithm = algorithm
        if algorithm == "RS256":
            self.private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        else:
            self.private = ec.generate_private_key(ec.SECP256R1())
        to_jwk = jwt.get_algorithm_by_name(algorithm).to_jwk
        self.jwk = {**to_jwk(self.private.public_key(), as_dict=True), "kid": key_id, "alg": algorithm}

    def sign(self, headers: dict | None = None, **changes) -> str:
        claims = {
            "iss": f"{PROJECT_URL}/auth/v1",
            "aud": "authenticated",
            "role": "authenticated",
            "sub": USER_ID,
            "exp": int(time.time()) + 3600,
            **changes,
        }
        claims = {name: value for name, value in claims.items() if value is not None}
        return jwt.encode(claims, self.private, self.algorithm, {"kid": self.key_id, **(headers or {})})


KEY = Key("key-1")


class KeyServer:
    """Stands in for Supabase's key endpoint and counts how often it's asked."""

    def __init__(self, *keys: Key) -> None:
        self.keys = keys
        self.calls = 0
        self.is_down = False

    def __call__(self, url: str) -> dict:
        self.calls += 1
        assert url == f"{PROJECT_URL}/auth/v1/.well-known/jwks.json", url
        if self.is_down:
            raise ConnectionError
        return {"keys": [key.jwk for key in self.keys]}


class GuardTest(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = 1000.0
        self.server = KeyServer(KEY)
        logger = mock.patch("backend_guard.logger").start()
        self.addCleanup(mock.patch.stopall)
        self.logs: list[str] = []
        for level in ("info", "warning", "error"):
            getattr(logger, level).side_effect = lambda text, *args: self.logs.append(text % args)

    def guard(self, **env: str) -> BackendGuard:
        settings = {"BYTE_APP_API_KEY": APP_KEY, "SUPABASE_URL": PROJECT_URL, **env}
        return BackendGuard(settings, fetch_keys=self.server, now=lambda: self.clock)

    def call(self, guard: BackendGuard, token: str | None = None, app_key: str | None = APP_KEY, ip: str = "203.0.113.1"):
        headers = {}
        if app_key is not None:
            headers["X-Byte-App-Key"] = app_key
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        return guard.check("POST /meal-parse", Headers(headers), ip)

    def code(self, token: str, guard: BackendGuard | None = None) -> str | None:
        """The reason a token is refused, from the log. None if it's accepted."""
        self.logs.clear()
        self.call(guard or self.guard(), token)
        line = next((line for line in self.logs if "would reject" in line), None)
        return line.split(": ")[1].split(" ")[0] if line else None


class TokenTests(GuardTest):
    def test_accepts_real_users(self) -> None:
        self.assertIsNone(self.code(KEY.sign()))
        self.assertIsNone(self.code(KEY.sign(aud=["authenticated"])))
        self.assertIsNone(self.code(KEY.sign(exp=int(time.time()) - 28)))  # clocks differ a little
        self.assertIsNone(self.code(KEY.sign(iat=int(time.time()) + 90)))  # issued by a faster clock
        rsa_key = Key("rsa-1", "RS256")
        self.server.keys = (KEY, rsa_key)
        self.assertIsNone(self.code(rsa_key.sign()))

    def test_rejects_everything_else(self) -> None:
        now = int(time.time())
        header, payload, signature = KEY.sign().split(".")
        other_payload = KEY.sign(sub="someone-else").split(".")[1]
        cases = {
            "token_expired": [KEY.sign(exp=now - 60)],
            "token_not_yet_valid": [KEY.sign(nbf=now + 60)],
            "token_wrong_project": [KEY.sign(iss="https://other.supabase.co/auth/v1"), KEY.sign(iss="supabase", role="anon", sub=None)],
            "token_not_a_user": [KEY.sign(sub=None), KEY.sign(sub=""), KEY.sign(aud="anon"), KEY.sign(aud=None)],
            "token_bad_signature": [f"{header}.{other_payload}.{signature}", Key("key-1").sign()],
            "token_unknown_key": [Key("key-2").sign()],
            "token_malformed": ["a", "a.b", "a.b.c", "x" * 9000, KEY.sign(exp=None), KEY.sign({"crit": ["exp"]})],
        }
        for reason, tokens in cases.items():
            for token in tokens:
                with self.subTest(reason, token=token[:40]):
                    self.assertEqual(self.code(token), reason)

    def test_a_token_cannot_choose_a_weaker_algorithm(self) -> None:
        claims = jwt.decode(KEY.sign(), options={"verify_signature": False})
        unsigned = jwt.encode(claims, None, "none", {"kid": "key-1"})
        shared = jwt.encode(claims, "guess" * 8, "HS256", {"kid": "key-1"})
        for token in (unsigned, shared):
            self.assertEqual(self.code(token), "token_unsupported_algorithm")
        # An RS256 token that names our ES256 key.
        self.assertEqual(self.code(Key("key-1", "RS256").sign()), "token_unsupported_algorithm")

    def test_legacy_secret_works_only_when_set(self) -> None:
        secret = "legacy-secret-legacy-secret-1234"
        token = jwt.encode(jwt.decode(KEY.sign(), options={"verify_signature": False}), secret, "HS256")
        self.assertIsNone(self.code(token, self.guard(SUPABASE_JWT_SECRET=secret)))
        self.assertEqual(self.code(token, self.guard(SUPABASE_JWT_SECRET="x" * 32)), "token_bad_signature")
        self.assertEqual(self.code(token), "token_unsupported_algorithm")


class SigningKeyTests(GuardTest):
    def test_fetches_once_for_many_requests(self) -> None:
        guard = self.guard()
        for _ in range(50):
            self.assertIsNone(self.code(KEY.sign(), guard))
        self.assertEqual(self.server.calls, 1)

    def test_made_up_key_ids_cannot_hammer_supabase(self) -> None:
        guard = self.guard()
        self.code(KEY.sign(), guard)
        self.clock += 60
        for number in range(50):
            self.assertEqual(self.code(KEY.sign({"kid": f"made-up-{number}"}), guard), "token_unknown_key")
        self.assertEqual(self.server.calls, 2)

    def test_picks_up_a_new_key_and_drops_the_old_one(self) -> None:
        guard = self.guard()
        self.code(KEY.sign(), guard)
        new_key = Key("key-2")
        self.server.keys = (new_key,)
        self.clock += 60
        self.assertIsNone(self.code(new_key.sign(), guard))
        self.assertEqual(self.code(KEY.sign(), guard), "token_unknown_key")

    def test_recovers_after_supabase_was_unreachable(self) -> None:
        guard = self.guard(REQUIRE_APP_AUTH="true")
        self.server.is_down = True
        self.assertEqual(self.call(guard, KEY.sign()).rejection.status, 503)
        self.server.is_down = False
        self.clock += 1
        self.assertIsNone(self.call(guard, KEY.sign()).rejection)


class ModeTests(GuardTest):
    def test_logging_only_lets_everything_through(self) -> None:
        guard = self.guard()
        self.assertIsNone(self.call(guard, app_key=None).rejection)
        self.assertEqual(self.logs, ['[byte-auth] would reject POST /meal-parse: app_key_missing, token_missing ("")'])

    def test_enforced(self) -> None:
        guard = self.guard(REQUIRE_APP_AUTH="true")
        self.assertIsNone(self.call(guard, KEY.sign()).rejection)
        for app_key, token, code in (
            (None, None, "app_key_missing"),
            ("nope", KEY.sign(), "app_key_wrong"),
            (APP_KEY, None, "token_missing"),
            (APP_KEY, KEY.sign(exp=1), "token_expired"),
        ):
            rejection = self.call(guard, token, app_key).rejection
            self.assertEqual((rejection.status, rejection.body["code"]), (401, code))

    def test_enforced_but_not_set_up_is_closed(self) -> None:
        for name in ("BYTE_APP_API_KEY", "SUPABASE_URL"):
            guard = self.guard(REQUIRE_APP_AUTH="true", **{name: ""})
            self.assertEqual(self.call(guard, KEY.sign()).rejection.status, 503)

    def test_only_true_turns_it_on(self) -> None:
        for value in ("", "false", "0", "ture"):
            self.assertIsNone(self.call(self.guard(REQUIRE_APP_AUTH=value)).rejection)
        self.assertTrue(any("neither true nor false" in line for line in self.logs))

    def test_never_logs_keys_tokens_or_users(self) -> None:
        guard = self.guard()
        token = KEY.sign(exp=1, sub="private-user-id")
        self.call(guard, token, "guessed-key", ip="203.0.113.9")
        self.call(guard, KEY.sign(sub="private-user-id"), ip="203.0.113.9")
        text = "\n".join(self.logs)
        for secret in ("guessed-key", APP_KEY, "private-user-id", "203.0.113.9", *token.split(".")):
            self.assertNotIn(secret, text)


class RateLimitTests(GuardTest):
    def test_each_user_has_their_own_limit(self) -> None:
        guard = self.guard(BYTE_MEAL_PARSE_RATE_LIMIT_MAX="2")
        statuses = [self.call(guard, KEY.sign(sub="a")).rejection for _ in range(3)]
        self.assertEqual(statuses[:2], [None, None])
        self.assertEqual(statuses[2].status, 429)
        self.assertEqual(self.call(guard, KEY.sign(sub="a")).headers["Retry-After"], "60")
        self.assertIsNone(self.call(guard, KEY.sign(sub="b")).rejection)
        self.clock += 60
        self.assertIsNone(self.call(guard, KEY.sign(sub="a")).rejection)

    def test_without_a_sign_in_a_shared_address_has_room(self) -> None:
        guard = self.guard(BYTE_MEAL_PARSE_RATE_LIMIT_MAX="2")
        self.assertTrue(all(self.call(guard, app_key=None).rejection is None for _ in range(20)))
        self.assertEqual(self.call(guard, app_key=None).rejection.status, 429)
        self.assertIsNone(self.call(guard, app_key=None, ip="203.0.113.2").rejection)


class ServerTests(GuardTest):
    """The real app, over HTTP, with the food lookups faked."""

    def client(self, **env: str):
        from fastapi.testclient import TestClient

        import meal_parse_server

        mock.patch.object(meal_parse_server, "guard", self.guard(**env)).start()
        mock.patch.object(meal_parse_server, "legacy_phrase_parse", lambda _api, raw: [{"name": raw}]).start()
        mock.patch.dict(os.environ, {"USDA_API_KEY": "test", "OPENAI_API_KEY": "", "MEAL_PARSE_DEBUG": "0"}).start()
        return TestClient(meal_parse_server.app)

    def test_logging_only(self) -> None:
        reply = self.client().post("/meal-parse", json={"transcript": "two eggs"})
        self.assertEqual((reply.status_code, reply.json()), (200, {"items": [{"name": "two eggs"}]}))
        self.assertRegex(reply.headers["server-timing"], r"^auth;dur=\d")

    def test_enforced(self) -> None:
        client = self.client(REQUIRE_APP_AUTH="true")
        for path in ("/meal-parse", "/meal-parse/debug"):
            reply = client.post(path, json={"transcript": "two eggs"})
            self.assertEqual(reply.status_code, 401)
            self.assertEqual(reply.json(), {"error": "Update BYTE to the latest version.", "code": "app_key_missing"})
        headers = {"X-Byte-App-Key": APP_KEY, "Authorization": f"Bearer {KEY.sign()}"}
        self.assertEqual(client.post("/meal-parse", json={"transcript": "two eggs"}, headers=headers).status_code, 200)
        # Render's health check has no sign-in.
        self.assertEqual(client.get("/openapi.json").status_code, 200)


if __name__ == "__main__":
    unittest.main()
