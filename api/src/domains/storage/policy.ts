export const defaults = {
  failedHours: 48,
  successDays: 14,
  includeSuccessful: false,
  exampleCount: 3,
  workspaceHours: 72,
  releaseDays: 7,
  previewGiB: 5,
  warningGiB: 40,
  criticalGiB: 15,
  externalPercent: 15,
  nightly: false,
  time: '03:00',
  timeZone: 'America/New_York',
};
export type Policy = typeof defaults;
export const GiB = 1024 ** 3;

export function validatePolicy(input: unknown): Policy {
  const invalid = () => {
    throw Object.assign(new Error('Invalid storage policy'), { status: 400 });
  };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
  const policy = input as Policy;
  if (Object.keys(policy).some((k) => !Object.hasOwn(defaults, k))) return invalid();
  for (const [key, value] of Object.entries(defaults)) {
    const setting = policy[key as keyof Policy];
    if (typeof setting !== typeof value) return invalid();
    if (typeof setting === 'number' && (!Number.isSafeInteger(setting) || setting < 1 || setting > 8760))
      return invalid();
  }
  if (
    policy.criticalGiB >= policy.warningGiB ||
    policy.externalPercent > 100 ||
    policy.previewGiB > 100 ||
    policy.exampleCount < 3 ||
    policy.exampleCount > 100 ||
    policy.timeZone.length > 64 ||
    !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(policy.time)
  )
    return invalid();
  try {
    new Intl.DateTimeFormat('en', { timeZone: policy.timeZone });
  } catch {
    return invalid();
  }
  return policy;
}

export function scheduledDate(policy: Policy, now: Date): string | null {
  if (!policy.nightly) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: policy.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(now);
  const part = (name: string) => parts.find((p) => p.type === name)?.value;
  if (part('hour') + ':' + part('minute') !== policy.time) return null;
  return [part('year'), part('month'), part('day')].join('-');
}
