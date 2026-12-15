import re
import secrets

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.database import get_db
from app.google_auth import verify_google_credential
from app.models import Role, User
from app.schemas import (
    GoogleLogin,
    PasswordChange,
    TokenOut,
    UserLogin,
    UserOut,
    UserRegister,
    UserUpdate,
)
from app.security import create_access_token, get_current_user, hash_password, verify_password

router = APIRouter(prefix="/auth", tags=["auth"])


@router.post("/register", response_model=TokenOut, status_code=status.HTTP_201_CREATED)
def register(payload: UserRegister, db: Session = Depends(get_db)):
    """Create a buyer or seller account and return a JWT for it."""
    existing = db.scalar(
        select(User).where(
            or_(func.lower(User.email) == payload.email.lower(), User.username == payload.username)
        )
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An account with that email or username already exists",
        )
    user = User(
        email=payload.email,
        username=payload.username,
        full_name=payload.full_name,
        hashed_password=hash_password(payload.password),
        role=payload.role,
        country=payload.country,
        phone=(payload.phone or "").strip()[:30],
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return TokenOut(access_token=create_access_token(user), user=UserOut.model_validate(user))


@router.post("/login", response_model=TokenOut)
def login(payload: UserLogin, db: Session = Depends(get_db)):
    """Exchange email + password for a JWT access token."""
    user = db.scalar(select(User).where(func.lower(User.email) == payload.email.strip().lower()))
    if user is None or not verify_password(payload.password, user.hashed_password):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if not user.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Account is inactive")
    return TokenOut(access_token=create_access_token(user), user=UserOut.model_validate(user))


def _unique_google_username(db: Session, email: str, full_name: str) -> str:
    """Derive a free username from the Google email/name for a new account."""
    base = re.sub(r"[^a-z0-9_]", "_", (email.split("@")[0] or "").lower()).strip("_")[:60]
    if not base:
        base = re.sub(r"[^a-z0-9_]", "_", full_name.lower()).strip("_")[:60]
    if not base or len(base) < 3:
        base = "user"
    candidate = base
    suffix = 0
    while db.scalar(select(User).where(User.username == candidate)) is not None:
        suffix += 1
        tail = f"_{suffix}"
        candidate = (base[: 80 - len(tail)] + tail) if suffix < 100 else f"{base[:70]}_{secrets.token_hex(4)}"
        if suffix > 1000:  # pragma: no cover - astronomically unlikely
            candidate = f"{base[:70]}_{secrets.token_hex(6)}"
            break
    return candidate[:80]


@router.post("/google", response_model=TokenOut)
def google_login(payload: GoogleLogin, db: Session = Depends(get_db)):
    """Sign in (or sign up) with a verified Google ID token.

    Existing accounts are matched by Google ``sub`` first, then by verified
    email (and linked to that sub). New accounts get the role sent by the
    frontend (buyer by default; only meaningful on first sign-up) plus a
    random unknowable password — they sign in with Google from then on.
    """
    try:
        claims = verify_google_credential(payload.credential)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired Google credential",
            headers={"WWW-Authenticate": "Bearer"},
        )
    google_sub = str(claims["sub"])
    email = str(claims["email"]).strip().lower()

    user = db.scalar(select(User).where(User.google_sub == google_sub))
    if user is None:
        user = db.scalar(select(User).where(func.lower(User.email) == email))
        if user is not None:
            if user.google_sub and user.google_sub != google_sub:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="This email is linked to a different Google account",
                )
            user.google_sub = google_sub
            db.commit()
            db.refresh(user)

    if user is None:
        full_name = (
            str(claims.get("name") or "").strip()
            or f"{claims.get('given_name') or ''} {claims.get('family_name') or ''}".strip()
            or email.split("@")[0]
        )[:120]
        role = payload.role if payload.role in (Role.BUYER, Role.SELLER) else Role.BUYER
        user = User(
            email=email,
            username=_unique_google_username(db, email, full_name),
            full_name=full_name,
            # Random unknowable password: Google-only account.
            hashed_password=hash_password(secrets.token_urlsafe(48)),
            role=role,
            country="",
            google_sub=google_sub,
        )
        db.add(user)
        db.commit()
        db.refresh(user)

    if not user.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Account is inactive")
    return TokenOut(access_token=create_access_token(user), user=UserOut.model_validate(user))


@router.get("/me", response_model=UserOut)
def me(current_user: User = Depends(get_current_user)):
    return current_user


@router.patch("/me", response_model=UserOut)
def update_me(
    payload: UserUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Update the signed-in user's profile (name / country / email)."""
    if payload.full_name is not None:
        current_user.full_name = payload.full_name
    if payload.country is not None:
        current_user.country = payload.country
    if payload.phone is not None:
        current_user.phone = payload.phone.strip()[:30]
    if payload.email is not None and payload.email != current_user.email:
        if not payload.current_password or not verify_password(
            payload.current_password, current_user.hashed_password
        ):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Current password is incorrect",
            )
        taken = db.scalar(select(User).where(func.lower(User.email) == payload.email.lower()))
        if taken is not None and taken.id != current_user.id:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="An account with that email already exists",
            )
        current_user.email = payload.email
    db.commit()
    db.refresh(current_user)
    return current_user


@router.post("/change-password")
def change_password(
    payload: PasswordChange,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Change password after verifying the current one."""
    if not verify_password(payload.current_password, current_user.hashed_password):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Current password is incorrect",
        )
    current_user.hashed_password = hash_password(payload.new_password)
    db.commit()
    return {"detail": "Password changed"}
