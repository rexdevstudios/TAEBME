import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import { BANKR_BASE_QUOTE_TOKENS } from '../packages/launchpad/bankr-constants';
import { BANKR_BASE_QUOTE_TOKENS as REEXPORTED_BANKR_QUOTE_TOKENS } from '../packages/launchpad/bankr-client';

describe('Phase GB — Launchpad Zero-Crypto Bundle Decoupling & Home Fetch Dedup', () => {
  const root = path.resolve(import.meta.dir, '..');

  test('GB-1: bankr-constants.ts has zero import dependencies and bankr-client.ts re-exports identically', () => {
    const constSrc = fs.readFileSync(path.join(root, 'packages/launchpad/bankr-constants.ts'), 'utf-8');
    expect(constSrc).not.toMatch(/^import\s+/m);

    expect(BANKR_BASE_QUOTE_TOKENS.length).toBe(5);
    expect(BANKR_BASE_QUOTE_TOKENS).toBe(REEXPORTED_BANKR_QUOTE_TOKENS);

    const launchpadSrc = fs.readFileSync(path.join(root, 'app/launchpad/page.tsx'), 'utf-8');
    expect(launchpadSrc).toContain('@packages/launchpad/bankr-constants');
    expect(launchpadSrc).not.toContain('@packages/launchpad/bankr-client');
  });

  test('GB-2: LandingHeroMotion accepts initialTokens from Home to avoid duplicate /api/launchpad/tokens fetch', () => {
    const heroSrc = fs.readFileSync(path.join(root, 'app/components/LandingHeroMotion.tsx'), 'utf-8');
    expect(heroSrc).toContain('initialTokens?:');
    expect(heroSrc).toContain('new AbortController()');

    const homeSrc = fs.readFileSync(path.join(root, 'app/page.tsx'), 'utf-8');
    expect(homeSrc).toContain('initialTokens={activeLaunches}');
  });
});
