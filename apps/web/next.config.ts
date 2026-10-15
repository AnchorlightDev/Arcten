import type { NextConfig } from "next";
import path from "node:path";

const apiOrigin = process.env.LODESTAR_API_ORIGIN ?? "http://localhost:8080";

const config: NextConfig = {
  reactStrictMode: true,
  output: "standalone",
  outputFileTracingRoot: path.join(__dirname, "../../"),
  poweredByHeader: false,
  devIndicators: false,
  transpilePackages: ["@lodestar/api-client"],
  // The browser only ever talks to the panel's own origin; the panel proxies /api to the control plane.
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${apiOrigin}/api/:path*` }];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};
export default config;
