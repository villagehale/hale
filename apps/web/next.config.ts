import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { posthogProxyRewrites } from './lib/analytics/posthog-proxy';
import { MARKETING_SITE_URL, TERMS_URL } from './lib/legal-links';
import { managedByVersion } from './lib/patched-packages';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const rootPackage = readFileSync(join(repoRoot, 'package.json'), 'utf8');

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // PostHog /ingest/e/ and /ingest/flags/ end with a slash. Without this, Next 308s
  // each of those onto the no-slash URL and every event pays an extra round trip.
  // /signin/ still has its own explicit redirect below.
  skipTrailingSlashRedirect: true,
  // Browser source maps exist only on a build that will upload them to PostHog and then
  // delete them (scripts/posthog-sourcemaps.mjs --delete-after). Without the key —
  // every build today — this is false and nothing changes.
  productionBrowserSourceMaps: Boolean(process.env.POSTHOG_PERSONAL_API_KEY),
  typedRoutes: true,
  // The policies moved to the marketing site (D20). The /terms forward is permanent
  // (308) and is kept FOREVER, not until a cleanup: sent emails, stored consent
  // records and already-shipped mobile builds still point at the app's legal URLs,
  // and none of those can be rewritten after the fact. Declared here rather than in
  // the middleware so a policy link never costs an Edge invocation, and so the
  // forward survives independently of the auth middleware's matcher. The app's
  // /privacy is the signed-in data-rights page (VIL-432), which links the policy.
  async rewrites() {
    return posthogProxyRewrites();
  },
  async redirects() {
    return [
      { source: '/terms', destination: TERMS_URL, permanent: true },
      // F14: the web onboarding wizard is deleted, not disabled. Its output was a
      // family with no phone number, and Hale cannot run a week for a family it
      // cannot text — so joining starts on the marketing site, which says exactly
      // that. Permanent and kept FOREVER for the same reason as the one above: the
      // live "Get started" buttons on the marketing site, already-sent emails and a
      // year of bookmarks all still point here, and none of them can be rewritten.
      // Both spellings are listed rather than relying on `:path*` to match zero
      // segments — the bare route is the one every old link actually uses.
      { source: '/onboarding', destination: MARKETING_SITE_URL, permanent: true },
      { source: '/onboarding/:path*', destination: MARKETING_SITE_URL, permanent: true },
      // Barton, and links already in the wild, use /signin (no hyphen). That path
      // 404s; /sign-in is the door. Permanent (308) and kept, same as the forwards
      // above. Both spellings are listed. The destination carries no query of its
      // own, so Next appends the request's query string (?foo=bar stays ?foo=bar).
      // With trailingSlash left off, Next also 308s /signin/ to /signin before this
      // rule; the explicit slash source is the same forward if that hop is skipped.
      { source: '/signin', destination: '/sign-in', permanent: true },
      { source: '/signin/', destination: '/sign-in', permanent: true },
      // The public join page moved from /founding to /join. Permanent (308)
      // and kept: ads and bookmarks still use the old path. The bare route
      // and :path* are both listed — :path* does not match zero segments.
      // skipTrailingSlashRedirect is on, so the slash spelling is listed too
      // and folds onto /join, the page that actually renders. Destinations
      // carry no query of their own, so Next keeps the request query
      // (/founding?foo=bar lands on /join?foo=bar, and /founding/extra?foo=bar
      // lands on /join/extra?foo=bar).
      { source: '/founding', destination: '/join', permanent: true },
      { source: '/founding/', destination: '/join', permanent: true },
      { source: '/founding/:path*', destination: '/join/:path*', permanent: true },
      // Receipts-room stubs. The browser pages are gone; these forwards are
      // permanent (308) and kept for bookmarks. Bare and :path* are both
      // listed — :path* does not match zero segments. Sources are the page
      // paths, so /api/* is not forwarded. /api/coach is not the SMS coach;
      // that runs in lib/channel/coach/runtime.ts.
      // Next appends the request query when the destination has none (same
      // as /signin). The email doors are NOT here: a token must not ride
      // along, and this seam cannot drop one.
      { source: '/coach', destination: '/family', permanent: true },
      { source: '/coach/:path*', destination: '/family', permanent: true },
      { source: '/companion', destination: '/family', permanent: true },
      { source: '/companion/:path*', destination: '/family', permanent: true },
      { source: '/saved', destination: '/family', permanent: true },
      { source: '/saved/:path*', destination: '/family', permanent: true },
      { source: '/plan', destination: '/family', permanent: true },
      { source: '/plan/:path*', destination: '/family', permanent: true },
      { source: '/family/members', destination: '/family', permanent: true },
      { source: '/family/members/:path*', destination: '/family', permanent: true },
    ];
  },
  transpilePackages: [
    '@hale/db',
    '@hale/types',
    '@hale/tools-contracts',
    '@hale/agent',
    '@hale/worker',
  ],
  serverExternalPackages: [
    // posthog-node local eval for @hale/flags. @hale/flags itself is BUNDLED, not
    // external: its dist is ESM, and an external is loaded with require(), which
    // threw ERR_REQUIRE_ESM on every route in Prod (VIL-674).
    'posthog-node',
    'postgres',
    'pg-boss',
    // Authorized signup loads Playwright at runtime when the flag is on.
    // Absent in a runtime that did not install it — the runner hands back
    // browser_unavailable rather than bundling a browser into the function.
    // playwright-core is the exception: a real dependency, traced into the
    // function (see outputFileTracingIncludes) so the Browser Use engine can
    // attach to its remote browser over CDP. External, because webpack cannot
    // bundle it; it needs no local browser binary.
    '@playwright/test',
    'playwright',
    'playwright-core',
    // Remote hands. Loaded only when SIGNUP_SANDBOX_RUNTIME_ENABLED is exactly
    // `true` and the runtime id is vercel_sandbox. Never bundled into the function.
    '@vercel/sandbox',
  ],
  // The coach (and any web-side agent) reads the worker's single-source prompt +
  // model files off disk at runtime, plus the agent harness reads its skill files
  // (rule #2 — the skill markdown is the source of truth, never inlined). They
  // live outside apps/web, so Next won't trace them automatically — force them
  // into the function bundles, else the readFile throws in the Vercel serverless
  // runtime (works locally only).
  outputFileTracingRoot: repoRoot,
  // Globs are relative to this config's directory (apps/web); use ../ to reach
  // the repo root so the worker prompts + agent skills (read at runtime via
  // resolveRepoFile) actually land in the function bundle. outputFileTracingRoot
  // preserves their repo-root-relative paths, where resolveRepoFile finds them.
  outputFileTracingIncludes: {
    '/**': [
      '../worker/prompts/**',
      '../worker/src/anthropic/client.ts',
      '../../packages/agent/skills/**',
      '../../node_modules/playwright-core/**',
      './lib/registration/pdf-worker.mjs',
      '../../node_modules/unpdf/**',
    ],
    // The payment link card reads these off disk. next/og cannot use the
    // variable woff2 faces, so the static instances travel with the route.
    // They stay out of app/fonts/, which is the page faces only.
    '/l/[code]/card': [
      './app/l/og-fonts/figtree-700.ttf',
      './app/l/og-fonts/fraunces-600.ttf',
      './public/connect/hale-logo.jpeg',
    ],
    '/l/preview/[state]/opengraph-image': [
      './app/l/og-fonts/figtree-700.ttf',
      './app/l/og-fonts/fraunces-600.ttf',
      './public/connect/hale-logo.jpeg',
    ],
  },
  webpack: (config, { isServer, nextRuntime }) => {
    // Workspace packages use ESM '.js' import specifiers against .ts sources;
    // webpack needs the alias tsc applies implicitly.
    config.resolve.extensionAlias = {
      '.js': ['.ts', '.tsx', '.js'],
      '.mjs': ['.mts', '.mjs'],
    };
    config.snapshot.managedPaths = [managedByVersion(rootPackage)];
    if (isServer && nextRuntime === 'nodejs') {
      // Keep node:crypto / posthog-node out of webpack. @hale/flags is bundled (its
      // ESM dist cannot be require()d by the server runtime; VIL-674).
      const previous = config.externals;
      config.externals = [
        ...(Array.isArray(previous) ? previous : previous ? [previous] : []),
        ({ request }: { request?: string }, callback: (err?: null, result?: string) => void) => {
          if (
            request === 'posthog-node' ||
            (typeof request === 'string' && request.startsWith('node:'))
          ) {
            callback(null, `commonjs ${request}`);
            return;
          }
          callback();
        },
      ];
    } else if (!isServer) {
      config.resolve.alias = {
        ...config.resolve.alias,
        '@hale/flags': join(repoRoot, 'packages/flags/dist/browser.js'),
      };
    }
    return config;
  },
};

export default config;
