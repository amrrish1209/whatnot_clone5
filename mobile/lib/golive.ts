import { ProductRaw, apiJson } from './api';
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
    (show.lotCount || show.plannedLotCount) && (show.lotCount || show.plannedLotCount)! >= 1
      ? Math.min(100, Math.floor(show.lotCount || show.plannedLotCount!))
      : show.listingIds.length > 0
        ? Math.min(100, show.listingIds.length)
        : undefined;
  // Number-only generic lots: seller chose a count, no per-lot entry.
  const genericMode = sequential && (show.genericLots === true || show.listingIds.length === 0);
  // Scheduled shows already have their backend stream (created at
  // schedule time so buyers see them as Coming): go live on THAT stream
  // (early starts included). Fresh shows create one now; scheduled_at is
  // omitted there (it goes live immediately, and a past planned time
  // must never block the seller going live late).
  let streamId = show.streamId;
  if (streamId) {
    await apiJson(`/streams/${streamId}`, {
      method: 'PATCH',
      body: { sequential, planned_lot_count: plannedLotCount ?? null, lot_count: sequential ? plannedLotCount ?? null : undefined, video_mode: show.videoMode || 'camera', recorded_video_url: show.recordedVideoUrl || '', video_duration_seconds: show.recordedVideoDuration ?? undefined },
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
      body: { title: show.title || 'My Live Show', category: show.category || 'Collectibles', cover_url: show.coverUrl || '', sequential, planned_lot_count: plannedLotCount ?? null, lot_count: sequential ? plannedLotCount ?? null : undefined, video_mode: show.videoMode || 'camera', recorded_video_url: show.recordedVideoUrl || '', video_duration_seconds: show.recordedVideoDuration ?? undefined },
      token,
    });
    streamId = stream.id;
    await apiJson(`/streams/${streamId}/status`, {
      method: 'PATCH',
      body: { status: 'live' },
      token,
    }).catch(() => {});
  }
  // Warm the LiveKit token route in parallel with the room opening
  // (fire-and-forget; the room fetches its own token regardless).
  void apiJson(`/streams/${streamId}/livekit-token`, { method: 'POST', token }).catch(() => {});
  const freshShow = store.shows.find((s) => s.id === show.id);
  if (freshShow) {
    freshShow.streamId = streamId;
    freshShow.status = 'live';
    freshShow.updatedAt = new Date().toISOString();
    await saveStore(store);
  }

  void (async () => {
    if (genericMode) {
      await createGenericLots(token, streamId, show, plannedLotCount ?? 1);
      if (sequential) await readyFirstLot(token, streamId);
      return;
    }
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
    // Sequential go-live makes Lot 1 READY (pinned/waiting for the seller
    // to tap Start Lot 1 auction). Manual mode leaves Lot 1 queued.
    if (sequential) await readyFirstLot(token, streamId);
  })();

  return streamId;
}

/** Pin Lot 1 ready after go-live creation (sequential ON): on screen,
 *  waiting for the seller to tap "Start Lot 1 auction" — no countdown. */
async function readyFirstLot(token: string, streamId: number): Promise<void> {
  try {
    const ps = await apiJson<ProductRaw[]>(`/streams/${streamId}/products`);
    const first = [...ps]
      .filter((p) => p.status === 'queued' || p.status === 'pinned')
      .sort((a, b) => a.queue_position - b.queue_position)[0];
    if (first && first.status !== 'pinned') {
      await apiJson(`/products/${first.id}/status`, {
        method: 'PATCH',
        body: { status: 'pinned' },
        token,
      });
    }
  } catch {
    // seller can still tap Start Lot 1 in the room (label is explicit)
  }
}

/**
 * Generic numbered lots (Lot 1..N) with optional common title/start bid/
 * duration. Server endpoint creates them atomically and is idempotent
 * (safe on retry); client-side minimal products are the fallback.
 */
async function createGenericLots(
  token: string,
  streamId: number,
  show: ScheduledShow,
  count: number,
): Promise<void> {
  const commonTitle = (show.commonTitle || '').trim() || undefined;
  const startBid = show.commonStartBid ? String(Math.max(1, Number(show.commonStartBid) || 10)) : undefined;
  const dur = show.commonDuration
    ? Math.min(3600, Math.max(1, show.commonDuration))
    : undefined;
  try {
    await apiJson(`/streams/${streamId}/lots`, {
      method: 'POST',
      body: {
        count,
        title: commonTitle,
        starting_price: startBid,
        duration_seconds: dur,
        sudden_death: false,
      },
      token,
    });
    return;
  } catch {
    // fall through to client-side creation below
  }
  for (let i = 0; i < count; i += 8) {
    const batch = Array.from({ length: Math.min(8, count - i) }, (_, k) => i + k + 1);
    await Promise.all(
      batch.map((n) =>
        apiJson(`/streams/${streamId}/products`, {
          method: 'POST',
          token,
          body: {
            title: commonTitle || `Lot ${n}`,
            description: '',
            category: show.category || 'Collectibles',
            condition: '',
            starting_price: startBid || '10',
            duration_seconds: dur || 10,
            sudden_death: false,
            lot_number: n,
            lot_total: count,
            listing_type: 'auction',
            stock: 1,
          },
        }).catch(() => null),
      ),
    );
  }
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
          listing.format === 'giveaway' ? '0' : String(Math.max(1, listingPrice(listing) || 1)),
        buy_now_price:
          listing.format === 'buy_now' ? String(Math.max(1, listingPrice(listing) || 1)) : null,
        listing_type: listing.format,
        // Server-authoritative per-item auction length + sudden death:
        // the backend sets auction_ends_at = now + duration_seconds.
        duration_seconds:
          listing.format === 'auction'
            ? Math.max(1, Math.min(3600, Number(listing.auctionDuration) || 10))
            : null,
        // Giveaway entry window saved at listing time (default 60s).
        giveaway_duration_seconds:
          listing.format === 'giveaway'
            ? Math.max(5, Math.min(3600, Number(listing.giveawayDuration) || 60))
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
