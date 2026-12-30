'use client';

import { useState, useEffect, type ComponentProps } from 'react';
import Link from 'next/link';
import AgentHqLogo from './AgentHqLogo';
import { usePathname } from 'next/navigation';
import {
  LayoutDashboard,
  Bot,
  Plug,
  BookOpen,
  Users,
  Menu,
  FolderOpen,
  Files,
  MessageSquare,
  ClipboardList,
  CalendarClock,
  Rocket,
  Workflow,
  BarChart3,
  GitBranch,
  Cpu,
  Settings,
  HelpCircle,
  Layers,
  ShieldCheck,
  LogOut,
  MoreHorizontal,
  X,
  ScrollText,
} from 'lucide-react';
import { useExtensionLinks } from '@/features/extensions';
import { extensionRoutes } from '@/lib/extensionRoutes';
import { openGettingStartedChooser } from '@/lib/gettingStarted';
import { isTenantOperatorPage } from '@/lib/tenantOperatorPages';
import { Button } from '@/components/ui/button';

const navItems = [
  { href: '/', label: 'Dashboard', icon: LayoutDashboard },
  { href: '/agents', label: 'Agents', icon: Bot },
  { href: '/integrations', label: 'Integrations', icon: Plug },
  { href: '/integrations', label: 'Integrations', description: 'External clients, event access and deliveries', icon: Plug },
  { href: '/approvals', label: 'Approvals', icon: ShieldCheck },
  { href: '/teams', label: 'Teams', icon: Users },
  { href: '/tasks', label: 'Tasks', icon: ClipboardList },
  { href: '/tasks/recurring', label: 'Recurring Tasks', icon: CalendarClock },
  { href: '/projects', label: 'Projects', icon: FolderOpen },
  { href: '/workflows', label: 'Workflows', icon: Rocket },
  { href: '/workflow-definitions', label: 'Workflow Definitions', icon: Workflow },
  { href: '/routing', label: 'Task Routing', icon: GitBranch },
  { href: '/model-routing', label: 'Model Routing', icon: Cpu },
  { href: '/agent-contracts', label: 'Agent Contracts', icon: ScrollText },
  { href: '/metrics', label: 'Metrics', icon: BarChart3 },
  { href: '/context', label: 'Context', icon: Layers },
  { href: '/capabilities', label: 'Capabilities', icon: BookOpen },
  { href: '/workspaces', label: 'Workspaces', icon: Files },
  { href: '/chat', label: 'Chat', icon: MessageSquare },
  { href: '/settings', label: 'Settings', icon: Settings },
];

const mobilePrimaryNavItems = [
  { href: '/', label: 'Home', shortLabel: 'Home', icon: LayoutDashboard },
  { href: '/tasks', label: 'Tasks', shortLabel: 'Tasks', icon: ClipboardList },
  { href: '/projects', label: 'Projects', shortLabel: 'Projects', icon: FolderOpen },
  { href: '/chat', label: 'Chat', shortLabel: 'Chat', icon: MessageSquare },
];

const mobileOverflowNavItems = [
  { href: '/agents', label: 'Agents', description: 'Agent directory and setup', icon: Bot },
  { href: '/integrations', label: 'Integrations', description: 'External clients, event access and deliveries', icon: Plug },
  { href: '/approvals', label: 'Approvals', description: 'Agents that can’t start, and changes waiting for you', icon: ShieldCheck },
  { href: '/workflows', label: 'Workflows', description: 'Workflow boards and execution', icon: Rocket },
  { href: '/tasks/recurring', label: 'Recurring Tasks', description: 'Fixed-workflow task schedules', icon: CalendarClock },
  { href: '/workflow-definitions', label: 'Workflow Definitions', description: 'Workflow templates and outcomes', icon: Workflow },
  { href: '/routing', label: 'Task Routing', description: 'Dispatch rules, transitions, and contracts', icon: GitBranch },
  { href: '/model-routing', label: 'Model Routing', description: 'Provider and model policy', icon: Cpu },
  { href: '/agent-contracts', label: 'Agent Contracts', description: 'What dispatched agents are told, per workflow type', icon: ScrollText },
  { href: '/metrics', label: 'Metrics', description: 'Runtime metrics and visibility', icon: BarChart3 },
  { href: '/context', label: 'Context', description: 'What agents are given, and edits to it', icon: Layers },
  { href: '/capabilities', label: 'Capabilities', description: 'Skills, tools, and MCP servers', icon: BookOpen },
  { href: '/workspaces', label: 'Workspaces', description: 'Workspace files and artifacts', icon: Files },
  { href: '/settings', label: 'Settings', description: 'Display, providers, gateway, GitHub, logs, and API docs', icon: Settings },
];

