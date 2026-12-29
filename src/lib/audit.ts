import { FIELD_BY_KEY, FIELD_KEYS, type MemberRecord } from "@/lib/member-schema";

export type FieldDiff = { from: string; to: string };

const MAX_VALUE = 200;
const MAX_DIFF_FIELDS = 25;

function clip(value: unknown): string {
  const text = value == null ? "" : String(value);
  return text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE)}…` : text;
}

/** Field-level diff for member records (only fields that actually changed). */
export function diffMemberRecord(before: Partial<MemberRecord>, after: Partial<MemberRecord>): Record<string, FieldDiff> {
  const diffs: Record<string, FieldDiff> = {};
  for (const key of FIELD_KEYS) {
    const from = (before[key] ?? "").trim();
    const to = (after[key] ?? "").trim();
    if (from !== to) diffs[key] = { from: clip(from), to: clip(to) };
  }
  return diffs;
}

/** Field-level diff for any flat string/boolean/number object (settings, admin accounts). */
export function diffFlat(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: string[],
): Record<string, FieldDiff> {
  const diffs: Record<string, FieldDiff> = {};
  for (const key of keys) {
    const from = clip(before[key]);
    const to = clip(after[key]);
    if (from !== to) diffs[key] = { from, to };
  }
  return diffs;
}

export function diffFieldNames(diffs: Record<string, FieldDiff>): string[] {
  return Object.keys(diffs).slice(0, MAX_DIFF_FIELDS);
}

export function summarizeMemberDiff(diffs: Record<string, FieldDiff>): string {
  const keys = Object.keys(diffs);
  if (!keys.length) return "No field values changed";
  const labels = keys.map((key) => FIELD_BY_KEY[key as keyof typeof FIELD_BY_KEY]?.label ?? key);
  const shown = labels.slice(0, 8).join(", ");
  return labels.length > 8 ? `Changed ${shown} (+${labels.length - 8} more)` : `Changed ${shown}`;
}

/** Cap stored metadata so the audit log never balloons. */
export function capDiffs(diffs: Record<string, FieldDiff>, max = 12): Record<string, FieldDiff> {
  const entries = Object.entries(diffs).slice(0, max);
  return Object.fromEntries(entries);
}
