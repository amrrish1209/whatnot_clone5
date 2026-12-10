"""LiveKit WebRTC tokens for live seller video.

One LiveKit room per app stream (``stream-<id>``). The owning seller
gets a *publisher* token (camera/mic publish + subscribe); every other
signed-in user (buyers, other sellers) gets a *viewer* token
(subscribe only). Tokens are signed locally with the LiveKit API
secret, so no network call is made here.

When LIVEKIT_* settings are blank the feature is disabled and the
router returns 503; the web room then falls back to product videos.
"""

import json
from datetime import timedelta

from livekit.api import AccessToken, VideoGrants

from app.config import settings
from app.models import Role, Stream, User


class LiveKitNotConfigured(RuntimeError):
    """Raised when no LIVEKIT_* settings are present on the server."""


def room_name_for_stream(stream_id: int) -> str:
    return f"stream-{stream_id}"


def is_publisher(user: User, stream: Stream) -> bool:
    """Only the seller who owns the stream may publish video/audio."""
    return user.role == Role.SELLER and stream.seller_id == user.id


def participant_identity(user: User) -> str:
    return f"{user.role.value}-{user.id}"


def generate_livekit_token(user: User, stream: Stream) -> dict:
    """Mint a signed LiveKit join token for ``user`` in ``stream``'s room."""
    if not settings.livekit_configured:
        raise LiveKitNotConfigured(
            "LiveKit is not configured (set LIVEKIT_API_KEY, "
            "LIVEKIT_API_SECRET and LIVEKIT_URL on the server)"
        )

    publisher = is_publisher(user, stream)
    room_name = room_name_for_stream(stream.id)
    token = (
        AccessToken(settings.livekit_api_key, settings.livekit_api_secret)
        .with_identity(participant_identity(user))
        .with_name(user.full_name or user.username)
        .with_metadata(
            json.dumps({"user_id": user.id, "role": user.role.value})
        )
        .with_grants(
            VideoGrants(
                room_join=True,
                room=room_name,
                can_publish=publisher,
                can_subscribe=True,
                # Chat/bidding stay on the app's own WebSocket.
                can_publish_data=False,
            )
        )
        .with_ttl(timedelta(seconds=max(60, settings.LIVEKIT_TOKEN_TTL_SECONDS)))
        .to_jwt()
    )
    if isinstance(token, bytes):
        token = token.decode("utf-8")

    return {
        "token": token,
        "ws_url": settings.livekit_ws_url,
        "room_name": room_name,
        "identity": participant_identity(user),
        "participant_role": "publisher" if publisher else "viewer",
        "can_publish": publisher,
        "can_subscribe": True,
    }
