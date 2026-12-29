import { useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { C } from './api';

export type DropdownOption = string | { label: string; value: string };

interface DropdownFieldProps {
  label: string;
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  placeholder?: string;
}

/**
 * Form dropdown: a tappable field showing the current value; tapping
 * opens a bottom-sheet list to pick from (✓ on the current value).
 * Used for the longer choice lists in seller forms (Category,
 * Condition, Shipping profile) instead of wrapping chip rows.
 */
export function DropdownField({ label, value, options, onChange, placeholder }: DropdownFieldProps) {
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const norm: { label: string; value: string }[] = options.map((o) =>
    typeof o === 'string' ? { label: o, value: o } : o,
  );
  const selected = norm.find((o) => o.value === value);

  return (
    <View>
      <Text style={styles.label}>{label}</Text>
      <Pressable
        style={styles.box}
        onPress={() => setOpen(true)}
        accessibilityLabel={`${label}: ${selected?.label ?? placeholder ?? 'Select'}. Tap to choose.`}
      >
        <Text style={[styles.boxText, !selected && styles.boxPlaceholder]} numberOfLines={1}>
          {selected?.label ?? placeholder ?? 'Select…'}
        </Text>
        <Text style={styles.caret}>▾</Text>
      </Pressable>

      <Modal visible={open} transparent animationType="slide" onRequestClose={() => setOpen(false)}>
        <Pressable style={styles.fill} onPress={() => setOpen(false)} accessibilityLabel="Close" />
        <View style={[styles.sheet, { paddingBottom: Math.max(20, insets.bottom + 16) }]}>
          <Text style={styles.sheetTitle}>{label}</Text>
          <ScrollView style={styles.list} bounces={false}>
            {norm.map((o) => {
              const active = o.value === value;
              return (
                <Pressable
                  key={o.value || '__default'}
                  style={[styles.optionRow, active && styles.optionRowActive]}
                  onPress={() => {
                    onChange(o.value);
                    setOpen(false);
                  }}
                >
                  <Text style={[styles.optionText, active && styles.optionTextActive]} numberOfLines={1}>
                    {o.label}
                  </Text>
                  {active ? <Text style={styles.check}>✓</Text> : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  label: { color: C.text, fontWeight: '700', marginTop: 14, marginBottom: 6 },
  box: {
    backgroundColor: C.input,
    borderColor: C.border,
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  boxText: { color: C.text, fontSize: 15, flex: 1, paddingRight: 8 },
  boxPlaceholder: { color: C.muted },
  caret: { color: C.muted, fontSize: 16, fontWeight: '800' },
  fill: { flex: 1 },
  sheet: {
    backgroundColor: C.card,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 20,
    maxHeight: '70%',
  },
  sheetTitle: { color: C.text, fontSize: 18, fontWeight: '800', marginBottom: 10 },
  list: { flexGrow: 0 },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 13,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderBottomWidth: 1,
    borderBottomColor: C.border,
  },
  optionRowActive: { backgroundColor: C.input },
  optionText: { color: C.text, fontSize: 15, fontWeight: '600', flex: 1, paddingRight: 8 },
  optionTextActive: { fontWeight: '800' },
  check: { color: C.text, fontSize: 16, fontWeight: '800' },
});
