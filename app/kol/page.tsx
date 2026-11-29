'use client';

import React, { useState, useEffect } from 'react';
import Link from 'next/link';
import { useAuth } from '../context/AuthContext';
import { useLocale } from '../context/LocaleContext';
import { PageWorkflowBanner } from '../components/PageWorkflowBanner';
import { NetworkMismatchBanner } from '../components/NetworkMismatchBanner';
import { resolveDefaultBaseChainHex } from '@packages/trading/paper-wallet';
import {
  AIRDROP_REFERRAL_BONUS_CREDITS,
  buildAirdropReferralShareUrl,
  type AirdropReferralStatsSummary,
  type UnifiedCreatorEarningsSummary,
} from '@packages/shared/airdrop-referral';
import { WalletRiskBadgeCard } from '../components/WalletRiskBadgeCard';
import {
  Award,
  ShieldCheck,
  CheckCircle2,
  AlertCircle,
  ExternalLink,
  Flame,
  Coins,
  Send,
  Sparkles,
  Share2,
  Users,
  Lock,
  Zap,
  Globe,
  Clock,
} from 'lucide-react';

import {
  getContractConfiguration,
  ensureBaseNetwork,
  getBrowserSigner,
  getLaunchpadContract,
  normalizeWeb3Error,
  getExplorerUrl,
  formatApiErrorMessage,
} from '@packages/launchpad/web3-provider';

interface BountyCampaignView {
  id: string;
  launchId: string;
  creatorId: string;
  title: string;
  requiredHashtag: string;
  requiredFollowHandle?: string | null;
  minFollowers: number;
  rewardPerKol: string;
  maxParticipants: number;
  currentParticipants: number;
  isActive: boolean;
  requiresHumanityProof?: boolean;
  minGitcoinScore?: number;
}

