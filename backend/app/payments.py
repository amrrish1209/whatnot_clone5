"""Payments: Stripe (test mode) with a local fake gateway fallback.

Gateway selection (`PAYMENTS_PROVIDER` setting):
  * "stripe" — real Stripe API calls (requires STRIPE_SECRET_KEY,
    sk_test_... in test mode). Raises PaymentError if unconfigured.
  * "auto"   — Stripe when a real sk_test_/sk_live_ key is set,
               otherwise the fake gateway below.
  * "fake"   — local simulation, no network/keys needed. Deterministic
               PaymentIntent ids; behaviour keys off the PM id:
                 pm_card_chargeDeclined        -> requires_payment_method
                 pm_card_authenticationRequired -> requires_action
                 anything else (pm_card_visa…)  -> succeeded

Automatic charging: when an auction settles, `charge_winner` creates +
confirms (off-session) a PaymentIntent for the winning order against
the buyer's default saved card. Success flips the order to `paid`;
failure leaves it `pending_payment` with payment_status/payment_error
recorded so POST /orders/{id}/retry-payment can re-attempt after the
buyer saves a working card.
"""

import hashlib
from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.config import settings
from app.models import Order, OrderStatus, PaymentMethod, User, utcnow


class PaymentError(Exception):
    """Raised when attaching a payment method fails (mapped to HTTP 400)."""


@dataclass
class SavedCardInfo:
    customer_id: str
    brand: str = ""
    last4: str = ""
    exp_month: int | None = None
    exp_year: int | None = None


@dataclass
class IntentResult:
    id: str
    status: str  # succeeded | requires_payment_method | requires_action | ...
    error: str = ""


# --------------------------------------------------------------------------
# Gateways
# --------------------------------------------------------------------------

class FakeGateway:
    """Stripe test-mode simulation. No network, deterministic ids."""

    provider_name = "stripe_fake"

    def ensure_customer_and_attach(self, user: User, pm_id: str) -> SavedCardInfo:
        customer_id = user.stripe_customer_id or f"cus_test_{user.id}"
        low = pm_id.lower()
        if "chargeddeclined" in low or "declined" in low:
            brand, last4 = "visa", "0002"
        elif "authenticationrequired" in low:
            brand, last4 = "visa", "3184"
        elif "mastercard" in low:
            brand, last4 = "mastercard", "5555"
        elif "amex" in low:
            brand, last4 = "amex", "0005"
        else:
            brand, last4 = "visa", "4242"
        return SavedCardInfo(customer_id, brand, last4, 12, 2034)

    def detach(self, provider_pm_id: str) -> None:
        return None

    def create_and_confirm_payment(
        self, *, amount_cents: int, currency: str, payment_method: PaymentMethod,
        customer_id: str, idempotency_key: str,
    ) -> IntentResult:
        pi_id = "pi_test_" + hashlib.sha256(idempotency_key.encode()).hexdigest()[:24]
        pm = payment_method.provider_payment_method_id.lower()
        if "declined" in pm:
            return IntentResult(pi_id, "requires_payment_method", "Your card was declined. (test mode)")
        if "authenticationrequired" in pm:
            return IntentResult(pi_id, "requires_action", "Authentication is required. (test mode)")
        return IntentResult(pi_id, "succeeded")


class StripeGateway:
    """Real Stripe calls (test mode keys behave exactly like live ones,
    just without moving money)."""

    provider_name = "stripe"

    def __init__(self, secret_key: str):
        import stripe  # lazy: fake mode must not require the SDK

        self._stripe = stripe
        stripe.api_key = secret_key

    def ensure_customer_and_attach(self, user: User, pm_id: str) -> SavedCardInfo:
        stripe = self._stripe
        try:
            pm = stripe.PaymentMethod.retrieve(pm_id)
            customer_id = user.stripe_customer_id or ""
            if not customer_id:
                customer = stripe.Customer.create(
                    email=user.email,
                    name=user.full_name or user.username,
                    payment_method=pm_id,
                    invoice_settings={"default_payment_method": pm_id},
                )
                customer_id = customer.id
            else:
                try:
                    pm.attach(customer=customer_id)
                except Exception:
                    pass  # already attached is fine
                stripe.Customer.modify(
                    customer_id,
                    invoice_settings={"default_payment_method": pm_id},
                )
        except Exception as exc:
            raise PaymentError(str(exc)) from exc
        card = getattr(pm, "card", None)
        return SavedCardInfo(
            customer_id=customer_id,
            brand=(getattr(card, "brand", "") or "") if card else "",
            last4=(getattr(card, "last4", "") or "") if card else "",
            exp_month=getattr(card, "exp_month", None) if card else None,
            exp_year=getattr(card, "exp_year", None) if card else None,
        )

    def detach(self, provider_pm_id: str) -> None:
        try:
            self._stripe.PaymentMethod.detach(provider_pm_id)
        except Exception:
            pass

    def create_and_confirm_payment(
        self, *, amount_cents: int, currency: str, payment_method: PaymentMethod,
        customer_id: str, idempotency_key: str,
    ) -> IntentResult:
        stripe = self._stripe
        try:
            intent = stripe.PaymentIntent.create(
                amount=amount_cents,
                currency=currency,
                customer=customer_id or None,
                payment_method=payment_method.provider_payment_method_id,
                confirm=True,
                off_session=True,
                idempotency_key=idempotency_key,
                metadata={"order_id": "", "payment_method_id": str(payment_method.id)},
            )
            err = ""
            lpe = getattr(intent, "last_payment_error", None)
            if lpe is not None:
                err = getattr(lpe, "message", "") or str(lpe)
            return IntentResult(intent.id, intent.status, err)
        except Exception as exc:  # stripe.error.CardError carries .payment_intent
            pi = getattr(exc, "payment_intent", None)
            if pi is not None:
                return IntentResult(pi.id, getattr(pi, "status", "") or "requires_payment_method", str(exc))
            return IntentResult("", "requires_payment_method", str(exc))


