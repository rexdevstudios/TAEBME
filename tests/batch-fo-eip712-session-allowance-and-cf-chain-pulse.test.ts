import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import {
  buildSessionAllowanceTypedData,
  validateSessionAllowanceSpec,
  verifySessionAllowanceSignature,
} from '../packages/agent/session-allowance';
import { runScheduledPulses } from '../workers/cloudflare-autopilot-cron/src/index';

const ROOT = path.resolve(import.meta.dir, '..');

describe('Phase FO: EIP-712 Cryptographic Binding (ERC-7715) & Cloudflare Chain-Events Pulse', () => {
  test('buildSessionAllowanceTypedData & verifySessionAllowanceSignature validate real ECDSA EIP-712 signatures and reject forged signers', async () => {
    const ownerWallet = ethers.Wallet.createRandom();
    const attackerWallet = ethers.Wallet.createRandom();

    const spec = validateSessionAllowanceSpec(
      {
        delegateAddress: '0x4444444444444444444444444444444444444444',
        chainId: 8453,
        dailySpendCapUsd: 250,
        expiresAtIso: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        allowedContracts: ['0x0000000000001fF3684f28c67538d4D072C22734'],
        allowedActions: ['SWAP_DEX'],
      },
      'TRADER'
    );

    const typedData = buildSessionAllowanceTypedData({
      ownerAddress: ownerWallet.address,
      spec,
    });
    expect(typedData.domain.name).toBe('POOLNET Protocol');
    expect(typedData.domain.chainId).toBe(8453);
    expect(typedData.digest).toMatch(/^0x[a-fA-F0-9]{64}$/);

    const validSig = await ownerWallet.signTypedData(typedData.domain, typedData.types, typedData.message);
    const verified = verifySessionAllowanceSignature({
      ownerAddress: ownerWallet.address,
      typedData,
      signature: validSig,
    });
    expect(verified.valid).toBe(true);
    expect(verified.recoveredAddress?.toLowerCase()).toBe(ownerWallet.address.toLowerCase());

    const forgedSig = await attackerWallet.signTypedData(typedData.domain, typedData.types, typedData.message);
    const rejected = verifySessionAllowanceSignature({
      ownerAddress: ownerWallet.address,
      typedData,
      signature: forgedSig,
    });
    expect(rejected.valid).toBe(false);
    expect(rejected.reason).toContain('SIGNER_MISMATCH');
  });

  test('Cloudflare Cron Worker dispatches /api/cron/chain-events-sync when ENABLE_CHAIN_EVENTS_PULSE=1', async () => {
    const urls: string[] = [];
    const mockFetch: typeof fetch = (async (input: any) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }) as typeof fetch;

    const results = await runScheduledPulses(
      {
        TESTNET_ORIGIN: 'https://testnet.pndigi.site',
        CRON_SECRET_TESTNET: 'testnet_cron_secret_1234567890',
        ENABLE_CHAIN_EVENTS_PULSE: '1',
      },
      mockFetch
    );

    expect(results.length).toBe(3);
    expect(urls).toContain('https://testnet.pndigi.site/api/cron/chain-events-sync');
  });

  test('wires EIP-712 verification in /api/agent/session-allowance and Sign EIP-712 button in SessionAllowancePanel', () => {
    const apiSrc = fs.readFileSync(path.join(ROOT, 'app/api/agent/session-allowance/route.ts'), 'utf8');
    const uiSrc = fs.readFileSync(path.join(ROOT, 'app/components/SessionAllowancePanel.tsx'), 'utf8');
    expect(apiSrc).toContain('verifySessionAllowanceSignature');
    expect(apiSrc).toContain('INVALID_EIP712_SIGNATURE');
    expect(uiSrc).toContain('eth_signTypedData_v4');
    expect(uiSrc).toContain('Sign EIP-712 Delegation via MetaMask');
  });
});
