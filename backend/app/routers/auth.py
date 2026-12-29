import json
import re
import secrets

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.address import parse_shipping_address, validate_shipping_address
from app.database import get_db
from app.firebase_auth import FirebaseNotConfiguredError, verify_firebase_id_token
from app.google_auth import verify_google_credential
from app.models import Role, User, UserAddress
from app.routers.referrals import resolve_inviter_id
from app.schemas import (
    EmailCheckIn,
    FirebaseLogin,
    GoogleLogin,
    PasswordChange,
    ShippingAddressIn,
    TokenOut,
    UserLogin,
    UserOut,
    UserRegister,
    UserUpdate,
)
from app.security import create_access_token, get_current_user, hash_password, verify_password

router = APIRouter(prefix="/auth", tags=["auth"])

ACCOUNT_EXISTS_DETAIL = "An account with this email already exists — please log in instead."


@router.post("/check-email")
def check_email(payload: EmailCheckIn, db: Session = Depends(get_db)):
    """Tell the sign-up form whether an account already exists for an email."""
    email = str(payload.email).strip().lower()
    existing = db.scalar(select(User).where(func.lower(User.email) == email))
    return {"exists": existing is not None}


@router.post("/register", response_model=TokenOut, status_code=status.HTTP_201_CREATED)
def register(payload: UserRegister, db: Session = Depends(get_db)):
    """Create a buyer or seller account and return a JWT for it."""
    existing = db.scalar(select(User).where(func.lower(User.email) == payload.email.lower()))
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=ACCOUNT_EXISTS_DETAIL,
        )
    taken_username = db.scalar(select(User).where(User.username == payload.username))
    if taken_username is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="That username is already taken — please choose another.",
        )
    user = User(
        email=payload.email,
        username=payload.username,
        full_name=payload.full_name,
        hashed_password=hash_password(payload.password),
        role=payload.role,
        country=payload.country,
        phone=(payload.phone or "").strip()[:30],
        referred_by_id=resolve_inviter_id(db, payload.referral_code),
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
    """Derive a free username from the display name first (bids/chat show
    the username), falling back to the email local-part."""
    base = re.sub(r"[^a-z0-9_]", "_", (full_name or "").lower()).strip("_")[:60]
    if not base:
        base = re.sub(r"[^a-z0-9_]", "_", (email.split("@")[0] or "").lower()).strip("_")[:60]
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


def _find_or_create_social_user(
    db: Session,
    *,
    uid_column: str,
    uid: str,
    email: str,
    full_name: str,
    role: Role,
    conflict_detail: str,
    country: str = "",
    phone: str = "",
    referral_code: str = "",
    create_only: bool = False,
) -> User:
    """Find-or-create the local account for a verified external identity.

    Matches by provider subject id first (``google_sub``/``firebase_uid``),
    then by email (linking the subject), else creates a new account with
    a random unknowable password (provider-only sign-in from then on).

    With ``create_only`` (the sign-up form) an existing account is a 409 so
    the UI can tell the user the account already exists instead of silently
    treating it as newly created.
    """
    column = getattr(User, uid_column)
    user = db.scalar(select(User).where(column == uid))
    if user is None:
        user = db.scalar(select(User).where(func.lower(User.email) == email))
    if user is not None:
        if create_only:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=ACCOUNT_EXISTS_DETAIL)
        linked = getattr(user, uid_column)
        if linked and linked != uid:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=conflict_detail)
        if not linked:
            setattr(user, uid_column, uid)
            db.commit()
            db.refresh(user)
    if user is None:
        full_name = (full_name or email.split("@")[0])[:120]
        user = User(
            email=email,
            username=_unique_google_username(db, email, full_name),
            full_name=full_name,
            hashed_password=hash_password(secrets.token_urlsafe(48)),
            role=role if role in (Role.BUYER, Role.SELLER) else Role.BUYER,
            country=(country or "")[:80],
            phone=(phone or "").strip()[:30],
            referred_by_id=resolve_inviter_id(db, referral_code),
        )
        setattr(user, uid_column, uid)
        db.add(user)
        db.commit()
        db.refresh(user)
    return user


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
    full_name = (
        str(claims.get("name") or "").strip()
        or f"{claims.get('given_name') or ''} {claims.get('family_name') or ''}".strip()
        or email.split("@")[0]
    )
    user = _find_or_create_social_user(
        db,
        uid_column="google_sub",
        uid=google_sub,
        email=email,
        full_name=full_name,
        role=payload.role,
        conflict_detail="This email is linked to a different Google account",
        referral_code=payload.referral_code,
        create_only=payload.create_only,
    )

    if not user.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Account is inactive")
    return TokenOut(access_token=create_access_token(user), user=UserOut.model_validate(user))


