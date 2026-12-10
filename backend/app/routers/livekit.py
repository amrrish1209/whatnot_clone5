"""POST /streams/{id}/livekit-token — WebRTC join tokens for a room.

The owning seller receives a publisher token; buyers (and any other
signed-in user) receive a viewer token. Requires the app's JWT, like
the room WebSocket. When LiveKit keys are not configured this returns
503 and clients fall back to the product video/image stage.
"""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.database import get_db
from app.livekit import LiveKitNotConfigured, generate_livekit_token, is_publisher
from app.models import StreamStatus, User
from app.routers.streams import get_stream_or_404
from app.schemas import LiveKitTokenOut
from app.security import get_current_user

router = APIRouter(prefix="/streams", tags=["livekit"])


@router.post("/{stream_id}/livekit-token", response_model=LiveKitTokenOut)
def create_livekit_token(
    stream_id: int,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    stream = get_stream_or_404(db, stream_id)
    if stream.status == StreamStatus.ENDED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This stream has ended",
        )
    # The owning seller may start/preview their camera before the show
    # is marked live; viewers can only join once the stream is live.
    if not is_publisher(user, stream) and stream.status != StreamStatus.LIVE:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This stream is not live yet",
        )
    try:
        return generate_livekit_token(user, stream)
    except LiveKitNotConfigured as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc
