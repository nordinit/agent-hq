'use client';

import { useNamedSession } from '@/components/AppShell';

export function NoteAuthor() {
  const person = useNamedSession();
  return (
    <p className="text-xs text-slate-400">
      Commenting as <span className="font-medium text-slate-200">{person?.name ?? 'Operator'}</span>
    </p>
  );
}
