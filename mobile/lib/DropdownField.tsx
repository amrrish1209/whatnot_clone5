import { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, ChevronDown, Search, X } from 'lucide-react-native';

import { C } from './api';

export type DropdownOption = string | { label: string; value: string };

interface DropdownFieldProps {
  label: string;
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  /** Sheet title override (defaults to "Select <label>"). */
  title?: string;
  disabled?: boolean;
  /** Small muted hint shown under a disabled field. */
  disabledHint?: string;
  /** Red border + error text under the field. */
  error?: string;
  /** Show a loading row instead of the options. */
  loading?: boolean;
  /** Force the search box (auto-shown for lists of 8+ options). */
  searchable?: boolean;
}

const CHARCOAL = '#282527';
const MUTED = '#6B6769';
const BORDER = '#E8E6E3';
const PILL_BG = '#F4F3F2';
const SELECTED_BG = '#FFF6BF';
const ERROR_RED = '#D92D20';

/**
 * The one dropdown used across the app (List an item, Schedule a show,
 * addresses, account). Closed: white 56px field, grey border, label
 * above, chevron in a soft circle. Open: bottom sheet (dimmed backdrop,
 * drag handle, header + close, search for long lists, 52px rows with a
 * yellow check circle on the selected row) that slides up over the
 * keyboard and the phone button bar (safe-area padding both modes).
 * Tap outside / swipe down / X / Android back closes without changing
 * the value. Date/time fields stay separate native pickers.
 */
