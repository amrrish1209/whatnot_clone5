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

    client_id = (settings.GOOGLE_CLIENT_ID or "").strip()
    decode_kwargs: dict = {
        "algorithms": ["RS256"],
        "issuer": GOOGLE_ISSUER,
        "options": {"require": ["exp", "iat", "iss", "sub"]},
    }
    if client_id:
        decode_kwargs["audience"] = client_id
    try:
        claims = jwt.decode(credential, signing_key, **decode_kwargs)
    except jwt.PyJWTError as exc:
        raise ValueError("Invalid Google credential") from exc

    # email_verified may arrive as bool True or the string "true".
    email_verified = claims.get("email_verified")
    if email_verified is not True and str(email_verified).lower() != "true":
        raise ValueError("Google email is not verified")
    if not claims.get("email"):
        raise ValueError("Google credential has no email")
    if not claims.get("sub"):
        raise ValueError("Google credential has no subject")
    return claims
