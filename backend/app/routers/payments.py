"""Saved payment methods: buyers attach a card before bidding so the
winner can be charged automatically when an auction settles."""

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import PaymentMethod, User
from app.payments import PaymentError, get_gateway, save_payment_method
from app.schemas import PaymentMethodCreate, PaymentMethodOut
from app.security import get_current_user

router = APIRouter(prefix="/payments", tags=["payments"])


@router.post(
    "/method",
    response_model=PaymentMethodOut,
    status_code=status.HTTP_201_CREATED,
)
def add_payment_method(
    payload: PaymentMethodCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Save a payment method for the signed-in buyer.

    Body: {"payment_method_id": "pm_card_visa", "set_as_default": true}
    ("pm_card_visa", "pm_card_mastercard", "pm_card_chargeDeclined", …
    are Stripe's test PaymentMethods; in fake-gateway mode any pm_…
    id is accepted and simulated.)
    """
    try:
        return save_payment_method(
            db, current_user, payload.payment_method_id, payload.set_as_default
        )
    except PaymentError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/methods", response_model=list[PaymentMethodOut])
def list_payment_methods(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return db.scalars(
        select(PaymentMethod)
        .where(PaymentMethod.user_id == current_user.id)
        .order_by(PaymentMethod.is_default.desc(), PaymentMethod.created_at.desc())
    ).all()


@router.delete("/methods/{method_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_payment_method(
    method_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    pm = db.get(PaymentMethod, method_id)
    if pm is None or pm.user_id != current_user.id:
        raise HTTPException(status_code=404, detail="Payment method not found")
    was_default = pm.is_default
    provider_pm_id = pm.provider_payment_method_id
    db.delete(pm)
    db.commit()
    try:
        get_gateway().detach(provider_pm_id)
    except Exception:
        pass
    if was_default:
        nxt = db.scalars(
            select(PaymentMethod)
            .where(PaymentMethod.user_id == current_user.id)
            .order_by(PaymentMethod.created_at.desc())
        ).first()
        if nxt is not None:
            nxt.is_default = True
            db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
