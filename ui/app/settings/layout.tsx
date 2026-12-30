'use client';

import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { useNamedSession } from '@/components/AppShell';
import { Settings } from 'lucide-react';

const TABS = [
  { label: 'People', href: '/settings/people' },
  { label: 'Tenants', href: '/settings/tenants' },
  { label: 'Display', href: '/settings/display' },
  { label: 'Providers & runtimes', href: '/settings/providers' },
  { label: 'Integrations', href: '/settings/integrations' },
  { label: 'Notifications', href: '/settings/notifications' },
  { label: 'GitHub', href: '/settings/github' },
  { label: 'Logs', href: '/settings/logs' },
  { label: 'Storage & Maintenance', href: '/settings/storage' },
  { label: 'API', href: '/settings/api' },
  { label: 'MCP', href: '/settings/mcp' },
];

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const person = useNamedSession();
  const canOpen = (href: string) => !person || (person.tenant_operator && (href === '/settings/logs' || href === '/settings/integrations')) || href === '/settings/display' || (person.manage && href === '/settings/people');
  const isApiTab = pathname === '/settings/api' || pathname.startsWith('/settings/api/');

  return (
    <div className={`min-h-0 ${isApiTab ? 'flex min-h-full flex-col p-4 md:p-5' : 'space-y-6'}`}>
      {/* Header */}
      <div className={isApiTab ? 'shrink-0' : undefined}>
        <div className="flex items-center gap-2 mb-4">
          <Settings className="w-5 h-5 text-amber-400" />
          <h1 className="text-2xl font-bold text-white">Settings</h1>
        </div>

        {/* Tabs */}
        <div className="flex gap-0 overflow-x-auto border-b border-zinc-700/60 scrollbar-none" data-tour-target="settings-tabs">
          {TABS.filter(tab => tab.href === '/settings/storage' ? !person : person?.owner || canOpen(tab.href)).map(tab => {
            if (!canOpen(tab.href)) return <span key={tab.href} role="link" aria-disabled="true"
              title="Requires operator access" className="px-4 py-2.5 text-sm font-medium text-zinc-500 cursor-not-allowed">{tab.label}</span>;
            const active = pathname === tab.href || pathname.startsWith(tab.href + '/');
            return (
              <Link
                key={tab.href}
                href={tab.href}
                className={`shrink-0 px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors ${
                  active
                    ? 'border-amber-400 text-white'
                    : 'border-transparent text-zinc-400 hover:text-zinc-200 hover:border-zinc-600'
                }`}
              >
                {tab.label}
              </Link>
            );
          })}
        </div>
      </div>

      {/* Content */}
      <div className={isApiTab ? 'mt-4 flex min-h-0 flex-col' : undefined}>{children}</div>
    </div>
  );
}
