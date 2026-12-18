import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';

import { AddressBookEntry, apiJson, loadSession } from '../../lib/api';
import { PlaceResult, searchPlaces } from '../../lib/addressSearch';
import { COUNTRIES, countryName } from '../../lib/countries';

const D = {
  bg: '#121212',
  fieldBg: '#161616',
  border: '#383838',
  text: '#ffffff',
  muted: '#9c9c9c',
  placeholder: '#8b8b8b',
  cancelBg: '#4b4b4b',
  saveBg: '#d4c22e',
  saveText: '#111111',
};

type FormState = {
  fullName: string;
  line: string;
  line2: string;
  city: string;
  state: string;
  postcode: string;
  country: string;
};

const EMPTY_FORM: FormState = {
  fullName: '',
  line: '',
  line2: '',
  city: '',
  state: '',
  postcode: '',
  country: 'India',
};

function MagIcon() {
  return (
    <View style={styles.mag}>
      <View style={styles.magLens} />
      <View style={styles.magHandle} />
    </View>
  );
}

function PinIcon() {
  return (
    <View style={styles.pin}>
      <View style={styles.pinCircle}>
        <View style={styles.pinDot} />
      </View>
      <View style={styles.pinStem} />
    </View>
  );
}

function CheckRow({
  label,
  checked,
  onToggle,
}: {
  label: string;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <Pressable style={styles.checkRow} onPress={onToggle} hitSlop={6}>
      <View style={[styles.checkBox, checked && styles.checkBoxOn]}>
        {checked ? <Text style={styles.checkMark}>✓</Text> : null}
      </View>
      <Text style={styles.checkLabel}>{label}</Text>
    </Pressable>
  );
}