@router.post("/firebase", response_model=TokenOut)
def firebase_login(payload: FirebaseLogin, db: Session = Depends(get_db)):
    """Exchange a Firebase Auth ID token for our session JWT.

    Firebase owns the credential check (email/password or Google
    provider); we verify the token signature/audience here, sync the
    local profile (matched by firebase_uid, then email), and issue the
    same session JWT as every other login — so roles, seller gating and
    admin suspend stay authoritative in this database.
    """
    try:
        claims = verify_firebase_id_token(payload.id_token)
    except FirebaseNotConfiguredError:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Firebase sign-in is not configured on the server",
        )
    except ValueError as exc:
        # Fallback: raw Google ID token (native clients without Firebase
        # config send Google tokens here) — verify via the Google path and
        # link by google_sub, exactly like POST /auth/google.
        try:
            gclaims = verify_google_credential(payload.id_token)
        except ValueError:
            gclaims = None
        if gclaims is not None:
            guser = _find_or_create_social_user(
                db,
                uid_column="google_sub",
                uid=str(gclaims["sub"]),
                email=str(gclaims["email"]).strip().lower(),
                full_name=payload.full_name.strip()
                or str(gclaims.get("name") or "").strip()
                or str(gclaims.get("email") or "").split("@")[0],
                role=payload.role,
                conflict_detail="This email is linked to a different Google account",
                country=payload.country,
                phone=payload.phone,
                referral_code=payload.referral_code,
                create_only=payload.create_only,
            )
            if not guser.is_active:
                raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Account is inactive")
            return TokenOut(access_token=create_access_token(guser), user=UserOut.model_validate(guser))
        reason = str(exc)
        detail = (
            f"Could not verify Firebase sign-in ({reason[:160]}) — try again"
            if reason.startswith(("certs fetch failed", "signing key", "bad token header"))
            else f"Invalid or expired Firebase credential: {reason}"
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=detail,
            headers={"WWW-Authenticate": "Bearer"},
        )
    firebase_uid = str(claims["sub"])
    email = str(claims.get("email") or "").strip().lower() or f"{firebase_uid}@firebase.local"
    full_name = payload.full_name.strip() or str(claims.get("name") or "").strip() or email.split("@")[0]
    user = _find_or_create_social_user(
        db,
        uid_column="firebase_uid",
        uid=firebase_uid,
        email=email,
        full_name=full_name,
        role=payload.role,
        conflict_detail="This email is linked to a different Firebase account",
        country=payload.country,
        phone=payload.phone,
        referral_code=payload.referral_code,
        create_only=payload.create_only,
    )
    if not user.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Account is inactive")
    return TokenOut(access_token=create_access_token(user), user=UserOut.model_validate(user))


@router.get("/me", response_model=UserOut)
def me(current_user: User = Depends(get_current_user)):
    return current_user


@router.get("/shipping-address")
def get_shipping_address(current_user: User = Depends(get_current_user)):
    """The buyer's saved delivery address (null when none saved yet)."""
    return {"address": parse_shipping_address(current_user.shipping_address)}


@router.put("/shipping-address")
def put_shipping_address(
    payload: ShippingAddressIn,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Save (replace) the buyer's delivery address after validation."""
    try:
        normalized = validate_shipping_address(payload.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    if not normalized["full_name"]:
        normalized["full_name"] = (current_user.full_name or current_user.username or "Customer")[:120]
    current_user.shipping_address = json.dumps(normalized)
    # Keep the address book in sync: update the default shipping entry when
    # this endpoint is used (e.g. from the live-room gate), or create one.
    row = db.scalar(
        select(UserAddress)
        .where(UserAddress.user_id == current_user.id, UserAddress.is_default_shipping.is_(True))
        .order_by(UserAddress.id.asc())
    )
    if row is None:
        row = db.scalar(
            select(UserAddress)
            .where(UserAddress.user_id == current_user.id)
            .order_by(UserAddress.id.asc())
        )
    if row is None:
        row = UserAddress(user_id=current_user.id, is_default_shipping=True, is_return_address=False)
        db.add(row)
    else:
        row.is_default_shipping = True
    row.full_name = normalized["full_name"]
    row.line1 = normalized["line"]
    row.line2 = normalized["line2"]
    row.city = normalized["city"]
    row.state = normalized["state"]
    row.postcode = normalized["postcode"]
    row.country = normalized["country"]
    row.phone = normalized["phone"]
    db.commit()
    return {"address": normalized}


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
                detail=ACCOUNT_EXISTS_DETAIL,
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
