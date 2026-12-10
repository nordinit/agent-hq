import type { Metadata } from 'next';
import './globals.css';
import brandMark from '../assets/brand/agent-hq-mark.svg';
import AppShell from '@/components/AppShell';
import ThemeScript from '@/components/theme/ThemeScript';
export const metadata: Metadata = {
  title: 'Agent HQ',
  icons: { icon: { url: brandMark.src, type: 'image/svg+xml' } },
  description: 'Agent management dashboard',
};

// v2 - mobile responsive
export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <ThemeScript />
      </head>
      <body className="bg-slate-900 text-slate-100 h-[var(--app-viewport-height)] min-h-0 overflow-hidden flex flex-col md:flex-row">
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