function CountryPicker({
  visible,
  selected,
  bottomInset,
  onSelect,
  onClose,
}: {
  visible: boolean;
  selected: string;
  bottomInset: number;
  onSelect: (c: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  useEffect(() => {
    if (visible) setQ('');
  }, [visible]);
  const needle = q.trim().toLowerCase();
  const list = needle ? COUNTRIES.filter((c) => c.toLowerCase().includes(needle)) : COUNTRIES;
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.modalBackdrop}>
        <View style={[styles.modalSheet, { paddingBottom: bottomInset + 12 }]}>
          <View style={styles.modalHead}>
            <Text style={styles.modalTitle}>Country</Text>
            <Pressable onPress={onClose} hitSlop={12}>
              <Text style={styles.modalClose}>✕</Text>
            </Pressable>
          </View>
          <View style={styles.modalSearchPill}>
            <MagIcon />
            <TextInput
              style={styles.modalSearchInput}
              value={q}
              onChangeText={setQ}
              placeholder="Search country"
              placeholderTextColor={D.placeholder}
              autoCorrect={false}
              autoCapitalize="words"
            />
          </View>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="none"
            style={{ flexGrow: 0 }}
          >
            {list.map((c) => (
              <Pressable
                key={c}
                style={styles.modalItem}
                onPress={() => {
                  onSelect(c);
                  onClose();
                }}
              >
                <Text style={[styles.modalItemText, c === selected && styles.modalItemTextOn]}>{c}</Text>
                {c === selected ? <Text style={styles.modalCheck}>✓</Text> : null}
              </Pressable>
            ))}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

export default function EditAddressScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ id?: string }>();
  const editId = params.id ? String(params.id) : '';

  const [token, setToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [isDefault, setIsDefault] = useState(false);
  const [isReturn, setIsReturn] = useState(false);
  const [query, setQuery] = useState('');
  const [searchActive, setSearchActive] = useState(false);
  const [results, setResults] = useState<PlaceResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchErr, setSearchErr] = useState('');
  const [countryOpen, setCountryOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Initial load: session + existing address list (for edit prefill / first-address default).
  useEffect(() => {
    let alive = true;
    (async () => {
      const { user, token: tok } = await loadSession();
      if (!alive) return;
      if (!tok) {
        router.replace('/account' as Href);
        return;
      }
      setToken(tok);
      let list: AddressBookEntry[] = [];
      try {
        const res = await apiJson<{ addresses: AddressBookEntry[] }>('/addresses', { token: tok });
        list = Array.isArray(res?.addresses) ? res.addresses : [];
      } catch {
        list = [];
      }
      if (!alive) return;
      if (editId) {
        const found = list.find((a) => String(a.id) === String(editId));
        if (found) {
          setForm({
            fullName: found.full_name || user?.full_name || '',
            line: found.line || '',
            line2: found.line2 || '',
            city: found.city || '',
            state: found.state || '',
            postcode: found.postcode || '',
            country: countryName(found.country) || 'India',
          });
          setIsDefault(!!found.is_default_shipping);
          setIsReturn(!!found.is_return_address);
        } else {
          setError('Address not found');
        }
      } else {
        setForm({
          fullName: user?.full_name || '',
          line: '',
          line2: '',
          city: '',
          state: '',
          postcode: '',
          country: countryName(user?.country) || 'India',
        });
        setIsDefault(list.length === 0);
      }
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [editId, router]);

  // Worldwide address search (debounced, abortable).
  useEffect(() => {
    const q = query.trim();
    if (!searchActive || q.length < 2) {
      setResults([]);
      setSearching(false);
      setSearchErr('');
      return;
    }
    const ctrl = new AbortController();
    setSearching(true);
    setSearchErr('');
    const t = setTimeout(() => {
      searchPlaces(q, ctrl.signal)
        .then((res) => {
          if (ctrl.signal.aborted) return;
          setResults(res);
          setSearching(false);
        })
        .catch(() => {
          if (ctrl.signal.aborted) return;
          setResults([]);
          setSearching(false);
          setSearchErr(
            'Couldn’t search addresses right now. Check your connection, or clear the search (✕) to enter your address manually.',
          );
        });
    }, 350);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [query, searchActive]);

  const patch = (k: keyof FormState, v: string) => {
    setError('');
    setForm((prev) => ({ ...prev, [k]: v }));
  };

  const pickPlace = (r: PlaceResult) => {
    setForm((prev) => ({
      ...prev,
      fullName: prev.fullName.trim() || '',
      line: r.line,
      line2: r.line2,
      city: r.city,
      state: r.state,
      postcode: r.postcode,
      country: countryName(r.country) || r.country,
    }));
    setQuery(r.title);
    setResults([]);
    setSearchActive(false);
    setSearchErr('');
    Keyboard.dismiss();
    setError('');
  };

  const clearSearch = () => {
    setQuery('');
    setResults([]);
    setSearchErr('');
    setSearching(false);
  };

  const validate = (): string => {
    const fn = form.fullName.trim();
    const line = form.line.trim();
    const city = form.city.trim();
    const state = form.state.trim();
    const postcode = form.postcode.trim();
    const country = form.country.trim() || 'India';
    if (!fn) return 'Please enter the recipient’s full name.';
    if (!line) return 'Please enter the street address.';
    if (!city) return 'Please enter the city.';
    if (!state) return 'Please enter the state / province.';
    if (!postcode) return 'Please enter the postal code.';
    if (/^(india|in)$/i.test(country)) {
      if (!/^\d{6}$/.test(postcode)) return 'Enter a valid 6-digit Indian PIN code.';
    } else if (postcode.length < 2 || postcode.length > 12) {
      return 'Enter a valid postal code.';
    }
    return '';
  };

  const save = async () => {
    const msg = validate();
    if (msg) {
      setError(msg);
      return;
    }
    if (!token) return;
    setSaving(true);
    setError('');
    try {
      const body = {
        full_name: form.fullName.trim(),
        line: form.line.trim(),
        line2: form.line2.trim(),
        city: form.city.trim(),
        state: form.state.trim(),
        postcode: form.postcode.trim(),
        country: form.country.trim() || 'India',
        phone: '',
        is_default_shipping: isDefault,
        is_return_address: isReturn,
      };
      if (editId) {
        await apiJson(`/addresses/${editId}`, { method: 'PUT', body, token });
      } else {
        await apiJson('/addresses', { method: 'POST', body, token });
      }
      router.back();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save address');
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!token || !editId) return;
    setSaving(true);
    setError('');
    try {
      await apiJson(`/addresses/${editId}`, { method: 'DELETE', token });
      router.back();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not delete address');
      setSaving(false);
    }
  };

  const confirmDelete = () => {
    Alert.alert('Delete address', 'Remove this address from your account?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void remove() },
    ]);
  };

  const q = query.trim();
  const showResults = searchActive && q.length >= 2;

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <Pressable style={styles.headerBtn} onPress={() => router.back()} hitSlop={12}>
          <Text style={styles.backGlyph}>‹</Text>
        </Pressable>
        <Text style={styles.title}>{editId ? 'Edit Address' : 'Add Address'}</Text>
        <View style={styles.headerBtn} />
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color="#ffffff" />
        </View>
      ) : (
        <>
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={styles.content}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="none"
          >
            <View style={styles.searchPill}>
              <MagIcon />
              <TextInput
                style={styles.searchInput}
                value={query}
                onChangeText={(v) => {
                  setQuery(v);
                  setSearchActive(true);
                }}
                onFocus={() => setSearchActive(true)}
                placeholder="Search for your address"
                placeholderTextColor={D.placeholder}
                autoCorrect={false}
                returnKeyType="search"
              />
              {query.length > 0 ? (
                <Pressable onPress={clearSearch} hitSlop={10} style={styles.clearBtn}>
                  <Text style={styles.clearGlyph}>✕</Text>
                </Pressable>
              ) : null}
            </View>

            {showResults ? (
              <View style={styles.results}>
                {searching && results.length === 0 ? (
                  <ActivityIndicator color="#ffffff" style={{ marginTop: 20 }} />
                ) : searchErr ? (
                  <Text style={styles.hintText}>{searchErr}</Text>
                ) : results.length === 0 ? (
                  <Text style={styles.hintText}>
                    No matching addresses. Clear the search (✕) to enter your address manually.
                  </Text>
                ) : (
                  results.map((r) => (
                    <Pressable
                      key={r.key}
                      style={({ pressed }) => [styles.resultRow, pressed && { opacity: 0.7 }]}
                      onPress={() => pickPlace(r)}
                    >
                      <PinIcon />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.resultTitle}>{r.title}</Text>
                        {r.subtitle ? <Text style={styles.resultSub}>{r.subtitle}</Text> : null}
                      </View>
                    </Pressable>
                  ))
                )}
              </View>
            ) : (
              <>
                <Text style={styles.manualLabel}>Or enter manually</Text>

                <Pressable
                  style={styles.fieldBoxRow}
                  onPress={() => setCountryOpen(true)}
                >
                  <Text style={[styles.fieldText, !form.country && styles.fieldPlaceholder]}>
                    {form.country || 'Country'}
                  </Text>
                  <Text style={styles.chevron}>⌄</Text>
                </Pressable>

                <TextInput
                  style={styles.input}
                  value={form.fullName}
                  onChangeText={(v) => patch('fullName', v)}
                  placeholder="Full Name"
                  placeholderTextColor={D.placeholder}
                  autoComplete="name"
                />
                <TextInput
                  style={styles.input}
                  value={form.line}
                  onChangeText={(v) => patch('line', v)}
                  placeholder="Address"
                  placeholderTextColor={D.placeholder}
                  autoCorrect={false}
                />
                <TextInput
                  style={styles.input}
                  value={form.line2}
                  onChangeText={(v) => patch('line2', v)}
                  placeholder="Address 2"
                  placeholderTextColor={D.placeholder}
                  autoCorrect={false}
                />
                <TextInput
                  style={styles.input}
                  value={form.city}
                  onChangeText={(v) => patch('city', v)}
                  placeholder="City"
                  placeholderTextColor={D.placeholder}
                />
                <View style={styles.row2}>
                  <TextInput
                    style={[styles.input, { flex: 1 }]}
                    value={form.state}
                    onChangeText={(v) => patch('state', v)}
                    placeholder="State"
                    placeholderTextColor={D.placeholder}
                  />
                  <TextInput
                    style={[styles.input, { flex: 1 }]}
                    value={form.postcode}
                    onChangeText={(v) => patch('postcode', v)}
                    placeholder="Postal Code"
                    placeholderTextColor={D.placeholder}
                    autoCapitalize="characters"
                  />
                </View>

                <CheckRow
                  label="Default Shipping"
                  checked={isDefault}
                  onToggle={() => setIsDefault((v) => !v)}
                />
                <CheckRow
                  label="Return Address"
                  checked={isReturn}
                  onToggle={() => setIsReturn((v) => !v)}
                />

                {editId ? (
                  <Pressable onPress={confirmDelete} hitSlop={8} style={styles.deleteBtn}>
                    <Text style={styles.deleteText}>Delete address</Text>
                  </Pressable>
                ) : null}
              </>
            )}
            {error ? <Text style={styles.error}>{error}</Text> : null}
          </ScrollView>

          <View style={[styles.footer, { paddingBottom: insets.bottom + 12 }]}>
            <Pressable
              style={[styles.footerBtn, styles.cancelBtn]}
              onPress={() => router.back()}
              disabled={saving}
            >
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
            <Pressable
              style={[styles.footerBtn, styles.saveBtn, saving && { opacity: 0.6 }]}
              onPress={() => void save()}
              disabled={saving}
            >
              {saving ? (
                <ActivityIndicator color={D.saveText} />
              ) : (
                <Text style={styles.saveText}>Save</Text>
              )}
            </Pressable>
          </View>
        </>
      )}

      <CountryPicker
        visible={countryOpen}
        selected={form.country}
        bottomInset={insets.bottom}
        onSelect={(c) => patch('country', c)}
        onClose={() => setCountryOpen(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: D.bg },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, height: 56 },
  headerBtn: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  backGlyph: { color: D.text, fontSize: 38, lineHeight: 42, fontWeight: '300', marginTop: -4 },
  title: { flex: 1, textAlign: 'center', color: D.text, fontSize: 20, fontWeight: '800' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  content: { paddingHorizontal: 20, paddingTop: 8, paddingBottom: 36 },
  searchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1.4,
    borderColor: '#d6d6d6',
    borderRadius: 30,
    paddingHorizontal: 16,
    height: 54,
    gap: 10,
    backgroundColor: D.bg,
  },
  searchInput: { flex: 1, color: D.text, fontSize: 15.5, paddingVertical: 0 },
  clearBtn: { padding: 4 },
  clearGlyph: { color: '#c9c9c9', fontSize: 16, fontWeight: '700' },
  mag: { width: 22, height: 22 },
  magLens: {
    position: 'absolute',
    left: 1,
    top: 1,
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 2,
    borderColor: '#c8c8c8',
  },
  magHandle: {
    position: 'absolute',
    left: 13,
    top: 14,
    width: 2.2,
    height: 8,
    backgroundColor: '#c8c8c8',
    borderRadius: 1,
    transform: [{ rotate: '-45deg' }],
  },
  results: { marginTop: 16, gap: 4 },
  resultRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingVertical: 10 },
  pin: { width: 24, height: 28, alignItems: 'center', marginTop: 1 },
  pinCircle: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pinDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: '#ffffff' },
  pinStem: { width: 2, height: 7, backgroundColor: '#ffffff', marginTop: -1, borderRadius: 1 },
  resultTitle: { color: D.text, fontWeight: '800', fontSize: 15, lineHeight: 20 },
  resultSub: { color: '#c7c7c7', fontSize: 12.5, lineHeight: 18, marginTop: 2 },
  hintText: { color: D.muted, fontSize: 14, lineHeight: 20, marginTop: 18, textAlign: 'center' },
  manualLabel: {
    color: D.muted,
    textAlign: 'center',
    fontSize: 13.5,
    fontWeight: '600',
    marginTop: 14,
    marginBottom: 14,
  },
  fieldBoxRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: D.fieldBg,
    borderWidth: 1.2,
    borderColor: D.border,
    borderRadius: 12,
    height: 56,
    paddingHorizontal: 16,
    marginBottom: 14,
  },
  fieldText: { color: D.text, fontSize: 15 },
  fieldPlaceholder: { color: D.placeholder },
  chevron: { color: '#e5e5e5', fontSize: 22, lineHeight: 24, marginTop: -6 },
  input: {
    backgroundColor: D.fieldBg,
    borderWidth: 1.2,
    borderColor: D.border,
    borderRadius: 12,
    height: 56,
    paddingHorizontal: 16,
    color: D.text,
    fontSize: 15,
    marginBottom: 14,
  },
  row2: { flexDirection: 'row', gap: 12 },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 6, paddingVertical: 6 },
  checkBox: {
    width: 24,
    height: 24,
    borderRadius: 5,
    borderWidth: 1.8,
    borderColor: '#6b6b6b',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'transparent',
  },
  checkBoxOn: { backgroundColor: '#d4c22e', borderColor: '#d4c22e' },
  checkMark: { color: '#111111', fontSize: 15, fontWeight: '900', lineHeight: 18 },
  checkLabel: { color: D.text, fontSize: 15.5, fontWeight: '500' },
  error: {
    color: '#fca5a5',
    backgroundColor: '#3b1717',
    borderRadius: 10,
    padding: 10,
    marginTop: 14,
    fontSize: 13.5,
  },
  deleteBtn: { alignSelf: 'center', marginTop: 22, padding: 8 },
  deleteText: { color: '#f87171', fontSize: 14, fontWeight: '700' },
  footer: {
    flexDirection: 'row',
    gap: 12,
    paddingHorizontal: 16,
    paddingTop: 10,
    backgroundColor: D.bg,
  },
  footerBtn: {
    flex: 1,
    height: 54,
    borderRadius: 27,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelBtn: { backgroundColor: D.cancelBg },
  cancelText: { color: '#ffffff', fontSize: 16, fontWeight: '800' },
  saveBtn: { backgroundColor: D.saveBg },
  saveText: { color: D.saveText, fontSize: 16, fontWeight: '800' },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' },
  modalSheet: {
    backgroundColor: '#1a1a1a',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    paddingHorizontal: 18,
    paddingTop: 14,
    maxHeight: '86%',
  },
  modalHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  modalTitle: { color: D.text, fontSize: 18, fontWeight: '800' },
  modalClose: { color: '#cfcfcf', fontSize: 18, fontWeight: '700', padding: 4 },
  modalSearchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1.2,
    borderColor: '#3a3a3a',
    borderRadius: 14,
    height: 48,
    paddingHorizontal: 14,
    marginBottom: 10,
    backgroundColor: '#141414',
  },
  modalSearchInput: { flex: 1, color: D.text, fontSize: 15, paddingVertical: 0 },
  modalItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 13,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#2c2c2c',
  },
  modalItemText: { color: '#dcdcdc', fontSize: 15 },
  modalItemTextOn: { color: '#ffffff', fontWeight: '800' },
  modalCheck: { color: '#d4c22e', fontSize: 16, fontWeight: '900' },
});
