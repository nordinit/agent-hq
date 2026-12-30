'use client';
import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useNamedSession } from '@/components/AppShell';
import {
  Settings,
  Users,
  Building2,
  Monitor,
  Cpu,
  Plug,
  Bell,
  ScrollText,
  Database,
  Code2,
  Network,
} from 'lucide-react';

const groups = [
  {
    title: 'General',
    items: [
      { label: 'People', href: '/settings/people', icon: Users },
      { label: 'Tenants', href: '/settings/tenants', icon: Building2 },
      { label: 'Display', href: '/settings/display', icon: Monitor },
    ],
  },
  {
    title: 'Connections',
    items: [
      { label: 'Providers & Runtimes', href: '/settings/providers', icon: Cpu },
      { label: 'Integrations', href: '/settings/integrations', icon: Plug },
      { label: 'Notifications', href: '/settings/notifications', icon: Bell },
    ],
  },
  {
    title: 'System',
    items: [
      { label: 'Logs', href: '/settings/logs', icon: ScrollText },
      { label: 'Storage & Maintenance', href: '/settings/storage', icon: Database },
    ],
  },
  {
    title: 'Developer',
    items: [
      { label: 'API', href: '/settings/api', icon: Code2 },
      { label: 'MCP', href: '/settings/mcp', icon: Network },
    ],
  },
];

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const person = useNamedSession();
  const canOpen = (href: string) =>
    !person ||
    (person.tenant_operator && (href === '/settings/logs' || href === '/settings/integrations')) ||
    href === '/settings/display' ||
    (person.manage && href === '/settings/people');
  const isApiTab = pathname === '/settings/api' || pathname.startsWith('/settings/api/');
  const active = (href: string) => pathname === href || pathname.startsWith(href + '/');
  const visible = groups
    .map((group) => ({
      ...group,
      items: group.items.filter((tab) =>
        tab.href === '/settings/storage' ? !person : person?.owner || canOpen(tab.href),
      ),
    }))
    .filter((group) => group.items.length);
  return (
    <div className={isApiTab ? 'flex min-h-full flex-col p-4 md:p-5' : 'min-w-0'}>
      <h1 className="flex items-center gap-2 text-2xl font-bold text-white">
        <Settings className="h-5 w-5 text-amber-400" />
        Settings
      </h1>
      <div className="mt-4 flex min-h-0 flex-col gap-5 lg:flex-row lg:gap-7">
        <nav
          aria-label="Settings"
          data-tour-target="settings-tabs"
          className="shrink-0 lg:w-52 lg:border-r lg:border-zinc-800 lg:pr-4"
        >
          <select
            aria-label="Settings page"
            className="w-full rounded-lg border border-zinc-700 bg-zinc-900 p-2 text-sm text-white lg:hidden"
            value={visible.flatMap((g) => g.items).find((i) => active(i.href))?.href ?? ''}
            onChange={(e) => {
              if (window.dispatchEvent(new Event('settings:navigate', { cancelable: true })))
                router.push(e.target.value);
            }}
          >
            <option value="" disabled>
              Choose settings
            </option>
            {visible.map((g) => (
              <optgroup key={g.title} label={g.title}>
                {g.items.map((i) => (
                  <option key={i.href} disabled={!canOpen(i.href)} value={i.href}>
                    {i.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <div className="sticky top-3 hidden max-h-[calc(100dvh-6rem)] space-y-5 overflow-y-auto lg:block">
            {visible.map((g) => (
              <div key={g.title}>
                <div className="mb-1 px-2 py-1 text-[10px] font-semibold uppercase tracking-widest text-zinc-400">
                  {g.title}
                </div>
                {g.items.map(({ href, label, icon: Icon }) => {
                  const item = (
                    <>
                      <Icon size={15} className="shrink-0" />
                      {label}
                    </>
                  );
                  const row =
                    'flex items-center gap-2.5 rounded-lg px-2 py-2.5 text-[13px] font-medium transition-colors ';
                  return canOpen(href) ? (
                    <Link
                      key={href}
                      href={href}
                      aria-current={active(href) ? 'page' : undefined}
                      className={
                        row +
                        (active(href)
                          ? 'bg-amber-400/10 text-amber-300'
                          : 'text-zinc-300 hover:bg-zinc-800 hover:text-white')
                      }
                    >
                      {item}
                    </Link>
                  ) : (
                    <span
                      key={href}
                      role="link"
                      aria-disabled="true"
                      title="Requires operator access"
                      className={row + 'cursor-not-allowed text-zinc-500'}
                    >
                      {item}
                    </span>
                  );
                })}
              </div>
            ))}
          </div>
        </nav>
        <div className="min-w-0 flex-1">{children}</div>
      </div>
    </div>
  );
}