export function DropdownField({
  label,
  value,
  options,
  onChange,
  placeholder,
  title,
  disabled,
  disabledHint,
  error,
  loading,
  searchable,
}: DropdownFieldProps) {
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [dragY] = useState(() => new Animated.Value(0));

  const norm: { label: string; value: string }[] = options.map((o) =>
    typeof o === 'string' ? { label: o, value: o } : o,
  );
  const selected = norm.find((o) => o.value === value);
  const showSearch = searchable ?? norm.length >= 8;
  const needle = query.trim().toLowerCase();
  const visibleOptions = needle
    ? norm.filter((o) => o.label.toLowerCase().includes(needle))
    : norm;

  const openSheet = () => {
    if (disabled || loading) return;
    setQuery('');
    dragY.setValue(0);
    setOpen(true);
  };

  const closeSheet = useCallback(() => {
    dragY.setValue(0);
    setOpen(false);
  }, [dragY]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 4,
      onPanResponderMove: (_, g) => {
        if (g.dy > 0) dragY.setValue(g.dy);
      },
      onPanResponderRelease: (_, g) => {
        if (g.dy > 70) {
          closeSheet();
        } else {
          Animated.spring(dragY, { toValue: 0, useNativeDriver: true }).start();
        }
      },
        onPanResponderTerminate: () => {
          Animated.spring(dragY, { toValue: 0, useNativeDriver: true }).start();
        },
      }),
    [dragY, closeSheet],
  );

  const sheetTitle = title ?? `Select ${label.toLowerCase()}`;

  return (
    <View>
      <Text style={styles.label}>{label}</Text>
      <Pressable
        style={[
          styles.box,
          open && styles.boxOpen,
          !!error && styles.boxError,
          disabled && styles.boxDisabled,
        ]}
        onPress={openSheet}
        disabled={disabled}
        accessibilityLabel={`${label}: ${selected?.label ?? placeholder ?? 'Select'}. Tap to choose.`}
        accessibilityState={{ disabled: !!disabled }}
      >
        <Text
          style={[styles.boxText, !selected && styles.boxPlaceholder, disabled && styles.boxDisabledText]}
          numberOfLines={1}
        >
          {selected?.label ?? placeholder ?? 'Select…'}
        </Text>
        <View style={styles.chevronCircle}>
          <ChevronDown
            size={16}
            color={MUTED}
            strokeWidth={2.4}
            style={{ transform: [{ rotate: open ? '180deg' : '0deg' }] }}
          />
        </View>
      </Pressable>
      {disabled && disabledHint ? <Text style={styles.hint}>{disabledHint}</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}

      <Modal visible={open} transparent animationType="slide" onRequestClose={closeSheet}>
        <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.flex}>
          <View style={styles.backdrop}>
            <Pressable style={styles.fill} onPress={closeSheet} accessibilityLabel="Close" />
            <Animated.View
              style={[styles.sheet, { paddingBottom: insets.bottom + 12, transform: [{ translateY: dragY }] }]}
            >
              <View style={styles.grabArea} {...panResponder.panHandlers}>
                <View style={styles.handle} />
                <View style={styles.header}>
                  <Text style={styles.sheetTitle} numberOfLines={1}>{sheetTitle}</Text>
                  <Pressable style={styles.closeBtn} onPress={closeSheet} hitSlop={8} accessibilityLabel="Close">
                    <X size={16} color={CHARCOAL} strokeWidth={2.4} />
                  </Pressable>
                </View>
              </View>

              {showSearch ? (
                <View style={styles.searchPill}>
                  <Search size={16} color={MUTED} strokeWidth={2.2} />
                  <TextInput
                    style={styles.searchInput}
                    value={query}
                    onChangeText={setQuery}
                    placeholder={`Search ${label.toLowerCase()}`}
                    placeholderTextColor={MUTED}
                    autoCorrect={false}
                    autoCapitalize="none"
                    returnKeyType="search"
                  />
                  {query ? (
                    <Pressable onPress={() => setQuery('')} hitSlop={8} accessibilityLabel="Clear search">
                      <X size={15} color={MUTED} strokeWidth={2.4} />
                    </Pressable>
                  ) : null}
                </View>
              ) : null}

              {loading ? (
                <View style={styles.loadingRow}>
                  <ActivityIndicator color={MUTED} />
                  <Text style={styles.loadingText}>Loading…</Text>
                </View>
              ) : visibleOptions.length === 0 ? (
                <View style={styles.empty}>
                  <Text style={styles.emptyText}>No results for “{query.trim()}”</Text>
                  <Pressable onPress={() => setQuery('')} hitSlop={8}>
                    <Text style={styles.emptyClear}>Clear search</Text>
                  </Pressable>
                </View>
              ) : (
                <ScrollView
                  style={styles.list}
                  bounces={false}
                  keyboardShouldPersistTaps="handled"
                  keyboardDismissMode="none"
                >
                  {visibleOptions.map((o) => {
                    const active = o.value === value;
                    return (
                      <Pressable
                        key={o.value || '__default'}
                        style={({ pressed }) => [
                          styles.optionRow,
                          active && styles.optionRowActive,
                          pressed && styles.optionRowPressed,
                        ]}
                        onPress={() => {
                          onChange(o.value);
                          closeSheet();
                        }}
                        accessibilityLabel={o.label}
                        accessibilityState={{ selected: active }}
                      >
                        <Text
                          style={[styles.optionText, active && styles.optionTextActive]}
                          numberOfLines={2}
                        >
                          {o.label}
                        </Text>
                        {active ? (
                          <View style={styles.checkCircle}>
                            <Check size={13} color={CHARCOAL} strokeWidth={3.2} />
                          </View>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </ScrollView>
              )}
            </Animated.View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  label: { color: MUTED, fontSize: 13, fontWeight: '600', marginTop: 14, marginBottom: 6 },
  box: {
    backgroundColor: '#FFFFFF',
    borderColor: BORDER,
    borderWidth: 1.5,
    borderRadius: 14,
    height: 56,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
  },
  boxOpen: { borderColor: CHARCOAL },
  boxError: { borderColor: ERROR_RED },
  boxDisabled: { opacity: 0.55 },
  boxText: { color: CHARCOAL, fontSize: 16, flex: 1, paddingRight: 10 },
  boxPlaceholder: { color: MUTED },
  boxDisabledText: { color: MUTED },
  chevronCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: PILL_BG,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hint: { color: MUTED, fontSize: 12, marginTop: 6 },
  error: { color: ERROR_RED, fontSize: 12, marginTop: 6 },
  backdrop: { flex: 1, backgroundColor: 'rgba(20,18,19,0.35)', justifyContent: 'flex-end' },
  fill: { flex: 1 },
  sheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 10,
    maxHeight: '70%',
  },
  grabArea: { paddingBottom: 4 },
  handle: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#D8D3CE',
    marginBottom: 10,
  },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  sheetTitle: { color: CHARCOAL, fontSize: 17, fontWeight: '800', flex: 1, paddingRight: 12 },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: PILL_BG,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: PILL_BG,
    borderRadius: 999,
    height: 48,
    paddingHorizontal: 14,
    gap: 8,
    marginBottom: 10,
  },
  searchInput: { flex: 1, color: CHARCOAL, fontSize: 16, paddingVertical: 0 },
  list: { flexGrow: 0 },
  optionRow: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: BORDER,
    borderRadius: 10,
  },
  optionRowActive: { backgroundColor: SELECTED_BG },
  optionRowPressed: { backgroundColor: PILL_BG },
  optionText: { color: CHARCOAL, fontSize: 16, fontWeight: '500', flex: 1, paddingRight: 10 },
  optionTextActive: { fontWeight: '800' },
  checkCircle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: C.yellow,
    alignItems: 'center',
    justifyContent: 'center',
  },
  empty: { alignItems: 'center', paddingVertical: 28, paddingHorizontal: 16 },
  emptyText: { color: MUTED, fontSize: 15, textAlign: 'center' },
  emptyClear: { color: CHARCOAL, fontSize: 15, fontWeight: '800', marginTop: 10, textDecorationLine: 'underline' },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 22, justifyContent: 'center' },
  loadingText: { color: MUTED, fontSize: 15 },
});