function isNavItemActive(pathname: string, href: string) {
  if (href === '/tasks') return pathname === '/tasks' || /^\/tasks\/\d+/.test(pathname);
  if (href.startsWith('/settings')) return pathname.startsWith('/settings');
  if (href === '/workflows') return pathname.startsWith('/workflows');
  if (href === '/workflow-definitions') return pathname.startsWith('/workflow-definitions');
  return href === '/'
    ? pathname === '/'
    : href === '/capabilities'
      ? pathname.startsWith('/capabilities') || pathname.startsWith('/skills')
      : pathname.startsWith(href);
}

type NavigationViewer = {name: string; manage: boolean; work: boolean; owner: boolean; tenant_operator: boolean; contracts?: 'read' | 'edit' | null};

function canOpen(href: string, person?: NavigationViewer | null) {
  if (!person || href === '/' || href === '/settings') return true;
  if (href === '/agent-contracts') return Boolean(person.contracts);
  if (person.tenant_operator) return isTenantOperatorPage(href);
  return person.work && (extensionRoutes[href] === 'work' || ['/tasks', '/projects', '/workflows'].includes(href));
}

function NavigationLink({ person, href, children, title, ...props }: Omit<ComponentProps<'a'>,'href'> & {person?: NavigationViewer | null; href: string}) {
  if (!canOpen(href, person)) {
    return <span role="link" aria-disabled="true" aria-label={props['aria-label'] ?? title}
      title={[title, 'Requires operator access'].filter(Boolean).join(' · ')}
      className={props.className + ' cursor-not-allowed opacity-50'}>{children}</span>;
  }
  return <Link {...props} title={title} href={href === '/settings' && person ? (person.manage ? '/settings/people' : '/settings/display') : href}>{children}</Link>;
}