def get_gateway():
    provider = settings.PAYMENTS_PROVIDER.lower()
    key = settings.STRIPE_SECRET_KEY or ""
    use_stripe = provider == "stripe" or (
        provider == "auto" and key.startswith(("sk_test_", "sk_live_"))
    )
    if use_stripe:
        if not key:
            raise PaymentError("STRIPE_SECRET_KEY is not configured")
        return StripeGateway(key)
    return FakeGateway()


# --------------------------------------------------------------------------
# Payment-method storage + automatic winner charging
# --------------------------------------------------------------------------

def get_default_payment_method(db: Session, user_id: int) -> PaymentMethod | None:
    return db.scalars(
        select(PaymentMethod)
        .where(PaymentMethod.user_id == user_id)
        .order_by(PaymentMethod.is_default.desc(), PaymentMethod.created_at.desc())
    ).first()


def has_payment_method(db: Session, user_id: int) -> bool:
    return get_default_payment_method(db, user_id) is not None


def save_payment_method(
    db: Session, user: User, provider_pm_id: str, set_as_default: bool = True
) -> PaymentMethod:
    gateway = get_gateway()
    info = gateway.ensure_customer_and_attach(user, provider_pm_id)  # may raise PaymentError
    existing = db.scalar(
        select(PaymentMethod).where(
            PaymentMethod.user_id == user.id,
            PaymentMethod.provider_payment_method_id == provider_pm_id,
        )
    )
    first = existing is None and get_default_payment_method(db, user.id) is None
    make_default = set_as_default or first
    if make_default:
        db.execute(
            update(PaymentMethod)
            .where(PaymentMethod.user_id == user.id, PaymentMethod.is_default.is_(True))
            .values(is_default=False)
            .execution_options(synchronize_session=False)
        )
    if existing is None:
        existing = PaymentMethod(
            user_id=user.id,
            provider=gateway.provider_name,
            provider_payment_method_id=provider_pm_id,
        )
        db.add(existing)
    existing.provider = gateway.provider_name
    existing.provider_customer_id = info.customer_id
    existing.brand = info.brand
    existing.last4 = info.last4
    existing.exp_month = info.exp_month
    existing.exp_year = info.exp_year
    existing.is_default = make_default or existing.is_default
    user.stripe_customer_id = info.customer_id
    db.commit()
    db.refresh(existing)
    return existing


def charge_winner(db: Session, order: Order | None) -> Order | None:
    """Create+confirm a PaymentIntent for a settled order's winner.

    Success -> order paid. Failure/no card -> stays pending_payment with
    payment_status/payment_error recorded (retryable). Commits.
    """
    if order is None or order.status == OrderStatus.PAID:
        return order
    pm = get_default_payment_method(db, order.buyer_id)
    if pm is None:
        order.payment_status = "no_payment_method"
        order.payment_error = "No payment method on file for buyer"
        db.commit()
        db.refresh(order)
        return order
    gateway = get_gateway()
    buyer = db.get(User, order.buyer_id)
    customer_id = pm.provider_customer_id or (buyer.stripe_customer_id if buyer else "")
    amount_cents = int((order.amount * 100).to_integral_value(rounding=ROUND_HALF_UP))
    intent = gateway.create_and_confirm_payment(
        amount_cents=amount_cents,
        currency=settings.PAYMENTS_CURRENCY.lower(),
        payment_method=pm,
        customer_id=customer_id,
        idempotency_key=f"order-{order.id}-pm-{pm.id}",
    )
    order.payment_provider = gateway.provider_name
    order.payment_method_id = pm.id
    if intent.id:
        order.payment_intent_id = intent.id
    order.payment_status = intent.status
    if intent.status == "succeeded":
        order.status = OrderStatus.PAID
        order.paid_at = utcnow()
        order.payment_error = ""
    else:
        order.payment_error = intent.error or f"Payment {intent.status}"
    db.commit()
    db.refresh(order)
    return order
