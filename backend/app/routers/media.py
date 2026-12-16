"""Seller video uploads for product lots.

Files are stored under backend/uploads/ (or $MEDIA_UPLOAD_DIR) and served
by the app at /media/<filename> (mounted in main.py). The returned relative
URL can be saved as a product's `video_url` (ProductCreate / media PATCH),
so the video plays in the live room during bidding.

Note: on free-tier hosts the filesystem is ephemeral — uploads survive until
the next restart/redeploy. Sellers who need a permanent video can paste a
direct MP4/WebM link instead.
"""

import os
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile, status

from app.models import Role, User
from app.security import get_current_user, require_role

router = APIRouter(tags=["media"])

UPLOAD_DIR = Path(
    os.environ.get("MEDIA_UPLOAD_DIR")
    or (Path(__file__).resolve().parents[2] / "uploads")
)

MAX_VIDEO_BYTES = 100 * 1024 * 1024  # 100 MB
_ALLOWED_EXTENSIONS = {".mp4", ".webm", ".mov", ".m4v"}
_ALLOWED_TYPES = {
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "video/x-m4v",
    "video/x-mov",
    "application/octet-stream",
}


@router.post("/media/video", status_code=status.HTTP_201_CREATED)
async def upload_video(
    file: UploadFile = File(...),
    seller: User = Depends(require_role(Role.SELLER)),
):
    """Upload a product video (seller only). Returns {"url": "/media/..."}."""
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in _ALLOWED_EXTENSIONS and (file.content_type or "") not in _ALLOWED_TYPES:
        raise HTTPException(
            status_code=415,
            detail="Please choose an MP4, WebM or MOV video file.",
        )
    if suffix not in _ALLOWED_EXTENSIONS:
        suffix = ".mp4"

    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    filename = f"{uuid.uuid4().hex}{suffix}"
    destination = UPLOAD_DIR / filename

    written = 0
    with destination.open("wb") as out:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            written += len(chunk)
            if written > MAX_VIDEO_BYTES:
                out.close()
                destination.unlink(missing_ok=True)
                raise HTTPException(
                    status_code=413, detail="Video is too large (max 100 MB)."
                )
            out.write(chunk)

    return {"url": f"/media/{filename}", "filename": filename}


MAX_IMAGE_BYTES = 10 * 1024 * 1024
_ALLOWED_IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif"}
_ALLOWED_IMAGE_TYPES = {
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/heic",
    "image/heif",
    "application/octet-stream",
}


@router.post("/media/image", status_code=status.HTTP_201_CREATED)
async def upload_image(
    file: UploadFile = File(...),
    user: User = Depends(get_current_user),
):
    """Upload a DM photo (any signed-in user). Returns {"url": "/media/..."}."""
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in _ALLOWED_IMAGE_EXTENSIONS and (file.content_type or "") not in _ALLOWED_IMAGE_TYPES:
        raise HTTPException(
            status_code=415,
            detail="Please choose a JPG, PNG, GIF, WebP or HEIC image.",
        )
    if suffix not in _ALLOWED_IMAGE_EXTENSIONS:
        suffix = ".jpg"

    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    filename = f"{uuid.uuid4().hex}{suffix}"
    destination = UPLOAD_DIR / filename

    written = 0
    with destination.open("wb") as out:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            written += len(chunk)
            if written > MAX_IMAGE_BYTES:
                out.close()
                destination.unlink(missing_ok=True)
                raise HTTPException(
                    status_code=413, detail="Image is too large (max 10 MB)."
                )
            out.write(chunk)

    return {"url": f"/media/{filename}", "filename": filename}
