# Upgrade the UI to Next.js 16 (plan)

Status: proposed 2026-12-10. Nothing here is built yet.

## Why now

The UI runs Next.js 15.5.29, the newest 15.x release. Its Node.js middleware path starts restoring
a POST body (`requestData.body.finalize()`) without waiting for it. When a body arrives in pieces
and is still incomplete as the middleware returns, the `/api/v1` proxy route fails with
`TypeError: Response body object should not be disturbed or locked` and the browser gets a 500.

On a phone over Tailscale this shows up as "Metrics request failed (500)" on dashboards, because
one failed `/metrics/queries/batch` request fails up to 10 widgets. It was reproduced on
2026-12-10: headers plus the first 5 body bytes, then the rest 20–300 ms later, failed 3 out of 3.

Next 16.5.1 waits for the restore (`await requestData.body.finalize()` in
`dist/server/next-server.js`), so the upgrade fixes the bug at its source.

## What changes for this UI

Checked against `ui/` on main and the official guide
(nextjs.org/docs/app/guides/upgrading/version-16).

| Next 16 change | Effect here | Work |
| --- | --- | --- |
| `middleware.ts` is deprecated in favour of `proxy.ts`; the export becomes `proxy`; `config.runtime` throws in a proxy file, which always runs on Node.js | `ui/middleware.ts` sets `runtime: 'nodejs'` | Rename to `ui/proxy.ts`, rename the function, drop `runtime`, keep `matcher`. Update the comment in `app/api/v1/[...path]/route.ts`. |
| Synchronous `params`, `searchParams`, `cookies()`, `headers()` removed | Server pages already `await params` / `searchParams`; client pages use `useParams`; nothing imports `next/headers` | None. The build will confirm it. |
| Turbopack is the default for `next build` | No custom webpack config; Tailwind 3 through PostCSS; `output: 'standalone'` with `outputFileTracingRoot` | Build with Turbopack. Fallback: `next build --webpack` if the standalone output or CSS differs. |
| `next lint` removed; `eslint-config-next@16` ships flat configs | Lint is already `eslint .`, but `eslint.config.mjs` loads `next/core-web-vitals` through `FlatCompat` | Import `eslint-config-next/core-web-vitals` directly and drop `@eslint/eslintrc`. ESLint 9.39 meets the `>=9` peer. |
| Node ≥ 20.9, TypeScript ≥ 5.1 | Host Node 24.18, Docker and CI Node 22, TypeScript 5.9 | None. |
| React | Next 16 still accepts `react@^18.2` as a peer; the App Router uses its own bundled React either way | Stay on React 18.3 for this step. React 19 is a separate change (it also needs a newer `lucide-react`, whose 0.321 peer stops at React 18). |
| `next/image` defaults, AMP, `serverRuntimeConfig`/`publicRuntimeConfig`, `unstable_` cache APIs, `revalidateTag`, parallel-route `default.js` | None used | None. |
| `next dev` writes to `.next/dev`; build output no longer prints sizes | Dev only | None. |

## Steps

1. **Branch and dependencies** (worktree off main): `next@16.5.1` and
   `eslint-config-next@16.5.1`; drop `@eslint/eslintrc`; `npm install` to refresh
   `ui/package-lock.json`.
2. **Code:** run the `middleware-to-proxy` codemod (or rename by hand), remove `runtime`, and rewrite
   `eslint.config.mjs` as a flat import.
3. **Checks:** `npx tsc --noEmit`, `npm run verify` (64 `lib/*.test.ts` files plus lint), then
   `npm run build`. Compare `.next/standalone` with the current release: `server.js`, `static/`,
   and the copy made by `scripts/ensure-standalone-static.js`.
4. **Local acceptance**, with the release's standalone server on a spare port against the live API
   (read-only use):
   - the split-body request that fails on 15.5.29 returns the API's answer, 10 times out of 10;
   - sign-in, the session redirect, a person-session rejection (`/api/...` → 403), and a cross-origin
     POST (→ 403) behave as before;
   - a headless browser opens `/`, both dashboards, `/agents`, `/approvals`, `/tasks/<id>`, and
     `/metrics` with no console errors.
5. **Deploy, UI only:** build a release with the usual UI recipe (`git archive`, fresh
   `ui/node_modules` from the new lockfile, `NODE_ENV=production
   NEXT_PUBLIC_API_URL=http://127.0.0.1:3501 npm run build`), swap the pm2 app `agent-hq-ui`
   (about 2 s down), then check the dashboard on the phone. The API is unchanged.
6. **Rollback:** swap `agent-hq-ui` back to `agent-hq-releases/5411f16e-tool-review`. There is no
   database or API change to undo.

## What else ships with it

A UI release from main also carries two commits that are not live in the UI yet:

- 02ad9d26, the Nordinit logo (from another session);
- caa03775, the clearer "Skip Git repository check" hint. Its API half went live on 2026-12-10.

Both are UI-only and small, but they go out together with the upgrade unless the release is cut
from a branch without them.

## Effort and risk

- **Effort:** about half a day. Most of it is checking the build and running the local
  acceptance, not code changes.
- **Main risk:** Turbopack building the production bundle for the first time. The
  `next build --webpack` fallback keeps that from blocking the upgrade.
- **Second risk:** auth behaviour moving with the middleware rename. The acceptance checks in
  step 4 cover every branch of the proxy: operator session, person session, sign-in, and
  cross-origin.
