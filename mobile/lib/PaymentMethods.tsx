import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { C, PaymentMethodRaw, apiJson } from './api';

const CARD_OPTIONS = [
  { id: 'pm_card_visa', label: 'Visa …4242 (test)' },
  { id: 'pm_card_mastercard', label: 'Mastercard …5555 (test)' },
  { id: 'pm_card_chargeDeclined', label: 'Declined card (test)' },
];

export default function PaymentMethods({ token }: { token: string | null }) {
  const [methods, setMethods] = useState<PaymentMethodRaw[]>([]);
  const [cardKind, setCardKind] = useState('pm_card_visa');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    try {
      setMethods(await apiJson<PaymentMethodRaw[]>('/payments/methods', { token }));
    } catch {
      // panel surfaces errors on save; list failure is non-fatal
    }
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  const save = async () => {
    if (!token) return;
    setBusy(true);
    setError('');
    try {
      await apiJson('/payments/method', {
        method: 'POST',
        body: { payment_method_id: cardKind, set_as_default: true },
        token,
      });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save card');
    } finally {
      setBusy(false);
    }
  };

  if (!token) return null;

  return (
    <View style={styles.panel}>
      <Text style={styles.h}>Saved payment methods</Text>
      <Text style={styles.sub}>Save a card before bidding — winners are charged automatically.</Text>
      {methods.length ? (
        methods.map((m) => (
          <View key={m.id} style={styles.row}>
            <Text style={styles.rowText}>
              {m.brand || 'Card'} •••• {m.last4}
            </Text>
            {m.is_default ? <Text style={styles.default}>default</Text> : null}
          </View>
        ))
      ) : (
        <Text style={styles.sub}>No card saved yet.</Text>
      )}
      <View style={styles.chips}>
        {CARD_OPTIONS.map((o) => (
          <Pressable
            key={o.id}
            onPress={() => setCardKind(o.id)}
            style={[styles.chip, cardKind === o.id && styles.chipActive]}
          >
            <Text style={[styles.chipText, cardKind === o.id && styles.chipTextActive]}>{o.label}</Text>
          </Pressable>
        ))}
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Pressable style={styles.saveBtn} onPress={save} disabled={busy}>
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.saveText}>Save card</Text>}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    backgroundColor: C.card,
    borderColor: C.border,
    borderWidth: 1,
    borderRadius: 18,
    padding: 16,
    gap: 8,
  },
  h: { color: C.text, fontSize: 17, fontWeight: '800' },
  sub: { color: C.muted, fontSize: 13 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  rowText: { color: C.text, fontWeight: '600' },
  default: { color: C.pink, fontWeight: '800', fontSize: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  chip: {
    backgroundColor: '#1c1c22',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  chipActive: { backgroundColor: C.pink },
  chipText: { color: '#e5e7eb', fontWeight: '700', fontSize: 12 },
  chipTextActive: { color: '#fff' },
  error: { color: '#ffb3c0' },
  saveBtn: {
    backgroundColor: C.pink,
    borderRadius: 999,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 4,
  },
  saveText: { color: '#fff', fontWeight: '800' },
});
