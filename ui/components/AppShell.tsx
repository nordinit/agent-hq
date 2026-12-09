'use client';

import { createContext, useContext, useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import Sidebar from './Sidebar';
import MainContent from './MainContent';

const PeopleOnlySettings = createContext(false);
export const usePeopleOnlySettings = () => useContext(PeopleOnlySettings);

/** The sign-in page stands alone: the app chrome calls the API, which needs a session first. */
export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const onPeople = pathname === '/settings/people';
  const [operatorView, setOperatorView] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setOperatorView(false);
    if (onPeople) {
      fetch('/api/v1/people/me', { cache: 'no-store', signal: controller.signal })
        .then(async res => { if (res.ok) { const me = await res.json(); if (!controller.signal.aborted) setOperatorView(me.id === null); } })
        .catch(() => {});
    }
    return () => controller.abort();
  }, [onPeople]);
  if (onPeople && !operatorView) return (
    <PeopleOnlySettings.Provider value={true}>
      <main className="w-full overflow-y-auto p-5 md:p-8">{children}</main>
    </PeopleOnlySettings.Provider>
  );
  if (pathname === '/login' || pathname === '/my-work') {
    return <main className="flex-1 min-h-0 overflow-y-auto">{children}</main>;
  }
  return (
    <>
      <Sidebar />
      <MainContent>{children}</MainContent>
    </>
  );
}
