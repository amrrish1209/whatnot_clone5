/**
 * Seller Hub, multi-step Create Listing, Inventory, Schedule Show, and
 * buyer-facing listing preview / Profile Shop screens.
 * Device-local data lives in seller-store.ts; publishing into a live
 * backend show is delegated to App via callbacks.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ALL_CATEGORY_NAMES, fmt } from './data';
import {
  CONDITIONS,
  FORMAT_LABEL,
  HAZMAT_OPTIONS,
  blankListing,
  deviceTimeZone,
  effectiveQty,
  expandSlots,
  isSequentialListing,
  fieldsForCategory,
  formatShowDateTime,
  listingPrice,
  showBucket,
  subcategoriesFor,
  type Listing,
  type MediaItem,
  type ScheduledShow,
  type SellerStore,
  type ShippingProfile,
} from './seller-store';

const uid = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const emojiFor = (cat: string) => {
  const c = (cat || '').toLowerCase();
  if (c.includes('watch')) return '⌚';
  if (c.includes('sneak') || c.includes('shoe')) return '👟';
  if (c.includes('card')) return '🃏';
  if (c.includes('comic') || c.includes('manga')) return '📚';
  if (c.includes('beauty')) return '💄';
  if (c.includes('toy')) return '🧸';
  if (c.includes('coin')) return '🪙';
  if (c.includes('fashion') || c.includes('dress')) return '👕';
  if (c.includes('game')) return '🎮';
  if (c.includes('music')) return '🎸';
  if (c.includes('book')) return '📚';
  if (c.includes('jewel')) return '💍';
  if (c.includes('electronic')) return '🎧';
  return '🎁';
};

/** Read an image file into a downscaled JPEG data URL (keeps localStorage sane). */
async function fileToMedia(file: File): Promise<MediaItem | null> {
  if (file.type.startsWith('video/')) {
    return { kind: 'video', url: URL.createObjectURL(file), name: file.name };
  }
  if (!file.type.startsWith('image/')) return null;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no ctx');
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return { kind: 'photo', url: canvas.toDataURL('image/jpeg', 0.82), name: file.name };
  } catch {
    return null;
  }
}

function MediaView({ item, emoji }: { item?: MediaItem; emoji: string }) {
  if (!item) return <span className="media-fallback" aria-hidden>{emoji}</span>;
  if (item.kind === 'video') {
    return (
      <span className="media-fallback media-video" aria-hidden>
        ▶<small>{item.name}</small>
      </span>
    );
  }
  return <img src={item.url} alt="" onError={(e) => { e.currentTarget.style.display = 'none'; }} />;
}

export function ListingPreviewModal({ listing, sellerName, onClose, onBuy }: {
  listing: Listing;
  sellerName?: string;
  onClose: () => void;
  onBuy?: (l: Listing, variantLabel?: string) => void;
}) {
  const [idx, setIdx] = useState(0);
  const [variant, setVariant] = useState('');
  const price = listingPrice(listing);
  const qty = effectiveQty(listing);
  const chosenVariant = listing.variants.find((v) => v.value === variant);
  const left = listing.variantsEnabled
    ? chosenVariant ? Math.max(0, Number(chosenVariant.qty) || 0) : qty
    : qty;
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={listing.title} onClick={onClose}>
      <div className="modal detail-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <strong>{listing.title || 'Untitled listing'}</strong>
          <button className="iconbtn" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="detail-gallery">
          <MediaView item={listing.media[idx]} emoji={emojiFor(listing.category)} />
          {listing.media.length > 1 && (
            <div className="detail-thumbs">
              {listing.media.map((m, i) => (
                <button key={i} className={i === idx ? 'active' : ''} onClick={() => setIdx(i)} aria-label={`Media ${i + 1}`}>
                  <MediaView item={m} emoji={emojiFor(listing.category)} />
                </button>
              ))}
            </div>
          )}
        </div>
        <p className="detail-price">
          {listing.format === 'auction' && <>Starting bid <strong>{fmt(price)}</strong> · live auction</>}
          {listing.format === 'buy_now' && <><strong>{fmt(price)}</strong></>}
          {listing.format === 'giveaway' && <strong>FREE Giveaway</strong>}
        </p>
        <p className="muted small">{sellerName ? `Seller: ${sellerName} · ` : ''}{left > 0 ? `${left} left` : 'Sold out'}</p>
        {listing.variantsEnabled && listing.variants.length > 0 && (
          <label className="detail-field">Choose an Option
            <select value={variant} onChange={(e) => setVariant(e.target.value)}>
              <option value="">Select…</option>
              {listing.variants.map((v) => (
                <option key={v.id} value={v.value}>{v.name} {v.value} - {Math.max(0, Number(v.qty) || 0)} left</option>
              ))}
            </select>
          </label>
        )}
        <ul className="specs">
          <li><span>Category</span><strong>{listing.subcategory ? `${listing.category} › ${listing.subcategory}` : listing.category || '—'}</strong></li>
          <li><span>Condition</span><strong>{listing.condition || '—'}</strong></li>
          {listing.brand && <li><span>Brand</span><strong>{listing.brand}</strong></li>}
          {Object.entries(listing.attrs).filter(([, v]) => v).map(([k, v]) => (
            <li key={k}><span>{k}</span><strong>{v}</strong></li>
          ))}
        </ul>
        <p>{listing.description || 'No description provided.'}</p>
        <p className="muted small">Shipping calculated at checkout. Taxes may apply.</p>
        {onBuy && (
          <button
            className="btn yellow big full"
            disabled={left <= 0 || (listing.variantsEnabled && listing.variants.length > 0 && !variant)}
            onClick={() => onBuy(listing, variant || undefined)}
          >
            {listing.format === 'auction' ? 'Bid in live show' : listing.format === 'giveaway' ? 'Enter Giveaway' : `Buy Now · ${fmt(price)}`}
          </button>
        )}
      </div>
    </div>
  );
}

/* ------------------------------- Seller Hub ------------------------------- */

export function SellerHubPage(props: {
  store: SellerStore;
  userName: string;
  salesOrders: { amount: number; status: string }[];
  onCreateListing: () => void;
  onScheduleShow: () => void;
  onInventory: () => void;
  onShows: () => void;
  onOrders: () => void;
  onSettings: () => void;
  notify: (m: string) => void;
}) {
  const { store } = props;
  const active = store.listings.filter((l) => l.status === 'active').length;
  const drafts = store.listings.filter((l) => l.status === 'draft').length;
  const sold = store.listings.filter((l) => l.status === 'sold').length;
  const upcoming = store.shows.filter((s) => s.status === 'scheduled' && (!s.dateTime || new Date(s.dateTime).getTime() > Date.now())).length;
  const pastShows = store.shows.filter((s) => s.dateTime && new Date(s.dateTime).getTime() <= Date.now() && s.status !== 'live').length;
  const revenue = props.salesOrders.reduce((sum, o) => sum + (o.amount || 0), 0);
  const paidOut = props.salesOrders.filter((o) => ['paid', 'shipped', 'delivered'].includes(o.status)).reduce((s, o) => s + o.amount, 0);
  const row = (icon: string, title: string, sub: string, onClick: () => void) => (
    <button key={title} className="hub-row" onClick={onClick}>
      <span className="hub-row-icon" aria-hidden>{icon}</span>
      <span className="hub-row-text"><strong>{title}</strong><small>{sub}</small></span>
      <span className="hub-row-arrow">›</span>
    </button>
  );
  return (
    <main className="hub-page">
      <h1 className="hub-title">Seller Hub</h1>
      <p className="muted small">Signed in as {props.userName}</p>
      <div className="hub-cta-row">
        <button className="btn primary big" onClick={props.onCreateListing}>＋ Create Product</button>
        <button className="btn yellow big" onClick={props.onScheduleShow}>📅 Schedule Show</button>
      </div>
      {row('📦', 'Inventory', `${active} active · ${drafts} drafts · ${sold} sold`, props.onInventory)}
      {row('🎬', 'Shows', `${upcoming} upcoming · ${pastShows} past`, props.onShows)}
      {row('🧾', 'Orders & Shipping', `${props.salesOrders.length} orders to fulfil`, props.onOrders)}
      {row('🏷️', 'Offers', 'Buyers can make offers on your Buy It Now items', () => props.notify('Offers will appear here when buyers make an offer.'))}
      {row('💰', 'Finances / Payouts', `Revenue ${fmt(revenue)} · Paid out ${fmt(paidOut)} (8% fee)`, () => props.notify(`Payouts: ${fmt(paidOut)} paid out so far. Next payout after delivery confirmation.`))}
      {row('📊', 'Analytics', `${store.listings.length} listings · ${sold} sold · ${fmt(revenue)} revenue`, () => props.notify(`${store.listings.length} listings, ${sold} sold, ${fmt(revenue)} total sales.`))}
      {row('🚚', 'Shipping Profiles', `${store.shippingProfiles.length} profiles saved`, props.onCreateListing)}
      {row('⚙️', 'Settings', 'Account, payment methods, password', props.onSettings)}
      <p className="muted small center">Tip: tap Sell (+) at the bottom anytime to list an item, schedule a show, or open this hub.</p>
    </main>
  );
}

/* ------------------------------- Inventory ------------------------------- */

