import { describe, expect, test } from 'bun:test';
import { PostgresBillingDbAdapter } from '../packages/db/billing-repo';

const PROHIBITED_TREASURY = '0x408Fca5F7ABf0A1C014Bf12095FbD3c0e4131621';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const DUMMY_ADDRESS = '0x1111111111111111111111111111111111111111';
const VALID_CONTRACT = '0x5aFe000000000000000000000000000000000203';

describe('Phase FU: LAUNCHPAD_CONTRACT_ADDRESS Env Fallback & Fail-Closed PROHIBITED_TREASURY Guard', () => {
  test('[FU1] getPlatformFeeAndRiskConfig falls back to LAUNCHPAD_CONTRACT_ADDRESS env var when DB config is unset', async () => {
    const adapter = new PostgresBillingDbAdapter();
    const prevEnv = process.env.LAUNCHPAD_CONTRACT_ADDRESS;
    const prevPubEnv = process.env.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS;
    try {
      process.env.LAUNCHPAD_CONTRACT_ADDRESS = VALID_CONTRACT;
      delete process.env.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS;

      const cfg = await adapter.getPlatformFeeAndRiskConfig();
      expect(cfg.launchpadContractAddress).toBe(VALID_CONTRACT);

      // Prohibited env address must be ignored fail-closed
      process.env.LAUNCHPAD_CONTRACT_ADDRESS = PROHIBITED_TREASURY;
      const cfgBlocked = await adapter.getPlatformFeeAndRiskConfig();
      expect(cfgBlocked.launchpadContractAddress).toBeUndefined();
    } finally {
      if (prevEnv === undefined) delete process.env.LAUNCHPAD_CONTRACT_ADDRESS;
      else process.env.LAUNCHPAD_CONTRACT_ADDRESS = prevEnv;
      if (prevPubEnv === undefined) delete process.env.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS;
      else process.env.NEXT_PUBLIC_LAUNCHPAD_CONTRACT_ADDRESS = prevPubEnv;
    }
  });

  test('[FU2] setPlatformFeeAndRiskConfig strictly rejects PROHIBITED_TREASURY, ZERO_ADDRESS, and dummy 0x111...111', async () => {
    const adapter = new PostgresBillingDbAdapter();

    await expect(
      adapter.setPlatformFeeAndRiskConfig({ treasuryWallet: PROHIBITED_TREASURY, actorId: 'admin-test' })
    ).rejects.toThrow('PROHIBITED_TREASURY_ADDRESS');

    await expect(
      adapter.setPlatformFeeAndRiskConfig({ treasuryWallet: ZERO_ADDRESS, actorId: 'admin-test' })
    ).rejects.toThrow('ZERO_ADDRESS_PROHIBITED');

    await expect(
      adapter.setPlatformFeeAndRiskConfig({ launchpadContractAddress: DUMMY_ADDRESS, actorId: 'admin-test' })
    ).rejects.toThrow('DUMMY_CONTRACT_REJECTED');

    const ok = await adapter.setPlatformFeeAndRiskConfig({
      treasuryWallet: VALID_CONTRACT,
      launchpadContractAddress: VALID_CONTRACT,
      actorId: 'admin-test',
    });
    expect(ok.treasuryWallet).toBe(VALID_CONTRACT);
    expect(ok.launchpadContractAddress).toBe(VALID_CONTRACT);
  });
});
