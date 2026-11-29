import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';

describe('Phase GF — Cloudflare Worker Cron Wrangler v4 CI Compatibility', () => {
  const root = path.resolve(import.meta.dir, '..');

  test('GF-1: deploy-cloudflare-cron.yml pins wranglerVersion 4 so wrangler.jsonc parses natively in CI', () => {
    const cfCi = fs.readFileSync(path.join(root, '.github/workflows/deploy-cloudflare-cron.yml'), 'utf-8');
    expect(cfCi).toContain("wranglerVersion: '4'");
    expect(cfCi).toContain('workingDirectory: workers/cloudflare-autopilot-cron');
    expect(cfCi).toContain('cloudflare/wrangler-action@v3');
  });
});
