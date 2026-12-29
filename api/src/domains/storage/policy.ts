export const defaults = { sessionDays: 14, backupDays: 7, backupWeeks: 4, backupMonths: 6 };
export type Policy = typeof defaults;

export function validatePolicy(input: unknown): Policy {
  const valid = (period: unknown, max: number) =>
    typeof period === 'number' && Number.isInteger(period) && period >= 1 && period <= max;
  const policy = input as Policy;
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !Object.hasOwn(defaults, key)) ||
    !valid(policy.sessionDays, 8760) ||
    !valid(policy.backupDays, 8760) ||
    !valid(policy.backupWeeks, 1252) ||
    !valid(policy.backupMonths, 288)
  ) {
    throw Object.assign(new Error('Use whole numbers from 1 to 8,760 days, 1,252 weeks or 288 months.'), {
      status: 400,
    });
  }
  const { sessionDays, backupDays, backupWeeks, backupMonths } = policy;
  return { sessionDays, backupDays, backupWeeks, backupMonths };
}

// Read earlier policies without rewriting their audit records.
export function storedPolicy(input: Record<string, unknown>): Policy {
  if ('sessionDays' in input || 'backupDays' in input)
    return validatePolicy({
      backupWeeks: defaults.backupWeeks,
      backupMonths: defaults.backupMonths,
      ...input,
    });
  const sessionDays = Math.max(Number(input.successDays), Math.ceil(Number(input.failedHours) / 24));
  return validatePolicy({ ...defaults, sessionDays });
}
