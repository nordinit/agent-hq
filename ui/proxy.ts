import { extensionRoutes } from '@/lib/extensionRoutes';
import { isTenantOperatorPage } from '@/lib/tenantOperatorPages';
import { getAgentHqBaseUrl } from '@/lib/agentHqBaseUrl';
import { personCookieName } from '@/lib/personSession';
import { NextResponse, type NextRequest } from 'next/server';
import {
  decideOperatorAccess,
  getOperatorToken,
  isSecureRequest,
  newOperatorSession,
  operatorSessionCookieOptions,
} from '@/lib/operatorSession';

/** Requires a signed-in operator for every page and UI API route; see decideOperatorAccess. */
export async function proxy(req: NextRequest): Promise<NextResponse> {
  const operatorToken = getOperatorToken();
  const path = req.nextUrl.pathname;
  if (operatorToken && req.cookies.has(await personCookieName(operatorToken))) {
    if (
      [
        '/login',
        '/api/auth/account',
        '/api/auth/login',
        '/api/auth/logout',
        '/',
        '/tasks',
        '/settings/people',
        '/settings/display',
        '/agent-contracts',
      ].includes(path) ||
      extensionRoutes[path] === 'work' ||
      /^\/(projects|workflows)(\/\d+)?$/.test(path) ||
      path.startsWith('/api/v1/')
    )
      return NextResponse.next();
    if (path === '/my-work') return new NextResponse(null, { status: 404 });
    if (isTenantOperatorPage(path) || path === '/api/chat-config') {
      const token = req.cookies.get(await personCookieName(operatorToken))!.value;
      const me = await fetch(getAgentHqBaseUrl() + '/api/v1/people/me', {
        headers: { authorization: 'Bearer ' + token }, cache: 'no-store',
      });
      if (me.ok && (await me.json()).tenant_operator === true) return NextResponse.next();
    }
    const task = path.match(/^\/tasks\/(\d+)$/);
    if (path.startsWith('/api/'))
      return NextResponse.json({ error: 'Outside your permissions' }, { status: 403 });
    // The route handler can return a same-origin relative Location behind a reverse proxy.
    const landing = new URL('/api/auth/account', req.url);
    if (task) landing.searchParams.set('task', task[1]);
    return NextResponse.rewrite(landing);
  }
  const decision = await decideOperatorAccess({
    operatorToken,
    pathname: req.nextUrl.pathname,
    searchParams: req.nextUrl.searchParams,
    cookie: (name) => req.cookies.get(name)?.value,
  });

  switch (decision.kind) {
    case 'reject':
      return NextResponse.json({ code: decision.code, error: decision.error }, { status: decision.status });
    case 'sign_in':
      return NextResponse.rewrite(new URL(decision.location, req.url));
    case 'allow': {
      const res = NextResponse.next();
      if (decision.renewSession && operatorToken) {
        const session = await newOperatorSession(operatorToken);
        res.cookies.set(
          session.name,
          session.value,
          operatorSessionCookieOptions(isSecureRequest(req.url, req.headers)),
        );
      }
      return res;
    }
  }
}

// Next 16 runs proxy.ts on Node.js only; a `runtime` option here is an error.
export const config = {
  // Static build output carries no data; everything else, pages and /api alike, is checked.
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
