"""Google ID-token verification for POST /auth/google.

The frontend uses Google Identity Services (``google.accounts.id``) and
sends the resulting ID token (a signed JWT) to the backend. We verify it
properly here:

- signature against Google's published certs (``oauth2/v3/certs``, fetched
  with cache + retries via app/jwks.py, rotation handled automatically),
- issuer must be ``https://accounts.google.com``,
- expiry / issued-at enforced by PyJWT,
- audience must equal GOOGLE_CLIENT_ID when one is configured (it must be
  set in production; empty skips the aud check for local dev only).

No client secret is needed for this flow — the ID token itself is the
credential, and verifying its signature + audience is the standard check.
"""

import jwt

from app.config import settings
from app.jwks import get_key_for_token

GOOGLE_ISSUER = "https://accounts.google.com"


def verify_google_credential(credential: str) -> dict:
    """Verify a Google ID token and return its claims.

    Raises ValueError on any problem (bad signature, expired, wrong
    audience/issuer, malformed). Callers turn that into a 401.
    """
    credential = (credential or "").strip()
    if not credential:
        raise ValueError("Missing Google credential")
    # Raises JwksError (a ValueError) with the exact fetch cause.
    signing_key = get_key_for_token(credential)

    decode_kwargs: dict = {
        "algorithms": ["RS256"],
        "issuer": GOOGLE_ISSUER,
        "options": {"require": ["exp", "iat", "iss", "sub"], "verify_aud": False},
    }
    try:
        claims = jwt.decode(credential, signing_key, **decode_kwargs)
    except jwt.PyJWTError as exc:
        raise ValueError("Invalid Google credential") from exc
    # Audience: accept the configured web client ID, any extra IDs from
    # GOOGLE_CLIENT_IDS, and this Firebase project's web client (the one
    # native Google Sign-In uses via google-services.json). Empty set =
    # skip check (local dev only).
    allowed_audiences = {
        (settings.GOOGLE_CLIENT_ID or "").strip(),
        "34789583983-v2uns2u5hq1n3vh875839buplk9l9f4m.apps.googleusercontent.com",
    }
    allowed_audiences.update(
        x.strip() for x in (getattr(settings, "GOOGLE_CLIENT_IDS", "") or "").split(",") if x.strip()
    )
    allowed_audiences.discard("")
    if allowed_audiences and claims.get("aud") not in allowed_audiences:
        raise ValueError("Invalid Google credential")

    # email_verified may arrive as bool True or the string "true".
    email_verified = claims.get("email_verified")
    if email_verified is not True and str(email_verified).lower() != "true":
        raise ValueError("Google email is not verified")
    if not claims.get("email"):
        raise ValueError("Google credential has no email")
    if not claims.get("sub"):
        raise ValueError("Google credential has no subject")
    return claims
