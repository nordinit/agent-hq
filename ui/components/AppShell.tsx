'use client';
import { createContext, useContext, useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import Sidebar from './Sidebar';
import MainContent from './MainContent';
import { call } from '@/features/people/model';

type Session = { id: number | null; name: string; manage: boolean };
const PersonalSession = createContext<Session | null>(null);
export const useNamedSession = () => useContext(PersonalSession);
export const usePeopleOnlySettings = () => !!useNamedSession();

export default function AppShell({ children }: { children: React.ReactNode }) {
  const path = usePathname(),
    shared = ['/settings/people', '/tasks', '/'].includes(path);
  const [session, setSession] = useState<Session>(),
    [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    if (shared)
      call<Session>('me')
        .then((s) => {
          if (current) {
            setSession(s);
            setError('');
          }
        })
        .catch((e) => {
          if (current) setError(e.message);
        });
    return () => {
      current = false;
    };
  }, [shared]);
  if (path === '/login') return <main className="flex-1 min-h-0 overflow-y-auto">{children}</main>;
  if (shared && !session) return <main className="p-5">{error || 'Loading…'}</main>;
  if (shared && session && session.id !== null)
    return (
      <PersonalSession.Provider value={session}>
        <div className="flex h-full w-full flex-col">
          <nav className="flex items-center gap-5 border-b border-slate-700 px-5 py-3 text-sm">
            <Link href="/tasks">Tasks</Link>
            <Link href="/">Dashboard</Link>
            {session.manage && <Link href="/settings/people">Settings → People</Link>}
            <span className="ml-auto">{session.name}</span>
            <form method="post" action="/api/auth/logout">
              <button>Sign out</button>
            </form>
          </nav>
          <main className="min-h-0 flex-1 overflow-auto">{children}</main>
        </div>
      </PersonalSession.Provider>
    );
  return (
    <>
      <Sidebar />
      <MainContent>{children}</MainContent>
    </>
  );
}
