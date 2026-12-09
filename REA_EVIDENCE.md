# REA investigation — Whatnot (public web) → clean-room clone

Date: 2026-12-09. Tool: REA (`morluto/rea`) MCP + in-app browser for readable
page text. Target: `https://www.whatnot.com/en-GB` (logged-out only).
No account was created, no bids placed, no traffic intercepted beyond
normal page loads in a user-visible browser.

## Observations (evidence-backed)

### REA browser capture (structural)
- `capture_browser_scenario` launch-mode load of `https://www.whatnot.com/`
  succeeded; origin `https://www.whatnot.com`, Chromium 158. Parent
  Evidence `ev_b5c57424f2c22ce75335f46ffb773a7af2c954098140cc080687880465ccc7f6`
  (summary `ev_cdff5c8fe25f9e7d224e92bedea8ad983311bcf012c2896a26dc71d0bba6312b`).
  Default capture retained only the final URL — accessibility/DOM were
  `not_requested`, so this proves loadability, not page content.
- CDP `inspect_web_page` on the loaded tab (Evidence parent
  `ev_4acd5ee2f3498a3b9f0908bdda0c7f8b5280f0977e569195c4934eecc90c6c3c`,
  target list `ev_f14742e1748f50cc2feb8cccecab66321293032ec74561589297feae196f36cc`):
  - Title: “Whatnot: Shop, Sell, Connect”; URL `/en-GB`.
  - Counts: 862 DOM nodes, 374 accessibility nodes, 136 scripts,
    116 resources, 1 frame, 5 storage keys.
  - Scripts are Next.js chunks under
    `https://www.whatnot.com/cdn/assets/d903fdc0b0d63fa2/_next/static/chunks/…`
    including `app/%5Blocale%5D/(main)/(home-layout)/…` — i.e. a
    locale-prefixed Next.js app router deployment.
  - Bot protection: Kasada (`x-kpsdk-v=j-1.2.1020`, `/fp`, `/tl` requests).
  - Screenshot Evidence `ev_6e661193ca9a2387bb78d5133e0931a61a846eed1f8e0cc37410656d975406df`
    (167,227-byte PNG, viewport 929×917).
  - Limitations: DOM view is structural only (node/attribute names, no
    text or values); observation began at attach time, so earlier network
    activity is unavailable; several sections were policy-filtered.

### Readable public pages (in-app browser snapshot)
- Landing `/en-GB`: header logo, **Become a Seller**, **Log in**, **Sign up**;
  hero video “Various shows at Whatnot”, heading “The live shopping
  marketplace”, subcopy “Shop, sell, and connect around the things you
  love.”, “Download Whatnot” QR blocks, **How it works** button;
  “Join the fun” — “fast-paced auctions, incredible flash sales, live
  show giveaways”; carousels with images of designer toys, fashion,
  sports, comics, and a Nike shoe (“We've got it all”, “Find incredible
  deals on name brands”); footer columns Whatnot (Blog, Engineering,
  Careers, FAQ) and Get Help (Order Status, Shipping and Delivery,
  Returns, Payment Options, Contact Us), Terms/Privacy, language
  selector (Deutsch, Australian/British English, English, español,
  français, italiano, 日本語, Nederlands), social links.
- Footer links (hrefs observed): `/en-GB/seller`, `/en-GB/engineering`,
  `/en-GB/careers`, `/en-GB/terms`, `/en-GB/privacy`,
  `blog.teamwhatnot.com`, `help.whatnot.com/hc/…` (order status,
  shipping, returns, BNPL payment options, contact).
- Auth modal (“Join Whatnot!”): Sign up / Log in tabs.
  - Sign up: Continue with Google / Facebook, Full name, Email,
    Password (visibility toggle), Country (defaults 🇬🇧 United Kingdom),
    “I am at least 18 years old” checkbox, Terms/Privacy links, Sign up.
  - Log in: Google / Facebook / Apple, Email or username, Password,
    Log in, “Forgot your password?”.
  - No credentials were submitted.
- Seller page `/en-GB/seller` (“Selling on Whatnot”): How Fees Work,
  Start selling; seller-story carousel (categories Beauty, Coins and
  money, Sports cards, Women's fashion with follower/item-sold stats);
  “The fastest and most fun way to sell”; marketing stats (650,000
  weekly joiners, 80% monthly buyers, 10× sales, £6bn in 2025);
  “Lowest rates in the industry … as low as 3%”; FAQ accordion
  (“fast and easy to start selling live”, “millions of shoppers”,
  “Auctions, fixed price, flash sales, and more ways to sell”).

## Inferences used for the clone (not directly observed logged-out)
- Logged-in live feed, live-room layout (stage + current lot + bid box +
  chat + followers), product tray/details, timed-auction countdown with
  anti-sniping extension, Buy Now, watchlist/follow, search by
  seller/product, seller studio “go live” flow, order/payment states.
  These implement the *described* model (auctions/flash sales per the
  landing copy) with original code, copy, brand (“bidlive”) and
  emoji/CSS-generated visuals. No Whatnot code, logos, images, video,
  or API endpoints were copied or called by the clone.

## Unknowns / not established
- Logged-in routes, API origins/shapes, WebSocket chat/bid protocol,
  exact fee schedule beyond “as low as 3%”, checkout/payment providers,
  seller studio internals, mobile app behaviour, and any behaviour
  behind the Kasada bot wall or login. REA passive capture cannot
  establish these without an authenticated, user-owned session.

## Visual restyle (user-requested, after initial build)

Measured from the public landing via in-app browser computed styles:
yellow hero `rgb(255,228,20)`, dark sections `rgb(17,17,17)`, black
footer `rgb(0,0,0)`, buttons `rgb(28,28,28)` full-pill, H1 52px/700
system-ui. The clone was restyled to that palette/layout (yellow hero
with phone mockup + decorative QR block, dark “Join the fun” band,
yellow deals band, black footer, black-pill CTAs, “whatnot” text
wordmark). Still no copied assets/code/APIs; short functional headings
(as observed) are reused for the lookalike demo.

## Clone mapping
| Observed surface | Clone implementation |
|---|---|
| Landing hero + categories + live shows | `Home` in `src/App.tsx` |
| Auth modal fields/tabs | `AuthModal` |
| `/seller` page, stories, fee tiers | `SellerPage` |
| Auctions / flash sales / giveaways concept | `LiveRoom` simulation (`src/data.ts`) |
| Order Status / Get Help | `OrdersPage` (demo checkout) |
| Seller onboarding | `Dashboard` (create-a-show demo) |
