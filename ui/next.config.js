const path = require('path');

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  ...(process.env.AGENT_HQ_NEXT_DIST_DIR ? { distDir: process.env.AGENT_HQ_NEXT_DIST_DIR } : {}),
  // Multiple sibling lockfiles can make Next infer a parent monorepo root, which nests this app
  // under .next/standalone/ui and leaves Docker's /app/server.js missing. This package is the
  // complete tracing boundary for the UI image, so pin it explicitly.
  outputFileTracingRoot: path.resolve(__dirname),
  reactStrictMode: true,
  poweredByHeader: false,
  // The Metrics page used to be called Telemetry; keep old links and bookmarks working.
  async redirects() {
    return [{ source: '/telemetry', destination: '/metrics', permanent: true }];
  },
  // The operator UI drives host-executing tools with a click, so no other site may frame it.
  // No Content-Security-Policy here: Next keeps a header set by this config over the same header
  // from a route handler, which would replace the sandbox policy the API sends with uploaded
  // files proxied through /api/v1.
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'same-origin' },
      ],
    }];
  },
};

module.exports = nextConfig;
