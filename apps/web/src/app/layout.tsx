import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { Inter, JetBrains_Mono, Plus_Jakarta_Sans } from "next/font/google";
import { Providers } from "@/components/providers";
import { ConnectivityNotice } from "@/components/connectivity-notice";
import { PwaRegistration } from "@/components/pwa-registration";
import { SentryBrowser } from "@/components/sentry-browser";
import { THEME_SCRIPT } from "@/lib/theme";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const jakarta = Plus_Jakarta_Sans({ subsets: ["latin"], variable: "--font-jakarta", display: "swap" });
const jetbrains = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains", display: "swap" });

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

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F6F9FF" },
    { media: "(prefers-color-scheme: dark)", color: "#09172C" },
  ],
  width: "device-width",
  initialScale: 1,
};

// Applies the saved theme (or the OS preference) before paint to avoid a flash. Light is the default.

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="en-AU" suppressHydrationWarning data-commit={process.env.ARCTEN_COMMIT || undefined} className={`${inter.variable} ${jakarta.variable} ${jetbrains.variable}`}>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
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
