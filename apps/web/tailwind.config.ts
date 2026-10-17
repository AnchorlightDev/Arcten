import type { Config } from "tailwindcss";

const v = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  darkMode: ["class", '[data-theme="dark"]'],
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        bg: v("bg"),
        surface: v("surface"),
        raised: v("raised"),
        line: v("line"),
        "line-strong": v("line-strong"),
        fg: v("fg"),
        muted: v("muted"),
        subtle: v("subtle"),
        accent: v("accent"),
        "accent-solid": v("accent-solid"),
        "accent-fg": v("accent-fg"),
        ok: v("ok"),
        warn: v("warn"),
        danger: v("danger"),
        prod: v("prod"),
        "prod-fg": v("prod-fg"),
      },
      fontFamily: {
        sans: ["Plus Jakarta Sans", "Inter", "var(--font-geist-sans)", "ui-sans-serif", "system-ui", "sans-serif"],
        mono: ["var(--font-geist-mono)", "ui-monospace", "SFMono-Regular", "monospace"],
      },
      fontSize: { "2xs": ["0.6875rem", "1rem"] },
      borderRadius: { DEFAULT: "6px", md: "10px", lg: "16px", xl: "16px", "2xl": "16px" },
      keyframes: {
        in: { from: { opacity: "0", transform: "translateY(4px) scale(.98)" }, to: { opacity: "1", transform: "none" } },
        fade: { from: { opacity: "0" }, to: { opacity: "1" } },
      },
      animation: { in: "in 160ms cubic-bezier(.2,.8,.2,1)", fade: "fade 160ms ease-out" },
    },
  },
} satisfies Config;
