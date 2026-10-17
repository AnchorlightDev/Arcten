/**
 * Theme preference: "system" (default) follows prefers-color-scheme; "light"
 * and "dark" are explicit choices. The resolved theme is written to
 * <html data-theme> (the root layout's inline script does this before paint).
 */
export type ThemePref = "system" | "light" | "dark";
export const THEME_KEY = "arcten-theme";
export const THEME_EVENT = "arcten-theme-change";

export function getThemePref(): ThemePref {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

export function resolveTheme(pref: ThemePref): "light" | "dark" {
  if (pref !== "system") return pref;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function setThemePref(pref: ThemePref) {
  try {
    if (pref === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, pref);
  } catch {
    /* ignore */
  }
  const root = document.documentElement;
  root.dataset.themePref = pref;
  root.dataset.theme = resolveTheme(pref);
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: pref }));
}

/** Before-paint script for the root layout. Also follows OS changes while on "system". */
export const THEME_SCRIPT = `(function(){var d=document.documentElement,m=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)");function p(){try{var t=localStorage.getItem("${THEME_KEY}");return t==="light"||t==="dark"?t:"system"}catch(e){return"system"}}function a(){var t=p();d.dataset.themePref=t;d.dataset.theme=t==="system"?(m&&m.matches?"dark":"light"):t}a();if(m&&m.addEventListener)m.addEventListener("change",function(){if(p()==="system"){a();window.dispatchEvent(new CustomEvent("${THEME_EVENT}",{detail:"system"}))}})})()`;
