import type { NextConfig } from "next";
import path from "node:path";

const apiOrigin = process.env.ARCTEN_API_ORIGIN ?? "http://localhost:8080";
const mcpOrigin = process.env.ARCTEN_MCP_ORIGIN ?? "http://localhost:8090";

const config: NextConfig = {
  reactStrictMode: true,
  output: "standalone",
  outputFileTracingRoot: path.join(__dirname, "../../"),
  poweredByHeader: false,
  devIndicators: false,
  transpilePackages: ["@arcten/api-client"],
  experimental: {
    // The panel passes /api on to the control plane. By default Next cuts a request body at 10 MB on the
    // way through, which breaks uploads: server jars go up to 200 MiB and provider files up to 256 MiB.
    middlewareClientMaxBodySize: "300mb",
    // And it gives up after 30 quiet seconds. Moving a big file to or from a hosting provider can be
    // quiet for minutes, so wait as long as the control plane's own limit for a transfer (15 minutes).
    proxyTimeout: 16 * 60_000,
  },
  // The browser only ever talks to the panel's own origin; the panel proxies /api to the control plane.
  // /mcp goes to the MCP server, so Claude connects at the panel's address with an API token.
  async rewrites() {
    return [
      { source: "/api/:path*", destination: `${apiOrigin}/api/:path*` },
      { source: "/mcp", destination: `${mcpOrigin}/mcp` },
      // How an MCP client finds out where to sign in (OAuth discovery).
      { source: "/.well-known/oauth-protected-resource", destination: `${mcpOrigin}/.well-known/oauth-protected-resource` },
      { source: "/.well-known/oauth-protected-resource/mcp", destination: `${mcpOrigin}/.well-known/oauth-protected-resource` },
      { source: "/.well-known/oauth-authorization-server", destination: `${apiOrigin}/api/v1/oauth/authorization-server` },
      { source: "/.well-known/oauth-authorization-server/mcp", destination: `${apiOrigin}/api/v1/oauth/authorization-server` },
    ];
  },
  // Pages for servers at a hosting provider moved from Providers to Minecraft. Old links still work.
  async redirects() {
    return [
      { source: "/providers/servers/:bindingId", destination: "/minecraft/external/:bindingId", permanent: false },
      { source: "/providers/servers/:bindingId/files", destination: "/minecraft/external/:bindingId/files", permanent: false },
      { source: "/providers/plugins", destination: "/minecraft/plugins", permanent: false },
    ];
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
