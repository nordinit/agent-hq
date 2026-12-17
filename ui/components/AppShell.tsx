'use client';
import { createContext, useContext, useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import Sidebar from './Sidebar';
import MainContent from './MainContent';
import { call } from '@/features/people/model';

type Session = { id: number | null; name: string; manage: boolean; work: boolean; owner: boolean; tenant_operator: boolean; contracts?: 'read' | 'edit' | null };
const PersonalSession = createContext<Session | null>(null);
export const useNamedSession = () => useContext(PersonalSession);
export function useScopedSession() {
  const person = useNamedSession();
  return person?.tenant_operator ? null : person;
}

export default function AppShell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const shared = path !== '/login';
  const [session, setSession] = useState<Session>(),
    [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    if (shared)
      call<Session>('me', 'GET', undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]))
        .then((s) => {
          if (current) {
            setSession(s);
            setError('');
          }
        })
        .catch((e) => {
          if (current) setError(e.name === 'TimeoutError' ? 'Session check timed out.' : e.message);
        });
    return () => {
      current = false;
      controller.abort();
    };
  }, [shared, attempt]);
  if (path === '/login') return <main className="flex-1 min-h-0 overflow-y-auto">{children}</main>;
  if (shared && !session) return <main className="p-5">{error ? <>{error} <button className="underline" onClick={() => { setError(''); setAttempt(n => n + 1); }}>Retry</button></> : 'Loading…'}</main>;
  const person = shared && session && session.id !== null ? session : null;
  return (
    <PersonalSession.Provider value={person}>
      <Sidebar person={person} />
      <MainContent named={person !== null}>{children}</MainContent>
    </PersonalSession.Provider>
  );
}