export function InventoryPage(props: {
  store: SellerStore;
  onChange: (next: SellerStore) => void;
  onCreateListing: () => void;
  onEditListing: (id: string) => void;
  onAddToShow: (listingId: string) => void;
  onBuyListing?: (l: Listing) => void;
  notify: (m: string) => void;
}) {
  const { store } = props;
  const [tab, setTab] = useState<'active' | 'drafts' | 'inactive' | 'sold'>('active');
  const [query, setQuery] = useState('');
  const [preview, setPreview] = useState<Listing | null>(null);
  const [pickerId, setPickerId] = useState<string | null>(null);
  const [expandedFeatures, setExpandedFeatures] = useState<string[]>([]);
  const counts = {
    active: store.listings.filter((l) => l.status === 'active').length,
    drafts: store.listings.filter((l) => l.status === 'draft').length,
    inactive: store.listings.filter((l) => l.status === 'inactive').length,
    sold: store.listings.filter((l) => l.status === 'sold').length,
  };
  const q = query.trim().toLowerCase();
  const statusForTab: Listing['status'] = tab === 'drafts' ? 'draft' : tab;
  const visible = store.listings.filter((l) => l.status === statusForTab && (!q || `${l.title} ${l.sku} ${l.category}`.toLowerCase().includes(q)));
  const update = (id: string, patch: Partial<Listing>) =>
    props.onChange({ ...store, listings: store.listings.map((l) => (l.id === id ? { ...l, ...patch, updatedAt: new Date().toISOString() } : l)) });
  const duplicate = (l: Listing) => {
    const copy: Listing = { ...l, id: uid('listing'), title: `${l.title} (copy)`, status: 'draft', productId: undefined, productIds: undefined, streamId: undefined, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    props.onChange({ ...store, listings: [copy, ...store.listings] });
    props.notify('Duplicated as a draft — edit it to publish.');
  };
  const EMPTY: Record<string, [string, string]> = {
    active: ['No active listings yet', 'Create a product and publish it to see it here.'],
    drafts: ['No drafts', 'Save an unfinished listing and it will wait here.'],
    inactive: ['Nothing inactive', 'Deactivated items hide from buyers and wait here.'],
    sold: ['Nothing sold yet', 'Sold items will appear here once an auction ends or stock runs out.'],
  };
  return (
    <main className="hub-page">
      <div className="hub-page-head">
        <h1 className="hub-title">Inventory</h1>
        <button className="btn primary" onClick={props.onCreateListing}>＋ Create Product</button>
      </div>
      <div className="searchbox inv-search" role="search">
        <span aria-hidden>🔎</span>
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search title, SKU, category…" aria-label="Search inventory" />
      </div>
      <div className="activity-tabs inv-tabs" role="tablist" aria-label="Inventory status">
        {([['active', `Active (${counts.active})`], ['drafts', `Drafts (${counts.drafts})`], ['inactive', `Inactive (${counts.inactive})`], ['sold', `Sold (${counts.sold})`]] as const).map(([key, label]) => (
          <button key={key} role="tab" aria-selected={tab === key} className={'activity-tab' + (tab === key ? ' active' : '')} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>
      {visible.length === 0 ? (
        <div className="activity-empty">
          <div className="activity-empty-icon" aria-hidden><span>w</span></div>
          <p className="activity-empty-title">{EMPTY[tab][0]}</p>
          <p className="activity-empty-sub">{EMPTY[tab][1]}</p>
          <p><button className="btn primary" onClick={props.onCreateListing}>＋ Create Product</button></p>
        </div>
      ) : (
        <div className="inv-list">
          {visible.map((l) => (
            <div key={l.id} className="inv-card">
              <button className="inv-thumb" onClick={() => setPreview(l)} aria-label={`Preview ${l.title}`}>
                <MediaView item={l.media[0]} emoji={emojiFor(l.category)} />
              </button>
              <div className="inv-meta">
                <strong className="inv-title">{l.title || 'Untitled'}</strong>
                <span className="muted small">{l.category || 'No category'} · Qty {effectiveQty(l)} · {l.condition || 'No condition'}</span>
                <span className="inv-badges">
                  <span className={'format-badge fmt-' + l.format}>{FORMAT_LABEL[l.format]}</span>
                  <span className="inv-price">{fmt(listingPrice(l))}</span>
                  {l.isTemporary && <span className="reserve-badge">Temporary</span>}
                  {l.reserveForLive && <span className="reserve-badge">Reserved for Live</span>}
                  {l.showIds.length > 0 ? (
                    <button type="button" className="linkbtn featured-btn" onClick={() => setExpandedFeatures((prev) => prev.includes(l.id) ? prev.filter((x) => x !== l.id) : [...prev, l.id])}>
                      Featured in {l.showIds.length} show{l.showIds.length === 1 ? '' : 's'} {expandedFeatures.includes(l.id) ? '▴' : '▾'}
                    </button>
                  ) : (
                    <span className="muted small">0 shows</span>
                  )}
                </span>
                {expandedFeatures.includes(l.id) && (
                  <span className="muted small featured-list">
                    {l.showIds.map((sid) => props.store.shows.find((s) => s.id === sid)?.title || 'Removed show').join(' · ')}
                  </span>
                )}
                <span className="inv-actions">
                  <button className="btn ghost small" onClick={() => props.onEditListing(l.id)}>Edit</button>
                  <button className="btn ghost small" onClick={() => duplicate(l)}>Duplicate</button>
                  <button className="btn ghost small" onClick={() => setPickerId(l.id)}>Add to Show</button>
                  {l.status === 'inactive' ? (
                    <button className="btn ghost small" onClick={() => { update(l.id, { status: 'active' }); props.notify('Reactivated — buyers can see it again.'); }}>Reactivate</button>
                  ) : l.status !== 'sold' && (
                    <button className="btn ghost small" onClick={() => { update(l.id, { status: 'inactive' }); props.notify('Deactivated — hidden from buyers.'); }}>Deactivate</button>
                  )}
                  <button className="btn ghost small" onClick={() => setPreview(l)}>View as Buyer</button>
                  <button className="btn ghost small danger" onClick={() => { props.onChange({ ...store, listings: store.listings.filter((x) => x.id !== l.id) }); props.notify('Listing deleted.'); }}>Delete</button>
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
      {pickerId && (() => {
        const listing = store.listings.find((l) => l.id === pickerId);
        const upcoming = store.shows.filter((s) => showBucket(s) === 'upcoming');
        return (
          <div className="overlay sheet-overlay" role="dialog" aria-modal="true" aria-label="Add to show" onClick={() => setPickerId(null)}>
            <div className="store-sheet" onClick={(e) => e.stopPropagation()}>
              <div className="store-head"><strong>Add to Show</strong><button className="iconbtn" onClick={() => setPickerId(null)} aria-label="Close">✕</button></div>
              <p className="muted small">Add “{listing?.title || 'this item'}” to:</p>
              {upcoming.length === 0 ? <p className="muted center">No upcoming shows yet — schedule one first.</p> : upcoming.map((s) => {
                const inShow = listing?.showIds.includes(s.id);
                return (
                  <button key={s.id} className="hub-row" disabled={inShow} onClick={() => {
                    if (!listing || inShow) return;
                    props.onChange({
                      ...store,
                      listings: store.listings.map((l) => (l.id === listing.id ? { ...l, showIds: [...l.showIds, s.id] } : l)),
                      shows: store.shows.map((x) => (x.id === s.id ? { ...x, listingIds: [...x.listingIds, listing.id] } : x)),
                    });
                    props.notify(`Added to “${s.title}”.`);
                    setPickerId(null);
                  }}>
                    <span className="hub-row-text"><strong>{s.title}</strong><small>{formatShowDateTime(s.dateTime, s.timezone)} · {s.listingIds.length} item(s)</small></span>
                    <span>{inShow ? '✓ Added' : '＋ Add'}</span>
                  </button>
                );
              })}
              <button className="btn ghost full" onClick={() => { props.onAddToShow(pickerId); setPickerId(null); }}>Schedule a new Show →</button>
            </div>
          </div>
        );
      })()}
      {preview && <ListingPreviewModal listing={preview} onClose={() => setPreview(null)} onBuy={props.onBuyListing} />}
    </main>
  );
}

/* ---------------------------- Create Listing flow ---------------------------- */

const STEP_LABELS = ['Media', 'Details', 'Pricing', 'Shipping', 'Review'];

export function CreateListingPage(props: {
  store: SellerStore;
  onChange: (next: SellerStore) => void;
  sellerId: string | number;
  initial?: Listing;
  onDone: (dest: 'inventory' | 'schedule' | 'hub', listingId?: string) => void;
  onPublishBackend: (listing: Listing) => Promise<void>;
  notify: (m: string) => void;
}) {
  const editing = !!props.initial;
  const [form, setForm] = useState<Listing>(() => props.initial ? { ...props.initial, variants: props.initial.variants.map((v) => ({ ...v })), media: [...props.initial.media] } : blankListing(props.sellerId));
  const [step, setStep] = useState(1);
  const [done, setDone] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [catQuery, setCatQuery] = useState('');
  const [mediaUrl, setMediaUrl] = useState('');
  const [scanOpen, setScanOpen] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [newProfile, setNewProfile] = useState<ShippingProfile>({ id: '', name: '', weight: '', dims: '', packageType: 'Box', costType: 'flat', cost: '' });
  const [showProfileForm, setShowProfileForm] = useState(false);
  const set = (patch: Partial<Listing>) => setForm((f) => ({ ...f, ...patch, updatedAt: new Date().toISOString() }));
  const setAttr = (k: string, v: string) => setForm((f) => ({ ...f, attrs: { ...f.attrs, [k]: v } }));

  const addFiles = async (files: FileList | null) => {
    if (!files) return;
    const items: MediaItem[] = [];
    for (const file of Array.from(files)) {
      const m = await fileToMedia(file);
      if (m) items.push(m);
    }
    if (items.length) set({ media: [...form.media, ...items] });
  };
  const addUrl = () => {
    const u = mediaUrl.trim();
    if (!u) return;
    const isVideo = /\.(mp4|webm|mov)(\?|$)/i.test(u) || u.includes('youtube.com') || u.includes('youtu.be');
    set({ media: [...form.media, { kind: isVideo ? 'video' : 'photo', url: u, name: u }] });
    setMediaUrl('');
  };
  const moveMedia = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= form.media.length) return;
    const media = [...form.media];
    [media[i], media[j]] = [media[j], media[i]];
    set({ media });
  };
  const makeMain = (i: number) => {
    if (i === 0) return;
    const media = [...form.media];
    const [m] = media.splice(i, 1);
    media.unshift(m);
    set({ media });
  };

  const stepErrors = (s: number): string[] => {
    const errs: string[] = [];
    if (s === 1) {
      if (!form.media.some((m) => m.kind === 'photo')) errs.push('Add at least 1 photo (your main photo first).');
    }
    if (s === 2) {
      if (!form.category.trim()) errs.push('Choose a category.');
      if (!form.title.trim()) errs.push('Add a title buyers can search for.');
      if (!form.description.trim()) errs.push('Add a description (condition details, flaws, measurements, what is included).');
      if (!form.condition) errs.push('Pick a condition.');
      if (form.variantsEnabled) {
        if (!form.variants.length) errs.push('Add at least one variant, or turn variants off.');
        form.variants.forEach((v, i) => {
          if (!v.value.trim()) errs.push(`Variant ${i + 1} needs a value (e.g. Size 10).`);
          if (Number(v.qty) < 0) errs.push(`Variant ${i + 1} quantity cannot be negative.`);
        });
      } else if (Number(form.quantity) < 1) {
        errs.push('Quantity available must be at least 1.');
      }
    }
    if (s === 3) {
      if (form.format === 'auction' && !(Number(form.startingBid) > 0)) errs.push('Auction items need a starting bid greater than 0.');
      if (form.format === 'buy_now' && !(Number(form.fixedPrice) > 0)) errs.push('Buy It Now items need a fixed price greater than 0.');
      if (form.format === 'buy_now' && form.reserveForLive && form.showIds.length === 0) errs.push('Reserve for Live is ON — select at least one show, or turn it off to sell on your Profile Shop anytime.');
      if (form.format === 'giveaway' && form.showIds.length === 0) errs.push('Giveaways need a show — select one.');
    }
    if (s === 4) {
      if (!form.shippingProfileId) errs.push('Choose a shipping profile (or create one).');
    }
    return errs;
  };
  const allErrors = () => [1, 2, 3, 4].flatMap((s) => stepErrors(s).map((msg) => ({ step: s, msg })));
  const subcats = subcategoriesFor(form.category);
  const catFields = fieldsForCategory(form.category);
  const filteredCats = ALL_CATEGORY_NAMES.filter((c) => !catQuery || c.toLowerCase().includes(catQuery.toLowerCase())).slice(0, 8);

  const upsert = (listing: Listing) => {
    const exists = props.store.listings.some((l) => l.id === listing.id);
    props.onChange({
      ...props.store,
      listings: exists
        ? props.store.listings.map((l) => (l.id === listing.id ? listing : l))
        : [listing, ...props.store.listings],
      recentCategories: form.category && !props.store.recentCategories.includes(form.category)
        ? [form.category, ...props.store.recentCategories].slice(0, 5)
        : props.store.recentCategories,
    });
  };
  const saveDraft = () => {
    const keepStatus = editing && form.status !== 'draft' ? form.status : 'draft';
    upsert({ ...form, status: keepStatus, updatedAt: new Date().toISOString() });
    props.notify('Draft saved — find it in Inventory > Drafts.');
    props.onDone('inventory', form.id);
  };
  const publish = async () => {
    const errs = allErrors();
    if (errs.length) {
      setShowErrors(true);
      setStep(errs[0].step);
      return;
    }
    const status: Listing['status'] = editing && form.status !== 'draft' ? form.status : 'active';
    const saved: Listing = { ...form, status, updatedAt: new Date().toISOString() };
    upsert(saved);
    try {
      await props.onPublishBackend(saved);
    } catch { /* backend publish is best-effort; local listing is saved */ }
    setForm(saved);
    setDone(true);
    window.scrollTo({ top: 0 });
  };
  const addProfile = () => {
    if (!newProfile.name.trim()) return;
    const prof: ShippingProfile = { ...newProfile, id: uid('ship') };
    props.onChange({ ...props.store, shippingProfiles: [...props.store.shippingProfiles, prof] });
    set({ shippingProfileId: prof.id });
    setShowProfileForm(false);
    setNewProfile({ id: '', name: '', weight: '', dims: '', packageType: 'Box', costType: 'flat', cost: '' });
    props.notify(`Shipping profile “${prof.name}” created and selected.`);
  };
  const toggleShow = (id: string) => set({ showIds: form.showIds.includes(id) ? form.showIds.filter((x) => x !== id) : [...form.showIds, id] });

  if (done) {
    return (
      <main className="hub-page">
        <div className="activity-empty">
          <div className="success-icon" aria-hidden>✓</div>
          <p className="activity-empty-title">Your item is now listed for sale</p>
          <p className="activity-empty-sub">{form.title} · {FORMAT_LABEL[form.format]} · {fmt(listingPrice(form))}</p>
        </div>
        <div className="success-actions">
          <button className="btn primary big full" onClick={() => setPreviewOpen(true)}>View Listing</button>
          <button className="btn yellow big full" onClick={() => { setForm(blankListing(props.sellerId)); setStep(1); setDone(false); setShowErrors(false); }}>Add Another Item</button>
          <button className="btn ghost big full" onClick={() => props.onDone('inventory', form.id)}>Go to Inventory</button>
          <button className="btn ghost big full" onClick={() => props.onDone('schedule', form.id)}>Add to Show</button>
        </div>
        {previewOpen && <ListingPreviewModal listing={form} onClose={() => setPreviewOpen(false)} />}
      </main>
    );
  }

  return (
    <main className="hub-page listing-page">
      <h1 className="hub-title">{editing ? 'Edit Listing' : 'Create Listing'}</h1>
      <div className="step-progress" aria-label={`Step ${step} of 5`}>
        {STEP_LABELS.map((label, i) => (
          <span key={label} className={'step-dot-wrap' + (step === i + 1 ? ' active' : '') + (step > i + 1 ? ' done' : '')}>
            <span className="step-dot">{step > i + 1 ? '✓' : i + 1}</span>
            <span className="step-dot-label">{label}</span>
          </span>
        ))}
      </div>

      {step === 1 && (
        <section className="form-card">
          <h3>Media</h3>
          <p className="small muted">Choose the product's <strong>main photo first</strong> — it is shown first in the gallery. Add multiple photos/video, reorder with ‹ ›, mark the main with ★.</p>
          <div className="media-btn-row">
            <label className="btn primary small media-btn">⬆ Upload Media<input type="file" accept="image/*,video/*" multiple hidden onChange={(e) => void addFiles(e.target.files)} /></label>
            <label className="btn ghost small media-btn">📷 Take Photo<input type="file" accept="image/*" capture="environment" hidden onChange={(e) => void addFiles(e.target.files)} /></label>
            <label className="btn ghost small media-btn">🎥 Record Video<input type="file" accept="video/*" hidden onChange={(e) => void addFiles(e.target.files)} /></label>
            <button type="button" className="btn ghost small" onClick={() => setScanOpen(true)}>▦ Scan barcode / item</button>
          </div>
          <div className="dock-row">
            <input value={mediaUrl} onChange={(e) => setMediaUrl(e.target.value)} placeholder="Paste photo or video link (https://…)" aria-label="Media link" style={{ flex: 1, minWidth: 0 }} />
            <button type="button" className="btn small" onClick={addUrl}>Add link</button>
          </div>
          {form.media.length === 0 ? (
            <div className="empty-box"><p>No media yet. Add at least 1 photo to publish — drafts can be saved without everything complete.</p></div>
          ) : (
            <div className="media-grid">
              {form.media.map((m, i) => (
                <div key={i} className={'media-thumb' + (i === 0 ? ' is-main' : '')}>
                  <MediaView item={m} emoji={emojiFor(form.category)} />
                  {i === 0 && <span className="main-badge">★ MAIN PHOTO</span>}
                  <span className="media-thumb-actions">
                    <button type="button" onClick={() => makeMain(i)} disabled={i === 0} aria-label="Make main photo">★</button>
                    <button type="button" onClick={() => moveMedia(i, -1)} disabled={i === 0} aria-label="Move earlier">‹</button>
                    <button type="button" onClick={() => moveMedia(i, 1)} disabled={i === form.media.length - 1} aria-label="Move later">›</button>
                    <button type="button" onClick={() => set({ media: form.media.filter((_, x) => x !== i) })} aria-label="Delete media">✕</button>
                  </span>
                </div>
              ))}
            </div>
          )}
          {showErrors && stepErrors(1).map((e) => <p key={e} className="error" role="alert">{e}</p>)}
        </section>
      )}

      {step === 2 && (
        <section className="form-card">
          <h3>Product Details</h3>
          <label>Category *
            <input value={catQuery || form.category} onChange={(e) => { setCatQuery(e.target.value); set({ category: e.target.value, subcategory: '' }); }} placeholder="Search categories…" aria-label="Search categories" />
          </label>
          {catQuery && (
            <div className="cat-pick-list">
              {filteredCats.map((c) => (
                <button key={c} type="button" className="cat-pick" onClick={() => { set({ category: c, subcategory: '' }); setCatQuery(''); }}>{c}</button>
              ))}
              {filteredCats.length === 0 && <p className="muted small">No match — keep typing your own category name.</p>}
            </div>
          )}
          {props.store.recentCategories.length > 0 && (
            <div className="dock-row"><span className="muted small">Recently used:</span>
              {props.store.recentCategories.map((c) => (
                <button key={c} type="button" className="duration-chip" onClick={() => set({ category: c })}>{c}</button>
              ))}
            </div>
          )}
          {subcats.length > 0 && (
            <label>Subcategory
              <select value={form.subcategory} onChange={(e) => set({ subcategory: e.target.value })}>
                <option value="">None</option>
                {subcats.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
          )}
          <label>Title *<input value={form.title} onChange={(e) => set({ title: e.target.value })} placeholder="Clear, searchable title buyers would type" /></label>
          <label>Description *<textarea value={form.description} onChange={(e) => set({ description: e.target.value })} rows={4} placeholder="Condition details, flaws, measurements/specs, what's included…" /></label>
          <label>Condition *
            <select value={form.condition} onChange={(e) => set({ condition: e.target.value })}>
              <option value="">Select condition…</option>
              {CONDITIONS.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <div className="form-row">
            <label>Brand<input value={form.brand} onChange={(e) => set({ brand: e.target.value })} placeholder="Brand (when relevant)" /></label>
            <label>SKU<input value={form.sku} onChange={(e) => set({ sku: e.target.value })} placeholder="Your own product code (optional)" /></label>
          </div>
          {catFields.map((f) => (
            <label key={f.key}>{f.label}<input value={form.attrs[f.key] || ''} onChange={(e) => setAttr(f.key, e.target.value)} placeholder={f.placeholder} /></label>
          ))}
          {!form.variantsEnabled && (
            <div className="form-row">
              <label>Size<input value={form.size} onChange={(e) => set({ size: e.target.value })} placeholder="Size (when relevant)" /></label>
              <label>Color<input value={form.color} onChange={(e) => set({ color: e.target.value })} placeholder="Color (when relevant)" /></label>
            </div>
          )}
          <label className="check">
            <input type="checkbox" checked={form.variantsEnabled} onChange={(e) => set({ variantsEnabled: e.target.checked, variants: e.target.checked && form.variants.length === 0 ? [{ id: uid('v'), name: 'Size', value: '', qty: 1 }] : form.variants })} />
            Variants (sizes/colors with separate quantities)
          </label>
          {form.variantsEnabled ? (
            <>
              {form.variants.map((v, i) => (
                <div key={v.id} className="variant-row">
                  <input value={v.name} onChange={(e) => set({ variants: form.variants.map((x) => x.id === v.id ? { ...x, name: e.target.value } : x) })} placeholder="Name (Size)" aria-label="Variant name" style={{ width: 74 }} />
                  <input value={v.value} onChange={(e) => set({ variants: form.variants.map((x) => x.id === v.id ? { ...x, value: e.target.value } : x) })} placeholder="Value (10)" aria-label="Variant value" style={{ width: 74 }} />
                  <input type="number" min="0" value={v.qty} onChange={(e) => set({ variants: form.variants.map((x) => x.id === v.id ? { ...x, qty: Math.max(0, Number(e.target.value) || 0) } : x) })} aria-label="Variant quantity" style={{ width: 64 }} />
                  <input value={v.price || ''} onChange={(e) => set({ variants: form.variants.map((x) => x.id === v.id ? { ...x, price: e.target.value } : x) })} placeholder="£ optional" aria-label="Variant price" style={{ width: 74 }} />
                  <input value={v.sku || ''} onChange={(e) => set({ variants: form.variants.map((x) => x.id === v.id ? { ...x, sku: e.target.value } : x) })} placeholder="SKU" aria-label="Variant SKU" style={{ width: 74 }} />
                  <button type="button" className="iconbtn" onClick={() => set({ variants: form.variants.filter((x) => x.id !== v.id) })} aria-label={`Remove variant ${i + 1}`}>✕</button>
                </div>
              ))}
              <button type="button" className="btn ghost small" onClick={() => set({ variants: [...form.variants, { id: uid('v'), name: form.variants[0]?.name || 'Size', value: '', qty: 1 }] })}>＋ Add variant</button>
              <p className="muted small">{form.variants.length} variants · Total quantity: <strong>{effectiveQty(form)}</strong></p>
            </>
          ) : (
            <label>Quantity Available *<input type="number" min="1" value={form.quantity} onChange={(e) => set({ quantity: Math.max(0, Number(e.target.value) || 0) })} /></label>
          )}
          <label>Cost Per Item (£, optional · private — only you can see this, for profit tracking)<input type="number" min="0" step="0.01" value={form.costPerItem} onChange={(e) => set({ costPerItem: e.target.value })} placeholder="What it cost you" /></label>
          {showErrors && stepErrors(2).map((e) => <p key={e} className="error" role="alert">{e}</p>)}
        </section>
      )}

      {step === 3 && (
        <section className="form-card">
          <h3>Pricing / Selling Format</h3>
          <div className="store-tabs" role="tablist" aria-label="Selling format">
            {([['auction', '🔨 Auction'], ['buy_now', '🛍️ Buy It Now'], ['giveaway', '🎁 Giveaway']] as const).map(([key, label]) => (
              <button key={key} type="button" role="tab" aria-selected={form.format === key} className={'store-tab' + (form.format === key ? ' active' : '')} onClick={() => set({ format: key, reserveForLive: key === 'auction' ? true : form.reserveForLive })}>{label}</button>
            ))}
          </div>
          {form.format === 'auction' && (
            <>
              <label>Starting Bid (£) *<input type="number" min="1" step="0.01" value={form.startingBid} onChange={(e) => set({ startingBid: e.target.value })} placeholder="e.g. 10" /></label>
              <label>Time Limit
                <select value={form.auctionDuration || 30} onChange={(e) => set({ auctionDuration: Number(e.target.value) })} aria-label="Auction time limit">
                  {[10, 15, 30, 60].map((d) => <option key={d} value={d}>{d}s</option>)}
                </select>
              </label>
              <label className="check"><input type="checkbox" checked={form.suddenDeath} onChange={(e) => set({ suddenDeath: e.target.checked })} /> ⚡ Sudden Death — auction ends at zero, late bids do NOT extend the timer. This means when you're down to 00:01, the last person to bid wins!</label>
              <label className="check"><input type="checkbox" checked={form.reserveForLive} disabled onChange={() => {}} /> Reserve for Live <span className="muted small">(always ON for auctions — item appears in your live show)</span></label>
              <label className="check"><input type="checkbox" checked={form.allowPreBids} onChange={(e) => set({ allowPreBids: e.target.checked })} /> Allow Pre-Bids (bids before the show starts)</label>
              <label className="check"><input type="checkbox" checked={form.sequentialLots !== false} onChange={(e) => set({ sequentialLots: e.target.checked })} /> Run as Sequential Numbered Lots (#1, #2, …) — one timed auction per unit {effectiveQty(form) > 1 ? <span className="lot-badge">{effectiveQty(form)} lots</span> : <span className="muted small">(applies when quantity &gt; 1)</span>}</label>
            </>
          )}
          {form.format === 'buy_now' && (
            <>
              <label>Fixed Price (£) *<input type="number" min="1" step="0.01" value={form.fixedPrice} onChange={(e) => set({ fixedPrice: e.target.value })} placeholder="e.g. 80" /></label>
              <label className="check"><input type="checkbox" checked={form.acceptOffers} onChange={(e) => set({ acceptOffers: e.target.checked })} /> Accept Offers</label>
              <label className="check"><input type="checkbox" checked={form.flashSale} onChange={(e) => set({ flashSale: e.target.checked })} /> Flash Sale (temporary discount during a live show)</label>
              <label className="check"><input type="checkbox" checked={form.reserveForLive} onChange={(e) => set({ reserveForLive: e.target.checked })} /> Reserve for Live {form.reserveForLive ? '— only in selected shows' : '— OFF: appears in your Profile Shop, buyable anytime'}</label>
            </>
          )}
          {form.format === 'giveaway' && (
            <>
              <p className="muted small">Free item given away live. The seller covers shipping.</p>
              <label className="check"><input type="checkbox" checked={form.followersOnly} onChange={(e) => set({ followersOnly: e.target.checked })} /> Followers Only</label>
              <label className="check"><input type="checkbox" checked={form.buyerAppreciation} onChange={(e) => set({ buyerAppreciation: e.target.checked })} /> Buyer Appreciation (thank your bidders)</label>
            </>
          )}
          <h4>Select Shows</h4>
          {props.store.shows.filter((s) => s.status === 'scheduled' || s.status === 'live').length === 0 ? (
            <p className="muted small">No upcoming shows yet.</p>
          ) : (
            props.store.shows.filter((s) => s.status === 'scheduled' || s.status === 'live').map((s) => (
              <label key={s.id} className="check">
                <input type="checkbox" checked={form.showIds.includes(s.id)} onChange={() => toggleShow(s.id)} />
                {s.title} <span className="muted small">({s.dateTime.replace('T', ' ')} · {s.status})</span>
              </label>
            ))
          )}
          <button type="button" className="btn ghost small" onClick={() => {
            const show: ScheduledShow = {
              id: uid('show'), sellerId: props.sellerId,
              title: `${form.category || 'Live'} — Quick Show`,
              description: '', category: form.category || 'Collectibles',
              dateTime: new Date(Date.now() + 3600_000).toISOString().slice(0, 16),
              timezone: deviceTimeZone(), thumbnailUrl: '', tags: [], repeat: 'none', durationMins: '1h',
              shippingProfileId: form.shippingProfileId || props.store.shippingProfiles[0]?.id || '',
              shippingNote: '', combinedShipping: false, sellerNotes: '', visibility: 'public',
              listingIds: [], status: 'scheduled',
              createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
            };
            props.onChange({ ...props.store, shows: [show, ...props.store.shows] });
            set({ showIds: [...form.showIds, show.id] });
          }}>＋ Quick Create Show</button>
          {showErrors && stepErrors(3).map((e) => <p key={e} className="error" role="alert">{e}</p>)}
        </section>
      )}

      {step === 4 && (
        <section className="form-card">
          <h3>Shipping</h3>
          <label>Shipping Profile *
            <select value={form.shippingProfileId} onChange={(e) => set({ shippingProfileId: e.target.value })}>
              <option value="">Select a profile…</option>
              {props.store.shippingProfiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          {(() => {
            const prof = props.store.shippingProfiles.find((p) => p.id === form.shippingProfileId);
            if (!prof) return null;
            return <p className="muted small">Buyer pays: {prof.costType === 'flat' ? `£${prof.cost || '0.00'} flat rate` : prof.costType === 'free' ? 'Free shipping' : 'Calculated at checkout by carrier'} · Packed weight {prof.weight} · {prof.dims} · {prof.packageType}</p>;
          })()}
          <button type="button" className="btn ghost small" onClick={() => setShowProfileForm((v) => !v)}>{showProfileForm ? 'Close profile form' : '＋ Create Shipping Profile'}</button>
          {showProfileForm && (
            <div className="profile-form">
              <label>Profile name<input value={newProfile.name} onChange={(e) => setNewProfile({ ...newProfile, name: e.target.value })} placeholder="e.g. Small Box · 1 lb" /></label>
              <div className="form-row">
                <label>Packed weight<input value={newProfile.weight} onChange={(e) => setNewProfile({ ...newProfile, weight: e.target.value })} placeholder="e.g. 1 lb — include packaging!" /></label>
                <label>Package dimensions<input value={newProfile.dims} onChange={(e) => setNewProfile({ ...newProfile, dims: e.target.value })} placeholder="12×9×6 in" /></label>
              </div>
              <p className="muted small">Reminders: include the packaging weight in the packed weight.</p>
              <div className="form-row">
                <label>Package type
                  <select value={newProfile.packageType} onChange={(e) => setNewProfile({ ...newProfile, packageType: e.target.value })}>
                    {['Box', 'Polymailer', 'Padded envelope', 'Tube', 'Parcel'].map((t) => <option key={t}>{t}</option>)}
                  </select>
                </label>
                <label>Rate type
                  <select value={newProfile.costType} onChange={(e) => setNewProfile({ ...newProfile, costType: e.target.value as ShippingProfile['costType'] })}>
                    <option value="flat">Flat rate (£)</option>
                    <option value="calculated">Carrier calculated</option>
                    <option value="free">Free shipping</option>
                  </select>
                </label>
              </div>
              {newProfile.costType === 'flat' && (
                <label>Flat shipping cost (£)<input type="number" min="0" step="0.01" value={newProfile.cost} onChange={(e) => setNewProfile({ ...newProfile, cost: e.target.value })} placeholder="4.99" /></label>
              )}
              <button type="button" className="btn primary small" onClick={addProfile}>Save profile & select it</button>
            </div>
          )}
          <label>Hazardous Materials
            <select value={form.hazmat} onChange={(e) => set({ hazmat: e.target.value })}>
              {HAZMAT_OPTIONS.map((h) => <option key={h}>{h}</option>)}
            </select>
          </label>
          {showErrors && stepErrors(4).map((e) => <p key={e} className="error" role="alert">{e}</p>)}
        </section>
      )}

      {step === 5 && (
        <section className="form-card">
          <h3>Review & Publish</h3>
          <p className="muted small">Buyer preview:</p>
          <button type="button" className="review-preview" onClick={() => setPreviewOpen(true)} aria-label="Open buyer preview">
            <span className="inv-thumb"><MediaView item={form.media[0]} emoji={emojiFor(form.category)} /></span>
            <span className="inv-meta">
              <strong>{form.title || 'Untitled listing'}</strong>
              <span className="muted small">{form.category || 'No category'} · {form.condition || '—'}</span>
              <span className="inv-price">{form.format === 'giveaway' ? 'FREE Giveaway' : fmt(listingPrice(form))}</span>
            </span>
            <span className="muted small">Tap to preview as buyer ›</span>
          </button>
          <ul className="specs">
            <li><span>Media</span><strong>{form.media.length} item(s)</strong></li>
            <li><span>Category</span><strong>{form.subcategory ? `${form.category} › ${form.subcategory}` : form.category || '—'}</strong></li>
            <li><span>Title</span><strong>{form.title || '—'}</strong></li>
            <li><span>Condition</span><strong>{form.condition || '—'}</strong></li>
            <li><span>Quantity</span><strong>{effectiveQty(form)}{form.variantsEnabled ? ` (${form.variants.length} variants)` : ''}</strong></li>
            <li><span>Format</span><strong>{FORMAT_LABEL[form.format]}</strong></li>
            <li><span>Price</span><strong>{form.format === 'giveaway' ? 'Free' : fmt(listingPrice(form))}</strong></li>
            <li><span>Shows</span><strong>{form.showIds.length ? form.showIds.map((id) => props.store.shows.find((s) => s.id === id)?.title || id).join(', ') : 'None'}</strong></li>
            <li><span>Shipping</span><strong>{props.store.shippingProfiles.find((p) => p.id === form.shippingProfileId)?.name || '—'}</strong></li>
            <li><span>SKU</span><strong>{form.sku || '—'}</strong></li>
          </ul>
          {showErrors && allErrors().length > 0 && (
            <div className="validation-box">
              <strong>Fix these before publishing:</strong>
              {allErrors().map((e, i) => (
                <p key={i} className="error" role="alert">
                  {e.msg} <button type="button" className="linkbtn" onClick={() => setStep(e.step)}>Go to {STEP_LABELS[e.step - 1]}</button>
                </p>
              ))}
            </div>
          )}
          {previewOpen && <ListingPreviewModal listing={form} onClose={() => setPreviewOpen(false)} />}
        </section>
      )}

      {scanOpen && (
        <div className="overlay" role="dialog" aria-modal="true" aria-label="Scan barcode" onClick={() => setScanOpen(false)}>
          <div className="modal scan-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head"><strong>Scan barcode / item</strong><button className="iconbtn" onClick={() => setScanOpen(false)} aria-label="Close scanner">✕</button></div>
            <div className="scan-viewfinder" aria-hidden><span className="scan-line" /></div>
            <p className="muted small center">Point your camera at the barcode or item. (Demo scanner — camera scanning is simulated here.)</p>
            <button className="btn primary full" onClick={() => { set({ sku: '012345678905' }); setScanOpen(false); props.notify('Scanned: 012345678905 — filled into SKU.'); }}>Simulate scan</button>
          </div>
        </div>
      )}

      <div className="listing-bottombar">
        <button className="btn ghost" onClick={saveDraft}>Save Draft</button>
        {step > 1 && <button className="btn ghost" onClick={() => setStep(step - 1)}>← Back</button>}
        {step < 5 ? (
          <button className="btn primary" onClick={() => { if (stepErrors(step).length && step === 1) { setShowErrors(true); return; } setShowErrors(false); setStep(step + 1); window.scrollTo({ top: 0 }); }}>Next →</button>
        ) : (
          <button className="btn yellow" onClick={() => void publish()}>Publish</button>
        )}
      </div>
      {previewOpen && step !== 5 && <ListingPreviewModal listing={form} onClose={() => setPreviewOpen(false)} />}
    </main>
  );
}

/* ------------------------------ Schedule Show ------------------------------ */

/* ------------------------------ Schedule Show ------------------------------ */

const SHOW_STEPS = ['Details', 'Date & Time', 'Add Products', 'Shipping & Settings', 'Review'];

function localInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`;
}

export function ScheduleShowPage(props: {
  store: SellerStore;
  onChange: (next: SellerStore) => void;
  sellerId: string | number;
  sellerName: string;
  initialShowId?: string;
  presetListingId?: string;
  initialStep?: number;
  liveStreamIds: number[];
  onCreateQuality: (showId: string) => void;
  onPreLive: (showId: string) => void;
  onRehearse: (showId: string) => void;
  onViewShow: (showId: string) => void;
  onDoneHub: () => void;
  notify: (m: string) => void;
}) {
  const blankShow = (): ScheduledShow => ({
    id: uid('show'), sellerId: props.sellerId, title: '', description: '', category: '',
    dateTime: localInputValue(new Date(Date.now() + 24 * 3600_000)),
    timezone: deviceTimeZone(), thumbnailUrl: '', tags: [], primaryFormat: 'singles', moderators: [], repeat: 'none', durationMins: '1h',
    shippingProfileId: props.store.shippingProfiles[0]?.id || '', shippingNote: '',
    combinedShipping: false, sellerNotes: '', visibility: 'public',
    listingIds: props.presetListingId ? [props.presetListingId] : [], status: 'scheduled',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  const [form, setForm] = useState<ScheduledShow>(() => {
    const existing = props.store.shows.find((s) => s.id === props.initialShowId);
    return existing ? { ...existing, tags: [...(existing.tags || [])], listingIds: [...existing.listingIds] } : blankShow();
  });
  const [step, setStep] = useState(props.initialStep && props.initialStep >= 1 && props.initialStep <= 5 ? props.initialStep : 1);
  const [listTab, setListTab] = useState<'upcoming' | 'drafts' | 'live' | 'past'>('upcoming');
  const [showSearch, setShowSearch] = useState('');
  const [doneShow, setDoneShow] = useState<ScheduledShow | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [tagInput, setTagInput] = useState('');
  const [modInput, setModInput] = useState('');
  const [importQuery, setImportQuery] = useState('');
  const [temp, setTemp] = useState({ title: '', category: 'Pokemon Cards', format: 'auction' as Listing['format'], price: '1', qty: '1', sequential: true, duration: '30', suddenDeath: true, shippingProfileId: props.store.shippingProfiles[0]?.id || '', photo: null as MediaItem | null });
  const set = (patch: Partial<ScheduledShow>) => setForm((f) => ({ ...f, ...patch, updatedAt: new Date().toISOString() }));

  // Keep Product.showIds and Show.listingIds in sync both ways.
  const syncListings = (listings: Listing[], show: ScheduledShow): Listing[] =>
    listings.map((l) => {
      const inShow = show.listingIds.includes(l.id);
      if (inShow && !l.showIds.includes(show.id)) return { ...l, showIds: [...l.showIds, show.id] };
      if (!inShow && l.showIds.includes(show.id)) return { ...l, showIds: l.showIds.filter((x) => x !== show.id) };
      return l;
    });

  const upsertShow = (show: ScheduledShow, extraShows: ScheduledShow[] = []) => {
    const all = props.store.shows.some((s) => s.id === show.id)
      ? props.store.shows.map((s) => (s.id === show.id ? show : s))
      : [show, ...props.store.shows];
    props.onChange({ ...props.store, shows: [...all, ...extraShows.filter((s) => !all.some((x) => x.id === s.id))], listings: syncListings(props.store.listings, show) });
  };

  const saveShow = (status: ScheduledShow['status'], withRepeats = false): ScheduledShow => {
    const saved: ScheduledShow = { ...form, status, updatedAt: new Date().toISOString() };
    let extras: ScheduledShow[] = [];
    if (withRepeats && status === 'scheduled' && !saved.seriesId) {
      const count = saved.repeat === 'weekly' ? 4 : saved.repeat === 'daily' ? 7 : 1;
      const stepDays = saved.repeat === 'weekly' ? 7 : 1;
      saved.seriesId = saved.id;
      const base = new Date(saved.dateTime);
      if (!Number.isNaN(base.getTime())) {
        extras = Array.from({ length: count - 1 }, (_, i) => {
          const d = new Date(base.getTime() + (i + 1) * stepDays * 86400_000);
          return { ...saved, id: uid('show'), dateTime: localInputValue(d), seriesId: saved.id, streamId: undefined, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        });
      }
    }
    upsertShow(saved, extras);
    setForm(saved);
    return saved;
  };

  const stepErrors = (s: number, forPublish = false): string[] => {
    const errs: string[] = [];
    if (s === 1) {
      if (!form.title.trim()) errs.push('Show title is required.');
      if (!form.category.trim()) errs.push('Category is required.');
      if (forPublish && !form.thumbnailUrl.trim()) errs.push('Add a thumbnail photo or video.');
    }
    if (s === 2) {
      if (!form.dateTime) errs.push('Pick a date and start time.');
      else if (forPublish && new Date(form.dateTime).getTime() <= Date.now()) errs.push('This start time has already passed — pick a future time.');
    }
    return errs;
  };
  const allErrors = () => [1, 2].flatMap((s) => stepErrors(s, true).map((msg) => ({ step: s, msg })));
  const lineup = form.listingIds.map((id) => props.store.listings.find((l) => l.id === id)).filter((l): l is Listing => !!l);
  const counts = {
    total: expandSlots(lineup).length,
    auction: lineup.filter((l) => l.format === 'auction').length,
    buy_now: lineup.filter((l) => l.format === 'buy_now').length,
    giveaway: lineup.filter((l) => l.format === 'giveaway').length,
  };
  const moveLineup = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= form.listingIds.length) return;
    const ids = [...form.listingIds];
    [ids[i], ids[j]] = [ids[j], ids[i]];
    set({ listingIds: ids });
  };
  const addTempListing = () => {
    if (!temp.title.trim()) { props.notify('Temporary listings still need a title.'); return; }
    const showDraft: ScheduledShow = { ...form, status: form.status === 'scheduled' ? 'scheduled' : 'draft' };
    const listing: Listing = {
      ...blankListing(props.sellerId),
      title: temp.title.trim(),
      category: temp.category,
      format: temp.format,
      startingBid: temp.format === 'auction' ? temp.price : '',
      fixedPrice: temp.format === 'buy_now' ? temp.price : '',
      quantity: Math.min(100, Math.max(1, Number(temp.qty) || 1)),
      sequentialLots: temp.format === 'auction' && temp.sequential,
      suddenDeath: temp.format === 'auction' ? temp.suddenDeath : false,
      auctionDuration: temp.format === 'auction' ? Number(temp.duration) || 30 : undefined,
      shippingProfileId: temp.shippingProfileId || form.shippingProfileId,
      showIds: [showDraft.id],
      isTemporary: true,
      status: Number(temp.price) > 0 || temp.format === 'giveaway' ? 'active' : 'draft',
      media: temp.photo ? [temp.photo] : [],
    };
    const nextShow: ScheduledShow = { ...showDraft, listingIds: [...showDraft.listingIds, listing.id] };
    const shows = props.store.shows.some((s) => s.id === nextShow.id)
      ? props.store.shows.map((s) => (s.id === nextShow.id ? nextShow : s))
      : [nextShow, ...props.store.shows];
    props.onChange({ ...props.store, shows, listings: [listing, ...syncListings(props.store.listings, nextShow)] });
    setForm(nextShow);
    setTemp({ ...temp, title: '', photo: null });
    props.notify(isSequentialListing(listing) ? `“${listing.title}” added as ${effectiveQty(listing)} numbered lots (#1–#${effectiveQty(listing)}).` : `“${listing.title}” (Temporary) added to the lineup.`);
  };
  const scheduleNow = () => {
    const errs = allErrors();
    if (errs.length) { setStep(errs[0].step); props.notify(errs[0].msg); return; }
    const saved = saveShow('scheduled', true);
    setDoneShow(saved);
    window.scrollTo({ top: 0 });
  };
  const cancelShow = (id: string) => {
    props.onChange({
      ...props.store,
      shows: props.store.shows.filter((s) => s.id !== id),
      listings: props.store.listings.map((l) => ({ ...l, showIds: l.showIds.filter((x) => x !== id) })),
    });
    setConfirmId(null);
    props.notify('Show cancelled — its products stay in your Inventory.');
    if (form.id === id) setForm(blankShow());
  };
  const duplicateShow = (s: ScheduledShow) => {
    const copy: ScheduledShow = {
      ...s, id: uid('show'), title: `${s.title} (Copy)`, dateTime: '', status: 'draft', streamId: undefined, seriesId: undefined,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    props.onChange({
      ...props.store,
      shows: [copy, ...props.store.shows],
      listings: props.store.listings.map((l) => (copy.listingIds.includes(l.id) ? { ...l, showIds: [...new Set([...l.showIds, copy.id])] } : l)),
    });
    props.notify('Duplicated as a draft with no date — pick a new date to schedule it.');
    setListTab('drafts');
  };
  const goLive = (s: ScheduledShow) => props.onPreLive(s.id);
  const bucket = (s: ScheduledShow) => props.liveStreamIds.includes(s.streamId ?? -1) || s.status === 'live' ? 'live' as const : s.status === 'draft' ? 'drafts' as const : showBucket(s, props.liveStreamIds) === 'past' ? 'past' as const : 'upcoming' as const;
  const allShows = props.store.shows;
  const tabCounts = {
    upcoming: allShows.filter((s) => bucket(s) === 'upcoming').length,
    drafts: allShows.filter((s) => bucket(s) === 'drafts').length,
    live: allShows.filter((s) => bucket(s) === 'live').length,
    past: allShows.filter((s) => bucket(s) === 'past').length,
  };
  const visibleShows = allShows.filter((s) => bucket(s) === listTab && (!showSearch.trim() || `${s.title} ${s.category}`.toLowerCase().includes(showSearch.trim().toLowerCase())));

  if (doneShow) {
    return (
      <main className="hub-page">
        <div className="activity-empty">
          <div className="success-icon" aria-hidden>✓</div>
          <p className="activity-empty-title">Your show is scheduled</p>
          <p className="activity-empty-sub">{doneShow.title} · {formatShowDateTime(doneShow.dateTime, doneShow.timezone)} · {doneShow.listingIds.length} product(s)</p>
        </div>
        <div className="success-actions">
          <button className="btn primary big full" onClick={() => props.onViewShow(doneShow.id)}>View Show</button>
          <button className="btn yellow big full" onClick={() => { setDoneShow(null); setStep(3); }}>Add More Products</button>
          <button className="btn ghost big full" onClick={() => { setForm(blankShow()); setStep(1); setDoneShow(null); }}>Schedule Another Show</button>
          <button className="btn ghost big full" onClick={props.onDoneHub}>Back to Seller Hub</button>
        </div>
      </main>
    );
  }

  return (
    <main className="hub-page listing-page">
      <h1 className="hub-title">{props.store.shows.some((s) => s.id === form.id) ? 'Edit Show' : 'Schedule a Show'}</h1>
      <div className="step-progress" aria-label={`Step ${step} of 5`}>
        {SHOW_STEPS.map((label, i) => (
          <span key={label} className={'step-dot-wrap' + (step === i + 1 ? ' active' : '') + (step > i + 1 ? ' done' : '')}>
            <span className="step-dot">{step > i + 1 ? '✓' : i + 1}</span>
            <span className="step-dot-label">{label}</span>
          </span>
        ))}
      </div>

      {step === 1 && (
        <section className="form-card">
          <h3>Show Details</h3>
          <label>Show title *<input value={form.title} onChange={(e) => set({ title: e.target.value.slice(0, 80) })} placeholder="Friday Night Grails" /></label>
          <p className="muted small">{form.title.length}/80</p>
          <label>Show description / notes<textarea value={form.description} onChange={(e) => set({ description: e.target.value })} rows={3} placeholder="What will be sold, starting prices, giveaways, shipping notes…" /></label>
          <label>Category *
            <select value={form.category} onChange={(e) => set({ category: e.target.value })}>
              <option value="">Select category…</option>
              {ALL_CATEGORY_NAMES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          {props.store.recentCategories.length > 0 && (
            <div className="dock-row"><span className="muted small">Recently used:</span>
              {props.store.recentCategories.map((c) => <button key={c} type="button" className="duration-chip" onClick={() => set({ category: c })}>{c}</button>)}
            </div>
          )}
          <label>Thumbnail photo or video URL<input value={form.thumbnailUrl} onChange={(e) => set({ thumbnailUrl: e.target.value })} placeholder="https://… (required to schedule)" /></label>
          <label className="btn ghost small media-btn">⬆ Upload thumbnail<input type="file" accept="image/*,video/*" hidden onChange={async (e) => { const f = e.target.files?.[0]; if (!f) return; const m = await fileToMedia(f); if (m) set({ thumbnailUrl: m.url }); }} /></label>
          {form.thumbnailUrl && (
            <div className="review-preview" style={{ cursor: 'default' }}>
              <span className="inv-thumb"><MediaView item={{ kind: form.thumbnailUrl.includes('.mp4') ? 'video' : 'photo', url: form.thumbnailUrl, name: form.thumbnailUrl }} emoji={emojiFor(form.category)} /></span>
              <span className="inv-meta"><strong>{form.title || 'Your show title'}</strong><span className="muted small">{form.category || 'Category'} · buyer preview</span></span>
            </div>
          )}
          <label>Tags / keywords</label>
          <div className="dock-row">
            <input value={tagInput} onChange={(e) => setTagInput(e.target.value)} placeholder="Add a tag and press Enter" aria-label="New tag" style={{ flex: 1, minWidth: 120 }} onKeyDown={(e) => { if (e.key === 'Enter' && tagInput.trim()) { e.preventDefault(); set({ tags: [...new Set([...form.tags, tagInput.trim().toLowerCase()])] }); setTagInput(''); } }} />
            <button type="button" className="btn ghost small" onClick={() => { if (tagInput.trim()) { set({ tags: [...new Set([...form.tags, tagInput.trim().toLowerCase()])] }); setTagInput(''); } }}>Add tag</button>
          </div>
          <div className="dock-row">
            {form.tags.map((t) => (
              <span key={t} className="tag-chip">{t} <button type="button" aria-label={`Remove tag ${t}`} onClick={() => set({ tags: form.tags.filter((x) => x !== t) })}>✕</button></span>
            ))}
          </div>
          <label className="muted small">Suggested tags (tap to add, up to 3)</label>
          <div className="dock-row">
            {['Vintage', 'Graded Cards', 'Sudden Death', 'Near Mint', 'Raw', 'Holo', 'Alt Art'].map((t) => {
              const active = form.tags.includes(t.toLowerCase());
              return <button key={t} type="button" className={'duration-chip' + (active ? ' active' : '')} onClick={() => set({ tags: active ? form.tags.filter((x) => x !== t.toLowerCase()) : [...new Set([...form.tags, t.toLowerCase()])].slice(0, 3) })}>{t}</button>;
            })}
          </div>
          <label>Primary Selling Format *</label>
          <div className="primary-format-list">
            {([['singles', 'Singles', 'Cards sold individually'], ['breaks', 'Breaks', 'Packs or boxes opened live — spots sold to buyers'], ['surprise', 'Surprise Sets', 'Bundles of products sold without the buyer knowing the contents']] as const).map(([key, label, desc]) => (
              <label key={key} className="check primary-format-row">
                <input type="radio" name="primaryFormat" checked={(form.primaryFormat || 'singles') === key} onChange={() => set({ primaryFormat: key })} />
                <span><strong>{label}</strong> <span className="muted small block">{desc}</span></span>
              </label>
            ))}
          </div>
          <label>Add Moderators</label>
          <div className="dock-row">
            <input value={modInput} onChange={(e) => setModInput(e.target.value)} placeholder="@username" aria-label="Moderator username" style={{ flex: 1, minWidth: 120 }} onKeyDown={(e) => { if (e.key === 'Enter' && modInput.trim()) { e.preventDefault(); set({ moderators: [...new Set([...(form.moderators || []), modInput.trim().replace(/^@/, '')])] }); setModInput(''); } }} />
            <button type="button" className="btn ghost small" onClick={() => { if (modInput.trim()) { set({ moderators: [...new Set([...(form.moderators || []), modInput.trim().replace(/^@/, '')])] }); setModInput(''); } }}>Add moderator</button>
          </div>
          <div className="dock-row">
            {(form.moderators || []).map((m) => (
              <span key={m} className="tag-chip">@{m} <button type="button" aria-label={`Remove moderator ${m}`} onClick={() => set({ moderators: (form.moderators || []).filter((x) => x !== m) })}>✕</button></span>
            ))}
          </div>
          {stepErrors(1).map((e) => <p key={e} className="error" role="alert">{e}</p>)}
        </section>
      )}

      {step === 2 && (
        <section className="form-card">
          <h3>Date &amp; Time</h3>
          <div className="form-row">
            <label>Date *<input type="date" value={form.dateTime.slice(0, 10)} onChange={(e) => set({ dateTime: `${e.target.value}T${form.dateTime.slice(11) || '19:00'}` })} /></label>
            <label>Start time *<input type="time" value={form.dateTime.slice(11) || '19:00'} onChange={(e) => set({ dateTime: `${form.dateTime.slice(0, 10)}T${e.target.value}` })} /></label>
          </div>
          <p className="muted small">🕐 {formatShowDateTime(form.dateTime, form.timezone)} · Timezone: {form.timezone}</p>
          {form.dateTime && new Date(form.dateTime).getTime() <= Date.now() && (
            <p className="error" role="alert">This start time has already passed — pick a future time to schedule (drafts can keep any date).</p>
          )}
          <label>Repeat show
            <select value={form.repeat} onChange={(e) => set({ repeat: e.target.value as ScheduledShow['repeat'] })}>
              <option value="none">Does not repeat</option>
              <option value="daily">Daily (next 7 days)</option>
              <option value="weekly">Weekly (next 4 weeks)</option>
            </select>
          </label>
          <p className="muted small">Repeating creates separate shows you can edit or cancel one at a time.</p>
          <label>Estimated duration
            <select value={form.durationMins} onChange={(e) => set({ durationMins: e.target.value })}>
              {['30m', '1h', '2h', '3h', '4h+'].map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </label>
        </section>
      )}

      {step === 3 && (
        <section className="form-card">
          <h3>Add Products</h3>
          <p className="muted small">Lineup: <strong>{counts.total} total</strong> · 🔨 {counts.auction} auction · 🛍️ {counts.buy_now} Buy It Now · 🎁 {counts.giveaway} giveaway</p>
          {lineup.length === 0 ? <div className="empty-box"><p>No products yet — import below, create a full listing, or add a temporary one. You can save a draft show with zero products.</p></div> : expandSlots(lineup).map((slot) => { const l = slot.listing; const i = slot.listingIndex; return (
            <div key={`${l.id}#${slot.n}`} className="inv-card lineup-row">
              <span className="inv-thumb"><MediaView item={l.media[0]} emoji={emojiFor(l.category)} /></span>
              <div className="inv-meta">
                <strong className="inv-title">{slot.n === 1 ? `#${i + 1} ` : ''}{slot.label}</strong>
                <span className="inv-badges"><span className={'format-badge fmt-' + l.format}>{FORMAT_LABEL[l.format]}</span><span className="inv-price">{l.format === 'giveaway' ? 'FREE' : fmt(listingPrice(l))}</span>{slot.total > 1 && <span className="lot-badge">Lot #{slot.n} of {slot.total}</span>}{slot.n === 1 && <span className="muted small">Qty {effectiveQty(l)}</span>}</span>
              </div>
              {slot.n === 1 && (
                <span className="lineup-actions">
                  <button type="button" className="iconbtn" onClick={() => moveLineup(i, -1)} disabled={i === 0} aria-label="Move up">↑</button>
                  <button type="button" className="iconbtn" onClick={() => moveLineup(i, 1)} disabled={i === lineup.length - 1} aria-label="Move down">↓</button>
                  <button type="button" className="iconbtn" onClick={() => set({ listingIds: form.listingIds.filter((x) => x !== l.id) })} aria-label="Remove from show">✕</button>
                </span>
              )}
            </div>
          ); })}
          <h4>Import from Inventory</h4>
          <div className="searchbox inv-search" role="search">
            <span aria-hidden>🔎</span>
            <input value={importQuery} onChange={(e) => setImportQuery(e.target.value)} placeholder="Search your products…" aria-label="Search inventory to import" />
          </div>
          {props.store.listings.filter((l) => !importQuery.trim() || `${l.title} ${l.category}`.toLowerCase().includes(importQuery.trim().toLowerCase())).map((l) => {
            const inShow = form.listingIds.includes(l.id);
            const canAdd = l.status === 'active';
            return (
              <label key={l.id} className={'inv-card import-row' + (canAdd ? '' : ' disabled-row')}>
                <input type="checkbox" checked={inShow} disabled={!canAdd} onChange={() => set({ listingIds: inShow ? form.listingIds.filter((x) => x !== l.id) : [...form.listingIds, l.id] })} />
                <span className="inv-thumb"><MediaView item={l.media[0]} emoji={emojiFor(l.category)} /></span>
                <span className="inv-meta">
                  <strong className="inv-title">{l.title || 'Untitled'}{l.isTemporary ? ' · Temporary' : ''}</strong>
                  <span className="inv-badges"><span className={'format-badge fmt-' + l.format}>{FORMAT_LABEL[l.format]}</span><span className="inv-price">{fmt(listingPrice(l))}</span>{l.reserveForLive && <span className="reserve-badge">Reserved for Live</span>}</span>
                  <span className="muted small">{inShow ? '✓ In this show' : canAdd ? `Qty ${effectiveQty(l)}` : `${l.status === 'draft' ? 'Draft — publish it first to add it' : l.status === 'inactive' ? 'Inactive — reactivate it first' : 'Sold — cannot be added'}`}</span>
                </span>
              </label>
            );
          })}
          <h4>Create a listing for this show</h4>
          <div className="dock-row">
            <button type="button" className="btn ghost small" onClick={() => { const saved = saveShow('draft'); props.onCreateQuality(saved.id); }}>✨ Create Quality Listing</button>
          </div>
          <div className="temp-listing-form">
            <strong className="small">Create Temporary Listing (quick)</strong>
            <label className="btn ghost small media-btn">📷 Take / upload photo<input type="file" accept="image/*" capture="environment" hidden onChange={async (e) => { const f = e.target.files?.[0]; if (!f) return; const m = await fileToMedia(f); if (m) setTemp({ ...temp, photo: m }); }} /></label>
            <p className="muted small">Your product cover image should fit within the frame for best results.</p>
            {temp.photo && (
              <span className="inv-thumb temp-photo-preview"><MediaView item={temp.photo} emoji={emojiFor(temp.category)} /></span>
            )}
            <input value={temp.title} onChange={(e) => setTemp({ ...temp, title: e.target.value })} placeholder="Title (e.g. SINGLE POKEMON CARD)" aria-label="Temporary listing title" />
            <div className="store-tabs" role="tablist" aria-label="Temporary listing format">
              {([['buy_now', '🛍️ Buy It Now'], ['auction', '🔨 Auction'], ['giveaway', '🎁 Giveaway']] as const).map(([key, label]) => (
                <button key={key} type="button" role="tab" aria-selected={temp.format === key} className={'store-tab' + (temp.format === key ? ' active' : '')} onClick={() => setTemp({ ...temp, format: key })}>{label}</button>
              ))}
            </div>
            <div className="dock-row">
              <label className="muted small">{temp.format === 'buy_now' ? 'Fixed Price (£)' : 'Starting Bid (£)'}<input type="number" min="1" value={temp.price} onChange={(e) => setTemp({ ...temp, price: e.target.value })} placeholder="£" aria-label="Temporary listing price" style={{ width: 80 }} /></label>
              {temp.format === 'auction' && (
                <label className="muted small">Time Limit
                  <select value={temp.duration} onChange={(e) => setTemp({ ...temp, duration: e.target.value })} aria-label="Auction time limit">
                    {[10, 15, 30, 60].map((d) => <option key={d} value={d}>{d}s</option>)}
                  </select>
                </label>
              )}
              <label className="muted small">Quantity<input type="number" min="1" max="100" value={temp.qty} onChange={(e) => setTemp({ ...temp, qty: e.target.value })} placeholder="Qty" aria-label="Temporary listing quantity" style={{ width: 64 }} /></label>
            </div>
            <select value={temp.category} onChange={(e) => setTemp({ ...temp, category: e.target.value })} aria-label="Temporary listing category">
              {ALL_CATEGORY_NAMES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <label>Shipping Profile
              <select value={temp.shippingProfileId} onChange={(e) => setTemp({ ...temp, shippingProfileId: e.target.value })} aria-label="Temporary listing shipping">
                {props.store.shippingProfiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <p className="muted small">Sellers cover any shipping adjustments.</p>
            {temp.format === 'auction' && (
              <>
                <label className="check dock-check">
                  <input type="checkbox" checked={temp.suddenDeath} onChange={(e) => setTemp({ ...temp, suddenDeath: e.target.checked })} />
                  ⚡ Sudden Death <span className="muted small block">This means when you're down to 00:01, the last person to bid wins!</span>
                </label>
                <label className="check dock-check">
                  <input type="checkbox" checked={temp.sequential} onChange={(e) => setTemp({ ...temp, sequential: e.target.checked })} />
                  Run as Sequential Numbered Lots (#1, #2, …)
                </label>
              </>
            )}
            <button type="button" className="btn yellow big full" onClick={addTempListing}>Add Listing</button>
            <button type="button" className="btn ghost small" onClick={() => setTemp({ ...temp, title: '', photo: null })}>Cancel</button>
          </div>
        </section>
      )}

      {step === 4 && (
        <section className="form-card">
          <h3>Shipping &amp; Settings</h3>
          <label>Default shipping profile (for temporary listings in this show)
            <select value={form.shippingProfileId} onChange={(e) => set({ shippingProfileId: e.target.value })}>
              <option value="">Select…</option>
              {props.store.shippingProfiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <label className="check"><input type="checkbox" checked={form.combinedShipping} onChange={(e) => set({ combinedShipping: e.target.checked })} /> Combined shipping — buyers who win multiple items pay one combined shipping</label>
          <label>Show Notes<textarea value={form.sellerNotes} onChange={(e) => set({ sellerNotes: e.target.value })} rows={3} placeholder="Copy-paste notes buyers see on your show page — e.g. $1 starts, giveaways every 10 lots, combined shipping…" /></label>
          <label>Visibility
            <select value={form.visibility} onChange={(e) => set({ visibility: e.target.value as ScheduledShow['visibility'] })}>
              <option value="public">Public — anyone can find and bookmark</option>
              <option value="followers">Followers Only</option>
            </select>
          </label>
        </section>
      )}

      {step === 5 && (
        <section className="form-card">
          <h3>Review &amp; Schedule</h3>
          <div className="review-preview" role="button" tabIndex={0} onClick={() => props.onViewShow(form.id)} aria-label="Buyer preview of this show">
            <span className="inv-thumb">{form.thumbnailUrl ? <img src={form.thumbnailUrl} alt="" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : <span className="media-fallback" aria-hidden>{emojiFor(form.category)}</span>}</span>
            <span className="inv-meta">
              <strong className="inv-title">{form.title || 'Your show title'}</strong>
              <span className="muted small">{form.category || 'Category'} · {formatShowDateTime(form.dateTime, form.timezone)}</span>
              <span className="muted small">{props.sellerName} · {counts.total} product(s){form.tags.length ? ` · ${form.tags.map((t) => '#' + t).join(' ')}` : ''}</span>
              <span className="thumb-row">{lineup.slice(0, 4).map((l) => <span key={l.id} className="mini-thumb"><MediaView item={l.media[0]} emoji={emojiFor(l.category)} /></span>)}</span>
            </span>
          </div>
          <ul className="specs">
            <li><span>Title</span><strong>{form.title || '—'} <button type="button" className="linkbtn edit-link" onClick={() => setStep(1)}>Edit</button></strong></li>
            <li><span>Category</span><strong>{form.category || '—'} <button type="button" className="linkbtn edit-link" onClick={() => setStep(1)}>Edit</button></strong></li>
            <li><span>When</span><strong>{form.dateTime ? formatShowDateTime(form.dateTime, form.timezone) : 'Not set'} <button type="button" className="linkbtn edit-link" onClick={() => setStep(2)}>Edit</button></strong></li>
            <li><span>Products</span><strong>{counts.total} (🔨 {counts.auction} · 🛍️ {counts.buy_now} · 🎁 {counts.giveaway}) <button type="button" className="linkbtn edit-link" onClick={() => setStep(3)}>Edit</button></strong></li>
            <li><span>Shipping</span><strong>{props.store.shippingProfiles.find((p) => p.id === form.shippingProfileId)?.name || '—'}{form.combinedShipping ? ' · Combined' : ''} <button type="button" className="linkbtn edit-link" onClick={() => setStep(4)}>Edit</button></strong></li>
            <li><span>Visibility</span><strong>{form.visibility === 'public' ? 'Public' : 'Followers Only'}</strong></li>
          </ul>
          {counts.total === 0 && <p className="warning-box" role="alert">⚠️ This show has no products yet — you can still schedule it and add products later.</p>}
          {allErrors().length > 0 && (
            <div className="validation-box">
              <strong>Fix these before scheduling:</strong>
              {allErrors().map((e, i) => (
                <p key={i} className="error" role="alert">{e.msg} <button type="button" className="linkbtn" onClick={() => setStep(e.step)}>Go to {SHOW_STEPS[e.step - 1]}</button></p>
              ))}
            </div>
          )}
        </section>
      )}

      <div className="listing-bottombar">
        <button className="btn ghost" onClick={() => { const s = saveShow('draft'); props.notify('Show saved as draft.'); setListTab('drafts'); document.querySelector('.shows-list-section')?.scrollIntoView({ block: 'start' }); void s; }}>Save Draft</button>
        {step > 1 && <button className="btn ghost" onClick={() => setStep(step - 1)}>← Back</button>}
        {step < 5 ? (
          <button className="btn primary" onClick={() => { const errs = stepErrors(step); if (errs.length) { props.notify(errs[0]); return; } setStep(step + 1); window.scrollTo({ top: 0 }); }}>Next →</button>
        ) : (
          <button className="btn yellow" onClick={scheduleNow}>Schedule Show</button>
        )}
      </div>

      <section className="shows-list-section">
        <h2 className="hub-section-title">My Shows</h2>
        <div className="searchbox inv-search" role="search">
          <span aria-hidden>🔎</span>
          <input value={showSearch} onChange={(e) => setShowSearch(e.target.value)} placeholder="Search shows by title or category…" aria-label="Search shows" />
        </div>
        <div className="activity-tabs inv-tabs" role="tablist" aria-label="Shows">
          <button role="tab" aria-selected={listTab === 'upcoming'} className={'activity-tab' + (listTab === 'upcoming' ? ' active' : '')} onClick={() => setListTab('upcoming')}>Upcoming ({tabCounts.upcoming})</button>
          <button role="tab" aria-selected={listTab === 'drafts'} className={'activity-tab' + (listTab === 'drafts' ? ' active' : '')} onClick={() => setListTab('drafts')}>Drafts ({tabCounts.drafts})</button>
          {tabCounts.live > 0 && <button role="tab" aria-selected={listTab === 'live'} className={'activity-tab' + (listTab === 'live' ? ' active' : '')} onClick={() => setListTab('live')}>Live ({tabCounts.live})</button>}
          <button role="tab" aria-selected={listTab === 'past'} className={'activity-tab' + (listTab === 'past' ? ' active' : '')} onClick={() => setListTab('past')}>Past ({tabCounts.past})</button>
        </div>
        {visibleShows.length === 0 ? (
          <div className="activity-empty">
            <div className="activity-empty-icon" aria-hidden><span>w</span></div>
            <p className="activity-empty-title">No {listTab} shows</p>
            <p className="activity-empty-sub">Schedule a show above to see it here.</p>
          </div>
        ) : visibleShows.map((s) => {
          const ls = s.listingIds.map((id) => props.store.listings.find((l) => l.id === id)).filter((l): l is Listing => !!l);
          const isDraft = s.status === 'draft';
          return (
            <div key={s.id} className="inv-card">
              <span className="inv-thumb">{s.thumbnailUrl ? <img src={s.thumbnailUrl} alt="" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : <span className="media-fallback" aria-hidden>{emojiFor(s.category)}</span>}</span>
              <div className="inv-meta">
                <strong className="inv-title">{s.title}</strong>
                <span className="muted small">{s.category} · {s.dateTime ? formatShowDateTime(s.dateTime, s.timezone) : 'No date set'}</span>
                <span className="inv-badges">
                  <span className={'format-badge ' + (isDraft ? 'fmt-giveaway' : bucket(s) === 'live' ? 'fmt-buy_now' : '')}>{isDraft ? 'Draft' : bucket(s) === 'live' ? '🔴 LIVE' : bucket(s) === 'past' ? 'Past' : 'Scheduled'}</span>
                  <span className="muted small">🔨 {ls.filter((l) => l.format === 'auction').length} · 🛍️ {ls.filter((l) => l.format === 'buy_now').length} · 🎁 {ls.filter((l) => l.format === 'giveaway').length} · {s.visibility === 'public' ? 'Public' : 'Followers Only'}</span>
                </span>
                <span className="inv-actions">
                  <button className="btn ghost small" onClick={() => props.onViewShow(s.id)}>View / Preview</button>
                  <button className="btn ghost small" onClick={() => { setForm({ ...s, tags: [...(s.tags || [])], listingIds: [...s.listingIds] }); setStep(1); window.scrollTo({ top: 0 }); }}>Edit</button>
                  <button className="btn ghost small" onClick={() => { setForm({ ...s, tags: [...(s.tags || [])], listingIds: [...s.listingIds] }); setStep(3); window.scrollTo({ top: 0 }); }}>Add Products</button>
                  <button className="btn ghost small" onClick={() => duplicateShow(s)}>Duplicate</button>
                  {bucket(s) !== 'live' && <button className="btn yellow small" onClick={() => goLive(s)}>🔴 Go Live</button>}
                  {bucket(s) !== 'live' && bucket(s) !== 'past' && <button className="btn ghost small" onClick={() => props.onRehearse(s.id)}>🎬 Rehearse</button>}
                  {isDraft ? (
                    <button className="btn ghost small danger" onClick={() => { if (confirmId === s.id) cancelShow(s.id); else { setConfirmId(s.id); props.notify('Tap Delete again to confirm.'); } }}>{confirmId === s.id ? 'Confirm Delete?' : 'Delete Draft'}</button>
                  ) : bucket(s) !== 'past' && (
                    <button className="btn ghost small danger" onClick={() => { if (confirmId === s.id) cancelShow(s.id); else { setConfirmId(s.id); props.notify('Tap Cancel again to confirm — products stay in Inventory.'); } }}>{confirmId === s.id ? 'Confirm Cancel?' : 'Cancel Show'}</button>
                  )}
                </span>
              </div>
            </div>
          );
        })}
      </section>
    </main>
  );
}

/* ------------------------------ Show Detail ------------------------------ */

export function ShowDetailPage(props: {
  show: ScheduledShow;
  store: SellerStore;
  sellerName: string;
  isOwner: boolean;
  bookmarked: boolean;
  onToggleBookmark: () => void;
  onEdit: (step?: number) => void;
  onCancel: () => void;
  onPreLive: (showId: string) => void;
  onRehearse?: (showId: string) => void;
  onBuyListing: (l: Listing) => void;
  onBack: () => void;
  notify: (m: string) => void;
}) {
  const { show } = props;
  const [preview, setPreview] = useState<Listing | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const lineup = show.listingIds.map((id) => props.store.listings.find((l) => l.id === id)).filter((l): l is Listing => !!l);
  const [nowTick, setNowTick] = useState(Date.now());
  useEffect(() => {
    const iv = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(iv);
  }, []);
  const startsInMs = new Date(show.dateTime).getTime() - nowTick;
  const countdownLabel = startsInMs > 0
    ? (() => { const s = Math.floor(startsInMs / 1000); const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60); const sec = s % 60; return d > 0 ? `${d}d ${h}h ${m}m` : h > 0 ? `${h}h ${m}m ${sec}s` : `${m}m ${sec}s`; })()
    : null;
  return (
    <main className="hub-page">
      <button className="linkbtn back" onClick={props.onBack}>← Back</button>
      <div className="detail-hero">
        {show.thumbnailUrl ? <img src={show.thumbnailUrl} alt="" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : <span className="media-fallback" aria-hidden>{emojiFor(show.category)}</span>}
      </div>
      <h1 className="hub-title">{show.title}</h1>
      <p className="muted small">{show.category} · {formatShowDateTime(show.dateTime, show.timezone)} · {show.visibility === 'public' ? 'Public' : 'Followers Only'}{show.primaryFormat ? ` · ${show.primaryFormat === 'singles' ? 'Singles' : show.primaryFormat === 'breaks' ? 'Breaks' : 'Surprise Sets'}` : ''}</p>
      {countdownLabel && show.status === 'scheduled' && (
        <p className="winning show-countdown" role="status">⏳ Show starts in <strong>{countdownLabel}</strong></p>
      )}
      {(show.moderators?.length || 0) > 0 && <p className="muted small">🛡️ Moderators: {(show.moderators || []).map((m) => `@${m}`).join(' · ')}</p>}
      <div className="dock-row">
        <button type="button" className="btn ghost small" onClick={() => { try { void navigator.clipboard?.writeText(window.location.href); } catch { /* ignore */ } props.notify('🔗 Show link copied — share it with friends!'); }}>↗ Share Show</button>
      </div>
      <p className="muted small">by {props.sellerName}{show.tags.length ? ` · ${show.tags.map((t) => '#' + t).join(' ')}` : ''}</p>
      {show.description && <p>{show.description}</p>}
      {!props.isOwner && (
        <button className={'btn big full ' + (props.bookmarked ? 'yellow' : 'ghost')} onClick={props.onToggleBookmark}>
          {props.bookmarked ? '🔖 Bookmarked — Remind Me ON' : '🔖 Bookmark / Remind Me'}
        </button>
      )}
      {props.isOwner && (
        <div className="success-actions">
          <button className="btn yellow big full" onClick={() => props.onPreLive(show.id)}>🔴 Go Live Now</button>
          {props.onRehearse && <button className="btn ghost big full" onClick={() => props.onRehearse!(show.id)}>🎬 Rehearse (practice — not live)</button>}
          <button className="btn primary big full" onClick={() => props.onEdit(1)}>Edit Show</button>
          <button className="btn ghost big full" onClick={() => props.onEdit(3)}>Add Products</button>
          <button className="btn ghost big full danger" onClick={() => { if (confirmCancel) props.onCancel(); else { setConfirmCancel(true); props.notify('Tap Cancel again to confirm — products stay in Inventory.'); } }}>{confirmCancel ? 'Confirm Cancel Show?' : 'Cancel Show'}</button>
        </div>
      )}
      <h2 className="hub-section-title">Lineup ({expandSlots(lineup).length})</h2>
      {lineup.length === 0 ? (
        <div className="activity-empty"><div className="activity-empty-icon" aria-hidden><span>w</span></div><p className="activity-empty-title">No products yet</p><p className="activity-empty-sub">Products added to this show will appear here.</p></div>
      ) : (
        <div className="inv-list">
          {expandSlots(lineup).map((slot) => { const l = slot.listing; const i = slot.listingIndex; return (
            <div key={`${l.id}#${slot.n}`} className="inv-card">
              <button className="inv-thumb" onClick={() => setPreview(l)} aria-label={`Preview ${l.title}`}><MediaView item={l.media[0]} emoji={emojiFor(l.category)} /></button>
              <div className="inv-meta">
                <strong className="inv-title">{slot.n === 1 ? `#${i + 1} ` : ''}{slot.label}</strong>
                <span className="inv-badges"><span className={'format-badge fmt-' + l.format}>{FORMAT_LABEL[l.format]}</span><span className="inv-price">{l.format === 'giveaway' ? 'FREE' : fmt(listingPrice(l))}</span>{slot.total > 1 && <span className="lot-badge">Lot #{slot.n} of {slot.total}</span>}{slot.n === 1 && <span className="muted small">Qty {effectiveQty(l)}</span>}</span>
                <span className="inv-actions"><button className="btn ghost small" onClick={() => setPreview(l)}>View</button></span>
              </div>
            </div>
          ); })}
        </div>
      )}
      {preview && <ListingPreviewModal listing={preview} sellerName={props.sellerName} onClose={() => setPreview(null)} onBuy={(l) => props.onBuyListing(l)} />}
    </main>
  );
}

/* ------------------------------ Profile Shop ------------------------------ */

export function ProfileShopPage(props: {
  sellerId: string | number;
  sellerName: string;
  store: SellerStore;
  rooms: { id: string; backendId?: number; seller: string; title: string; category: string; viewers: number }[];
  onBack: () => void;
  onOpenRoom: (id: string) => void;
  onBuyListing: (l: Listing) => void;
  onViewShow?: (showId: string) => void;
  liveStreamIds?: number[];
  notify: (m: string) => void;
}) {
  const [tab, setTab] = useState<'buy' | 'shows' | 'reviews'>('buy');
  const [preview, setPreview] = useState<Listing | null>(null);
  const mine = (id: string | number) => String(id) === String(props.sellerId) || id === 'seed';
  const buyListings = props.store.listings.filter((l) => mine(l.sellerId) && l.status === 'active' && l.format === 'buy_now');
  const myShows = props.store.shows.filter((s) => mine(s.sellerId));
  const myRooms = props.rooms.filter((r) => String(r.backendId) !== 'undefined' && props.store.shows.some((s) => s.streamId === r.backendId));
  const reviews = [
    { user: 'collector_k', stars: 5, text: 'Fast shipping, exactly as described. Would buy again!' },
    { user: 'maya.j', stars: 5, text: 'Great seller, answered all my questions in the live chat.' },
    { user: 'retro_fan88', stars: 4, text: 'Item was better than the photos. Quick payout process.' },
  ];
  return (
    <main className="hub-page">
      <button className="linkbtn back" onClick={props.onBack}>← Back</button>
      <div className="shop-head">
        <span className="avatar lg" aria-hidden>{props.sellerName.slice(0, 1).toUpperCase()}</span>
        <div>
          <h1 className="hub-title" style={{ margin: 0 }}>{props.sellerName}</h1>
          <span className="muted small">★ 5.0 · Seller</span>
        </div>
      </div>
      <div className="activity-tabs" role="tablist" aria-label="Profile shop">
        {([['buy', 'Buy It Now'], ['shows', 'Shows'], ['reviews', 'Reviews']] as const).map(([key, label]) => (
          <button key={key} role="tab" aria-selected={tab === key} className={'activity-tab' + (tab === key ? ' active' : '')} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>
      {tab === 'buy' && (
        buyListings.length === 0 ? (
          <div className="activity-empty"><div className="activity-empty-icon" aria-hidden><span>w</span></div><p className="activity-empty-title">No Buy It Now items right now</p><p className="activity-empty-sub">Check back during their next live show.</p></div>
        ) : (
          <div className="inv-list">
            {buyListings.map((l) => (
              <div key={l.id} className="inv-card">
                <button className="inv-thumb" onClick={() => setPreview(l)} aria-label={`View ${l.title}`}><MediaView item={l.media[0]} emoji={emojiFor(l.category)} /></button>
                <div className="inv-meta">
                  <strong className="inv-title">{l.title}</strong>
                  <span className="muted small">{l.category} · {effectiveQty(l)} left</span>
                  <span className="inv-actions"><strong>{fmt(listingPrice(l))}</strong><button className="btn yellow small" disabled={effectiveQty(l) <= 0} onClick={() => props.onBuyListing(l)}>Buy Now</button></span>
                </div>
              </div>
            ))}
          </div>
        )
      )}
      {tab === 'shows' && (
        [...myRooms.map((r) => ({ key: r.id, title: r.title, sub: `${r.category} · LIVE · 👁 ${r.viewers}`, onClick: () => props.onOpenRoom(r.id) })),
         ...myShows.map((s) => ({ key: s.id, title: s.title, sub: `${s.category} · ${s.dateTime.replace('T', ' ')} · ${s.status}`, onClick: s.streamId !== undefined && props.liveStreamIds?.includes(s.streamId) ? () => props.onOpenRoom(`be-stream-${s.streamId}`) : () => (props.onViewShow ? props.onViewShow(s.id) : props.notify('Show preview is not available.')) }))]
          .map((row) => (
            <button key={row.key} className="hub-row" onClick={row.onClick}>
              <span className="hub-row-icon" aria-hidden>🎬</span>
              <span className="hub-row-text"><strong>{row.title}</strong><small>{row.sub}</small></span>
              <span className="hub-row-arrow">›</span>
            </button>
          ))
      )}
      {tab === 'reviews' && reviews.map((r) => (
        <div key={r.user} className="review-card">
          <strong>@{r.user}</strong> <span aria-label={`${r.stars} stars`}>{'★'.repeat(r.stars)}{'☆'.repeat(5 - r.stars)}</span>
          <p>{r.text}</p>
        </div>
      ))}
      {preview && <ListingPreviewModal listing={preview} sellerName={props.sellerName} onClose={() => setPreview(null)} onBuy={(l) => props.onBuyListing(l)} />}
    </main>
  );
}


/* --------------------------- Pre-Live Check --------------------------- */

export function PreLivePage(props: {
  show: ScheduledShow;
  listings: Listing[];
  sellerName: string;
  onStart: () => void;
  onBack: () => void;
  notify: (m: string) => void;
}) {
  const { show } = props;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [camOn, setCamOn] = useState(() => {
    try { return sessionStorage.getItem('bidlive-stage-mode-pref') !== 'image'; } catch { return true; }
  });
  const [micOn, setMicOn] = useState(true);
  const [facing, setFacing] = useState<'user' | 'environment'>(() => {
    try { return sessionStorage.getItem('bidlive-camera-facing') === 'environment' ? 'environment' : 'user'; } catch { return 'user'; }
  });
  const [camReady, setCamReady] = useState(false);
  // Hand the pre-live camera choice to the live room: "Camera ON" here
  // must mean the camera actually publishes once the show starts.
  useEffect(() => {
    try { sessionStorage.setItem('bidlive-stage-mode-pref', camOn ? 'camera' : 'image'); } catch { /* ignore */ }
  }, [camOn]);
  const [confirmStart, setConfirmStart] = useState(false);
  const counts = {
    auction: props.listings.filter((l) => l.format === 'auction').length,
    buy_now: props.listings.filter((l) => l.format === 'buy_now').length,
    giveaway: props.listings.filter((l) => l.format === 'giveaway').length,
  };
  const checkCamera = async (facingOverride?: 'user' | 'environment') => {
    try {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facingOverride || facing }, audio: true });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
      setCamReady(true);
    } catch {
      setCamReady(false);
      props.notify('Camera/mic unavailable on this device — you can still go live with the placeholder stage.');
    }
  };
  const flipCamera = () => {
    const next = facing === 'user' ? 'environment' : 'user';
    setFacing(next);
    try { sessionStorage.setItem('bidlive-camera-facing', next); } catch { /* ignore */ }
    if (camReady || streamRef.current) void checkCamera(next);
    props.notify(next === 'environment' ? '📱 Back camera selected — buyers will see through the back camera.' : '🤳 Front camera selected.');
  };
  useEffect(() => () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
  }, []);
  const toggleTrack = (kind: 'audio' | 'video', on: boolean) => {
    streamRef.current?.getTracks().filter((t) => t.kind === kind).forEach((t) => { t.enabled = on; });
  };
  return (
    <main className="hub-page">
      <button className="linkbtn back" onClick={props.onBack}>← Back</button>
      <h1 className="hub-title">Pre-live check</h1>
      <section className="form-card">
        <div className="prelive-video">
          <video ref={videoRef} playsInline muted autoPlay className={camReady && camOn ? '' : 'prelive-video-off'} />
          {(!camReady || !camOn) && (
            <span className="media-fallback prelive-placeholder" aria-hidden>
              {show.thumbnailUrl ? <img src={show.thumbnailUrl} alt="" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : emojiFor(show.category)}
              <small>{camReady ? 'Camera off' : 'Camera preview unavailable'}</small>
            </span>
          )}
          <span className="live-pill prelive-live-badge">🔴 LIVE when you start</span>
        </div>
        <div className="dock-row">
          <button type="button" className="btn ghost small" onClick={() => void checkCamera()}>📷 Check camera/mic</button>
          <button type="button" className={'btn small' + (camOn ? ' primary' : ' ghost')} onClick={() => { const v = !camOn; setCamOn(v); toggleTrack('video', v); }}>{camOn ? '🎥 Camera ON' : '🎥 Camera OFF'}</button>
          <button type="button" className={'btn small' + (micOn ? ' primary' : ' ghost')} onClick={() => { const v = !micOn; setMicOn(v); toggleTrack('audio', v); }}>{micOn ? '🎤 Mic ON' : '🎤 Mic OFF'}</button>
          <button type="button" className="btn ghost small" onClick={flipCamera}>{facing === 'user' ? '🔄 Use back camera' : '🔄 Use front camera'}</button>
        </div>
        <p className="muted small">Camera in use: {facing === 'environment' ? '📱 Back camera (best for showing products)' : '🤳 Front camera (best for showing your face)'}</p>
      </section>
      <section className="form-card">
        <div className="review-preview" style={{ cursor: 'default' }}>
          <span className="inv-thumb">{show.thumbnailUrl ? <img src={show.thumbnailUrl} alt="" onError={(e) => { e.currentTarget.style.display = 'none'; }} /> : <span className="media-fallback" aria-hidden>{emojiFor(show.category)}</span>}</span>
          <span className="inv-meta">
            <strong className="inv-title">{show.title}</strong>
            <span className="muted small">{show.category} · {formatShowDateTime(show.dateTime, show.timezone)}</span>
            <span className="muted small">by {props.sellerName} · {show.visibility === 'public' ? 'Public' : 'Followers Only'}{show.combinedShipping ? ' · Combined shipping' : ''}</span>
          </span>
        </div>
        <ul className="specs">
          <li><span>Products</span><strong>{props.listings.length} (🔨 {counts.auction} · 🛍️ {counts.buy_now} · 🎁 {counts.giveaway})</strong></li>
          <li><span>Shipping</span><strong>{show.shippingProfileId ? 'Profile selected' : 'Default profile'}</strong></li>
          <li><span>Camera</span><strong>{camReady ? (camOn ? `Ready · ${facing === 'environment' ? 'Back' : 'Front'}` : 'Off') : 'Not checked / unavailable'}</strong></li>
        </ul>
        {props.listings.length === 0 && <p className="warning-box" role="alert">⚠️ This show has no products yet — you can go live and add lots from the queue.</p>}
      </section>
      <div className="success-actions">
        <button className="btn yellow big full" onClick={() => { if (!confirmStart) { setConfirmStart(true); return; } props.onStart(); }}>
          {confirmStart ? 'Confirm — Start Show 🔴' : 'Start Show / Go Live'}
        </button>
        <button className="btn ghost big full" onClick={props.onBack}>Back</button>
      </div>
    </main>
  );
}

/* ------------------------------- Rehearsal ------------------------------- */

type SimBid = { user: string; amount: number };
const MOCK_VIEWERS = ['collector_k', 'maya.j', 'retro_fan88', 'grail_hunter', 'sneaker_mia', 'watchguy_uk'];
const incr = (price: number) => (price < 10 ? 1 : price < 50 ? 2 : price < 100 ? 5 : 10);

export function RehearsalPage(props: {
  show: ScheduledShow;
  listings: Listing[];
  sellerName: string;
  onExit: () => void;
  notify: (m: string) => void;
}) {
  const [camOn, setCamOn] = useState(true);
  const [micOn, setMicOn] = useState(true);
  const [camChecked, setCamChecked] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [pinnedIdx, setPinnedIdx] = useState<number | null>(null);
  const [phase, setPhase] = useState<'idle' | 'pinned' | 'live' | 'ended'>('idle');
  const [durationSel, setDurationSel] = useState(30);
  const [customDur, setCustomDur] = useState('45');
  const [sudden, setSudden] = useState(false);
  const [endsAtMs, setEndsAtMs] = useState<number | null>(null);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [currentBid, setCurrentBid] = useState(0);
  const [highBidder, setHighBidder] = useState<string | null>(null);
  const [bidCount, setBidCount] = useState(0);
  const [bids, setBids] = useState<SimBid[]>([]);
  const [viewers, setViewers] = useState(3);
  const [chat, setChat] = useState<{ user: string; text: string; sys?: boolean }[]>([
    { user: 'System', text: 'Rehearsal started — simulated viewers joined. Nothing here is real.', sys: true },
  ]);
  const [chatText, setChatText] = useState('');
  const [checklist, setChecklist] = useState({ camera: false, pinned: false, started: false, sawBid: false, ended: false });
  const slots = expandSlots(props.listings);
  const pinnedSlot = pinnedIdx !== null ? slots[pinnedIdx] ?? null : null;
  const pinned = pinnedSlot?.listing ?? null;
  const endsRef = useRef<number | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const suddenRef = useRef(sudden);
  suddenRef.current = sudden;
  const pushChat = (user: string, text: string, sys = false) => setChat((prev) => [...prev.slice(-60), { user, text, sys }]);
  const pinnedIdxRef = useRef<number | null>(null);
  pinnedIdxRef.current = pinnedIdx;
  const bidStateRef = useRef<{ amount: number; user: string | null }>({ amount: 0, user: null });
  useEffect(() => { bidStateRef.current = { amount: currentBid, user: highBidder }; }, [currentBid, highBidder]);
  const pinSlot = (idx: number) => {
    const slot = slots[idx];
    if (!slot) return;
    setPinnedIdx(idx);
    setPhase('pinned');
    setEndsAtMs(null);
    setRemaining(null);
    setCurrentBid(listingPrice(slot.listing));
    if (slot.listing.auctionDuration) setDurationSel(slot.listing.auctionDuration);
    setHighBidder(null);
    setBidCount(0);
    setBids([]);
    setChecklist((c) => ({ ...c, pinned: true }));
    pushChat('System', `Pinned for showcase: ${slot.label}${slot.total > 1 ? ` (Lot #${slot.n} of ${slot.total})` : ''}`, true);
  };

  const [facing, setFacing] = useState<'user' | 'environment'>(() => {
    try { return sessionStorage.getItem('bidlive-camera-facing') === 'environment' ? 'environment' : 'user'; } catch { return 'user'; }
  });
  const checkCamera = async (facingOverride?: 'user' | 'environment') => {
    try {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facingOverride || facing }, audio: true });
      streamRef.current = stream;
      if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play().catch(() => {}); }
    } catch { /* mock preview below */ }
    setChecklist((c) => ({ ...c, camera: true }));
    props.notify('Camera/mic check done (mock if no device camera).');
  };
  const flipRehearsalCamera = () => {
    const next = facing === 'user' ? 'environment' : 'user';
    setFacing(next);
    try { sessionStorage.setItem('bidlive-camera-facing', next); } catch { /* ignore */ }
    void checkCamera(next);
  };
  useEffect(() => () => { streamRef.current?.getTracks().forEach((t) => t.stop()); }, []);

  // Countdown derived from endsAt (drift-free)
  useEffect(() => {
    if (endsAtMs === null) return;
    endsRef.current = endsAtMs;
    const tick = () => {
      const left = Math.max(0, (endsAtMs - Date.now()) / 1000);
      setRemaining(left);
      if (left <= 0 && phaseRef.current === 'live') {
        setPhase('ended');
        setChecklist((c) => ({ ...c, ended: true }));
        const label = pinnedSlot?.label || 'Item';
        pushChat('System', bidStateRef.current.amount > 0 ? `Practice auction ended — simulated winner @${bidStateRef.current.user} at £${bidStateRef.current.amount} for ${label}. No real order was created.` : `Practice auction ended with no bids — ${label} passed. No real order was created.`, true);
        // Auto-advance to the next slot (#2, #3, …) like the live room.
        const cur = pinnedIdxRef.current;
        if (cur !== null && cur + 1 < slots.length) {
          window.setTimeout(() => { if (phaseRef.current === 'ended') pinSlot(cur + 1); }, 1500);
        }
      }
    };
    tick();
    const iv = setInterval(tick, 200);
    return () => clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endsAtMs]);

  // Simulated viewers + chat + bids (rehearsal only, always simulated here)
  useEffect(() => {
    const viewerIv = setInterval(() => {
      setViewers((v) => Math.max(1, v + (Math.random() > 0.5 ? 1 : -1)));
    }, 5000);
    const chatIv = setInterval(() => {
      const user = MOCK_VIEWERS[Math.floor(Math.random() * MOCK_VIEWERS.length)];
      const lines = ['Great item!', 'How much for shipping?', 'Been waiting for this one 🔥', 'Is this still available?', 'Love this show!', 'What condition is it in?'];
      pushChat(user, lines[Math.floor(Math.random() * lines.length)]);
    }, 6500);
    return () => { clearInterval(viewerIv); clearInterval(chatIv); };
  }, []);

  useEffect(() => {
    if (phase !== 'live') return;
    let timer: ReturnType<typeof setTimeout>;
    let cancelled = false;
    const schedule = () => {
      timer = setTimeout(() => {
        if (cancelled || phaseRef.current !== 'live') return;
        const user = MOCK_VIEWERS[Math.floor(Math.random() * MOCK_VIEWERS.length)];
        setCurrentBid((cur) => {
          const next = cur + incr(cur);
          setHighBidder(user);
          setBidCount((c) => c + 1);
          setBids((b) => [{ user, amount: next }, ...b]);
          setChecklist((c) => ({ ...c, sawBid: true }));
          pushChat('System', `${user} bid £${next}`, true);
          // mirror live anti-sniping rules in practice
          if (!suddenRef.current && endsRef.current !== null && endsRef.current - Date.now() <= 10000) {
            endsRef.current += 5000;
            setEndsAtMs(endsRef.current);
          }
          return next;
        });
        schedule();
      }, 1800 + Math.random() * 1800);
    };
    schedule();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [phase]);

  const startPractice = () => {
    if (!pinned) return;
    const dur = durationSel;
    setEndsAtMs(Date.now() + dur * 1000);
    setPhase('live');
    setChecklist((c) => ({ ...c, started: true }));
    pushChat('System', `Practice auction started (${dur}s${sudden ? ', Sudden Death' : ''}) — simulated bids only.`, true);
  };
  const nextPractice = () => {
    const idx = pinnedIdxRef.current ?? -1;
    if (idx + 1 >= slots.length) { props.notify('End of the lineup — practice again from the top!'); return; }
    pinSlot(idx + 1);
  };

  return (
    <main className="hub-page rehearsal-page">
      <div className="rehearsal-head">
        <span className="format-badge fmt-giveaway">REHEARSAL — not live, bids are not real</span>
        <button className="btn ghost small" onClick={props.onExit}>Exit Rehearsal</button>
      </div>
      <h1 className="hub-title">{props.show.title}</h1>
      <p className="muted small">Practice mode: simulated viewers &amp; bids ON. Nothing here creates orders, decrements stock, or marks items sold.</p>
      <section className="stage rehearsal-stage">
        <div className="stage-top">
          <span className="live-pill">REHEARSAL</span>
          <span className="viewers">👁 {viewers} watching (simulated)</span>
        </div>
        <video ref={videoRef} playsInline muted autoPlay className="stage-video" style={{ display: camOn ? undefined : 'none' }} />
        {!camOn && <span className="stage-emoji" aria-hidden>🎥</span>}
        <strong className="stage-lot">{props.sellerName}</strong>
        <span className="stage-detail">{camChecked ? 'Camera check done' : 'Mock camera preview'}</span>
      </section>

      <section className="form-card">
        <h3>Rehearsal checklist</h3>
        <ul className="checklist">
          <li className={checklist.camera ? 'done' : ''}>{checklist.camera ? '✓' : '○'} Camera/mic check</li>
          <li className={checklist.pinned ? 'done' : ''}>{checklist.pinned ? '✓' : '○'} Pin a product</li>
          <li className={checklist.started ? 'done' : ''}>{checklist.started ? '✓' : '○'} Start a practice auction</li>
          <li className={checklist.sawBid ? 'done' : ''}>{checklist.sawBid ? '✓' : '○'} See a simulated bid</li>
          <li className={checklist.ended ? 'done' : ''}>{checklist.ended ? '✓' : '○'} End practice auction</li>
        </ul>
        <div className="dock-row">
          <button type="button" className="btn ghost small" onClick={() => void checkCamera()}>📷 Check camera/mic</button>
          <button type="button" className={'btn small' + (camOn ? ' primary' : ' ghost')} onClick={() => { const v = !camOn; setCamOn(v); streamRef.current?.getVideoTracks().forEach((t) => { t.enabled = v; }); }}>{camOn ? '🎥 Camera ON' : '🎥 Camera OFF'}</button>
          <button type="button" className="btn ghost small" onClick={flipRehearsalCamera}>{facing === 'user' ? '🔄 Use back camera' : '🔄 Use front camera'}</button>
          <button type="button" className={'btn small' + (micOn ? ' primary' : ' ghost')} onClick={() => { const v = !micOn; setMicOn(v); streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = v; }); }}>{micOn ? '🎤 Mic ON' : '🎤 Mic OFF'}</button>
        </div>
      </section>

      <section className="form-card">
        <h3>Practice lineup</h3>
        {props.listings.length === 0 ? <p className="muted small">No products in this show yet — add some from Schedule Show first.</p> : slots.map((slot, idx) => { const l = slot.listing; return (
          <div key={`${l.id}#${slot.n}`} className="inv-card lineup-row">
            <span className="inv-thumb"><MediaView item={l.media[0]} emoji={emojiFor(l.category)} /></span>
            <div className="inv-meta">
              <strong className="inv-title">{slot.label} {slot.total > 1 && <span className="lot-badge">Lot #{slot.n} of {slot.total}</span>}</strong>
              <span className="muted small">{FORMAT_LABEL[l.format]} · {fmt(listingPrice(l))}</span>
            </div>
            {pinnedIdx === idx ? <span className="paid">📌 {phase === 'live' ? 'LIVE' : phase === 'ended' ? 'Ended' : 'Pinned'}</span> : (
              <button type="button" className="btn ghost small" disabled={phase === 'live'} onClick={() => pinSlot(idx)}>📌 Pin</button>
            )}
          </div>
        ); })}
        {pinned && (
          <div className="bid-box rehearsal-bidbox">
            <div className="bid-head">
              <div>
                <span className="muted small">{phase === 'live' ? 'Current bid (simulated)' : 'Starting price'}</span>
                <strong className="bid-amount">{fmt(currentBid)}</strong>
                <span className="muted small block">{highBidder ? `by ${highBidder} · ${bidCount} bid(s)` : 'No bids yet'}</span>
                {pinnedSlot && pinnedSlot.total > 1 && <span className="lot-badge block">Lot #{pinnedSlot.n} of {pinnedSlot.total}</span>}
              </div>
              <div className={'countdown' + (phase === 'live' && remaining !== null && remaining <= 5 ? ' urgent' : '')}>
                {phase === 'live' && remaining !== null ? `${Math.ceil(remaining)}s` : phase === 'ended' ? 'ENDED' : '—'}
              </div>
            </div>
            {phase === 'pinned' && (
              <>
                <div className="dock-row">
                  <span className="muted small">Duration</span>
                  {([10, 15, 30, 60] as const).map((d) => (
                    <button key={d} type="button" className={'duration-chip' + (durationSel === d ? ' active' : '')} onClick={() => setDurationSel(d)}>{d}s</button>
                  ))}
                  <input type="number" min="5" value={customDur} onChange={(e) => { setCustomDur(e.target.value); const v = Math.max(5, Number(e.target.value) || 5); setDurationSel(v); }} aria-label="Custom duration seconds" style={{ width: 64 }} />
                </div>
                <label className="check dock-check"><input type="checkbox" checked={sudden} onChange={(e) => setSudden(e.target.checked)} /> ⚡ Sudden Death (timer never extends)</label>
                <button type="button" className="btn yellow big full" onClick={startPractice}>▶ Start Practice Auction ({durationSel}s{sudden ? ' · Sudden Death' : ''})</button>
              </>
            )}
            {phase === 'ended' && (
              <>
                <p className="winning">{highBidder ? `🎉 Simulated winner: @${highBidder} at ${fmt(currentBid)} — no real order created.` : 'Passed — no simulated bids. No real order created.'}</p>
                <button type="button" className="btn yellow big full" onClick={nextPractice}>⏭ Next Practice Item</button>
              </>
            )}
            {phase === 'live' && <p className="muted small">Simulated bids are arriving…{sudden ? ' (Sudden Death — timer will not extend)' : ' (late bids extend +5s)'}</p>}
          </div>
        )}
      </section>

      <section className="chat-panel rehearsal-chat">
        <h3>Chat (simulated)</h3>
        <div className="chat">
          {chat.map((m, i) => (
            <p key={i} className={m.sys ? 'sys' : ''}><strong>{m.user}</strong> <span>{m.text}</span></p>
          ))}
        </div>
        <form className="chat-form" onSubmit={(e) => { e.preventDefault(); if (!chatText.trim()) return; pushChat(props.sellerName, chatText.trim()); setChatText(''); }}>
          <input value={chatText} onChange={(e) => setChatText(e.target.value)} placeholder="Message your viewers…" aria-label="Rehearsal seller message" />
          <button className="btn primary" type="submit">Send</button>
        </form>
      </section>
    </main>
  );
}

/* ------------------------------ Show Summary ------------------------------ */

export interface ShowSummaryData {
  showId: string;
  streamId?: number;
  title: string;
  durationMins: number;
  peakViewers: number;
  itemsSold: number;
  grossSales: number;
  tips: number;
  ordersCount: number;
  giveawaysWon: number;
  topItemTitle: string;
  unsoldTitles: string[];
}

export function ShowSummaryPage(props: {
  summary: ShowSummaryData;
  onOrders: () => void;
  onInventory: () => void;
  onScheduleAnother: () => void;
  onHub: () => void;
}) {
  const s = props.summary;
  const stat = (icon: string, label: string, value: string) => (
    <div className="summary-stat"><span aria-hidden>{icon}</span><strong>{value}</strong><small>{label}</small></div>
  );
  return (
    <main className="hub-page">
      <div className="activity-empty" style={{ paddingTop: 28 }}>
        <div className="success-icon" aria-hidden>✓</div>
        <p className="activity-empty-title">Show ended</p>
        <p className="activity-empty-sub">{s.title}</p>
      </div>
      <div className="summary-grid">
        {stat('⏱️', 'Duration', `${Math.floor(s.durationMins / 60)}h ${Math.round(s.durationMins % 60)}m`)}
        {stat('👁️', 'Peak viewers', String(s.peakViewers))}
        {stat('🏆', 'Items sold', String(s.itemsSold))}
        {stat('💰', 'Gross sales', fmt(s.grossSales))}
        {stat('💛', 'Tips', fmt(s.tips))}
        {stat('🧾', 'Orders', String(s.ordersCount))}
        {stat('🎁', 'Giveaways won', String(s.giveawaysWon))}
        {stat('⭐', 'Top item', s.topItemTitle || '—')}
      </div>
      {s.unsoldTitles.length > 0 && (
        <section className="form-card">
          <h3>Unsold items (still in your Inventory)</h3>
          <ul className="specs">
            {s.unsoldTitles.map((t) => <li key={t}><span>•</span><strong>{t}</strong></li>)}
          </ul>
        </section>
      )}
      <div className="success-actions">
        <button className="btn primary big full" onClick={props.onOrders}>View Orders</button>
        <button className="btn yellow big full" onClick={props.onInventory}>View Inventory</button>
        <button className="btn ghost big full" onClick={props.onScheduleAnother}>Schedule Another Show</button>
        <button className="btn ghost big full" onClick={props.onHub}>Back to Seller Hub</button>
      </div>
    </main>
  );
}
