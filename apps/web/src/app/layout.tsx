import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import { Providers } from "@/components/providers";
import { ConnectivityNotice } from "@/components/connectivity-notice";
import { PwaRegistration } from "@/components/pwa-registration";
import { SentryBrowser } from "@/components/sentry-browser";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Arcten", template: "%s · Arcten" },
  description: "Arcten — self-hosted application, game server and infrastructure hosting.",
  icons: { icon: "/favicon.svg", apple: "/apple-touch-icon.png" },
  openGraph: {
    type: "website",
    title: "Arcten",
    description: "Self-hosted application, game server and infrastructure hosting.",
    images: [{ url: "/arcten-open-graph.png", width: 1200, height: 630, alt: "Arcten by Anchorlight" }],
  },
  twitter: { card: "summary_large_image", images: ["/arcten-open-graph.png"] },
};

export const viewport: Viewport = { themeColor: "#09172C", width: "device-width", initialScale: 1 };

// Applies the saved theme before paint to avoid a flash. Dark is the default.
const themeScript = `try{var t=localStorage.getItem("arcten-theme");document.documentElement.dataset.theme=t==="light"?"light":"dark"}catch(e){document.documentElement.dataset.theme="dark"}`;

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="en-AU" data-theme="dark" suppressHydrationWarning className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-dvh font-sans text-sm">
        <Providers>
          <SentryBrowser />
          <PwaRegistration />
          <ConnectivityNotice />
          {children}
        </Providers>
      </body>
    </html>
  );
}
