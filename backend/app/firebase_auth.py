"""Firebase ID-token verification for POST /auth/firebase.

Firebase Auth (email/password + Google provider) issues short-lived ID
tokens signed by Google. We verify them the standard way — signature
against Google's published certs (cached by PyJWT's PyJWKClient), issuer
``https://securetoken.google.com/<project>``, audience = Firebase project
id, expiry enforced by PyJWT — so NO service-account key is required on
the backend. The frontend exchanges a verified Firebase token for our
own session JWT (see routers/auth.py), which keeps roles/admin/suspend
in our database authoritative.
"""

import jwt

from app.config import settings
from app.jwks import FIREBASE_CERTS_URL, get_key_for_token


class FirebaseNotConfiguredError(Exception):
    """Raised when FIREBASE_PROJECT_ID is not set on the backend."""


def verify_firebase_id_token(id_token: str) -> dict:
    """Verify a Firebase ID token and return its claims.

    Raises FirebaseNotConfiguredError (→ 503) when the backend has no
    FIREBASE_PROJECT_ID, ValueError on any invalid token (→ 401).
    Claims include ``sub`` (Firebase uid), ``email`` and ``firebase``
    provider info.
    """
    # Tolerate values pasted with surrounding quotes/spaces from the
    # Firebase console snippet (e.g. projectId: "whatnot-clone5").
    project_id = (settings.FIREBASE_PROJECT_ID or "").strip().strip('"').strip("'").strip()
    if not project_id:
        raise FirebaseNotConfiguredError("FIREBASE_PROJECT_ID is not configured")
    token = (id_token or "").strip()
    if not token:
        raise ValueError("Missing Firebase ID token")
    # Raises JwksError (a ValueError) with the exact fetch cause when the
    # signing key cannot be obtained — surfaced to the client for diagnosis.
    # Firebase tokens are signed by the securetoken key set (NOT the
    # oauth2/v3/certs set used for Google ID tokens).
    signing_key = get_key_for_token(token, FIREBASE_CERTS_URL)
    try:
        claims = jwt.decode(
            token,
            signing_key,
            algorithms=["RS256"],
            audience=project_id,
            issuer=f"https://securetoken.google.com/{project_id}",
            leeway=10,  # tolerate small clock skew between phone/Render
            options={"require": ["exp", "iat", "iss", "sub"]},
        )
    except jwt.PyJWTError as exc:
        # PyJWT messages are safe diagnostics ("Audience doesn't match",
        # "Signature verification failed", "Token is expired", ...).
        raise ValueError(str(exc)) from exc
    if not claims.get("sub"):
        raise ValueError("Firebase token has no subject")
    return claims
