/**
 * packages/launchpad/bankr-constants.ts
 *
 * Pure, Zero-Dependency Bankr Token Launch Constants (Client-Bundle Safe).
 * Separated from bankr-client.ts so client pages do not transitively bundle
 * Node `crypto` / `ethers` from credential-vault.ts.
 */

export type BankrSupportedChain = 'base' | 'robinhood' | 'arbitrum' | 'arc';

export interface BankrQuoteTokenOption {
  symbol: string;
  label: string;
  address: string;
}

/**
 * Official Base Quote Tokens supported by Bankr Token Launch API (`docs.bankr.bot`).
 */
export const BANKR_BASE_QUOTE_TOKENS: readonly BankrQuoteTokenOption[] = [
  { symbol: 'BNKR', label: 'BNKR (Bankr)', address: '0x22af33fe49fd1fa80c7149773dde5890d3c76f3b' },
  { symbol: 'ba3Pump', label: 'ba3Pump', address: '0x5577a294ae5a21446a11b0e4100ca83803995720' },
  { symbol: 'cbHYPE', label: 'cbHYPE', address: '0xB200000000000000000000451d033a5000cb479e' },
  { symbol: 'cbZEC', label: 'cbZEC', address: '0xB2000000000000000000008501b13360000cb2EC' },
  { symbol: 'TAO', label: 'TAO (Bittensor)', address: '0xf3081494b87e8d5fb7960f066e931d1d0e6e3d67' },
];
