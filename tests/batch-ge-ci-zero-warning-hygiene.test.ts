import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';

describe('Phase GE — Zero-Warning GitHub Actions CI Hygiene', () => {
  const root = path.resolve(import.meta.dir, '..');

  test('GE-1: All GitHub Actions workflows use actions/checkout@v5 (Node 24 native, zero v4 deprecation)', () => {
    const workflows = [
      '.github/workflows/verify-control-plane.yml',
      '.github/workflows/daily-dual-blackbox.yml',
      '.github/workflows/contracts-foundry-ci.yml',
      '.github/workflows/deploy-cloudflare-cron.yml',
    ];
    for (const wf of workflows) {
      const src = fs.readFileSync(path.join(root, wf), 'utf-8');
      expect(src).toContain('actions/checkout@v5');
      expect(src).not.toContain('actions/checkout@v4');
    }
  });

  test('GE-2: .gitignore excludes local .agents/ directory to prevent orphaned gitlink CI warnings', () => {
    const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf-8');
    expect(gi).toContain('.agents/');
  });
});
