"""Address book: multiple saved shipping/return addresses per user.

The address flagged ``is_default_shipping`` is mirrored onto
``users.shipping_address`` (JSON) so the existing bid/buy gate and order
snapshot logic continue to work without changes.
"""

import json

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.address import parse_shipping_address, validate_shipping_address
from app.database import get_db
from app.models import User, UserAddress
from app.schemas import AddressBookIn
from app.security import get_current_user

router = APIRouter(prefix="/addresses", tags=["addresses"])


def _serialize(a: UserAddress) -> dict:
    return {
        "id": a.id,
        "full_name": a.full_name,
        "line": a.line1,
        "line2": a.line2,
        "city": a.city,
        "state": a.state,
        "postcode": a.postcode,
        "country": a.country,
        "phone": a.phone,
        "is_default_shipping": bool(a.is_default_shipping),
        "is_return_address": bool(a.is_return_address),
        "created_at": a.created_at.isoformat() if a.created_at else None,
    }


def shipping_json(a: UserAddress) -> str:
    """JSON blob stored on users.shipping_address / orders.shipping_address."""
    return json.dumps(
        {
            "full_name": a.full_name,
            "line": a.line1,
            "line2": a.line2,
            "city": a.city,
            "state": a.state,
            "postcode": a.postcode,
            "country": a.country,
            "phone": a.phone,
        }
    )


def _rows(db: Session, user_id: int) -> list[UserAddress]:
    return list(
        db.scalars(
            select(UserAddress)
            .where(UserAddress.user_id == user_id)
            .order_by(UserAddress.is_default_shipping.desc(), UserAddress.id.asc())
        )
    )


def _legacy_migrate(db: Session, user: User) -> None:
    """If the user saved an address before the address book existed, surface
    it as the default shipping entry."""
    if _rows(db, user.id):
        return
    parsed = parse_shipping_address(user.shipping_address)
    if not parsed:
        return
    try:
        norm = validate_shipping_address(parsed)
    except ValueError:
        return
    row = UserAddress(
        user_id=user.id,
        full_name=norm["full_name"] or user.full_name or user.username,
        line1=norm["line"],
        line2=norm["line2"],
        city=norm["city"],
        state=norm["state"],
        postcode=norm["postcode"],
        country=norm["country"],
        phone=norm["phone"],
        is_default_shipping=True,
        is_return_address=False,
    )
    db.add(row)
    db.commit()


def _sync_default(db: Session, user: User) -> None:
    """Ensure there is a default shipping address (if any exist) and mirror it
    onto users.shipping_address."""
    rows = _rows(db, user.id)
    if not rows:
        user.shipping_address = None
        db.commit()
        return
    default = next((r for r in rows if r.is_default_shipping), None)
    if default is None:
        default = rows[0]
        default.is_default_shipping = True
        db.flush()
    user.shipping_address = shipping_json(default)
    db.commit()


def _normalize(payload: AddressBookIn, user: User) -> dict:
    data = payload.model_dump()
    norm = validate_shipping_address(data)
    if not norm["full_name"]:
        norm["full_name"] = (user.full_name or user.username or "Customer")[:120]
    return norm


def _apply(row: UserAddress, norm: dict) -> None:
    row.full_name = norm["full_name"]
    row.line1 = norm["line"]
    row.line2 = norm["line2"]
    row.city = norm["city"]
    row.state = norm["state"]
    row.postcode = norm["postcode"]
    row.country = norm["country"]
    row.phone = norm["phone"]


@router.get("")
def list_addresses(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    _legacy_migrate(db, current_user)
    rows = _rows(db, current_user.id)
    return {"addresses": [_serialize(r) for r in rows]}


@router.post("", status_code=status.HTTP_201_CREATED)
def create_address(
    payload: AddressBookIn,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    try:
        norm = _normalize(payload, current_user)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    existing = _rows(db, current_user.id)
    make_default = bool(payload.is_default_shipping) or not existing
    if make_default:
        db.execute(
            update(UserAddress)
            .where(UserAddress.user_id == current_user.id)
            .values(is_default_shipping=False)
        )
    row = UserAddress(
        user_id=current_user.id,
        is_default_shipping=make_default,
        is_return_address=bool(payload.is_return_address),
    )
    _apply(row, norm)
    db.add(row)
    db.flush()
    if make_default:
        current_user.shipping_address = shipping_json(row)
    db.commit()
    db.refresh(row)
    return _serialize(row)


@router.put("/{address_id}")
def update_address(
    address_id: int,
    payload: AddressBookIn,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    row = db.scalar(
        select(UserAddress).where(
            UserAddress.id == address_id, UserAddress.user_id == current_user.id
        )
    )
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Address not found")
    try:
        norm = _normalize(payload, current_user)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))
    _apply(row, norm)
    row.is_return_address = bool(payload.is_return_address)
    if payload.is_default_shipping and not row.is_default_shipping:
        db.execute(
            update(UserAddress)
            .where(UserAddress.user_id == current_user.id, UserAddress.id != row.id)
            .values(is_default_shipping=False)
        )
        row.is_default_shipping = True
    elif not payload.is_default_shipping and row.is_default_shipping:
        other = next(
            (r for r in _rows(db, current_user.id) if r.id != row.id),
            None,
        )
        if other is not None:
            row.is_default_shipping = False
            other.is_default_shipping = True
    db.flush()
    _sync_default(db, current_user)
    db.refresh(row)
    return _serialize(row)


@router.post("/{address_id}/default")
def set_default_address(
    address_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    row = db.scalar(
        select(UserAddress).where(
            UserAddress.id == address_id, UserAddress.user_id == current_user.id
        )
    )
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Address not found")
    db.execute(
        update(UserAddress)
        .where(UserAddress.user_id == current_user.id)
        .values(is_default_shipping=False)
    )
    row.is_default_shipping = True
    db.flush()
    current_user.shipping_address = shipping_json(row)
    db.commit()
    db.refresh(row)
    return _serialize(row)


@router.delete("/{address_id}")
def delete_address(
    address_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    row = db.scalar(
        select(UserAddress).where(
            UserAddress.id == address_id, UserAddress.user_id == current_user.id
        )
    )
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Address not found")
    db.delete(row)
    db.flush()
    _sync_default(db, current_user)
    return {"ok": True}
