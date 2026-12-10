"""Automatic AI product images via Pollinations.ai (no API key needed).

Pollinations serves a generated image directly from a prompt URL:
    https://image.pollinations.ai/prompt/<url-encoded prompt>?width=1024&height=1024&seed=42&nologo=true
So when a seller queues a product without an image, the backend stores such
a URL as the product's image_url and the web/mobile clients display it like
any other image. Building the URL needs no network call and no API key on
our side; Pollinations generates the picture on first fetch. A fixed seed
per product keeps the same image stable across loads.
"""

from urllib.parse import quote_plus

# Products.image_url is String(500); keep generated URLs comfortably under.
MAX_IMAGE_URL_LEN = 490


def build_product_image_prompt(
    title: str,
    category: str = "",
    description: str = "",
    condition: str = "",
) -> str:
    """Turn listing fields into one short image-generation prompt."""
    parts = [title.strip()]
    if category.strip():
        parts.append(f"{category.strip()} product photo")
    if condition.strip():
        parts.append(f"{condition.strip()} condition")
    desc = " ".join(description.split())[:120]
    if desc:
        parts.append(desc)
    parts.append("clean studio product photography, e-commerce listing photo")
    prompt = ", ".join(p for p in parts if p)
    return " ".join(prompt.split())[:300]


def pollinations_image_url(
    prompt: str,
    seed: int,
    base_url: str,
    width: int = 1024,
    height: int = 1024,
) -> str:
    """Build a Pollinations image URL for a prompt (truncated to fit limits)."""
    prompt = " ".join(prompt.split())
    while True:
        url = (
            f"{base_url.rstrip('/')}/{quote_plus(prompt)}"
            f"?width={width}&height={height}&seed={seed}&nologo=true"
        )
        if len(url) <= MAX_IMAGE_URL_LEN or len(prompt) <= 20:
            return url
        prompt = prompt[:-20].rstrip()


def product_image_url(
    title: str,
    category: str,
    description: str,
    condition: str,
    seed: int,
    base_url: str,
    width: int = 1024,
    height: int = 1024,
) -> str:
    """Generated image URL for a product listing (used as its image_url)."""
    prompt = build_product_image_prompt(title, category, description, condition)
    return pollinations_image_url(prompt, seed, base_url, width, height)
