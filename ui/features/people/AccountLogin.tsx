'use client';
import { FormEvent, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
export default function AccountLogin({next}: {next: string}) {
  const [invitation, setInvitation] = useState(''),
    [email, setEmail] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.slice(1));
    if (params.has('invite')) {
      setInvitation(params.get('invite') ?? '');
      setEmail(params.get('email') ?? '');
      history.replaceState(null, '', location.pathname + location.search);
    }
  }, []);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const data = new FormData(e.currentTarget);
      const res = await fetch('/api/auth/account', { method: 'POST', body: data });
      if (!res.ok) throw new Error((await res.json()).error ?? 'Sign-in failed');
      location.assign(next);
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      setBusy(false);
    }
  }
  const field = 'mt-1 block w-full rounded border border-slate-600 bg-slate-900 p-2';
  return (
    <form onSubmit={submit} className="space-y-4 text-sm">
      <input name="invitation" type="hidden" value={invitation} />
      <label className="block">
        Email
        <input
          className={field}
          type="email"
          name="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      <label className="block">
        {invitation ? 'Choose a password (12 characters minimum)' : 'Password'}
        <input
          className={field}
          type="password"
          name="password"
          required
          minLength={invitation ? 12 : 1}
          autoComplete={invitation ? 'new-password' : 'current-password'}
        />
      </label>
      {error && (
        <p role="alert" className="text-red-300">
          {error}
        </p>
      )}
      <Button type="submit" variant="primary" loading={busy}>
        {invitation ? 'Set password and sign in' : 'Sign in'}
      </Button>
    </form>
  );
}
