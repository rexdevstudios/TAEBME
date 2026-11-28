import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import path from 'path';
import {
  BASE_MAINNET_CHAIN_ID,
  CANONICAL_AERODROME_FACTORY,
  CANONICAL_AERODROME_ROUTER,
  PROHIBITED_TREASURY,
  buildBaseMainnetDeploymentPlan,
  verifySafeMultisigTarget,
} from '../packages/launchpad/mainnet-preflight';

const ROOT = process.cwd();
const VALID_SAFE_ADDR = '0x5aFe000000000000000000000000000000000203';
const VALID_ADMIN_ADDR = '0x1111111111111111111111111111111111111111';

describe('Phase FQ: Foundry Smart Contract CI Gate & Base Mainnet Safe 2-of-3 Multisig Preflight', () => {
  test('[FQ1] GitHub Actions workflows enforce Foundry invariant CI and Cloudflare batch-fo gate', () => {
    const foundryCi = fs.readFileSync(path.join(ROOT, '.github/workflows/contracts-foundry-ci.yml'), 'utf-8');
    expect(foundryCi).toContain('foundry-rs/foundry-toolchain@v1');
    expect(foundryCi).toContain('bun run verify:contracts');
    expect(foundryCi).toContain('contracts/**');
    expect(foundryCi).toContain('foundry.toml');

    const cfCi = fs.readFileSync(path.join(ROOT, '.github/workflows/deploy-cloudflare-cron.yml'), 'utf-8');
    expect(cfCi).toContain('tests/batch-fo-eip712-session-allowance-and-cf-chain-pulse.test.ts');
  });

  test('[FQ2] verifySafeMultisigTarget rejects EOAs, PROHIBITED_TREASURY, and 1-of-1 Safes while passing 2-of-3 Safe', async () => {
    const prohibited = await verifySafeMultisigTarget({
      address: PROHIBITED_TREASURY,
      customGetCode: async () => '0x6080',
      customReadSafe: async () => ({ threshold: 2n, owners: ['0x1', '0x2', '0x3'] }),
    });
    expect(prohibited.validForMainnetTvl).toBe(false);
    expect(prohibited.status).toBe('REJECTED_PROHIBITED');

    const eoa = await verifySafeMultisigTarget({
      address: VALID_SAFE_ADDR,
      customGetCode: async () => '0x',
      customReadSafe: async () => null,
    });
    expect(eoa.validForMainnetTvl).toBe(false);
    expect(eoa.status).toBe('REJECTED_EOA');

    const weakSafe = await verifySafeMultisigTarget({
      address: VALID_SAFE_ADDR,
      customGetCode: async () => '0x60806040',
      customReadSafe: async () => ({ threshold: 1n, owners: [VALID_ADMIN_ADDR] }),
    });
    expect(weakSafe.validForMainnetTvl).toBe(false);
    expect(weakSafe.status).toBe('REJECTED_SAFE_THRESHOLD_TOO_LOW');

    const strongSafe = await verifySafeMultisigTarget({
      address: VALID_SAFE_ADDR,
      customGetCode: async () => '0x60806040',
      customReadSafe: async () => ({
        threshold: 2n,
        owners: [
          '0x1111111111111111111111111111111111111111',
          '0x2222222222222222222222222222222222222222',
          '0x3333333333333333333333333333333333333333',
        ],
      }),
    });
    expect(strongSafe.validForMainnetTvl).toBe(true);
    expect(strongSafe.status).toBe('SAFE_MULTISIG_VERIFIED');
    expect(strongSafe.safeThreshold).toBe(2);
    expect(strongSafe.safeOwnerCount).toBe(3);
  });

  test('[FQ3] buildBaseMainnetDeploymentPlan enforces canonical Base Aerodrome addresses & generates 5-step runbook', () => {
    expect(() =>
      buildBaseMainnetDeploymentPlan({
        treasuryMultisig: VALID_SAFE_ADDR,
        adminSigner: VALID_ADMIN_ADDR,
        dexRouter: '0x2222222222222222222222222222222222222222',
      })
    ).toThrow('INVALID_MAINNET_ROUTER');

    const plan = buildBaseMainnetDeploymentPlan({
      treasuryMultisig: VALID_SAFE_ADDR,
      adminSigner: VALID_ADMIN_ADDR,
      tokenName: 'POOLNET Genesis',
      tokenSymbol: 'PNET',
    });

    expect(plan.chainId).toBe(BASE_MAINNET_CHAIN_ID);
    expect(plan.dexRouter).toBe(CANONICAL_AERODROME_ROUTER);
    expect(plan.dexFactory).toBe(CANONICAL_AERODROME_FACTORY);
    expect(plan.steps.length).toBe(5);
    expect(plan.steps[1].verifyCommand).toContain('forge verify-contract --chain base');
    expect(plan.steps[4].verifyCommand).toContain(`transferOwnership(address)" ${VALID_SAFE_ADDR}`);
    expect(plan.postDeployChecklist.some((item) => item.includes('ENABLE_CHAIN_EVENTS_PULSE'))).toBe(true);
  });
});
