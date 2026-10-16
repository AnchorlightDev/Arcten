import type { Metadata, Viewport } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import { Providers } from "@/components/providers";
import { ConnectivityNotice } from "@/components/connectivity-notice";
import { PwaRegistration } from "@/components/pwa-registration";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Lodestar", template: "%s · Lodestar" },
  description: "Lodestar by Anchorlight — self-hosted application, game server and infrastructure hosting.",
  icons: { icon: "/favicon.svg" },
};

export const viewport: Viewport = { themeColor: "#090d15", width: "device-width", initialScale: 1 };

// Applies the saved theme before paint to avoid a flash. Dark is the default.
const themeScript = `try{var t=localStorage.getItem("lodestar-theme");document.documentElement.dataset.theme=t==="light"?"light":"dark"}catch(e){document.documentElement.dataset.theme="dark"}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-AU" data-theme="dark" suppressHydrationWarning className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-dvh font-sans text-sm">
        <Providers>
          <PwaRegistration />
          <ConnectivityNotice />
          {children}
        </Providers>
      </body>
    </html>
  );
}
