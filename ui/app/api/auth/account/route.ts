import { NextRequest, NextResponse } from 'next/server';
import { getAgentHqBaseUrl } from '@/lib/agentHqBaseUrl';
import { isSameOriginProxyRequest } from '@/lib/proxyOrigin';
import {
  getOperatorToken,
  isSecureRequest,
  operatorSessionCookieName,
  operatorSessionCookieOptions,
} from '@/lib/operatorSession';
import { personCookieName } from '@/lib/personSession';

export function GET(req: NextRequest) {
  const task = req.nextUrl.searchParams.get('task');
  const location = task && /^\d+$/.test(task) ? '/tasks?id=' + task : '/tasks';
  return new Response(null, {status: 303, headers: {Location: location, 'Cache-Control': 'no-store'}});
}

export async function POST(req: NextRequest) {
  const operator = getOperatorToken();
  if (!operator || !isSameOriginProxyRequest(req.headers))
    return NextResponse.json({ error: 'Sign-in unavailable' }, { status: 403 });
  const form = await req.formData();
  const upstream = await fetch(getAgentHqBaseUrl() + '/api/v1/account/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({
      email: form.get('email'),
      password: form.get('password'),
      invitation: form.get('invitation'),
    }),
  });
  const data = await upstream.json();
  if (!upstream.ok)
    return NextResponse.json({ error: data.error ?? 'Sign-in failed' }, { status: upstream.status });
  const res = NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  const secure = isSecureRequest(req.url, req.headers);
  res.cookies.set(await operatorSessionCookieName(operator), '', operatorSessionCookieOptions(secure, 0));
  res.cookies.set(await personCookieName(operator), data.token, operatorSessionCookieOptions(secure, 43200));
  return res;
}
