export const defaults = { sessionDays: 14, backupDays: 7 };
export type Policy = typeof defaults;

export function validatePolicy(input: unknown): Policy {
  const valid = (days: unknown) =>
    typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 8760;
  const policy = input as Policy;
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !Object.hasOwn(defaults, key)) ||
    !valid(policy.sessionDays) ||
    !valid(policy.backupDays)
  ) {
    throw Object.assign(new Error('Enter whole days between 1 and 8,760 for both retention periods.'), {
      status: 400,
    });
  }
  return { sessionDays: policy.sessionDays, backupDays: policy.backupDays };
}

// Read the earlier policy conservatively without rewriting its audit record.
export function storedPolicy(input: Record<string, unknown>): Policy {
  if ('sessionDays' in input || 'backupDays' in input) return validatePolicy(input);
  const sessionDays = Math.max(Number(input.successDays), Math.ceil(Number(input.failedHours) / 24));
  return validatePolicy({ ...defaults, sessionDays });
}
