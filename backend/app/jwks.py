"""Google signing-key fetching with cache + retries.

Two Google key sets are in use:
- Google ID tokens (Identity Services): JWK set at ``oauth2/v3/certs``.
- Firebase ID tokens: X.509 PEM certs at
  ``robot/v1/metadata/x509/securetoken@system.gserviceaccount.com``
  (different kids — Firebase tokens do NOT verify against the oauth2 set).

Fetched with httpx (certifi TLS, retries — PyJWT's built-in PyJWKClient
failed on Render), cached by Cache-Control max-age, refetched once when
an unknown kid appears (key rotation). Both formats are normalized to a
cryptography public-key object usable by ``jwt.decode``.
"""

import time

import httpx
import jwt
from cryptography import x509
from cryptography.hazmat.primitives import serialization

GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs"
FIREBASE_CERTS_URL = "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com"

_cache: dict[str, dict] = {}


class JwksError(ValueError):
    """Signing-key lookup failed; message carries the exact cause."""


def _fetch_certs(url: str) -> dict:
    """Fetch a certs endpoint (JWK dict or PEM dict), cached per URL."""
    entry = _cache.get(url)
    if entry and time.time() < entry["expires_at"]:
        return entry["certs"]
    last_exc: Exception | None = None
    for attempt in range(3):
        try:
            resp = httpx.get(url, timeout=10, follow_redirects=True)
            resp.raise_for_status()
            data = resp.json()
            if isinstance(data, dict) and isinstance(data.get("keys"), list):
                # oauth2/v3/certs JWK-set format: {"keys": [{kid, ...}, ...]}
                certs = {
                    k["kid"]: k
                    for k in data["keys"]
                    if isinstance(k, dict) and k.get("kid")
                }
            else:
                # robot x509 format: {kid: PEM string, ...}
                certs = {k: v for k, v in data.items() if isinstance(k, str) and v}
            if not certs:
                raise JwksError("certs response had no keys")
            max_age = 3600
            for part in (resp.headers.get("Cache-Control") or "").split(","):
                part = part.strip()
                if part.startswith("max-age="):
                    try:
                        max_age = int(part.split("=", 1)[1])
                    except ValueError:
                        pass
            _cache[url] = {"certs": certs, "expires_at": time.time() + max(60, max_age)}
            return certs
        except JwksError:
            raise
        except Exception as exc:  # network/TLS/HTTP errors — retry then report
            last_exc = exc
            time.sleep(0.5 * (attempt + 1))
    raise JwksError(f"certs fetch failed: {type(last_exc).__name__}: {last_exc}")


def _key_from_cert(value) -> object:
    """Normalize one certs-endpoint entry (JWK dict or PEM string) to a key."""
    if isinstance(value, dict):  # JWK
        return jwt.PyJWK.from_dict(value).key
    if isinstance(value, str) and "BEGIN CERTIFICATE" in value:  # X.509 PEM
        cert = x509.load_pem_x509_certificate(value.encode("utf-8"))
        return cert.public_key()
    if isinstance(value, str) and "BEGIN PUBLIC KEY" in value:
        return serialization.load_pem_public_key(value.encode("utf-8"))
    raise JwksError(f"unsupported cert format: {type(value).__name__}")


def get_key_for_token(token: str, certs_url: str = GOOGLE_CERTS_URL):
    """Return the public key object for the token's ``kid`` header."""
    try:
        kid = jwt.get_unverified_header(token).get("kid")
    except Exception as exc:
        raise JwksError(f"bad token header: {exc}") from exc
    if not kid:
        raise JwksError("token header has no kid")
    certs = _fetch_certs(certs_url)
    if kid not in certs:  # possible key rotation — refetch once, bypassing cache
        _cache.pop(certs_url, None)
        certs = _fetch_certs(certs_url)
    if kid not in certs:
        raise JwksError(f"signing key kid={kid} not found in Google certs")
    return _key_from_cert(certs[kid])
