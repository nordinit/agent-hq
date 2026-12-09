import { getAgentHqBaseUrl } from '@/lib/agentHqBaseUrl';
import { personCookieName } from '@/lib/personSession';
import { NextRequest, NextResponse } from 'next/server';
import {
  getOperatorToken,
  isSecureRequest,
  operatorSessionCookieName,
  operatorSessionCookieOptions,
} from '@/lib/operatorSession';
import { isSameOriginProxyRequest } from '@/lib/proxyOrigin';

/** Revoke the named session, if present, and clear this browser's sign-in cookies. */
export async function POST(req: NextRequest) {
  if (!isSameOriginProxyRequest(req.headers)) {
    return NextResponse.json({ code: 'cross_origin_forbidden', error: 'Cross-origin sign-out is not allowed.' }, { status: 403 });
  }
  const res = new NextResponse(null, { status: 303, headers: { Location: '/login' } });
  const operatorToken = getOperatorToken();
  if (operatorToken) {
    const name=await personCookieName(operatorToken);
    const token=req.cookies.get(name)?.value;
    if(token && /^hq_person_[A-Za-z0-9_-]{43}$/.test(token)) {
      const revoked=await fetch(getAgentHqBaseUrl()+'/api/v1/people/logout',{method:'POST',headers:{authorization:'Bearer '+token},cache:'no-store'});
      if(!revoked.ok && revoked.status!==401) return NextResponse.json({error:'Sign-out unavailable. Please retry.'},{status:503});
    }
    res.cookies.set(name,'',operatorSessionCookieOptions(isSecureRequest(req.url,req.headers),0));
    res.cookies.set(
      await operatorSessionCookieName(operatorToken),
      '',
      operatorSessionCookieOptions(isSecureRequest(req.url, req.headers), 0),
    );
  }
  return res;
}