export default function KolHubPage() {
  const { walletAddress, isConnected, entitlements } = useAuth();
  const { t, tr } = useLocale();

  const [activeTab, setActiveTab] = useState<'PASSPORT' | 'MARKET' | 'CLAIM' | 'CREATOR'>('PASSPORT');
  const [twitterHandle, setTwitterHandle] = useState('');
  const [followersCount, setFollowersCount] = useState(2500);
  const [isRegistering, setIsRegistering] = useState(false);
  const [profileFeedback, setProfileFeedback] = useState<string | null>(null);
  const [kolProfile, setKolProfile] = useState<any>(null);

  // Web3 Social Graph State (Farcaster & Lens)
  const [farcasterUsername, setFarcasterUsername] = useState('');
  const [lensHandle, setLensHandle] = useState('');
  const [isVerifyingWeb3, setIsVerifyingWeb3] = useState(false);
  const [web3Feedback, setWeb3Feedback] = useState<string | null>(null);

  // Paymaster Gasless State (default false: direct on-chain Base claim; gasless is currently Simulation Harness)
  const [isGaslessClaim, setIsGaslessClaim] = useState(false);

  // Creator Liquid Staking State
  const [isStakingEnabled, setIsStakingEnabled] = useState(true);

  // Bounties
  const [campaigns, setCampaigns] = useState<BountyCampaignView[]>([]);
  const [campaignTypeFilter, setCampaignTypeFilter] = useState<'ALL' | 'SHARE' | 'HOLD' | 'STAKE'>('ALL');
  const [activeLaunchFilter, setActiveLaunchFilter] = useState<string | null>(null);
  const [selectedCampaignId, setSelectedCampaignId] = useState<string>('');
  const [tweetProofUrl, setTweetProofUrl] = useState('');
  const [isVerifyingProof, setIsVerifyingProof] = useState(false);
  const [verificationFeedback, setVerificationFeedback] = useState<string | null>(null);

  // Merkle Claim & LayerZero
  const [merkleProofData, setMerkleProofData] = useState<any>(null);
  const [isClaimingOnChain, setIsClaimingOnChain] = useState(false);
  const [claimFeedback, setClaimFeedback] = useState<string | null>(null);
  const [aiAuditResult, setAiAuditResult] = useState<any>(null);
  const [claimDestination, setClaimDestination] = useState<'BASE' | 'ARBITRUM' | 'OPTIMISM'>('BASE');

  // Creator form
  const [newTitle, setNewTitle] = useState('');
  const [newHashtag, setNewHashtag] = useState('#DegenMoon');
  const [newFollowHandle, setNewFollowHandle] = useState('');
  const [newReward, setNewReward] = useState('1000');
  const [newMinFollowers, setNewMinFollowers] = useState(500);
  const [requiresHumanityProof, setRequiresHumanityProof] = useState(false);
  const [creatorFeedback, setCreatorFeedback] = useState<string | null>(null);
  const [referrerWallet, setReferrerWallet] = useState<string | null>(null);
  const [copiedRefCampaignId, setCopiedRefCampaignId] = useState<string | null>(null);
  const [referralStats, setReferralStats] = useState<AirdropReferralStatsSummary>({
    totalReferrals: 0,
    totalCreditsEarned: 0,
    bonusPerReferral: AIRDROP_REFERRAL_BONUS_CREDITS,
    recentReferrals: [],
  });
  const [creatorEarnings, setCreatorEarnings] = useState<UnifiedCreatorEarningsSummary>({
    airdropReferralCredits: 0,
    signalMarketplaceCredits: 0,
    signalSalesCount: 0,
    totalCreatorCredits: 0,
  });
  const [copiedPassportRef, setCopiedPassportRef] = useState(false);

  // Load existing profile & campaigns with URL deep-linking support
  useEffect(() => {
    let urlLaunchId: string | null = null;
    let urlCampaignId: string | null = null;
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const tabParam = params.get('tab');
      const launchIdParam = params.get('launchId');
      const campaignIdParam = params.get('campaignId');
      const refParam = params.get('ref');

      if (tabParam && ['PASSPORT', 'MARKET', 'CLAIM', 'CREATOR'].includes(tabParam.toUpperCase())) {
        setActiveTab(tabParam.toUpperCase() as any);
      }
      if (launchIdParam) {
        urlLaunchId = launchIdParam;
        setActiveLaunchFilter(launchIdParam);
      }
      if (campaignIdParam) {
        urlCampaignId = campaignIdParam;
        setSelectedCampaignId(campaignIdParam);
      }
      if (refParam && /^0x[a-fA-F0-9]{40}$/.test(refParam.trim())) {
        setReferrerWallet(refParam.trim());
      }
    }

    const controller = new AbortController();
    fetchCampaigns(urlLaunchId || undefined, urlCampaignId || undefined, controller.signal);
    if (walletAddress) {
      fetchProfile(walletAddress, controller.signal);
      fetchReferralStats(controller.signal);
    }
    return () => controller.abort();
  }, [walletAddress]);

  const fetchReferralStats = async (signal?: AbortSignal) => {
    try {
      const res = await fetch('/api/launchpad/bounty/referrals', { signal });
      if (!res.ok) return;
      const json = await res.json();
      if (json.success && json.data) {
        setReferralStats({
          totalReferrals: Number(json.data.totalReferrals || 0),
          totalCreditsEarned: Number(json.data.totalCreditsEarned || 0),
          bonusPerReferral: Number(json.data.bonusPerReferral || AIRDROP_REFERRAL_BONUS_CREDITS),
          recentReferrals: Array.isArray(json.data.recentReferrals) ? json.data.recentReferrals : [],
        });
        if (json.data.creatorEarnings) {
          setCreatorEarnings({
            airdropReferralCredits: Number(json.data.creatorEarnings.airdropReferralCredits || 0),
            signalMarketplaceCredits: Number(json.data.creatorEarnings.signalMarketplaceCredits || 0),
            signalSalesCount: Number(json.data.creatorEarnings.signalSalesCount || 0),
            totalCreatorCredits: Number(json.data.creatorEarnings.totalCreatorCredits || 0),
          });
        }
      }
    } catch {
      // Non-blocking stats fetch
    }
  };

  const fetchProfile = async (address: string, signal?: AbortSignal) => {
    try {
      const res = await fetch(`/api/kol/profile?walletAddress=${address}`, { signal });
      const json = await res.json();
      if (json.success && json.data) {
        setKolProfile(json.data);
        if (json.data.twitterHandle) {
          setTwitterHandle(`@${json.data.twitterHandle}`);
        }
      }
    } catch {
      // Graceful fallback
    }
  };

  const fetchCampaigns = async (targetLaunchId?: string, preferredCampaignId?: string, signal?: AbortSignal) => {
    try {
      const url = targetLaunchId
        ? `/api/launchpad/bounty?launchId=${encodeURIComponent(targetLaunchId)}`
        : '/api/launchpad/bounty';
      const res = await fetch(url, { signal });
      const json = await res.json().catch(() => null);
      if (json?.success && Array.isArray(json.data)) {
        setCampaigns(json.data);
        if (json.data.length > 0) {
          const desiredId = preferredCampaignId || selectedCampaignId;
          const hasMatch = desiredId && json.data.some((c: any) => c.id === desiredId);
          setSelectedCampaignId(hasMatch ? desiredId : json.data[0].id);
        }
      }
    } catch {
      // Graceful fallback
    }
  };

  const handleRegisterProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!walletAddress) {
      setProfileFeedback('Auth: Silakan hubungkan dompet Web3 terlebih dahulu.');
      return;
    }

    setIsRegistering(true);
    setProfileFeedback(null);
    try {
      const res = await fetch('/api/kol/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          walletAddress,
          twitterHandle,
        }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        setKolProfile(json.data);
        if (typeof json.data?.followersCount === 'number') {
          setFollowersCount(json.data.followersCount);
        }
        setProfileFeedback('OK: Profil KOL & On-Chain Trust Passport (GoPlus + RPC) berhasil diperbarui!');
      } else {
        setProfileFeedback(`Error: Gagal: ${formatApiErrorMessage(json?.error, `HTTP ${res.status}`)}`);
      }
    } catch (err) {
      setProfileFeedback(`Notice: Error: ${formatApiErrorMessage(err, 'Network error')}`);
    } finally {
      setIsRegistering(false);
    }
  };

  const handleVerifyWeb3Social = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!walletAddress) {
      setWeb3Feedback('Auth: Silakan hubungkan dompet Web3 terlebih dahulu.');
      return;
    }
    setIsVerifyingWeb3(true);
    setWeb3Feedback(null);
    try {
      const results: string[] = [];
      if (farcasterUsername) {
        const fcRes = await fetch('/api/social/verify-farcaster', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            walletAddress,
            username: farcasterUsername.replace(/^@/, '').trim(),
          }),
        });
        const fcJson = await fcRes.json();
        if (fcRes.ok && fcJson.success) {
          results.push('Farcaster terverifikasi');
        } else {
          results.push(`Farcaster: ${fcJson.error || 'Verifikasi gagal'}`);
        }
      }
      if (lensHandle) {
        const lensRes = await fetch('/api/social/verify-lens', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            walletAddress,
            handle: lensHandle.trim(),
          }),
        });
        const lensJson = await lensRes.json();
        if (lensRes.ok && lensJson.success) {
          results.push('Lens terverifikasi');
        } else {
          results.push(`Lens: ${lensJson.error || 'Verifikasi gagal'}`);
        }
      }
      if (results.length > 0) {
        setWeb3Feedback(`Hasil Verifikasi Web3: ${results.join(' • ')}`);
        fetchProfile(walletAddress);
      } else {
        setWeb3Feedback('Notice: Silakan masukkan Farcaster username atau Lens handle.');
      }
    } catch (err: any) {
      setWeb3Feedback(`Error: Gagal memverifikasi identitas Web3: ${err?.message || 'Network error'}`);
    } finally {
      setIsVerifyingWeb3(false);
    }
  };

  const handleSubmitProof = async (e: React.FormEvent) => {
    e.preventDefault();
    const selectedCamp = campaigns.find((c) => c.id === selectedCampaignId);
    const campTitle = (selectedCamp?.title || '').toLowerCase();
    const isHold = campTitle.includes('hold') || campTitle.includes('hodl') || campTitle.includes('loyalty');
    const isStake = campTitle.includes('stake') || campTitle.includes('staking') || campTitle.includes('yield');

    if (!isHold && !isStake && !tweetProofUrl) {
      setVerificationFeedback('Notice: Silakan masukkan URL bukti tweet terlebih dahulu.');
      return;
    }

    setIsVerifyingProof(true);
    setVerificationFeedback(null);

    try {
      if (!walletAddress) {
        setVerificationFeedback('Notice: Silakan hubungkan dompet Web3 terlebih dahulu.');
        return;
      }

      const claimType = isHold ? 'HOLD' : isStake ? 'STAKE' : 'SHARE';
      const proofPayload = isHold
        ? `hodl://${walletAddress}`
        : isStake
        ? `vault-staking://${walletAddress}`
        : tweetProofUrl;

      const res = await fetch('/api/launchpad/bounty/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          campaignId: selectedCampaignId,
          ...(referrerWallet ? { referrerWallet } : {}),
          proofUrl: proofPayload,
          walletAddress,
          twitterHandle: twitterHandle || 'rtrader_kol',
          followersCount,
          claimType,
        }),
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        if (isHold) {
          const bal = json.data?.onChainBalance ? ` (Saldo On-Chain: ${json.data.onChainBalance})` : '';
          setVerificationFeedback(`SALDO HODL TERVERIFIKASI ON-CHAIN! Dompet Anda memenuhi syarat pembagian reward Diamond Hands.${bal}`);
        } else if (isStake) {
          setVerificationFeedback('STAKING VAULT AKTIF! Posisi liquid staking Anda tercatat dan memenuhi syarat yield.');
        } else {
          setVerificationFeedback('TWEET TERVERIFIKASI! Bukti lolos audit AI & validasi hashtag otomatis.');
        }
        if (json.data?.qualityAudit) {
          setAiAuditResult(json.data.qualityAudit);
        }
        checkMerkleProof(selectedCampaignId);
      } else {
        setVerificationFeedback(`Error: Verifikasi Ditolak: ${formatApiErrorMessage(json?.error, 'Syarat kampanye belum terpenuhi')}`);
        if (json?.data?.qualityAudit) {
          setAiAuditResult(json.data.qualityAudit);
        }
      }
    } catch (err) {
      setVerificationFeedback(`Notice: Error verifikasi: ${formatApiErrorMessage(err, 'Network error')}`);
    } finally {
      setIsVerifyingProof(false);
    }
  };

  const checkMerkleProof = async (overrideCampaignId?: string) => {
    if (!walletAddress) return;
    try {
      const targetId = overrideCampaignId ?? selectedCampaignId;
      const campaignParam = targetId ? `&campaignId=${encodeURIComponent(targetId)}` : '';
      const res = await fetch(`/api/launchpad/bounty/claim?walletAddress=${walletAddress}${campaignParam}`);
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && json.data) {
        setMerkleProofData(json.data);
      }
    } catch {
      // Graceful fallback
    }
  };

  const handleClaimOnChain = async () => {
    setIsClaimingOnChain(true);
    setClaimFeedback(null);
    try {
      if (!walletAddress) {
        setClaimFeedback('Notice: Silakan hubungkan dompet Web3 MetaMask terlebih dahulu.');
        return;
      }

      if (isGaslessClaim) {
        // Explicit Gasless Simulation Harness separation (Section 11)
        const sponsorRes = await fetch('/api/paymaster/sponsor', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tokenAddress: merkleProofData?.tokenAddress || '0x0000000000000000000000000000000000000000',
            kolWallet: walletAddress,
            tokenAmount: merkleProofData?.tokenAmount || '1000000000000000000000',
            chainId: 8453,
          }),
        });
        const sponsorJson = await sponsorRes.json();
        if (sponsorRes.ok && sponsorJson?.success && sponsorJson.data) {
          setClaimFeedback(
            `SIMULATION HARNESS: Paymaster EIP-191 sponsor signature valid (Sponsor: ${sponsorJson.data.sponsorAddress}). On-chain ERC-4337 bundler relay belum terhubung di jaringan ini.`
          );
        } else {
          setClaimFeedback(`Error: Gagal sponsor paymaster: ${formatApiErrorMessage(sponsorJson?.error, `HTTP ${sponsorRes.status}`)}`);
        }
        return;
      }

      // 1. Contract Address Verification Gate (Rule 6 & Section 9)
      const contractConfig = getContractConfiguration();
      if (!contractConfig.isConfigured || !contractConfig.contractAddress) {
        setClaimFeedback(`Error: ${contractConfig.message} Transaksi on-chain dinonaktifkan demi keamanan.`);
        return;
      }

      // 2. Multi-Chain Network Validation & Switching
      const selectedCamp = campaigns.find((c) => c.id === selectedCampaignId);
      const isRobinhood =
        merkleProofData?.chain?.toLowerCase().includes('robinhood') ||
        selectedCamp?.title?.toLowerCase().includes('noir') ||
        merkleProofData?.tokenAddress?.toLowerCase() === '0xa5f832390447b050955d7b734a9a2fa861b4d3ab';
      const targetChainHex = isRobinhood ? '0x1237' : '0x2105';
      const chainName = isRobinhood ? 'Robinhood Chain L2' : 'Base';
      const explorerName = isRobinhood ? 'Blockscout' : 'BaseScan';

      const networkCheck = await ensureBaseNetwork(targetChainHex);
      if (!networkCheck.success) {
        setClaimFeedback(`Error: ${networkCheck.error || `Harap beralih ke jaringan ${chainName}`}`);
        return;
      }

      // 3. Merkle Proof Verification Check
      if (
        !merkleProofData ||
        !merkleProofData.isEligible ||
        !merkleProofData.merkleProof ||
        merkleProofData.merkleProof.length === 0
      ) {
        setClaimFeedback('Error: Alamat dompet ini tidak memiliki alokasi bounty terverifikasi pada Merkle Tree kampanye.');
        return;
      }

      // 4. Real Web3 Transaction via MetaMask Signer
      setClaimFeedback('Menunggu konfirmasi transaksi di MetaMask...');
      const signer = await getBrowserSigner();
      const contract = await getLaunchpadContract(signer);

      const targetToken =
        merkleProofData.tokenAddress && merkleProofData.tokenAddress !== '0x0000000000000000000000000000000000000000'
          ? merkleProofData.tokenAddress
          : contractConfig.contractAddress;

      const tx = await contract.claimBountyReward(
        targetToken,
        BigInt(merkleProofData.tokenAmount),
        merkleProofData.merkleProof
      );

      setClaimFeedback(`Transaksi terkirim ke mempool: ${tx.hash}. Menunggu konfirmasi blok ${chainName}...`);
      const receipt = await tx.wait(1);

      if (receipt && receipt.status === 1) {
        const explorerLink = getExplorerUrl(tx.hash, targetChainHex, 'tx');
        setClaimFeedback(
          `OK: REWARD BERHASIL DIKLAIM ON-CHAIN! Blok #${receipt.blockNumber}. Hash: ${tx.hash} — Lihat di ${explorerName}: ${explorerLink}`
        );

        // Call settlement API to synchronize off-chain SSOT state and audit logs
        if (merkleProofData?.claimId) {
          try {
            const settleRes = await fetch('/api/launchpad/bounty/settle', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                claimId: merkleProofData.claimId,
                txHash: tx.hash,
                blockNumber: receipt.blockNumber,
                chain: targetChainHex,
              }),
            });
            if (!settleRes.ok) {
              const settleErr = await settleRes.json().catch(() => ({}));
              setClaimFeedback(
                `OK: Klaim on-chain berhasil (Hash: ${tx.hash}), tetapi sinkronisasi SSOT perlu retry: ${settleErr?.error || `HTTP ${settleRes.status}`}`
              );
            }
            // Refresh proof and eligibility status
            checkMerkleProof();
          } catch (settleCatchErr: any) {
            setClaimFeedback(
              `OK: Klaim on-chain berhasil (Hash: ${tx.hash}), tetapi sinkronisasi SSOT gagal: ${settleCatchErr?.message || 'Network error'}`
            );
          }
        }
      } else {
        setClaimFeedback(`Error: Transaksi gagal dieksekusi di blockchain ${chainName}.`);
      }
    } catch (err: any) {
      setClaimFeedback(`Error: Gagal klaim on-chain: ${normalizeWeb3Error(err)}`);
    } finally {
      setIsClaimingOnChain(false);
    }
  };

  const handleCreateCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatorFeedback(null);
    try {
      const res = await fetch('/api/launchpad/bounty', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: newTitle,
          requiredHashtag: newHashtag,
          ...(newFollowHandle.trim() ? { requiredFollowHandle: newFollowHandle.trim() } : {}),
          rewardPerKol: (BigInt(newReward) * 10n ** 18n).toString(),
          minFollowers: newMinFollowers,
          requiresHumanityProof,
        }),
      });
      const json = await res.json();
      if (json.success) {
        setCreatorFeedback('KAMPANYE BOUNTY DIBUAT! Alokasi token telah dicadangkan.');
        fetchCampaigns();
        setNewTitle('');
        setNewFollowHandle('');
      } else {
        setCreatorFeedback(`Error: Gagal: ${json.error?.message}`);
      }
    } catch (err) {
      setCreatorFeedback(`Notice: Error: ${(err as Error).message}`);
    }
  };

  const trustScore = kolProfile?.trustScore || 80;
  const tier = trustScore >= 85 ? 'GOLD' : trustScore >= 65 ? 'SILVER' : 'BRONZE';
  const isWeb3Linked = Boolean(kolProfile?.farcasterUsername || kolProfile?.lensHandle);
  const boosterMultiplier = kolProfile?.stakingBoosterMultiplier || (
    tier === 'GOLD' ? (isWeb3Linked ? 1.35 : 1.25) :
    tier === 'SILVER' ? (isWeb3Linked ? 1.25 : 1.15) :
    (isWeb3Linked ? 1.10 : 1.00)
  );

  return (
    <div className="container" style={{ paddingBottom: '60px' }}>
      {profileFeedback && (
        <div
          role="status"
          style={{
            marginBottom: '12px',
            padding: '10px 14px',
            borderRadius: '8px',
            backgroundColor: profileFeedback.startsWith('OK:')
              ? 'var(--color-badge-success-bg)'
              : 'var(--color-badge-danger-bg)',
            border: `1px solid ${
              profileFeedback.startsWith('OK:')
                ? 'var(--color-badge-success-border)'
                : 'var(--color-badge-danger-border)'
            }`,
            color: profileFeedback.startsWith('OK:')
              ? 'var(--color-badge-success-text)'
              : 'var(--color-badge-danger-text)',
            fontSize: '12px',
            fontWeight: 700,
          }}
        >
          {profileFeedback}
        </div>
      )}
      {/* CEX Earn & KOL Hub Hero Banner */}
      <div className="cex-hero-banner cex-hero-purple" style={{ marginBottom: '14px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px', width: '100%' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', flexWrap: 'wrap' }}>
              <span className="badge" style={{ backgroundColor: 'var(--color-badge-success-bg)', color: 'var(--color-badge-success-text)', border: '1px solid var(--color-badge-success-border)', fontSize: '11px', padding: '2px 8px' }}>
                Earn &amp; SocialFi Bounty Portal
              </span>
              <span className="badge" style={{ backgroundColor: 'var(--color-badge-neutral-bg)', border: '1px solid var(--color-badge-neutral-border)', color: 'var(--color-badge-neutral-text)', fontSize: '11px', padding: '2px 8px' }}>
                GoPlus On-Chain Guard &amp; Merkle Verified
              </span>
            </div>
            <h1 style={{ fontSize: '22px', fontWeight: 900, margin: 0, letterSpacing: '-0.3px', color: 'var(--color-foreground)' }}>
              {t('kol.title')}
            </h1>
            <p className="text-muted" style={{ margin: '4px 0 0 0', fontSize: '13px' }}>
              {t('kol.subtitle')}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setActiveTab('MARKET')}
            className="cex-btn-gold"
          >
            <Coins size={15} /> {t('kol.ctaExplore')}
          </button>
        </div>
      </div>

      {/* CEX Category Tab Bar for /kol */}
      <div role="tablist" aria-label="Kategori KOL Hub" className="cex-tab-bar" style={{ marginBottom: '16px' }}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'PASSPORT'}
          onClick={() => setActiveTab('PASSPORT')}
          className={`cex-tab-btn ${activeTab === 'PASSPORT' ? 'active' : ''}`}
          style={{ flex: '1 1 150px' }}
        >
          <Award size={15} /> {t('kol.tabPassport')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'MARKET'}
          onClick={() => setActiveTab('MARKET')}
          className={`cex-tab-btn ${activeTab === 'MARKET' ? 'active' : ''}`}
          style={{ flex: '1 1 150px' }}
        >
          <Coins size={15} /> {t('kol.tabMarket')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'CLAIM'}
          onClick={() => { setActiveTab('CLAIM'); checkMerkleProof(); }}
          className={`cex-tab-btn ${activeTab === 'CLAIM' ? 'active' : ''}`}
          style={{ flex: '1 1 150px' }}
        >
          <Share2 size={15} /> {t('kol.tabClaim')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'CREATOR'}
          onClick={() => setActiveTab('CREATOR')}
          className={`cex-tab-btn ${activeTab === 'CREATOR' ? 'active' : ''}`}
          style={{ flex: '1 1 150px' }}
        >
          <Flame size={15} /> {t('kol.tabCreator')}
        </button>
      </div>

      {/* Workflow & Plan Entitlement Guide */}
      <div style={{ marginTop: '16px' }}>
        <NetworkMismatchBanner
          targetChainHex={resolveDefaultBaseChainHex()}
          contextLabel="KOL On-Chain Claim"
        />
        <PageWorkflowBanner
          title={tr('KOL & SocialFi Bounty Flow', 'Alur KOL & SocialFi Bounty')}
          isUnlocked={activeTab === 'CREATOR' ? Boolean(entitlements.createLaunch) : true}
          requiredPlanLabel="CREATOR / AGENT"
          creditSummary={tr('KOL Passport & Claim: Free · Create Campaign: CREATOR/AGENT Plan', 'KOL Passport & Klaim: Gratis · Buat Kampanye: Paket CREATOR/AGENT')}
          steps={[
            { step: '1', label: tr('Verify KOL Passport', 'Verifikasi KOL Passport'), cost: tr('Free', 'Gratis') },
            { step: '2', label: tr('Select Bounty (Share/Hold/Stake)', 'Pilih Bounty (Share/Hold/Stake)') },
            { step: '3', label: tr('Submit Proof & AI Audit', 'Submit Bukti & Audit AI') },
            { step: '4', label: tr('Claim Merkle Proof On-Chain', 'Klaim Merkle Proof On-Chain') },
          ]}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '8px' }}>
          <Link href="/trading" className="btn-pill" style={{ textDecoration: 'none' }}>
            {tr('Trade Terminal →', 'Terminal Trading →')}
          </Link>
          <Link href="/launchpad" className="btn-pill" style={{ textDecoration: 'none' }}>
            {tr('Live Pools & Deploy →', 'Live Pools & Deploy →')}
          </Link>
          <Link href="/billing" className="btn-pill" style={{ textDecoration: 'none' }}>
            {tr('Plans & Vault →', 'Paket & Vault →')}
          </Link>
        </div>
      </div>

      {/* TAB 1: KOL PASSPORT */}
      {activeTab === 'PASSPORT' && (
        <div className="grid-3" style={{ gridTemplateColumns: '1fr 1fr', marginTop: '24px', gap: '24px' }}>
          <div className="bg-panel" style={{ padding: '24px', borderRadius: '12px' }}>
            <h3 style={{ fontSize: '18px', fontWeight: 800, marginTop: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '18px', fontWeight: 900, color: 'var(--color-accent, var(--color-text-positive))' }}>𝕏</span> {tr('Link Twitter / X Account', 'Tautkan Akun Twitter / X')}
            </h3>
            <p className="text-muted" style={{ fontSize: '13px' }}>
              Daftarkan handle media sosial Anda untuk mengevaluasi On-Chain Wallet Guard Trust Score (GoPlus + RPC) dan memenuhi syarat bounty.
            </p>
            {walletAddress && (
              <div style={{ marginTop: '12px' }}>
                <WalletRiskBadgeCard address={walletAddress} title="KOL Wallet Reputation (GoPlus + RPC · $0)" />
              </div>
            )}

            <form onSubmit={handleRegisterProfile} className="flex-col gap-md" style={{ marginTop: '16px' }}>
              <div>
                <label className="text-muted" style={{ fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                  Twitter / X Handle
                </label>
                <input
                  type="text"
                  placeholder="@cryptorider"
                  value={twitterHandle}
                  onChange={(e) => setTwitterHandle(e.target.value)}
                  className="input"
                  required
                />
              </div>

              <div>
                <label className="text-muted" style={{ fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                  Followers Referensi (Diverifikasi DB/OAuth saat Klaim)
                </label>
                <input
                  type="number"
                  value={followersCount}
                  onChange={(e) => setFollowersCount(Number(e.target.value))}
                  className="input"
                  min="0"
                  required
                />
              </div>

              <button type="submit" disabled={isRegistering} className="btn-primary" style={{ justifyContent: 'center' }}>
                <ShieldCheck size={16} />
                <span>{isRegistering ? 'Menghitung On-Chain Trust Score...' : 'Simpan & Verifikasi Identitas'}</span>
              </button>
            </form>

            <div style={{ marginTop: '20px', paddingTop: '16px', borderTop: '1px solid var(--color-border)' }}>
              <h4 style={{ fontSize: '14px', fontWeight: 800, margin: '0 0 10px 0', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Globe className="text-accent" size={16} /> Web3 Native Social Graph (Farcaster & Lens)
              </h4>
              <form onSubmit={handleVerifyWeb3Social} className="flex-col gap-sm">
                <div>
                  <label className="text-muted" style={{ fontSize: '11px', display: 'block', marginBottom: '4px' }}>
                    Farcaster Username (Warpcast)
                  </label>
                  <input
                    type="text"
                    placeholder="vitalik.eth"
                    value={farcasterUsername}
                    onChange={(e) => setFarcasterUsername(e.target.value)}
                    className="input"
                    style={{ fontSize: '12px', padding: '6px 10px' }}
                  />
                </div>
                <div>
                  <label className="text-muted" style={{ fontSize: '11px', display: 'block', marginBottom: '4px' }}>
                    Lens Protocol Handle
                  </label>
                  <input
                    type="text"
                    placeholder="stani.lens"
                    value={lensHandle}
                    onChange={(e) => setLensHandle(e.target.value)}
                    className="input"
                    style={{ fontSize: '12px', padding: '6px 10px' }}
                  />
                </div>
                <button
                  type="submit"
                  disabled={isVerifyingWeb3}
                  className="btn-secondary"
                  style={{ justifyContent: 'center', fontSize: '12px', marginTop: '6px' }}
                >
                  <Sparkles size={14} />
                  <span>{isVerifyingWeb3 ? 'Menghubungkan Web3 Graph...' : 'Tautkan Farcaster & Lens'}</span>
                </button>
                {web3Feedback && (
                  <span style={{ fontSize: '11px', color: 'var(--color-accent, var(--color-text-positive))', marginTop: '4px' }}>
                    {web3Feedback}
                  </span>
                )}
              </form>
            </div>
          </div>

          <div className="bg-panel" style={{ padding: '24px', borderRadius: '12px' }}>
            <h3 style={{ fontSize: '18px', fontWeight: 800, marginTop: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Award className="text-accent" size={20} /> Kartu Reputasi KOL & Trust Score
            </h3>

            <div style={{ display: 'flex', alignItems: 'center', gap: '16px', marginTop: '16px' }}>
              <div
                style={{
                  width: '80px',
                  height: '80px',
                  borderRadius: '50%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '24px',
                  fontWeight: 900,
                  backgroundColor: tier === 'GOLD' ? 'rgba(234,179,8,0.15)' : 'rgba(59,130,246,0.15)',
                  color: tier === 'GOLD' ? '#EAB308' : 'var(--color-accent-info)',
                  border: `2px solid ${tier === 'GOLD' ? '#EAB308' : 'var(--color-accent-info)'}`,
                }}
              >
                {trustScore}
              </div>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '20px', fontWeight: 800 }}>
                    {kolProfile?.twitterHandle ? `@${kolProfile.twitterHandle}` : tr('Not Linked', 'Belum Ditautkan', '未绑定')}
                  </span>
                  {kolProfile?.isVerified && (
                    <span className="badge badge-trader" style={{ fontSize: '11px' }}>
                      <CheckCircle2 size={12} style={{ display: 'inline', marginRight: '4px' }} /> {tr('VERIFIED', 'TERVERIFIKASI', '已验证')}
                    </span>
                  )}
                </div>
                <span className="text-muted" style={{ fontSize: '12px' }}>
                  Tier: <strong style={{ color: tier === 'GOLD' ? '#EAB308' : '#94A3B8' }}>{tier}</strong> • Arkham
                  Passport Verified
                </span>

                {/* Web3 Native Badges — only shown when verified data exists */}
                <div style={{ marginTop: '8px', display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                  {kolProfile?.farcasterUsername && (
                    <span className="badge" style={{ backgroundColor: 'rgba(139,92,246,0.15)', color: 'var(--color-accent-purple)', border: '1px solid rgba(139,92,246,0.3)', fontSize: '10px' }}>
                      FC: @{kolProfile.farcasterUsername}
                    </span>
                  )}
                  {kolProfile?.lensHandle && (
                    <span className="badge" style={{ backgroundColor: 'rgba(16,185,129,0.15)', color: 'var(--color-text-positive)', border: '1px solid rgba(16,185,129,0.3)', fontSize: '10px' }}>
                      Lens: {kolProfile.lensHandle}
                    </span>
                  )}
                  {kolProfile?.paymasterEligible && (
                    <span className="badge" style={{ backgroundColor: 'rgba(255,214,0,0.15)', color: 'var(--color-accent-amber)', border: '1px solid rgba(255,214,0,0.3)', fontSize: '10px' }}>
                      Paymaster Eligible
                    </span>
                  )}
                  {kolProfile?.farcasterUsername && (
                    <span className="badge" style={{ backgroundColor: 'rgba(56,189,248,0.15)', color: 'var(--color-accent-info)', border: '1px solid rgba(56,189,248,0.3)', fontSize: '10px' }}>
                      {boosterMultiplier.toFixed(2)}x Yield Booster ({(boosterMultiplier * 4.2).toFixed(2)}% APY)
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div style={{ marginTop: '20px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <div style={{ backgroundColor: 'rgba(255,255,255,0.02)', padding: '12px', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
                <span className="text-muted" style={{ fontSize: '11px', display: 'block' }}>
                  {tr('Completed Bounty Claims', 'Klaim Bounty Selesai', '已完成赏金领取')}
                </span>
                <strong style={{ fontSize: '18px' }}>{kolProfile?.completedBounties || 0}</strong>
              </div>
              <div style={{ backgroundColor: 'rgba(255,255,255,0.02)', padding: '12px', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
                <span className="text-muted" style={{ fontSize: '11px', display: 'block' }}>
                  {tr('Total Rewards Earned', 'Total Reward Didapat', '累计获得奖励')}
                </span>
                <strong style={{ fontSize: '18px', color: '#10B981' }}>${kolProfile?.totalEarnedUsd || 0}</strong>
              </div>
              <div style={{ backgroundColor: 'rgba(255,255,255,0.02)', padding: '12px', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
                <span className="text-muted" style={{ fontSize: '11px', display: 'block' }}>
                  {tr('Airdrop Referrals', 'Referral Airdrop', '空投邀请数')}
                </span>
                <strong style={{ fontSize: '18px' }}>{referralStats.totalReferrals}</strong>
              </div>
              <div style={{ backgroundColor: 'rgba(255,255,255,0.02)', padding: '12px', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
                <span className="text-muted" style={{ fontSize: '11px', display: 'block' }}>
                  {tr('Referral Credits', 'Kredit Referral', '邀请奖励积分')}
                </span>
                <strong style={{ fontSize: '18px', color: 'var(--color-text-positive)' }}>
                  +{referralStats.totalCreditsEarned} cr
                </strong>
              </div>
              <div style={{ backgroundColor: 'rgba(255,255,255,0.02)', padding: '12px', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
                <span className="text-muted" style={{ fontSize: '11px', display: 'block' }}>
                  {tr('Signal Sales (80%)', 'Komisi Sinyal (80%)', '信号分成 (80%)')}
                </span>
                <strong style={{ fontSize: '18px', color: 'var(--color-accent-info)' }}>
                  +{creatorEarnings.signalMarketplaceCredits} cr ({creatorEarnings.signalSalesCount})
                </strong>
              </div>
              <div style={{ backgroundColor: 'rgba(255,255,255,0.02)', padding: '12px', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
                <span className="text-muted" style={{ fontSize: '11px', display: 'block' }}>
                  {tr('Total Creator Earnings', 'Total Pendapatan Kreator', '创作者总收益')}
                </span>
                <strong style={{ fontSize: '18px', color: 'var(--color-text-positive)' }}>
                  +{creatorEarnings.totalCreatorCredits} cr
                </strong>
              </div>
            </div>

            {/* Phase EY: My Referral Stats Quick Share & Recent Ledger Activity */}
            <div
              style={{
                marginTop: '14px',
                padding: '12px',
                borderRadius: '8px',
                border: '1px solid var(--color-border)',
                backgroundColor: 'rgba(255,255,255,0.02)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <div>
                  <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--color-foreground)' }}>
                    {tr('My Referral Stats', 'Statistik Referral Saya', '我的邀请统计')}
                  </div>
                  <div className="text-muted" style={{ fontSize: '11px', marginTop: '2px' }}>
                    {tr(
                      `Earn +${referralStats.bonusPerReferral} cr per verified airdrop claim via your link.`,
                      `Dapatkan +${referralStats.bonusPerReferral} cr per klaim airdrop terverifikasi via tautan Anda.`,
                      `每通过您的链接完成 1 次验证空投领取，获得 +${referralStats.bonusPerReferral} cr。`
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-pill"
                  disabled={!walletAddress}
                  onClick={() => {
                    const targetCampaignId = selectedCampaignId || campaigns[0]?.id || 'featured';
                    const shareUrl = buildAirdropReferralShareUrl({
                      campaignId: targetCampaignId,
                      referrerWallet: walletAddress,
                      siteOrigin: typeof window !== 'undefined' ? window.location.origin : 'https://pndigi.site',
                    });
                    if (typeof navigator !== 'undefined' && navigator.clipboard) {
                      navigator.clipboard.writeText(shareUrl).catch(() => {});
                    }
                    setCopiedPassportRef(true);
                    setTimeout(() => setCopiedPassportRef(false), 2200);
                  }}
                  style={{ fontSize: '11px', padding: '5px 10px' }}
                >
                  {copiedPassportRef
                    ? tr('Copied Ref Link', 'Tautan Tersalin', '已复制链接')
                    : tr(
                        `Copy Ref (+${referralStats.bonusPerReferral} cr)`,
                        `Salin Ref (+${referralStats.bonusPerReferral} cr)`,
                        `复制邀请 (+${referralStats.bonusPerReferral} cr)`
                      )}
                </button>
              </div>
              {referralStats.recentReferrals.length > 0 && (
                <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {referralStats.recentReferrals.slice(0, 5).map((item) => (
                    <div
                      key={item.id}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        fontSize: '11px',
                        paddingTop: '6px',
                        borderTop: '1px solid var(--color-border)',
                      }}
                    >
                      <span className="text-muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '72%' }}>
                        {item.campaignId}
                      </span>
                      <strong style={{ color: 'var(--color-text-positive)' }}>+{item.amount} cr</strong>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: BOUNTIES MARKETPLACE */}
      {activeTab === 'MARKET' && (() => {
        const filteredCampaigns = campaigns.filter((c) => {
          if (campaignTypeFilter === 'ALL') return true;
          const t = c.title.toLowerCase();
          if (campaignTypeFilter === 'STAKE') return t.includes('stake') || t.includes('staking') || t.includes('yield');
          if (campaignTypeFilter === 'HOLD') return t.includes('hold') || t.includes('hodl') || t.includes('loyalty');
          if (campaignTypeFilter === 'SHARE') return !t.includes('stake') && !t.includes('hold') && !t.includes('hodl');
          return true;
        });

        return (
          <div style={{ marginTop: '24px' }}>
            {/* Active Launch Filter Indicator */}
            {activeLaunchFilter && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '10px 16px',
                  backgroundColor: 'rgba(56, 189, 248, 0.1)',
                  border: '1px solid rgba(56, 189, 248, 0.3)',
                  borderRadius: '8px',
                  marginBottom: '16px',
                  fontSize: '12px',
                  color: 'var(--color-accent-info)',
                  flexWrap: 'wrap',
                  gap: '8px',
                }}
              >
                <span>
                  Memfilter kampanye untuk token ID: <code style={{ color: 'var(--color-foreground)' }}>{activeLaunchFilter.slice(0, 8)}...</code>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setActiveLaunchFilter(null);
                    fetchCampaigns();
                  }}
                  className="btn-secondary"
                  style={{ padding: '4px 10px', fontSize: '11px', color: 'var(--color-foreground)' }}
                >
                  {tr('Show All Campaigns', 'Tampilkan Semua Kampanye', '显示全部活动')} ✕
                </button>
              </div>
            )}

            {/* Category Filter Bar */}
            <div style={{ display: 'flex', gap: '8px', marginBottom: '20px', flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => setCampaignTypeFilter('ALL')}
                className={campaignTypeFilter === 'ALL' ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '6px 14px', fontSize: '12px', borderRadius: '20px' }}
              >
                {tr('All Campaigns', 'Semua Kampanye', '全部活动')} ({campaigns.length})
              </button>
              <button
                type="button"
                onClick={() => setCampaignTypeFilter('SHARE')}
                className={campaignTypeFilter === 'SHARE' ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '6px 14px', fontSize: '12px', borderRadius: '20px' }}
              >
                Share & Raid
              </button>
              <button
                type="button"
                onClick={() => setCampaignTypeFilter('HOLD')}
                className={campaignTypeFilter === 'HOLD' ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '6px 14px', fontSize: '12px', borderRadius: '20px' }}
              >
                HODL Loyalty
              </button>
              <button
                type="button"
                onClick={() => setCampaignTypeFilter('STAKE')}
                className={campaignTypeFilter === 'STAKE' ? 'btn-primary' : 'btn-secondary'}
                style={{ padding: '6px 14px', fontSize: '12px', borderRadius: '20px' }}
              >
                Liquid Staking
              </button>
            </div>

            {filteredCampaigns.length > 0 ? (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '16px' }}>
                {filteredCampaigns.map((c) => {
                  const t = c.title.toLowerCase();
                  const isStake = t.includes('stake') || t.includes('staking') || t.includes('yield');
                  const isHold = t.includes('hold') || t.includes('hodl') || t.includes('loyalty');

                  return (
                    <div key={c.id} className="bg-panel" style={{ padding: '20px', borderRadius: '12px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          <span className="badge badge-trader" style={{ fontSize: '11px' }}>
                            AKTIF ({c.currentParticipants}/{c.maxParticipants} slots)
                          </span>
                          {isStake ? (
                            <span className="badge" style={{ backgroundColor: 'rgba(34, 197, 94, 0.15)', color: '#86EFAC', border: '1px solid rgba(34, 197, 94, 0.3)', fontSize: '10px' }}>
                              Liquid Staking (4.2% APY)
                            </span>
                          ) : isHold ? (
                            <span className="badge" style={{ backgroundColor: 'rgba(168, 85, 247, 0.15)', color: 'var(--color-accent-purple)', border: '1px solid rgba(168, 85, 247, 0.3)', fontSize: '10px' }}>
                              HODL Loyalty
                            </span>
                          ) : (
                            <span className="badge" style={{ backgroundColor: 'rgba(56, 189, 248, 0.15)', color: 'var(--color-accent-info)', border: '1px solid rgba(56, 189, 248, 0.3)', fontSize: '10px' }}>
                              Share & Raid
                            </span>
                          )}
                        </div>
                        <span style={{ fontSize: '14px', fontWeight: 800, color: '#10B981', whiteSpace: 'nowrap' }}>
                          {Number(BigInt(c.rewardPerKol) / 10n ** 18n).toLocaleString()} TOKENS
                        </span>
                      </div>

                      <h3 style={{ fontSize: '16px', fontWeight: 800, margin: '12px 0 6px 0' }}>{c.title}</h3>
                      <p className="text-muted" style={{ fontSize: '13px', margin: 0 }}>
                        {isStake ? (
                          <span>
                            {tr(
                              'Stake tokens in the Yield Vault to harvest Flywheel fees + booster bonuses.',
                              'Stake token di Yield Vault untuk panen fee Flywheel + bonus booster.',
                              '在收益金库质押代币以获取 Flywheel 手续费和加成奖励。'
                            )}
                          </span>
                        ) : isHold ? (
                          <span>
                            {tr(
                              'Hold the minimum token balance in your wallet without selling during the campaign.',
                              'Pegang token minimal di wallet tanpa menjual selama periode kampanye.',
                              '在活动期间于钱包内持有最低余额且不卖出。'
                            )}
                          </span>
                        ) : (
                          <span>
                            {tr('Required official hashtag:', 'Wajib menyertakan hashtag resmi:', '必须包含官方标签：')}{' '}
                            <strong style={{ color: 'var(--color-accent-info)' }}>{c.requiredHashtag}</strong>
                            {c.requiredFollowHandle && (
                              <>
                                {' '}· Follow <strong style={{ color: 'var(--color-accent-info)' }}>{c.requiredFollowHandle}</strong>
                              </>
                            )}
                          </span>
                        )}
                      </p>

                      {c.requiresHumanityProof && (
                        <div style={{ marginTop: '8px' }}>
                          <span className="badge" style={{ backgroundColor: 'rgba(168, 85, 247, 0.15)', color: 'var(--color-accent-purple)', border: '1px solid rgba(168, 85, 247, 0.3)', fontSize: '10px' }}>
                            Sybil-Proof (World ID / Gitcoin)
                          </span>
                        </div>
                      )}

                      <div style={{ marginTop: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span className="text-muted" style={{ fontSize: '12px' }}>
                          Min. Follower: {c.minFollowers.toLocaleString()}
                        </span>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <button
                            type="button"
                            onClick={() => {
                              const shareUrl = buildAirdropReferralShareUrl({
                                campaignId: c.id,
                                referrerWallet: walletAddress,
                                siteOrigin: typeof window !== 'undefined' ? window.location.origin : 'https://pndigi.site',
                              });
                              if (typeof navigator !== 'undefined' && navigator.clipboard) {
                                navigator.clipboard.writeText(shareUrl).catch(() => {});
                              }
                              setCopiedRefCampaignId(c.id);
                              setTimeout(() => setCopiedRefCampaignId(null), 2200);
                            }}
                            className="btn-pill"
                            style={{ padding: '5px 9px', fontSize: '11px' }}
                            title={tr('Copy Airdrop Referral Link (+15 cr per verified claim)', 'Salin Link Referral Airdrop (+15 cr per klaim)', '复制空投邀请链接（每次验证奖励 +15 积分）')}
                          >
                            {copiedRefCampaignId === c.id
                              ? tr('Copied ✓', 'Tersalin ✓', '已复制 ✓')
                              : tr('Copy Ref (+15 cr)', 'Salin Ref (+15 cr)', '复制邀请 (+15 积分)')}
                          </button>
                          <button
                            onClick={() => {
                              setSelectedCampaignId(c.id);
                              setActiveTab('CLAIM');
                              checkMerkleProof(c.id);
                            }}
                            className="btn-primary"
                            style={{ padding: '6px 12px', fontSize: '12px' }}
                          >
                            {isStake ? 'Mulai Staking' : isHold ? 'Ikuti Hold Loyalty' : 'Kerjakan Bounty'}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div style={{ textAlign: 'center', padding: '36px', color: 'var(--color-muted)', backgroundColor: 'var(--color-primary)', borderRadius: '12px', border: '1px dashed var(--color-border)' }}>
                {tr(
                  'No active campaigns in this category yet. Choose another category or create a new campaign in the Creator Escrow tab!',
                  'Belum ada kampanye aktif untuk kategori ini. Pilih kategori lain atau buat kampanye baru di tab Creator Escrow!',
                  '该分类暂无活跃活动。请选择其他分类或在 Creator Escrow 标签页创建新活动！'
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* TAB 3: SUBMIT PROOF & ON-CHAIN CLAIM */}
      {activeTab === 'CLAIM' && (() => {
        const selectedCamp = campaigns.find((c) => c.id === selectedCampaignId);
        const campTitle = (selectedCamp?.title || '').toLowerCase();
        const isHold = campTitle.includes('hold') || campTitle.includes('hodl') || campTitle.includes('loyalty');
        const isStake = campTitle.includes('stake') || campTitle.includes('staking') || campTitle.includes('yield');

        const headerTitle = isHold
          ? 'Verifikasi Saldo Dompet HODL (On-Chain Check)'
          : isStake
          ? 'Aktivasi Liquid Staking & Yield Vault'
          : 'Submit Tweet URL Bukti Promosi';

        const headerSubtitle = isHold
          ? 'Sistem memeriksa saldo token langsung di dompet on-chain Anda via RPC node tanpa menjual.'
          : isStake
          ? 'Depositkan atau kunci alokasi token di liquidity vault untuk menikmati auto-compounding fee dividen.'
          : 'Tempelkan tautan tweet promosi Anda. Mesin AI Scraper akan memvalidasi hashtag dan kualitas secara otomatis.';

        return (
          <div className="grid-3" style={{ gridTemplateColumns: '1fr 1fr', marginTop: '24px', gap: '24px' }}>
            <div className="bg-panel" style={{ padding: '24px', borderRadius: '12px' }}>
              <h3 style={{ fontSize: '18px', fontWeight: 800, marginTop: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
                {isHold ? (
                  <>
                    <ShieldCheck className="text-accent" size={20} /> {headerTitle}
                  </>
                ) : isStake ? (
                  <>
                    <Zap className="text-accent" size={20} /> {headerTitle}
                  </>
                ) : (
                  <>
                    <Send className="text-accent" size={20} /> {headerTitle}
                  </>
                )}
              </h3>
              <p className="text-muted" style={{ fontSize: '13px' }}>
                {headerSubtitle}
              </p>

              <form onSubmit={handleSubmitProof} className="flex-col gap-md" style={{ marginTop: '16px' }}>
                <div>
                  <label className="text-muted" style={{ fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                    Pilih Kampanye
                  </label>
                  <select
                    value={selectedCampaignId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setSelectedCampaignId(nextId);
                      checkMerkleProof(nextId);
                    }}
                    className="input"
                  >
                    {campaigns.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.title}
                      </option>
                    ))}
                  </select>
                </div>

                {isHold ? (
                  <div
                    style={{
                      padding: '16px',
                      borderRadius: '8px',
                      backgroundColor: 'rgba(168, 85, 247, 0.08)',
                      border: '1px solid rgba(168, 85, 247, 0.25)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '12px' }}>
                      <span className="text-muted">Dompet Peserta:</span>
                      <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: '#F8FAFC' }}>
                        {walletAddress ? `${walletAddress.slice(0, 8)}...${walletAddress.slice(-6)}` : 'Notice: Belum Terhubung'}
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '12px' }}>
                      <span className="text-muted">Syarat Minimum HODL:</span>
                      <span style={{ fontWeight: 700, color: 'var(--color-accent-purple)' }}>10,000+ Tokens (Zero-Sell Period)</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px' }}>
                      <span className="text-muted">Alokasi Reward Klaim:</span>
                      <span style={{ fontWeight: 800, color: '#10B981' }}>
                        {selectedCamp ? Number(BigInt(selectedCamp.rewardPerKol) / 10n ** 18n).toLocaleString() : 0} TOKENS
                      </span>
                    </div>
                  </div>
                ) : isStake ? (
                  <div
                    style={{
                      padding: '16px',
                      borderRadius: '8px',
                      backgroundColor: 'rgba(16, 185, 129, 0.08)',
                      border: '1px solid rgba(16, 185, 129, 0.25)',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '12px' }}>
                      <span className="text-muted">Target Vault:</span>
                      <span style={{ fontWeight: 700, color: '#86EFAC' }}>Doppler Settler Yield Vault</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '12px' }}>
                      <span className="text-muted">Estimasi Hasil:</span>
                      <span style={{ fontWeight: 700, color: '#10B981' }}>4.2% Base APY + Protocol Fee Booster</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px' }}>
                      <span className="text-muted">Alokasi Reward Staker:</span>
                      <span style={{ fontWeight: 800, color: '#10B981' }}>
                        {selectedCamp ? Number(BigInt(selectedCamp.rewardPerKol) / 10n ** 18n).toLocaleString() : 0} TOKENS
                      </span>
                    </div>
                  </div>
                ) : (
                  <div>
                    <label className="text-muted" style={{ fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                      URL Bukti Tweet (X.com) — Wajib sertakan tagar: <strong style={{ color: 'var(--color-accent-info)' }}>{selectedCamp?.requiredHashtag || '#Crypto'}</strong>
                    </label>
                    <input
                      type="url"
                      placeholder="https://x.com/cryptorider/status/189283719283"
                      value={tweetProofUrl}
                      onChange={(e) => setTweetProofUrl(e.target.value)}
                      className="input"
                      required
                    />
                  </div>
                )}

                <button type="submit" disabled={isVerifyingProof} className="btn-primary" style={{ justifyContent: 'center' }}>
                  <CheckCircle2 size={16} />
                  <span>
                    {isVerifyingProof
                      ? 'Memverifikasi...'
                      : isHold
                      ? 'Verifikasi Saldo On-Chain'
                      : isStake
                      ? 'Stake & Aktifkan Vault'
                      : 'Verifikasi Tweet & Audit AI'}
                  </span>
                </button>
              </form>

            {verificationFeedback && (
              <div
                style={{
                  marginTop: '16px',
                  padding: '12px',
                  borderRadius: '8px',
                  backgroundColor:
                    verificationFeedback.includes('TERVERIFIKASI') ||
                    verificationFeedback.includes('STAKING VAULT AKTIF')
                      ? 'rgba(16,185,129,0.1)'
                      : 'rgba(239,68,68,0.1)',
                  border: `1px solid ${
                    verificationFeedback.includes('TERVERIFIKASI') ||
                    verificationFeedback.includes('STAKING VAULT AKTIF')
                      ? '#10B981'
                      : '#EF4444'
                  }`,
                  fontSize: '13px',
                }}
              >
                {verificationFeedback}
              </div>
            )}

            {aiAuditResult && (
              <div
                style={{
                  marginTop: '12px',
                  padding: '12px',
                  borderRadius: '8px',
                  backgroundColor: 'rgba(255,255,255,0.02)',
                  border: '1px solid var(--color-border)',
                  fontSize: '12px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <span className="text-muted">AI Tweet Quality Score:</span>
                  <strong style={{ color: aiAuditResult.passedQualityGate ? '#10B981' : '#EF4444' }}>
                    {aiAuditResult.qualityScore}/100 ({aiAuditResult.sentiment})
                  </strong>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span className="text-muted">Anti-Bot & Spam Filter:</span>
                  <span style={{ color: aiAuditResult.isSpamOrBot ? '#EF4444' : '#10B981', fontWeight: 700 }}>
                    {aiAuditResult.isSpamOrBot ? 'Alert: BOT / SPAM' : '✓ LOLOS FILTER'}
                  </span>
                </div>
              </div>
            )}
          </div>

          <div className="bg-panel" style={{ padding: '24px', borderRadius: '12px' }}>
            <h3 style={{ fontSize: '18px', fontWeight: 800, marginTop: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Lock className="text-accent" size={20} /> Klaim Reward On-Chain (Merkle Proof)
            </h3>
            <p className="text-muted" style={{ fontSize: '13px' }}>
              {tr(
                'Once your tweet is verified, claim your reward tokens directly from the smart contract',
                'Setelah tweet terverifikasi, klaim token reward Anda langsung dari smart contract',
                '推文验证通过后，直接从智能合约领取您的奖励代币'
              )}{' '}
              <code>BondingCurveLaunchpad.sol</code>.
            </p>

            <div style={{ marginTop: '16px', backgroundColor: 'rgba(255,255,255,0.02)', padding: '16px', borderRadius: '8px', border: '1px solid var(--color-border)' }}>
              <span className="text-muted" style={{ fontSize: '12px', display: 'block' }}>Status Kelayakan Dompet:</span>
              <strong style={{ fontSize: '16px', color: merkleProofData?.isClaimed ? '#3B82F6' : merkleProofData?.isEligible ? '#10B981' : '#F59E0B' }}>
                {merkleProofData?.isClaimed
                  ? 'Sudah Diklaim On-Chain (Settled)'
                  : merkleProofData?.isEligible
                  ? 'OK: Terdaftar di Merkle Tree'
                  : tr('No Verified Claims Yet', 'Belum Ada Klaim Terverifikasi', '暂无已验证领取')}
              </strong>

              <div style={{ marginTop: '12px' }}>
                <span className="text-muted" style={{ fontSize: '11px', display: 'block' }}>Merkle Root Kampanye:</span>
                <code style={{ fontSize: '11px', color: '#94A3B8', wordBreak: 'break-all' }}>
                  {merkleProofData?.merkleRoot || '0x0000000000000000000000000000000000000000000000000000000000000000'}
                </code>
              </div>
            </div>

            {/* LayerZero & Chainlink CCIP Cross-Chain Claim Options */}
            <div style={{ marginTop: '16px' }}>
              <span className="text-muted" style={{ fontSize: '11px', display: 'block', marginBottom: '6px' }}>
                Pilih Jaringan Klaim (LayerZero v2 & Chainlink CCIP):
              </span>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => setClaimDestination('BASE')}
                  className={claimDestination === 'BASE' ? 'btn-primary' : 'btn-secondary'}
                  style={{ flex: 1, padding: '6px', fontSize: '11px', justifyContent: 'center' }}
                >
                  Base (Direct)
                </button>
                <button
                  type="button"
                  disabled
                  className="btn-secondary"
                  style={{ flex: 1, padding: '6px', fontSize: '11px', justifyContent: 'center', opacity: 0.45, cursor: 'not-allowed' }}
                  title="LayerZero/CCIP cross-chain claim relay belum aktif di live contract — gunakan Base (Direct)."
                >
                  Arbitrum (Soon)
                </button>
                <button
                  type="button"
                  disabled
                  className="btn-secondary"
                  style={{ flex: 1, padding: '6px', fontSize: '11px', justifyContent: 'center', opacity: 0.45, cursor: 'not-allowed' }}
                  title="LayerZero/CCIP cross-chain claim relay belum aktif di live contract — gunakan Base (Direct)."
                >
                  Optimism (Soon)
                </button>
              </div>
            </div>

            {/* ERC-4337 Gasless Claim Sponsorship Toggle */}
            <div
              style={{
                marginTop: '16px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '12px',
                background: 'rgba(0, 230, 118, 0.05)',
                borderRadius: '8px',
                border: '1px solid rgba(0, 230, 118, 0.2)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Zap size={18} color="var(--color-accent, var(--color-text-positive))" />
                <div>
                  <div style={{ fontWeight: 800, fontSize: '12px', color: 'var(--color-accent, var(--color-text-positive))' }}>
                    ERC-4337 Gasless Claim (Simulation Harness)
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--color-muted)' }}>
                    Preview tanda tangan Paymaster EIP-191 — matikan toggle ini untuk klaim langsung on-chain via MetaMask.
                  </div>
                </div>
              </div>
              <input
                type="checkbox"
                checked={isGaslessClaim}
                onChange={(e) => setIsGaslessClaim(e.target.checked)}
                style={{ transform: 'scale(1.2)', cursor: 'pointer' }}
              />
            </div>

            <div style={{ marginTop: '20px' }}>
              <button
                onClick={handleClaimOnChain}
                disabled={isClaimingOnChain || !merkleProofData?.isEligible || merkleProofData?.isClaimed}
                className="btn-primary"
                style={{ width: '100%', justifyContent: 'center' }}
              >
                <Coins size={16} />
                <span>
                  {(() => {
                    const formattedReward = (() => {
                      try {
                        if (merkleProofData?.tokenAmount && BigInt(merkleProofData.tokenAmount) > 0n) {
                          return Number(BigInt(merkleProofData.tokenAmount) / 10n ** 18n).toLocaleString();
                        }
                      } catch { /* fallback */ }
                      return '1,000';
                    })();
                    if (isClaimingOnChain) return 'Memproses On-Chain...';
                    if (merkleProofData?.isClaimed) return 'OK: Reward Sudah Diklaim';
                    if (isGaslessClaim) return `Simulasi Klaim ${formattedReward} Token (Gasless)`;
                    if (merkleProofData?.chain?.toLowerCase().includes('robinhood') || campTitle.includes('noir')) {
                      return `Klaim ${formattedReward} Token Reward (Robinhood L2)`;
                    }
                    if (claimDestination === 'BASE') return `Klaim ${formattedReward} Token Reward (Base)`;
                    return `Klaim ${formattedReward} Token ke ${claimDestination} (via LayerZero)`;
                  })()}
                </span>
              </button>
            </div>

            {claimFeedback && (
              <div style={{ marginTop: '16px', padding: '12px', borderRadius: '8px', backgroundColor: 'rgba(16,185,129,0.1)', border: '1px solid #10B981', fontSize: '13px' }}>
                {claimFeedback}
              </div>
            )}
          </div>
        </div>
      );
    })()}

      {/* TAB 4: CREATOR ESCROW MANAGER */}
      {activeTab === 'CREATOR' && (
        <div className="bg-panel" style={{ maxWidth: '600px', margin: '24px auto 0 auto', padding: '24px', borderRadius: '12px' }}>
          <h3 style={{ fontSize: '18px', fontWeight: 800, marginTop: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Flame className="text-accent" size={20} /> {tr('Create Token Marketing Bounty Campaign', 'Buat Kampanye Promosi Marketing Token', '创建代币营销赏金活动')}
          </h3>
          <p className="text-muted" style={{ fontSize: '13px' }}>
            Kunci alokasi token promosi untuk merekrut KOL. Sistem akan memverifikasi tweet promosi dan menghasilkan Merkle root secara otomatis.
          </p>

          {/* DeFi Liquid Staking Yield Section */}
          <div
            style={{
              marginTop: '16px',
              padding: '16px',
              borderRadius: '8px',
              background: 'rgba(255, 214, 0, 0.05)',
              border: '1px solid rgba(255, 214, 0, 0.2)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Sparkles size={18} color="var(--color-accent-amber)" />
                <div>
                  <div style={{ fontWeight: 800, fontSize: '13px', color: 'var(--color-accent-amber)' }}>
                    DeFi Liquid Staking Yield (180-Day Lockup)
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--color-muted)' }}>
                    Alirkan likuiditas 24 ETH yang terkunci ke stETH pool (4.2% APY) untuk yield komunitas.
                  </div>
                </div>
              </div>
              <span style={{ fontWeight: 800, color: 'var(--color-accent, var(--color-text-positive))', fontSize: '12px' }}>
                AKTIF (4.2% APY)
              </span>
            </div>
          </div>

          {/* Chainlink Automation / Gelato Keeper Section */}
          <div
            style={{
              marginTop: '12px',
              padding: '16px',
              borderRadius: '8px',
              background: 'rgba(0, 230, 118, 0.05)',
              border: '1px solid rgba(0, 230, 118, 0.2)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Clock size={18} color="var(--color-accent, var(--color-text-positive))" />
                <div>
                  <div style={{ fontWeight: 800, fontSize: '13px', color: 'var(--color-accent, var(--color-text-positive))' }}>
                    Auto-Compound Keeper: 7-Day Cycle
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--color-muted)' }}>
                    Yield dipanen otomatis tiap 7 hari oleh Chainlink Automation / Gelato Keeper tanpa gas admin.
                  </div>
                </div>
              </div>
              <span className="badge badge-trader" style={{ fontSize: '11px' }}>
                KEEPER AKTIF
              </span>
            </div>
          </div>

          <form onSubmit={handleCreateCampaign} className="flex-col gap-md" style={{ marginTop: '16px' }}>
            <div>
              <label className="text-muted" style={{ fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                Judul Kampanye
              </label>
              <input
                type="text"
                placeholder="Degen Moon Global X Raid"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                className="input"
                required
              />
            </div>

            <div>
              <label className="text-muted" style={{ fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                Wajib Hashtag
              </label>
              <input
                type="text"
                placeholder="#DegenMoon"
                value={newHashtag}
                onChange={(e) => setNewHashtag(e.target.value)}
                className="input"
                required
              />
            </div>

            <div>
              <label className="text-muted" style={{ fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                {tr('Required X/Twitter Follow (Optional)', 'Wajib Follow Akun X/Twitter (Opsional)', '必关注 X/Twitter 账号（可选）')}
              </label>
              <input
                type="text"
                placeholder="@poolnet_xyz"
                value={newFollowHandle}
                onChange={(e) => setNewFollowHandle(e.target.value)}
                className="input"
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <div>
                <label className="text-muted" style={{ fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                  Reward per KOL (Tokens)
                </label>
                <input
                  type="number"
                  value={newReward}
                  onChange={(e) => setNewReward(e.target.value)}
                  className="input"
                  min="1"
                  required
                />
              </div>

              <div>
                <label className="text-muted" style={{ fontSize: '12px', display: 'block', marginBottom: '6px' }}>
                  Min. Followers KOL
                </label>
                <input
                  type="number"
                  value={newMinFollowers}
                  onChange={(e) => setNewMinFollowers(Number(e.target.value))}
                  className="input"
                  min="0"
                  required
                />
              </div>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '12px',
                background: 'rgba(168, 85, 247, 0.05)',
                borderRadius: '8px',
                border: '1px solid rgba(168, 85, 247, 0.2)',
              }}
            >
              <div>
                <div style={{ fontWeight: 700, fontSize: '12px', color: 'var(--color-accent-purple)' }}>
                  Sybil Resistance (World ID & Gitcoin Passport)
                </div>
                <div style={{ fontSize: '11px', color: 'var(--color-muted)' }}>
                  Wajibkan Proof-of-Humanity ZK-proof untuk mencegah bot multi-akun.
                </div>
              </div>
              <input
                type="checkbox"
                checked={requiresHumanityProof}
                onChange={(e) => setRequiresHumanityProof(e.target.checked)}
                style={{ width: '16px', height: '16px', cursor: 'pointer' }}
              />
            </div>

            <button type="submit" className="btn-primary" style={{ justifyContent: 'center' }}>
              <Flame size={16} />
              <span>Kunci Escrow & Luncurkan Kampanye</span>
            </button>
          </form>

          {creatorFeedback && (
            <div style={{ marginTop: '16px', padding: '12px', borderRadius: '8px', backgroundColor: 'rgba(16,185,129,0.1)', border: '1px solid #10B981', fontSize: '13px' }}>
              {creatorFeedback}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
