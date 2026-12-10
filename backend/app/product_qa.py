"""Product-only Q&A assistant for live-room chat.

Answers questions about the lot currently being sold (price, condition,
size, delivery, payment...) from the listing's own fields. Questions on
any other topic get a short redirect back to the product. This is a
deterministic rule-based responder — no external AI service or API key —
so answers always match the actual listing data in the database.
"""

import re
from decimal import Decimal, InvalidOperation

PRODUCT_QA_USERNAME = "Product Assistant"

_PRICE_WORDS = ("price", "cost", "how much", "buy now", "expensive", "cheap")
_CONDITION_WORDS = ("condition", "quality", "damaged", "damage", "scratch", "mint", "worn", "defect")
_SIZE_WORDS = ("size", "dimension", "length", "which uk", "uk size", "fit me")
_DELIVERY_WORDS = ("deliver", "delivery", "ship", "shipping", "postage", "arrive", "dispatch", "when will")
_PAYMENT_WORDS = ("pay", "payment", "card", "charged", "charge", "stripe")
_MATERIAL_WORDS = ("color", "colour", "material", "made of", "leather", "fabric", "cotton", "plastic", "metal")
_SELLER_WORDS = ("seller", "who is selling", "who made", "who owns")
_RETURN_WORDS = ("return", "refund", "exchange", "send it back")
_WHAT_WORDS = ("describe", "tell me about", "details", "spec", "about this", "about the")

_INTERROGATIVE_STARTERS = {
    "what", "how", "when", "where", "why", "can", "is", "are", "do", "does",
    "did", "will", "would", "which",
}
_ALL_TOPIC_WORDS = (
    _PRICE_WORDS + _CONDITION_WORDS + _SIZE_WORDS + _DELIVERY_WORDS
    + _PAYMENT_WORDS + _MATERIAL_WORDS + _SELLER_WORDS + _RETURN_WORDS + _WHAT_WORDS
)

_COLOR_WORDS = [
    "red", "blue", "white", "black", "gold", "silver", "green", "yellow",
    "pink", "purple", "orange", "brown", "grey", "gray",
]
_MATERIAL_FOUND_WORDS = ["leather", "plastic", "metal", "cotton", "fabric", "wooden", "gold", "silver"]


def is_product_question(text: str) -> bool:
    """True when a chat message looks like a question worth answering."""
    t = (text or "").strip().lower()
    if not t:
        return False
    if t.startswith(("@product", "@assistant", "product assistant")):
        return True
    if "?" in t:
        return True
    first = re.split(r"[^a-z']+", t)[0] if t else ""
    return first in _INTERROGATIVE_STARTERS and any(w in t for w in _ALL_TOPIC_WORDS)


def _money(value) -> str:
    try:
        amount = Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError):
        return "—"
    if amount == amount.to_integral_value():
        return f"£{amount:,.0f}"
    return f"£{amount:,.2f}"


def _size_from_listing(title: str, description: str) -> str | None:
    m = re.search(r"\bUK\s?\d+(?:\.\d+)?\b", f"{title} {description}", re.IGNORECASE)
    return m.group(0).upper().replace("UK ", "UK ") if m else None


def answer_product_question(text: str, product: dict) -> str | None:
    """Answer a product question from listing fields, or None when the
    message is not a question (normal chat is left alone)."""
    if not is_product_question(text):
        return None
    t = text.strip().lower()
    title = product.get("title") or "this product"
    desc = (product.get("description") or "").strip()
    category = product.get("category") or "this category"
    condition = (product.get("condition") or "").strip()
    current = product.get("current_price")
    buy_now = product.get("buy_now_price")

    def has(*words: str) -> bool:
        return any(w in t for w in words)

    if has(*_RETURN_WORDS):
        return (
            f"I don't have returns information for the {title} in this listing — "
            "please ask the seller in chat."
        )
    if has(*_DELIVERY_WORDS):
        return (
            "After you win and pay, the seller ships the item and marks it "
            "Shipped/Delivered in Orders. Delivery time depends on the "
            "seller's postage — they haven't specified times in this listing."
        )
    if has("buy now") or has(*_PRICE_WORDS):
        msg = f"The current price for {title} is {_money(current)}."
        if buy_now:
            msg += f" You can also Buy Now for {_money(buy_now)}."
        else:
            msg += " This lot is auction only (no Buy Now price)."
        msg += " Bidding lasts 30 seconds; bids in the final 5 seconds extend it by 5 seconds."
        return msg
    if has(*_PAYMENT_WORDS):
        return (
            "Save a payment card before bidding. If you win the auction, "
            "your saved card is charged automatically."
        )
    if has(*_CONDITION_WORDS):
        answer = f"Condition: {condition or 'not specified by the seller'}."
        if desc:
            answer += f" Seller's description: {desc}"
        return answer
    if has(*_SIZE_WORDS):
        size = _size_from_listing(title, desc)
        if size:
            return f"The listing mentions size {size} for the {title}."
        return (
            f"The seller hasn't given a size for the {title} in this listing — "
            "please ask the seller in chat."
        )
    if has(*_MATERIAL_WORDS):
        haystack = f"{title} {desc}".lower()
        found = [w for w in _COLOR_WORDS + _MATERIAL_FOUND_WORDS if re.search(rf"\b{w}\b", haystack)]
        # De-duplicate, keep order.
        found = list(dict.fromkeys(found))
        if found:
            return f"From the listing for {title}: {' / '.join(found)}."
        return (
            f"The seller hasn't mentioned colour/material for the {title} — "
            "please ask the seller in chat."
        )
    if has(*_SELLER_WORDS):
        seller = product.get("seller_name") or "the seller running this live show"
        return f"This {title} is sold by {seller} in this live show."
    title_words = {w for w in re.findall(r"[a-z0-9]+", title.lower()) if len(w) > 3}
    references_product = (
        has(*_WHAT_WORDS)
        or " this " in f" {t} "
        or bool(title_words & set(re.findall(r"[a-z0-9]+", t)))
    )
    if references_product:
        bits = [f"{title} ({category})"]
        if desc:
            bits.append(desc)
        bits.append(f"Condition: {condition or 'not specified'}.")
        bits.append(f"Current price: {_money(current)}.")
        return " ".join(bits)

    # It is a question, but not about this product.
    return (
        f"I can only help with questions about this product. Ask me about the price, "
        f"condition, size, delivery or payment for the {title}."
    )
