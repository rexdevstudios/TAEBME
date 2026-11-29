import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import robots from '../app/robots';
import sitemap from '../app/sitemap';
import { CEX_UI_ROUTE_CONTRACTS } from '../packages/shared/ui-smoke-contract';

describe('Phase GC — Core Web Vitals (next/font), Technical SEO & Full 9-Page UI Smoke', () => {
  const root = path.resolve(import.meta.dir, '..');

  test('GC-1: globals.css removes render-blocking Google Fonts @import and layout.tsx self-hosts via next/font/google', () => {
    const css = fs.readFileSync(path.join(root, 'app/globals.css'), 'utf-8');
    expect(css).not.toContain("@import url('https://fonts.googleapis.com");
    expect(css).toContain('var(--font-jakarta)');

    const layout = fs.readFileSync(path.join(root, 'app/layout.tsx'), 'utf-8');
    expect(layout).toContain("from 'next/font/google'");
    expect(layout).toContain('Plus_Jakarta_Sans');
    expect(layout).toContain('plusJakartaSans.variable');
    expect(layout).toContain('inter.variable');
  });

  test('GC-2: robots.ts & sitemap.ts expose valid SEO directives covering all 10 public pages', () => {
    const r = robots();
    expect(r.sitemap).toBe('https://pndigi.site/sitemap.xml');
    const rule = Array.isArray(r.rules) ? r.rules[0] : r.rules;
    expect(rule.disallow).toContain('/api/');
    expect(rule.disallow).toContain('/auth/');

    const entries = sitemap();
    expect(entries.length).toBe(10);
    const urls = entries.map((e) => e.url);
    expect(urls).toContain('https://pndigi.site');
    expect(urls).toContain('https://pndigi.site/launchpad');
    expect(urls).toContain('https://pndigi.site/trading');
    expect(urls).toContain('https://pndigi.site/prop');
    expect(urls).toContain('https://pndigi.site/leaderboard');
    expect(urls).toContain('https://pndigi.site/transparency');
  });

  test('GC-3: CEX_UI_ROUTE_CONTRACTS covers all 9 core pages including /prop and /leaderboard', () => {
    const paths = CEX_UI_ROUTE_CONTRACTS.map((c) => c.path);
    expect(paths.length).toBe(9);
    expect(paths).toContain('/prop');
    expect(paths).toContain('/leaderboard');
  });
});
