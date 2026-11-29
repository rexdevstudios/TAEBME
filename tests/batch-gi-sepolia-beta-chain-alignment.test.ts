import { describe, expect, test } from 'bun:test';
import { resolveDefaultBaseLaunchpadChain } from '../packages/launchpad/web3-provider';
import { resolveTrustedLaunchpadContractForNetwork } from '../packages/launchpad/broadcast-parser';

const SAMPLE_SEPOLIA_CORE = '0xEE62CC978bF7C51BD9a2E0Ab4f9dE223f5348366';
const SAMPLE_MAINNET_CORE = '0x1111111111111111111111111111111111111111';

describe('Phase GI — Public Beta Base Sepolia Chain Alignment & Anti-Cross-Chain Misrouting', () => {
  test('GI-1: resolveDefaultBaseLaunchpadChain respects NEXT_PUBLIC_DEFAULT_CHAIN_ID=84532 on pndigi.site', () => {
    expect(resolveDefaultBaseLaunchpadChain('pndigi.site', '84532')).toEqual({
      fallbackHex: '0x14a34',
      isTestnetHost: true,
    });
    expect(resolveDefaultBaseLaunchpadChain('pndigi.site', '8453')).toEqual({
      fallbackHex: '0x2105',
      isTestnetHost: false,
    });
    expect(resolveDefaultBaseLaunchpadChain('testnet.pndigi.site', '8453')).toEqual({
      fallbackHex: '0x14a34',
      isTestnetHost: true,
    });
  });

  test('GI-2: resolveTrustedLaunchpadContractForNetwork binds LAUNCHPAD_CONTRACT_ADDRESS safely to base-sepolia in Sepolia mode', () => {
    const sepoliaPublicBetaEnv = {
      APP_ENV: 'production',
      NEXT_PUBLIC_DEFAULT_CHAIN_ID: '84532',
      LAUNCHPAD_CONTRACT_ADDRESS: SAMPLE_SEPOLIA_CORE,
    };

    expect(resolveTrustedLaunchpadContractForNetwork('base-sepolia', sepoliaPublicBetaEnv)).toBe(
      SAMPLE_SEPOLIA_CORE
    );
    // Must refuse to misroute Sepolia contract onto Base Mainnet
    expect(resolveTrustedLaunchpadContractForNetwork('base-mainnet', sepoliaPublicBetaEnv)).toBeNull();
  });

  test('GI-3: resolveTrustedLaunchpadContractForNetwork binds LAUNCHPAD_CONTRACT_ADDRESS to base-mainnet in Mainnet mode', () => {
    const mainnetEnv = {
      APP_ENV: 'production',
      NEXT_PUBLIC_DEFAULT_CHAIN_ID: '8453',
      LAUNCHPAD_CONTRACT_ADDRESS: SAMPLE_MAINNET_CORE,
    };

    expect(resolveTrustedLaunchpadContractForNetwork('base-mainnet', mainnetEnv)).toBe(SAMPLE_MAINNET_CORE);
    expect(resolveTrustedLaunchpadContractForNetwork('base-sepolia', mainnetEnv)).toBeNull();
  });
});
