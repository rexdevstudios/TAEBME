import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';

describe('Phase GD — Daily Live Security Pentest, SEO Smoke & Base Mainnet Preflight CI', () => {
  const root = path.resolve(import.meta.dir, '..');

  test('GD-1: scripts/test-ui-smoke.ts verifies /robots.txt and /sitemap.xml alongside 9 core routes', () => {
    const smokeSrc = fs.readFileSync(path.join(root, 'scripts/test-ui-smoke.ts'), 'utf-8');
    expect(smokeSrc).toContain('/robots.txt');
    expect(smokeSrc).toContain('/sitemap.xml');
    expect(smokeSrc).toContain('<urlset');
  });

  test('GD-2: daily-dual-blackbox.yml schedules verify:live:all, verify:testnet:e2e, verify:adversarial & preflight:mainnet', () => {
    const ciSrc = fs.readFileSync(path.join(root, '.github/workflows/daily-dual-blackbox.yml'), 'utf-8');
    expect(ciSrc).toContain('bun run verify:live:all');
    expect(ciSrc).toContain('bun run verify:testnet:e2e');
    expect(ciSrc).toContain('bun run verify:adversarial');
    expect(ciSrc).toContain('bun run preflight:mainnet');
  });
});
