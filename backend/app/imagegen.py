"""Automatic AI product images via Pollinations.ai (no API key needed).

Pollinations serves a generated image directly from a prompt URL:
    https://image.pollinations.ai/prompt/<url-encoded prompt>?width=1024&height=1024&seed=42&nologo=true
So when a seller queues a product without an image, the backend stores such
a URL as the product's image_url and the web/mobile clients display it like
any other image. Building the URL needs no network call and no API key on
our side; Pollinations generates the picture on first fetch. A fixed seed
per product keeps the same image stable across loads.
"""

import struct
import time
from urllib.parse import quote_plus

import httpx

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


def image_dimensions(data: bytes) -> tuple[int, int] | None:
    """(width, height) of a JPEG/PNG byte string, without decoding it."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) >= 24:
        width, height = struct.unpack(">II", data[16:24])
        return width, height
    if data[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            if marker in (0xC0, 0xC1, 0xC2):
                height, width = struct.unpack(">HH", data[i + 5 : i + 9])
                return width, height
            if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
                i += 2
                continue
            seglen = struct.unpack(">H", data[i + 2 : i + 4])[0]
            if seglen < 2:
                break
            i += 2 + seglen
    return None


def is_placeholder_image(data: bytes) -> bool:
    """True for Pollinations' busy placeholder (not the requested square image)."""
    dims = image_dimensions(data)
    return dims is not None and dims[0] != dims[1]


def _default_transport(url: str, timeout: float) -> tuple[int, str, bytes]:
    with httpx.Client(
        timeout=timeout,
        follow_redirects=True,
        headers={"User-Agent": "WhatnotClone/1.0 (+https://github.com/amrrish1209/whatnot_clone5)"},
    ) as client:
        r = client.get(url)
        return r.status_code, r.headers.get("content-type", ""), r.content


def fetch_generated_image(
    url: str,
    *,
    attempts: int = 3,
    timeout: float = 25.0,
    delay: float = 4.0,
    transport=None,
) -> bytes | None:
    """Fetch a generated image, retrying while Pollinations is busy.

    Returns the image bytes, or None if every attempt was busy/failed.
    `transport(url, timeout) -> (status, content_type, bytes)` is
    injectable for tests.
    """
    get = transport or _default_transport
    for attempt in range(max(1, attempts)):
        try:
            status, ctype, data = get(url, timeout)
        except Exception:
            status, ctype, data = 0, "", b""
        if (
            status == 200
            and ctype.startswith("image/")
            and len(data) > 1000
            and not is_placeholder_image(data)
        ):
            return data
        if attempt < attempts - 1:
            time.sleep(delay)
    return None
