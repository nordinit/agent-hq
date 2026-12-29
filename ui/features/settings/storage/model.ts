export const categories = ['backups', 'sessions', 'workspaces'] as const;
export type Category = (typeof categories)[number];
export type Policy = { sessionDays: number; backupDays: number; backupWeeks: number; backupMonths: number };
export type Revision = { revision: number; policy: Policy };
type Measurement = {
  bytes: number | null;
  skipped: number;
  ages: Record<number, number>;
  failedCounts?: Record<number, number>;
};
export type Overview = {
  updatedAt: string | null;
  usage: Record<Category, Measurement> | null;
  running: boolean;
  failed: boolean;
};

export function bytes(n: number) {
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, n)) / 10));
  return (
    (n / 1024 ** unit).toLocaleString('en-US', { maximumFractionDigits: 2 }) +
    ' ' +
    ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]
  );
}

export function breakdown(usage: NonNullable<Overview['usage']>) {
  const total = categories.reduce((sum, key) => sum + (usage[key].bytes ?? 0), 0);
  const rows = categories.map((key) => ({
    key,
    ...usage[key],
    percent: total ? (100 * (usage[key].bytes ?? 0)) / total : 0,
  }));
  return { total, rows, partial: rows.some((row) => row.bytes === null || row.skipped > 0) };
}

export function pastRetention(item: Measurement | undefined, days: number) {
  return item?.bytes == null ? null : olderThan(item.ages, days);
}

export function olderThan(values: Record<number, number> | undefined, days: number) {
  if (!values || !Number.isInteger(days) || days < 1 || days > 8760) return null;
  return Object.entries(values).reduce((sum, [age, size]) => (Number(age) >= days ? sum + size : sum), 0);
}
