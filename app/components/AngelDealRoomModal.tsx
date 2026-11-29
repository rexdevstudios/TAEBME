'use client';

import React, { useState } from 'react';
import { ShieldCheck, Users, X, CheckCircle2, AlertCircle, Coins, ArrowRight } from 'lucide-react';
import {
  getContractConfiguration,
  ensureBaseNetwork,
  getBrowserSigner,
  getLaunchpadContract,
  normalizeWeb3Error,
  getExplorerUrl,
} from '../../packages/launchpad/web3-provider';

interface AngelDealRoomModalProps {
  isOpen: boolean;
  onClose: () => void;
  connectedWallet?: string;
}

export const AngelDealRoomModal: React.FC<AngelDealRoomModalProps> = ({
  isOpen,
  onClose,
  connectedWallet,
}) => {
  const [targetToken, setTargetToken] = useState('');
  const [allocationAmount, setAllocationAmount] = useState('50000');
  const [whitelistCheck, setWhitelistCheck] = useState<{
    checked: boolean;
    isEligible: boolean;
    proof: string[];
    root: string;
  } | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [isClaiming, setIsClaiming] = useState(false);
  const [claimSuccess, setClaimSuccess] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleCheckEligibility = async () => {
    if (!connectedWallet) {
      setActionFeedback('Notice: Silakan hubungkan dompet Web3 (SIWE) terlebih dahulu.');
      return;
    }
    const cleanToken = targetToken.trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(cleanToken)) {
      setActionFeedback('Error: Masukkan alamat kontrak EVM token yang valid (0x..., 42 karakter).');
      return;
    }
    setIsChecking(true);
    setActionFeedback(null);
    try {
      const res = await fetch(
        `/api/launchpad/whitelist?tokenAddress=${encodeURIComponent(cleanToken)}&walletAddress=${encodeURIComponent(connectedWallet)}`
      );
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success && json.data) {
        setWhitelistCheck({
          checked: true,
          isEligible: Boolean(json.data.isWhitelisted),
          proof: Array.isArray(json.data.merkleProof) ? json.data.merkleProof : [],
          root: String(json.data.merkleRoot || ''),
        });
        if (!json.data.isWhitelisted) {
          setActionFeedback('Error: Dompet Anda tidak terdaftar dalam whitelist alokasi kampanye ini.');
        }
      } else {
        setActionFeedback(`Error: Gagal verifikasi whitelist: ${json.error?.message || json.error || `HTTP ${res.status}`}`);
      }
    } catch (err: any) {
      setActionFeedback(`Error: Error verifikasi: ${err.message}`);
    } finally {
      setIsChecking(false);
    }
  };

  const handleClaimSeed = async () => {
    setIsClaiming(true);
    setActionFeedback(null);
    try {
      if (!connectedWallet) {
        setActionFeedback('Notice: Silakan hubungkan dompet Web3 MetaMask terlebih dahulu.');
        return;
      }

      // 1. Contract Address Verification Gate (Rule 6)
      const contractConfig = getContractConfiguration();
      if (!contractConfig.isConfigured || !contractConfig.contractAddress) {
        setActionFeedback(`Error: ${contractConfig.message} Pembelian on-chain dinonaktifkan demi keamanan.`);
        return;
      }

      // 2. Base Network Validation (Rule 8)
      const networkCheck = await ensureBaseNetwork('0x2105');
      if (!networkCheck.success) {
        setActionFeedback(`Error: ${networkCheck.error || 'Harap beralih ke jaringan Base'}`);
        return;
      }

      if (!whitelistCheck || !whitelistCheck.isEligible) {
        setActionFeedback('Error: Alamat dompet tidak memiliki alokasi whitelist yang valid.');
        return;
      }

      // 3. Real Web3 Execution via MetaMask Signer
      setActionFeedback('Menghitung estimasi biaya pembelian...');
      const { ethers } = await import('ethers');
      const signer = await getBrowserSigner();
      const contract = await getLaunchpadContract(signer);

      const tokenAmountWei = ethers.parseEther(allocationAmount || '1000');
      const costWei = await contract.calculateCost(targetToken, tokenAmountWei);

      setActionFeedback(`Menunggu konfirmasi transaksi di MetaMask (Biaya: ${ethers.formatEther(costWei)} ETH)...`);
      const tx = await contract.buyWhitelistTokens(targetToken, tokenAmountWei, whitelistCheck.proof, {
        value: costWei,
      });

      setActionFeedback(`Transaksi terkirim: ${tx.hash}. Menunggu konfirmasi blok Base...`);
      const receipt = await tx.wait(1);

      if (receipt && receipt.status === 1) {
        setTxHash(tx.hash);
        setClaimSuccess(true);
        setActionFeedback(
          `OK: Pembelian alokasi Angel Investor berhasil! Blok #${receipt.blockNumber}. Hash: ${tx.hash}`
        );
      } else {
        setActionFeedback('Error: Transaksi gagal dieksekusi di blockchain Base.');
      }
    } catch (err: any) {
      setActionFeedback(`Error: Gagal klaim seed on-chain: ${normalizeWeb3Error(err)}`);
    } finally {
      setIsClaiming(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.75)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 9999,
        padding: '16px',
      }}
    >
      <div
        className="bg-panel"
        style={{
          width: '100%',
          maxWidth: '520px',
          border: '1px solid var(--color-accent-purple)',
          borderRadius: '12px',
          padding: '24px',
          position: 'relative',
          fontFamily: 'var(--font-mono, monospace)',
        }}
      >
        <button
          onClick={onClose}
          style={{
            position: 'absolute',
            top: '16px',
            right: '16px',
            background: 'none',
            border: 'none',
            color: 'var(--color-muted)',
            cursor: 'pointer',
          }}
        >
          <X size={20} />
        </button>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
          <Users size={22} color="#E040FB" />
          <h3 style={{ margin: 0, color: 'var(--color-foreground)', fontSize: '18px', fontWeight: 900 }}>
            Angel Investor Deal Room
          </h3>
        </div>
        <p className="text-muted" style={{ fontSize: '12px', margin: '0 0 16px 0' }}>
          Cryptographic Merkle Proof verification for Private Seed allocations.
        </p>

        <div className="flex-col gap-sm" style={{ marginBottom: '16px' }}>
          <label style={{ fontSize: '11px', color: 'var(--color-muted)' }}>Connected Angel Wallet:</label>
          <input
            type="text"
            readOnly
            value={connectedWallet || '0xConnectYourWalletFirst'}
            className="input"
            style={{ padding: '10px', fontSize: '12px', color: 'var(--color-accent-info)' }}
          />
        </div>

        <div className="flex-col gap-sm" style={{ marginBottom: '16px' }}>
          <label style={{ fontSize: '11px', color: 'var(--color-muted)' }}>Target Token Launch Address:</label>
          <input
            type="text"
            value={targetToken}
            onChange={(e) => {
              setTargetToken(e.target.value);
              setWhitelistCheck(null);
              setClaimSuccess(false);
              setActionFeedback(null);
            }}
            placeholder="0x... (alamat token WHITELIST_PRIVATE Base)"
            className="input"
            style={{ padding: '10px', fontSize: '12px' }}
          />
        </div>

        {!whitelistCheck?.checked ? (
          <div className="flex-col gap-sm">
            <button
              onClick={handleCheckEligibility}
              disabled={isChecking}
              className="btn-primary"
              style={{ width: '100%', padding: '12px', justifyContent: 'center', backgroundColor: '#9C27B0', borderColor: '#BA68C8' }}
            >
              <ShieldCheck size={16} /> {isChecking ? 'Memeriksa Merkle Proof...' : 'Verify Merkle Whitelist Eligibility'}
            </button>
            {actionFeedback && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '6px',
                  fontSize: '12px',
                  backgroundColor: 'rgba(239, 68, 68, 0.1)',
                  border: '1px solid #EF4444',
                  color: '#FCA5A5',
                }}
              >
                {actionFeedback}
              </div>
            )}
          </div>
        ) : !whitelistCheck.isEligible ? (
          <div className="flex-col gap-sm">
            <div
              style={{
                backgroundColor: 'rgba(239, 68, 68, 0.1)',
                border: '1px solid #EF4444',
                borderRadius: '8px',
                padding: '12px',
                fontSize: '11px',
                color: '#FCA5A5',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#EF4444', fontWeight: 800 }}>
                <AlertCircle size={14} /> Not Eligible — Wallet Not in Merkle Whitelist
              </div>
              <div style={{ marginTop: '6px' }}>
                {actionFeedback || 'Dompet Anda tidak terdaftar dalam whitelist alokasi kampanye ini.'}
              </div>
            </div>
            <button
              onClick={() => {
                setWhitelistCheck(null);
                setActionFeedback(null);
              }}
              className="btn-secondary"
              style={{ width: '100%', padding: '10px', justifyContent: 'center' }}
            >
              Cek Ulang Alamat Token Lain
            </button>
          </div>
        ) : (
          <div className="flex-col gap-sm">
            <div
              style={{
                backgroundColor: 'var(--color-badge-purple-bg)',
                border: '1px solid var(--color-accent-purple)',
                borderRadius: '8px',
                padding: '12px',
                fontSize: '11px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#E040FB', fontWeight: 800 }}>
                <CheckCircle2 size={14} /> Whitelist Verified: Eligible for Private Seed Round
              </div>
              <div style={{ marginTop: '6px', color: 'var(--color-muted)' }}>
                Merkle Root: <span style={{ color: 'var(--color-foreground)' }}>{whitelistCheck.root.slice(0, 16)}...</span>
              </div>
              <div style={{ color: 'var(--color-muted)' }}>
                Available Allocation: <span style={{ color: 'var(--color-text-positive)', fontWeight: 800 }}>100,000 TOKENS (Fixed Rate)</span>
              </div>
            </div>

            {!claimSuccess ? (
              <div className="flex-col gap-xs" style={{ marginTop: '8px' }}>
                <label style={{ fontSize: '11px', color: 'var(--color-muted)' }}>Amount to Purchase:</label>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <input
                    type="number"
                    value={allocationAmount}
                    onChange={(e) => setAllocationAmount(e.target.value)}
                    className="input"
                    style={{ flex: 1, padding: '10px' }}
                  />
                  <button
                    onClick={handleClaimSeed}
                    disabled={isClaiming}
                    className="btn-primary"
                    style={{ padding: '10px 16px', backgroundColor: 'var(--color-text-positive)', color: '#000', fontWeight: 800 }}
                  >
                    <Coins size={16} />
                    {isClaiming ? 'Claiming...' : 'Claim & Buy On-Chain'}
                  </button>
                </div>
              </div>
            ) : (
              <div
                style={{
                  backgroundColor: 'var(--color-badge-success-bg)',
                  border: '1px solid var(--color-accent)',
                  borderRadius: '8px',
                  padding: '12px',
                  textAlign: 'center',
                  color: 'var(--color-accent)',
                  fontWeight: 800,
                  fontSize: '12px',
                }}
              >
                Success! {allocationAmount} Seed tokens allocated and locked in your wallet vesting schedule.
              </div>
            )}

            {actionFeedback && (
              <div
                style={{
                  marginTop: '12px',
                  padding: '10px 12px',
                  borderRadius: '6px',
                  fontSize: '12px',
                  backgroundColor: actionFeedback.includes('OK:')
                    ? 'rgba(16, 185, 129, 0.1)'
                    : actionFeedback.includes('Error:') || actionFeedback.includes('BLOCKED')
                    ? 'rgba(239, 68, 68, 0.1)'
                    : 'rgba(0, 229, 255, 0.1)',
                  border: `1px solid ${
                    actionFeedback.includes('OK:')
                      ? '#10B981'
                      : actionFeedback.includes('Error:') || actionFeedback.includes('BLOCKED')
                      ? '#EF4444'
                      : 'var(--color-accent-info)'
                  }`,
                  color: actionFeedback.includes('OK:')
                    ? '#10B981'
                    : actionFeedback.includes('Error:') || actionFeedback.includes('BLOCKED')
                    ? '#EF4444'
                    : 'var(--color-accent-info)',
                }}
              >
                {actionFeedback}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
