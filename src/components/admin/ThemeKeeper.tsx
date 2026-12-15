'use client';

import { useEffect } from 'react';

/** Keeps the chosen theme on the page. If the page ever re-renders from scratch in the browser, the theme
 *  attribute on <html> would be dropped and the app would fall back to dark; this puts the saved choice back
 *  and copies it into a cookie so the server sends the right theme from the first byte next time. */
export function ThemeKeeper() {
  useEffect(() => {
    const saved = (): string => {
      try {
        const t = localStorage.getItem('dd-theme');
        if (t === 'light' || t === 'dark') return t;
      } catch {
        // storage blocked: fall through to the cookie
      }
      const m = document.cookie.match(/(?:^|;\s*)dd-theme=(light|dark)/);
      return m ? m[1] : '';
    };
    const apply = () => {
      const t = saved();
      if (!t) return;
      const root = document.documentElement;
      if (root.getAttribute('data-theme') !== t) root.setAttribute('data-theme', t);
      try {
        document.cookie = `dd-theme=${t};path=/;max-age=31536000;samesite=lax`;
      } catch {
        // cookies blocked: the saved choice still applies on this page
      }
    };
    apply();
    const watch = new MutationObserver(apply);
    watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => watch.disconnect();
  }, []);
  return null;
}
