import type { ExportedHandler } from '@cloudflare/workers-types';
import type { Env } from './index';
import { WorkOS } from '@workos-inc/node';
import * as jose from 'jose';

interface OAuthRequest {
  responseType: string;
  clientId: string;
  redirectUri: string;
  scope: string[];
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
}

// The pending authorization request is stored server-side and referenced by an
// opaque, unguessable transaction id. The transaction id also gets bound to the
// initiating browser via an HttpOnly cookie so the /callback can only be
// completed by the same browser that started /authorize.
const LOGIN_TXN_COOKIE = 'mcp_login_txn';
const LOGIN_TXN_TTL_SECONDS = 600;

function generateTxnId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get('Cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

// Constant-time comparison to avoid leaking the transaction id via timing.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

export const AuthHandler: ExportedHandler<Env & { OAUTH_PROVIDER: any }> = {
  async fetch(request: Request, env: Env & { OAUTH_PROVIDER: any }): Promise<Response> {
    const workos = new WorkOS(env.WORKOS_API_KEY);
    const url = new URL(request.url);
    console.log('AuthHandler:', url.pathname);

    if (url.pathname === '/authorize') {
      // Parse the OAuth request from the OAuth provider
      const oauthReqInfo = (await env.OAUTH_PROVIDER.parseAuthRequest(request)) as OAuthRequest;
      if (!oauthReqInfo.clientId) {
        return new Response('Invalid request', { status: 400 });
      }

      // Persist the pending request server-side and reference it by an opaque
      // random transaction id. The id is never used to reconstruct trust on its
      // own: the /callback additionally requires the matching browser cookie.
      const txnId = generateTxnId();
      await env.OAUTH_KV.put(`login_txn:${txnId}`, JSON.stringify(oauthReqInfo), {
        expirationTtl: LOGIN_TXN_TTL_SECONDS,
      });

      // Create WorkOS authorization URL. Only the opaque transaction id travels
      // through the IdP, so the state parameter can no longer be forged into an
      // arbitrary client/redirect/PKCE request.
      const authUrl = workos.userManagement.getAuthorizationUrl({
        provider: 'authkit',
        clientId: env.WORKOS_CLIENT_ID,
        redirectUri: new URL('/callback', url.origin).href,
        state: txnId,
      });

      console.log('Redirecting to WorkOS');
      return new Response(null, {
        status: 302,
        headers: {
          Location: authUrl,
          'Set-Cookie': `${LOGIN_TXN_COOKIE}=${txnId}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${LOGIN_TXN_TTL_SECONDS}`,
        },
      });
    }

    if (url.pathname === '/callback') {
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');

      if (!code || !state) {
        return new Response('Missing code or state', { status: 400 });
      }

      // Bind the callback to the browser that initiated /authorize. A forged or
      // replayed state cannot satisfy this because the attacker's cookie lives
      // in the attacker's browser, not the victim's.
      const cookieTxn = getCookie(request, LOGIN_TXN_COOKIE);
      if (!cookieTxn || !timingSafeEqual(cookieTxn, state)) {
        return new Response('Invalid or missing login session', { status: 400 });
      }

      // Look up the pending request server-side; never trust the client's blob.
      const stored = await env.OAUTH_KV.get(`login_txn:${state}`);
      if (!stored) {
        return new Response('Unknown or expired login session', { status: 400 });
      }
      // Single-use: consume the transaction so it cannot be replayed.
      await env.OAUTH_KV.delete(`login_txn:${state}`);
      const oauthReqInfo = JSON.parse(stored) as OAuthRequest;

      try {
        const response = await workos.userManagement.authenticateWithCode({
          clientId: env.WORKOS_CLIENT_ID,
          code,
        });

        const { accessToken, user } = response;

        // Decode permissions from the access token
        const decoded = jose.decodeJwt(accessToken) as any;
        const permissions = decoded.permissions || [];

        console.log('WorkOS auth successful:', user.email);

        // Complete the OAuth authorization
        const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
          request: oauthReqInfo,
          userId: user.id,
          metadata: {},
          scope: permissions,
          props: {
            user,
            accessToken,
            permissions,
            email: user.email,
          },
        });

        console.log('OAuth complete, redirecting to:', redirectTo);
        return Response.redirect(redirectTo);
      } catch (error) {
        console.error('Authentication error:', error);
        return new Response('Authentication failed', { status: 400 });
      }
    }

    if (url.pathname === '/') {
      return new Response(
        `
        <!DOCTYPE html>
        <html>
        <head><title>MCP Shop on Cloudflare - WorkOS Demo</title></head>
        <body>
          <h1>MCP Shop - WorkOS AuthKit Demo</h1>
          <p>Connect your MCP client to: <code>${url.origin}/mcp</code></p>
        </body>
        </html>
      `,
        { headers: { 'Content-Type': 'text/html' } },
      );
    }

    return new Response('Not Found', { status: 404 });
  },
};
