import { NextRequest, NextResponse } from "next/server";

function contentSecurityPolicy(nonce: string) {
  let sentryOrigin = "";
  try {
    const dsn = process.env.ARCTEN_SENTRY_DSN;
    const url = dsn ? new URL(dsn) : null;
    if (url?.protocol === "https:" && url.username && !url.password && !url.search && !url.hash && /^\d+$/.test(url.pathname.split("/").filter(Boolean).at(-1) ?? "")) sentryOrigin = ` ${url.origin}`;
  } catch {
    // Invalid optional Sentry configuration must not loosen the content policy.
  }
  return [
    "default-src 'self'",
    // Next.js emits same-origin chunk scripts without nonce attributes in
    // this build. Keep 'self' effective so the client bundle hydrates; with
    // strict-dynamic present, modern browsers ignore that source and block
    // every un-nonced chunk, leaving forms to submit as native GET requests.
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://cdn.modrinth.com https://hangarcdn.papermc.io https://www.spigotmc.org",
    "font-src 'self' data:",
    `connect-src 'self'${sentryOrigin}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self' https://github.com",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function middleware(request: NextRequest) {
  // Dev tooling injects eval scripts and opens a local websocket. Keep the
  // enforced policy on production responses, where it protects real sessions.
  if (process.env.NODE_ENV !== "production") return NextResponse.next();

  const nonceBytes = crypto.getRandomValues(new Uint8Array(16));
  const nonce = btoa(String.fromCharCode(...nonceBytes));
  const policy = contentSecurityPolicy(nonce);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", policy);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico).*)"],
};
