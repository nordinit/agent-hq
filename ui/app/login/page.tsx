import AgentHqLogo from '@/components/AgentHqLogo';
import AccountLogin from '@/features/people/AccountLogin';
import type { Metadata } from 'next';
import { Button } from '@/components/ui/button';
import { getOperatorToken, safeRedirectPath } from '@/lib/operatorSession';

export const metadata: Metadata = {
  title: 'Sign in · Agent HQ',
};
export const dynamic = 'force-dynamic';

const ERRORS: Record<string, string> = {
  invalid_token: 'That is not this install’s operator token.',
  forbidden: 'Sign in from the Agent HQ page itself.',
};

type LoginPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const params = await searchParams;
  const configured = getOperatorToken() !== null;
  const next = safeRedirectPath(typeof params.next === 'string' ? params.next : null);
  const error = typeof params.error === 'string' ? ERRORS[params.error] : undefined;

  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="w-full max-w-sm rounded-2xl border border-slate-700 bg-slate-800 p-6">
        <AgentHqLogo />
        <h1 className="mb-5 mt-5 text-xl font-semibold">Sign in to Agent HQ</h1>
        <AccountLogin next={next} />
        <details className="mt-6 border-t border-slate-700 pt-3 text-sm" open={!!error}>
          <summary className="cursor-pointer text-slate-400">Operator sign-in</summary>
          <form method="post" action="/api/auth/login" className="mt-3 space-y-3">
            <input type="hidden" name="next" value={next} />
            {error && <p role="alert">{error}</p>}
            <label>Operator token<input type="password" name="token" required autoComplete="current-password" className="mt-1 block w-full rounded bg-slate-900 p-2" /></label>
            <Button type="submit" disabled={!configured}>Sign in as operator</Button>
          </form>
        </details>
      </div>
    </div>
  );
}
