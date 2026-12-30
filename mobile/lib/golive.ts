import { apiJson } from './api';
import {
  Listing,
  ScheduledShow,
  effectiveQty,
  isSequentialListing,
  listingPrice,
  loadStore,
  saveStore,
} from './store';

/**
 * Go live (Expo mirror of the PWA flow): create the stream and mark it
 * live immediately so the room opens fast; backend Products for the
 * show's listings are created in parallel batches in the background
 * (the room polls products, so lots appear in the queue as they land).
 */
export async function goLiveShow(token: string, show: ScheduledShow): Promise<number> {
  const store = await loadStore();
  // Sequential roll is the seller's CHOICE (default OFF/manual): lots
  // auto-start only when the seller explicitly turned Sequential ON in
  // setup (show.sequential === true). Legacy shows without the flag stay
  // manual. The seller can still pause/resume it in the room switch.
  const sequential = show.sequential === true;
  const plannedLotCount =
    show.plannedLotCount && show.plannedLotCount >= 1
      ? Math.min(50, Math.floor(show.plannedLotCount))
      : show.listingIds.length > 0
        ? Math.min(50, show.listingIds.length)
        : undefined;
  // Scheduled shows already have their backend stream (created at
  // schedule time so buyers see them as Coming): go live on THAT stream
  // (early starts included). Fresh shows create one now; scheduled_at is
  // omitted there (it goes live immediately, and a past planned time
  // must never block the seller going live late).
  let streamId = show.streamId;
  if (streamId) {
    await apiJson(`/streams/${streamId}`, {
      method: 'PATCH',
      body: { sequential, planned_lot_count: plannedLotCount ?? null },
      token,
    }).catch(() => {});
    await apiJson(`/streams/${streamId}/status`, {
      method: 'PATCH',
      body: { status: 'live' },
      token,
    }).catch(() => {});
  } else {
    const stream = await apiJson<{ id: number }>('/streams', {
      method: 'POST',
      body: { title: show.title || 'My Live Show', category: show.category || 'Collectibles', cover_url: show.coverUrl || '', sequential, planned_lot_count: plannedLotCount ?? null },
      token,
    });
    streamId = stream.id;
    await apiJson(`/streams/${streamId}/status`, {
      method: 'PATCH',
      body: { status: 'live' },
      token,
    }).catch(() => {});
  }
  const freshShow = store.shows.find((s) => s.id === show.id);
  if (freshShow) {
    freshShow.streamId = streamId;
    freshShow.status = 'live';
    freshShow.updatedAt = new Date().toISOString();
    await saveStore(store);
  }

  void (async () => {
    const created: Record<string, { first: number; ids: number[] }> = {};
    const lotTotal = plannedLotCount ?? show.listingIds.length;
    for (let idx = 0; idx < show.listingIds.length; idx++) {
      const lid = show.listingIds[idx];
      const listing = store.listings.find((l) => l.id === lid);
      if (!listing || listing.productId) continue;
      // Lineup position -> lot number saved on the product (Lot 3 of 20),
      // without touching the item's title. Only stamped in sequential
      // mode (manual shows keep plain titles/numbering as before).
      const slotLot = sequential && lotTotal > 1 ? { n: idx + 1, total: lotTotal } : undefined;
      const units = await createUnits(token, listing, streamId, slotLot);
      if (units.length) created[listing.id] = { first: units[0].id, ids: units.map((u) => u.id) };
    }
    if (Object.keys(created).length) {
      const next = await loadStore();
      for (const l of next.listings) {
        const c = created[l.id];
        if (c) {
          l.productId = c.first;
          l.productIds = c.ids;
          l.streamId = streamId;
          if (!l.showIds.includes(show.id)) l.showIds = [...l.showIds, show.id];
          l.updatedAt = new Date().toISOString();
        }
      }
      await saveStore(next);
    }
  })();

  return streamId;
}

async function createOne(
  token: string,
  listing: Listing,
  streamId: number,
  lot?: { n: number; total: number; suffix?: boolean },
): Promise<{ id: number } | null> {
  const firstPhoto = listing.media.find((m) => m.kind === 'photo');
  const firstVideo = listing.media.find((m) => m.kind === 'video');
  const imageUrl =
    firstPhoto && (/^https?:\/\//i.test(firstPhoto.url) || firstPhoto.url.startsWith('/media/'))
      ? firstPhoto.url
      : '';
  try {
    return await apiJson<{ id: number }>(`/streams/${streamId}/products`, {
      method: 'POST',
      token,
      body: {
        title:
          lot && lot.suffix !== false
            ? `${listing.title || 'Untitled'} #${lot.n}`
            : listing.title || 'Untitled',
        description: listing.description || 'Listed from Seller Hub.',
        category: listing.category || 'Collectibles',
        condition: listing.condition || 'As described',
        image_url: imageUrl,
        video_url: firstVideo?.url || '',
        starting_price:
          listing.format === 'giveaway' ? '1' : String(Math.max(1, listingPrice(listing) || 1)),
        buy_now_price:
          listing.format === 'buy_now' ? String(Math.max(1, listingPrice(listing) || 1)) : null,
        listing_type: listing.format,
        // Server-authoritative per-item auction length + sudden death:
        // the backend sets auction_ends_at = now + duration_seconds.
        duration_seconds:
          listing.format === 'auction'
            ? Math.max(1, Math.min(3600, Number(listing.auctionDuration) || 30))
            : null,
        sudden_death: listing.format === 'auction' ? !!listing.suddenDeath : false,
        stock: lot ? 1 : Math.max(1, effectiveQty(listing)),
        lot_number: lot?.n ?? null,
        lot_total: lot?.total ?? null,
        allow_pre_bids: !!listing.allowPreBids,
        accept_offers: !!listing.acceptOffers,
      },
    });
  } catch {
    return null;
  }
}

async function createUnits(
  token: string,
  listing: Listing,
  streamId: number,
  slotLot?: { n: number; total: number },
): Promise<{ id: number }[]> {
  if (!isSequentialListing(listing)) {
    const p = await createOne(
      token,
      listing,
      streamId,
      slotLot ? { ...slotLot, suffix: false } : undefined,
    );
    return p ? [p] : [];
  }
  const total = Math.min(100, effectiveQty(listing));
  const results: ({ id: number } | null)[] = new Array(total).fill(null);
  for (let i = 0; i < total; i += 8) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(8, total - i) }, (_, k) =>
        createOne(token, listing, streamId, { n: i + k + 1, total })),
    );
    batch.forEach((p, k) => {
      results[i + k] = p;
    });
  }
  return results.filter((p): p is { id: number } => !!p);
}