export default function Sidebar({ person }: { person?: NavigationViewer | null }) {
  // Operators edit contracts under Task Routing; the separate page is for people without it.
  const visible = (item: { href: string }) => item.href === '/agent-contracts'
    ? Boolean(person && !person.tenant_operator && person.contracts)
    : person?.owner || canOpen(item.href, person);
  const links = useExtensionLinks(!person || person.tenant_operator || person.work);
  const counts = new Map(links.map(link => [link.href as string, link.count ?? 0]));
  const desktopLinks = [navItems[0], ...links, ...navItems.slice(1)].filter(visible);
  const mobileLinks = [
    ...mobilePrimaryNavItems.slice(0, 2),
    ...links.flatMap(link => link.mobile.primary ? [{ ...link, ...link.mobile }] : []),
    ...mobilePrimaryNavItems.slice(2),
  ].filter(visible);
  const overflowLinks = [
    ...links.flatMap(link => link.mobile.primary ? [] : [{ ...link, ...link.mobile }]),
    ...mobileOverflowNavItems,
  ].filter(visible);
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [showMobileMenu, setShowMobileMenu] = useState(false);

  useEffect(() => {
    // Default collapsed on mobile
    const stored = localStorage.getItem('sidebar-collapsed');
    if (stored !== null) {
      setCollapsed(stored === 'true');
    } else {
      setCollapsed(window.innerWidth < 768);
    }
  }, []);

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    localStorage.setItem('sidebar-collapsed', String(next));
    window.dispatchEvent(new Event('sidebar-toggle'));
  };

  useEffect(() => {
    setShowMobileMenu(false);
  }, [pathname]);

  useEffect(() => {
    if (!showMobileMenu) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [showMobileMenu]);

  const mobileOverflowActive = overflowLinks.some(item => isNavItemActive(pathname, item.href));

  return (
    <>
      {/* Desktop sidebar — hidden on mobile */}
      <aside className={`hidden md:flex fixed left-0 top-0 bottom-0 bg-slate-950 border-r border-slate-800 flex-col z-[45] transition-all duration-200 ${collapsed ? 'w-14' : 'w-60'}`}>
        {/* Header */}
        {collapsed ? (
          <div className="flex flex-col items-center py-4 border-b border-slate-800 gap-3">
            <button
              onClick={toggle}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              title="Expand sidebar"
            >
              <Menu className="w-5 h-5" />
            </button>
            <AgentHqLogo compact />
          </div>
        ) : (
          <div className="px-4 py-4 border-b border-slate-800 flex items-start justify-between">
            <div>
              <AgentHqLogo />
              <p className="mt-1 text-slate-500 text-xs">Agent Control Center</p>
            </div>
            <button
              onClick={toggle}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors shrink-0 ml-2"
              title="Collapse sidebar"
            >
              <Menu className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Nav */}
        <nav className={`min-h-0 flex-1 overflow-y-auto py-3 space-y-0.5 ${collapsed ? 'px-1' : 'px-3'}`}>
          {desktopLinks.map(({ href, label, icon: Icon }) => {
            const isActive = isNavItemActive(pathname, href);
            const count = counts.get(href) ?? 0;
            return (
              <NavigationLink person={person}
                key={href}
                href={href}
                aria-label={count ? `${label} · ${count} pending` : undefined}
                title={collapsed ? label : undefined}
                className={`flex items-center rounded-lg text-sm font-medium transition-colors ${
                  collapsed ? 'justify-center p-2.5' : 'gap-3 px-3 py-2.5'
                } ${isActive ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-white hover:bg-slate-800/50'}`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${isActive || count > 0 ? 'text-amber-400' : ''}`} />
                {!collapsed && label}
                {count > 0 && !collapsed &&
                  <span className="ml-auto rounded-md bg-amber-400/10 px-1.5 py-0.5 text-xs tabular-nums text-amber-300">{count > 99 ? '99+' : count}</span>}
              </NavigationLink>
            );
          })}
        </nav>

        {/* Footer */}
        {!collapsed && (
          <div className="px-5 py-4 border-t border-slate-800">
            {!person && <button
              type="button"
              onClick={() => openGettingStartedChooser()}
              className="mb-3 inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 transition-colors hover:border-slate-500 hover:text-white"
            >
              <HelpCircle className="w-3.5 h-3.5 text-amber-400" />
              Getting Started
            </button>}
            <div className="flex items-center justify-between gap-2">
              <p className="truncate text-slate-600 text-xs">{person?.name ?? 'v1.0 · Phase 1+2'}</p>
              <form method="post" action="/api/auth/logout">
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-slate-500 transition-colors hover:bg-slate-800 hover:text-white"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  Sign out
                </button>
              </form>
            </div>
          </div>
        )}
        {collapsed && (
          <div className="px-1 py-3 border-t border-slate-800 flex flex-col items-center gap-1">
            {!person && <button
              type="button"
              onClick={() => openGettingStartedChooser()}
              className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              title="Getting started guide"
            >
              <HelpCircle className="w-4 h-4 text-amber-400" />
            </button>}
            <form method="post" action="/api/auth/logout">
              <button
                type="submit"
                className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                title="Sign out"
                aria-label="Sign out"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </form>
          </div>
        )}
      </aside>

      {/* Mobile bottom tab bar with overflow for parity destinations */}
      <>
        {showMobileMenu && (
          <div className="md:hidden fixed inset-0 z-[55] bg-slate-950/80 backdrop-blur-sm" onClick={() => setShowMobileMenu(false)}>
            <div
              className="absolute inset-x-0 bottom-0 rounded-t-3xl border-t border-slate-700 bg-slate-950 shadow-2xl"
              onClick={event => event.stopPropagation()}
            >
              <div className="flex items-center justify-between px-4 pt-4 pb-3">
                <div>
                  <p className="text-sm font-semibold text-white">More destinations</p>
                  <p className="text-xs text-slate-400">{person?.name ?? 'Desktop-equivalent areas, optimized for mobile.'}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowMobileMenu(false)}
                  className="rounded-full p-2 text-slate-400 transition-colors hover:bg-slate-800 hover:text-white"
                  aria-label="Close navigation menu"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="max-h-[70vh] overflow-y-auto px-3 pb-[calc(1rem+env(safe-area-inset-bottom,0px))]">
                <div className="space-y-1">
                  {overflowLinks.map(({ href, label, description, icon: Icon }) => {
                    const isActive = isNavItemActive(pathname, href);
                    return (
                      <NavigationLink person={person}
                        key={href}
                        href={href}
                        className={`flex items-center gap-3 rounded-2xl px-3 py-3 transition-colors ${
                          isActive ? 'bg-slate-900 text-white ring-1 ring-amber-500/30' : 'text-slate-300 hover:bg-slate-900/80 hover:text-white'
                        }`}
                      >
                        <div className={`rounded-xl p-2 ${isActive ? 'bg-amber-500/15 text-amber-400' : 'bg-slate-800 text-slate-400'}`}>
                          <Icon className="w-4 h-4" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className={`text-sm font-medium ${isActive ? 'text-white' : 'text-slate-200'}`}>{label}</p>
                          <p className="text-xs text-slate-500">{description}</p>
                        </div>
                      </NavigationLink>
                    );
                  })}
                </div>

                <div className="mt-4 border-t border-slate-800 pt-4">
                  {!person && <Button
                    type="button"
                    variant="ghost"
                    size="md"
                    onClick={() => {
                      setShowMobileMenu(false);
                      openGettingStartedChooser();
                    }}
                    className="w-full justify-start rounded-2xl border border-slate-800 bg-slate-900/70 px-3 py-3 text-left text-slate-300 hover:border-slate-700"
                  >
                    <HelpCircle className="w-4 h-4 text-amber-400" />
                    Getting Started Guide
                  </Button>}
                  <form method="post" action="/api/auth/logout" className="mt-2">
                    <Button
                      type="submit"
                      variant="ghost"
                      size="md"
                      className="w-full justify-start rounded-2xl border border-slate-800 bg-slate-900/70 px-3 py-3 text-left text-slate-300 hover:border-slate-700"
                    >
                      <LogOut className="w-4 h-4" />
                      Sign out
                    </Button>
                  </form>
                </div>
              </div>
            </div>
          </div>
        )}

        <nav className="order-2 z-[45] w-full shrink-0 bg-slate-950 border-t border-slate-800 pb-[env(safe-area-inset-bottom,0px)] md:hidden">
          <div className="grid gap-1 px-1 py-1" style={{ gridTemplateColumns: `repeat(${mobileLinks.length + 1}, minmax(0, 1fr))` }}>
            {mobileLinks.map(({ href, label, shortLabel, icon: Icon }) => {
              const isActive = isNavItemActive(pathname, href);
              const count = counts.get(href) ?? 0;
              return (
                <NavigationLink person={person}
                  key={href}
                  href={href}
                  className={`flex min-w-0 flex-col items-center gap-1 rounded-xl px-2 py-2 transition-colors ${
                    isActive ? 'bg-slate-900 text-amber-400' : 'text-slate-500 hover:text-slate-300'
                  }`}
                  aria-label={count ? `${label} · ${count} pending` : label}
                >
                  <span className="relative">
                    <Icon className="w-5 h-5" />
                    {count > 0 &&
                      <span className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-amber-400" />}
                  </span>
                  <span className="text-[10px] font-medium leading-none text-center">{shortLabel}</span>
                </NavigationLink>
              );
            })}

            <button
              type="button"
              onClick={() => setShowMobileMenu(true)}
              className={`flex min-w-0 flex-col items-center gap-1 rounded-xl px-2 py-2 transition-colors ${
                showMobileMenu || mobileOverflowActive ? 'bg-slate-900 text-amber-400' : 'text-slate-500 hover:text-slate-300'
              }`}
              aria-label="More navigation destinations"
              aria-expanded={showMobileMenu}
            >
              <MoreHorizontal className="w-5 h-5" />
              <span className="text-[10px] font-medium leading-none text-center">More</span>
            </button>
          </div>
        </nav>
      </>
    </>
  );
}
