import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C } from '../../lib/api';
import { ShippingProfile, loadStore, saveStore, uid } from '../../lib/store';

export default function ShippingProfilesScreen() {
  const insets = useSafeAreaInsets();
  const [profiles, setProfiles] = useState<ShippingProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState('');
  const [costType, setCostType] = useState<'flat' | 'calculated' | 'free'>('flat');
  const [cost, setCost] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const refresh = useCallback(async () => {
    const s = await loadStore();
    setProfiles(s.shippingProfiles);
    setLoading(false);
  }, []);

  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const add = async () => {
    if (!name.trim()) {
      setErr('Give the profile a name.');
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const s = await loadStore();
      s.shippingProfiles = [
        ...s.shippingProfiles,
        { id: uid('ship'), name: name.trim(), costType, cost: costType === 'flat' ? cost.trim() : '' },
      ];
      await saveStore(s);
      setProfiles(s.shippingProfiles);
      setName('');
      setCost('');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    const s = await loadStore();
    s.shippingProfiles = s.shippingProfiles.filter((p) => p.id !== id);
    await saveStore(s);
    setProfiles(s.shippingProfiles);
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={C.pink} size="large" />
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 40 }]}>
      <Text style={styles.h}>Shipping profiles</Text>
      <Text style={styles.muted}>
        Saved on this device and offered when you create listings, so buyers see consistent delivery costs.
      </Text>

      {profiles.length === 0 ? (
        <Text style={styles.muted}>No profiles yet — add your first one below.</Text>
      ) : (
        profiles.map((p) => (
          <View key={p.id} style={styles.card}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.cardTitle} numberOfLines={1}>{p.name}</Text>
              <Text style={styles.muted}>
                {p.costType === 'flat' ? `Flat rate${p.cost ? ` · £${p.cost}` : ''}` : p.costType === 'free' ? 'Free shipping' : 'Calculated by weight/size'}
              </Text>
            </View>
            <Pressable style={styles.delBtn} onPress={() => void remove(p.id)}>
              <Text style={styles.delBtnText}>Delete</Text>
            </Pressable>
          </View>
        ))
      )}

      <Text style={styles.label}>Profile name</Text>
      <TextInput style={styles.input} value={name} onChangeText={setName} placeholder="Standard (2–3 days)" placeholderTextColor={C.muted} />
      <Text style={styles.label}>Delivery cost type</Text>
      <View style={styles.chips}>
        {(
          [
            ['flat', 'Flat rate'],
            ['free', 'Free'],
            ['calculated', 'Calculated'],
          ] as [ShippingProfile['costType'], string][]
        ).map(([t, label]) => (
          <Pressable key={t} onPress={() => setCostType(t)} style={[styles.chip, costType === t && styles.chipActive]}>
            <Text style={[styles.chipText, costType === t && styles.chipTextActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>
      {costType === 'flat' ? (
        <>
          <Text style={styles.label}>Flat cost (£)</Text>
          <TextInput style={styles.input} keyboardType="numeric" value={cost} onChangeText={setCost} placeholder="3.50" placeholderTextColor={C.muted} />
        </>
      ) : null}
      {err ? <Text style={styles.error}>{err}</Text> : null}
      <Pressable style={styles.btn} onPress={add} disabled={busy}>
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.btnText}>＋ Add profile</Text>}
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center' },
  content: { padding: 16, backgroundColor: C.bg, flexGrow: 1, paddingBottom: 40 },
  h: { color: C.text, fontSize: 22, fontWeight: '800', marginBottom: 6 },
  muted: { color: C.muted, lineHeight: 20, marginBottom: 10 },
  card: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderWidth: 1.5, borderColor: C.border, borderRadius: 14, marginBottom: 8 },
  cardTitle: { color: C.text, fontWeight: '800', fontSize: 15 },
  delBtn: { paddingHorizontal: 6, paddingVertical: 8 },
  delBtnText: { color: '#b91c1c', fontWeight: '700', fontSize: 13 },
  label: { color: C.text, fontWeight: '700', marginTop: 14, marginBottom: 6 },
  input: { backgroundColor: C.input, borderColor: C.border, borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 11, color: C.text },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { backgroundColor: C.input, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  chipActive: { backgroundColor: C.text },
  chipText: { color: '#333333', fontWeight: '700', fontSize: 13 },
  chipTextActive: { color: '#fff' },
  error: { color: '#b91c1c', backgroundColor: '#fef2f2', borderRadius: 10, padding: 9, marginTop: 12 },
  btn: { backgroundColor: C.text, borderRadius: 999, paddingVertical: 14, alignItems: 'center', marginTop: 18 },
  btnText: { color: '#fff', fontWeight: '800', fontSize: 16 },
});
