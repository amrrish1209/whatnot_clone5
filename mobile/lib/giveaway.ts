import { ProductRaw, apiJson } from './api';

/**
 * Giveaway REST API (server-authoritative, shared with the room socket):
 * start -> enter (one per buyer) -> draw (exactly once) / cancel.
 * Errors are ApiError with the backend `detail` as message (e.g.
 * "Already entered" with status 409).
 */

export interface GiveawayState {
  product_id: number;
  state: string; // idle | running | drawn | cancelled
  entrants_count: number;
  entered_by_me: boolean;
  ends_at: string | null;
  duration_seconds: number;
  winner_user_id: number | null;
  winner_username: string | null;
  drawn_at: string | null;
}

export interface GiveawayEnterResult {
  entered: boolean;
  product_id: number;
  entrants_count: number;
  state: string;
  ends_at: string | null;
}

export interface GiveawayDrawResult {
  product: ProductRaw;
  order: { id: number; amount: string; status: string; buyer_id: number } | null;
  winner_user_id: number | null;
  winner_username: string | null;
  entrants_count: number;
  drawn_at: string | null;
}

export function startGiveaway(token: string, productId: number): Promise<ProductRaw> {
  return apiJson<ProductRaw>(`/products/${productId}/giveaway/start`, { method: 'POST', token });
}

export function cancelGiveaway(token: string, productId: number): Promise<ProductRaw> {
  return apiJson<ProductRaw>(`/products/${productId}/giveaway/cancel`, { method: 'POST', token });
}

export function drawGiveaway(token: string, productId: number): Promise<GiveawayDrawResult> {
  return apiJson<GiveawayDrawResult>(`/products/${productId}/giveaway/draw`, { method: 'POST', token });
}

export function enterGiveaway(token: string, productId: number): Promise<GiveawayEnterResult> {
  return apiJson<GiveawayEnterResult>(`/products/${productId}/giveaway/enter`, { method: 'POST', token });
}

export function fetchGiveawayState(token: string, productId: number): Promise<GiveawayState> {
  return apiJson<GiveawayState>(`/products/${productId}/giveaway`, { token });
}
