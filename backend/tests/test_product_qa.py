"""Product-only Q&A assistant: answers come from the listing fields."""

from app.product_qa import answer_product_question, is_product_question

PRODUCT = {
    "title": "White sneakers UK 9",
    "description": "Clean white leather sneakers",
    "category": "Shoes",
    "condition": "New",
    "current_price": "80",
    "buy_now_price": "120",
    "status": "live",
    "seller_name": "Category Seller",
}


def test_price_question_includes_current_and_buy_now():
    ans = answer_product_question("What is the price?", PRODUCT)
    assert ans is not None
    assert "£80" in ans
    assert "Buy Now" in ans and "£120" in ans


def test_price_question_without_buy_now_says_auction_only():
    ans = answer_product_question("How much does it cost?", {**PRODUCT, "buy_now_price": None})
    assert ans is not None
    assert "£80" in ans
    assert "auction only" in ans


def test_condition_question_uses_listing_fields():
    ans = answer_product_question("What is the condition?", PRODUCT)
    assert ans is not None
    assert "New" in ans
    assert "Clean white leather sneakers" in ans


def test_size_question_extracts_uk_size_from_title():
    ans = answer_product_question("What size are they?", PRODUCT)
    assert ans is not None
    assert "UK 9" in ans


def test_size_question_without_size_in_listing_asks_seller():
    product = {**PRODUCT, "title": "White sneakers", "description": "Clean white leather sneakers"}
    ans = answer_product_question("What size are they?", product)
    assert ans is not None
    assert "hasn't given a size" in ans


def test_delivery_and_payment_questions():
    delivery = answer_product_question("When will it be delivered?", PRODUCT)
    assert delivery is not None and "Orders" in delivery and "Shipped" in delivery
    payment = answer_product_question("How do I pay if I win?", PRODUCT)
    assert payment is not None and "saved card is charged automatically" in payment


def test_off_topic_question_redirects_to_product():
    ans = answer_product_question("What is your favourite food?", PRODUCT)
    assert ans is not None
    assert "only help with questions about this product" in ans
    assert "White sneakers UK 9" in ans


def test_plain_chat_is_not_a_question():
    assert answer_product_question("nice shoes!", PRODUCT) is None
    assert answer_product_question("hello room", PRODUCT) is None
    assert not is_product_question("hello room")
    assert is_product_question("how much is this")
    assert is_product_question("What is the price")
