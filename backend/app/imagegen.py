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
import zlib
from pathlib import Path
from urllib.parse import quote_plus

import httpx

# Products.image_url is String(500); keep generated URLs comfortably under.
MAX_IMAGE_URL_LEN = 490

# Extra prompt words per shop category, so a typed title in that category
# generates the right kind of picture (e.g. Cars -> a vehicle, not a toy car
# model kit). Keys are the lowercase category names used by web/mobile.
CATEGORY_HINTS = {
    "trending": "trending popular product",
    "cars": "automotive vehicle car",
    "comics": "comic book artwork",
    "shoes": "footwear shoes sneakers",
    "dress": "fashion dress clothing",
    "toys": "toy product",
    "coins": "collectible coin currency",
    "money": "paper money banknotes cash",
    "beauty": "beauty cosmetics makeup",
}

# Pre-generated sample pictures stored in app/sample_images/. When a seller
# types words matching a sample (in the same category), that stored image is
# reused instantly — no waiting for a fresh generation. Each entry is
# (category, keyword phrases matched against title+description, filename),
# most specific first within each category.
SAMPLE_DIR = Path(__file__).with_name("sample_images")
SAMPLE_IMAGES = [
    ("trending", ("viral",), "trending-viral.jpg"),
    ("trending", ("gadget",), "trending-gadget.jpg"),
    ("cars", ("sports car",), "cars-sports-car.jpg"),
    ("cars", ("pickup truck", "truck"), "cars-pickup-truck.jpg"),
    ("comics", ("spider-man", "spiderman"), "comics-spider-man.jpg"),
    ("comics", ("batman",), "comics-batman.jpg"),
    ("shoes", ("running shoes", "running shoe"), "shoes-running.jpg"),
    ("shoes", ("white sneakers", "sneakers"), "shoes-white-sneakers.jpg"),
    ("dress", ("evening dress", "gown"), "dress-evening.jpg"),
    ("dress", ("summer dress", "floral dress"), "dress-summer.jpg"),
    ("toys", ("lego", "castle"), "toys-lego-castle.jpg"),
    ("toys", ("teddy bear",), "toys-teddy-bear.jpg"),
    ("coins", ("gold coin",), "coins-gold.jpg"),
    ("coins", ("silver coin",), "coins-silver.jpg"),
    ("money", ("banknotes", "stack of money"), "money-stack.jpg"),
    ("money", ("dollar", "cash"), "money-dollars.jpg"),
    ("beauty", ("lipstick",), "beauty-lipstick.jpg"),
    ("beauty", ("perfume",), "beauty-perfume.jpg"),
]


def find_sample_image(title: str, category: str, description: str = "") -> Path | None:
    """Stored sample picture for this listing's words, or None."""
    cat = category.strip().lower()
    text = f"{title} {description}".lower()
    for sample_cat, keywords, filename in SAMPLE_IMAGES:
        if cat == sample_cat and any(k in text for k in keywords):
            path = SAMPLE_DIR / filename
            if path.is_file():
                return path
    return None


def seed_for_prompt(prompt: str) -> int:
    """Stable seed for a prompt: the same typed words reuse the cached
    generated image at Pollinations instead of generating a new one."""
    return zlib.crc32(prompt.encode("utf-8")) % 1_000_000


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
        hint = CATEGORY_HINTS.get(category.strip().lower())
        if hint:
            parts.append(hint)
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
    seed: int | None,
    base_url: str,
    width: int = 1024,
    height: int = 1024,
) -> str:
    """Generated image URL for a product listing (used as its image_url).

    With seed=None the seed is derived from the prompt itself, so typing
    the same words again hits the already-generated (cached) image.
    """
    prompt = build_product_image_prompt(title, category, description, condition)
    if seed is None:
        seed = seed_for_prompt(prompt)
    return pollinations_image_url(prompt, seed, base_url, width, height)


# Well-known Pokemon names, checked in the listing title/description.
_POKEMON_NAMES = [
    "pikachu", "charizard", "bulbasaur", "ivysaur", "venusaur", "squirtle",
    "wartortle", "blastoise", "gengar", "eevee", "snorlax", "mewtwo", "mew",
    "lucario", "greninja", "garchomp", "dragonite", "gyarados", "lapras", "ditto",
]
_POKEMON_CACHE: dict[str, str | None] = {}


def pokemon_tcg_image_url(term: str) -> str | None:
    """Real Pokemon TCG card scan URL for a Pokemon name (official card API).

    Returns the large scan image hosted on images.pokemontcg.io, or None
    when the API has no match / is unreachable (callers fall back to AI).
    Results are cached per term for the life of the process.
    """
    key = term.strip().lower()
    if key in _POKEMON_CACHE:
        return _POKEMON_CACHE[key]
    result: str | None = None
    cacheable = False  # only cache definitive 200 answers, not transient failures
    try:
        with httpx.Client(
            timeout=10.0,
            headers={"User-Agent": "WhatnotClone/1.0 (+https://github.com/amrrish1209/whatnot_clone5)"},
        ) as client:
            for attempt in (1, 2):
                r = client.get(
                    "https://api.pokemontcg.io/v2/cards",
                    params={"q": f"name:{term.strip()}*", "pageSize": 5, "select": "images"},
                )
                if (r.status_code == 429 or r.status_code >= 500) and attempt == 1:
                    time.sleep(2)  # anonymous API rate limit / flaky 5xx: one retry
                    continue
                if r.status_code == 200:
                    cacheable = True
                    # First result(s) may have no scan; take the first with an image.
                    for card in r.json().get("data") or []:
                        images = card.get("images") or {}
                        url = images.get("large") or images.get("small")
                        if url and len(url) <= 500:
                            result = url
                            break
                break
    except Exception:
        result = None
    if cacheable:
        _POKEMON_CACHE[key] = result
    return result


def find_real_card_image(title: str, category: str = "", description: str = "") -> str | None:
    """Official Pokemon TCG scan for Pokemon listings; None for everything
    else (non-Pokemon products fall through to AI generation). Generic
    "Pokemon" listings use an iconic Pikachu scan."""
    text = f"{title} {description}".lower()
    term: str | None = None
    for name in _POKEMON_NAMES:
        if name in text:
            term = name.capitalize()
            break
    if term is None and ("pokemon" in text or "pokeman" in text):
        term = "Pikachu"
    if term is None:
        return None
    return pokemon_tcg_image_url(term)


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
