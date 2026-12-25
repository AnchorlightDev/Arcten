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
