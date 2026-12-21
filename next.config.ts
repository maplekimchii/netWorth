import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  // The OAuth consent screen must never be framed: a hidden frame could trick the Allow click.
  headers: async () => [{
    source: "/oauth/:path*",
    headers: [{ key: "X-Frame-Options", value: "DENY" }, { key: "Content-Security-Policy", value: "frame-ancestors 'none'" }],
  }],
};

export default nextConfig;
