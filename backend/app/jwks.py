"""Google signing-key (JWKS) fetching with cache + retries.

Used by both Google Identity Services tokens (app/google_auth.py) and
Firebase ID tokens (app/firebase_auth.py) — both are signed by Google
and published at the same certs URL. PyJWT's built-in PyJWKClient failed
on Render (signing keys unreachable), so we fetch with httpx (certifi
TLS, retries) and cache by Cache-Control max-age, refetching once when
an unknown kid appears (key rotation).
"""

import time

import httpx
import jwt

CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs"

_cache: dict = {"keys": {}, "expires_at": 0.0}


class JwksError(ValueError):
    """Signing-key lookup failed; message carries the exact cause."""


def _fetch_keys() -> dict:
    last_exc: Exception | None = None
    for attempt in range(3):
        try:
            resp = httpx.get(CERTS_URL, timeout=10, follow_redirects=True)
            resp.raise_for_status()
            keys = {
                k["kid"]: k
                for k in resp.json().get("keys", [])
                if isinstance(k, dict) and k.get("kid")
            }
            if not keys:
                raise JwksError("certs response had no keys")
            max_age = 3600
            for part in (resp.headers.get("Cache-Control") or "").split(","):
                part = part.strip()
                if part.startswith("max-age="):
                    try:
                        max_age = int(part.split("=", 1)[1])
                    except ValueError:
                        pass
            _cache["keys"] = keys
            _cache["expires_at"] = time.time() + max(60, max_age)
            return keys
        except JwksError:
            raise
        except Exception as exc:  # network/TLS/HTTP errors — retry then report
            last_exc = exc
            time.sleep(0.5 * (attempt + 1))
    raise JwksError(f"certs fetch failed: {type(last_exc).__name__}: {last_exc}")


def get_key_for_token(token: str):
    """Return the RSA public key object for the token's ``kid`` header."""
    try:
        kid = jwt.get_unverified_header(token).get("kid")
    except Exception as exc:
        raise JwksError(f"bad token header: {exc}") from exc
    if not kid:
        raise JwksError("token header has no kid")
    keys = _cache["keys"] if time.time() < _cache["expires_at"] else _fetch_keys()
    if kid not in keys:  # possible key rotation — refetch once
        keys = _fetch_keys()
    if kid not in keys:
        raise JwksError(f"signing key kid={kid} not found in Google certs")
    return jwt.PyJWK.from_dict(keys[kid]).key
