"""Delivery-address validation + parsing (shared by auth/auction/ws).

Addresses are stored on the user as a JSON string (see User.shipping_address)
and snapshotted onto orders at win time so the seller can ship without
depending on the buyer device. Validation is deliberately light-touch:
required line/city/state/postcode, Indian PIN format when the country is
India/blank, optional phone sanity check.
"""

import json
import re

_PIN_RE = re.compile(r"^\d{6}$")


def parse_shipping_address(raw: str | None) -> dict | None:
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return None
    return data if isinstance(data, dict) else None


def validate_shipping_address(data: dict) -> dict:
    """Normalize + validate; raises ValueError with a user-facing message."""
    line = str(data.get("line") or "").strip()
    city = str(data.get("city") or "").strip()
    state = str(data.get("state") or "").strip()
    postcode = str(data.get("postcode") or "").strip()
    country = str(data.get("country") or "").strip() or "India"
    phone = str(data.get("phone") or "").strip()
    if not line or not city or not state or not postcode:
        raise ValueError("Please fill street address, city, state and PIN code.")
    if country.lower() in ("india", "in"):
        if not _PIN_RE.match(postcode):
            raise ValueError("Enter a valid 6-digit Indian PIN code.")
    elif not (3 <= len(postcode) <= 10):
        raise ValueError("Enter a valid postcode.")
    if phone:
        digits = re.sub(r"\D", "", phone)
        if digits.startswith("91") and len(digits) == 12:
            digits = digits[2:]
        if len(digits) != 10:
            raise ValueError("Enter a valid 10-digit phone number.")
        phone = digits
    return {
        "line": line,
        "city": city,
        "state": state,
        "postcode": postcode,
        "country": country,
        "phone": phone,
    }


def has_valid_shipping_address(user) -> bool:
    parsed = parse_shipping_address(getattr(user, "shipping_address", None))
    if not parsed:
        return False
    try:
        validate_shipping_address(parsed)
        return True
    except ValueError:
        return False
