'use client';

import React, { useEffect, useState } from 'react';
import { ShieldCheck, KeyRound, ChevronDown, ChevronUp } from 'lucide-react';
import { EVM_DEX_CHAINS, ensureEvmNetwork, formatApiErrorMessage } from '@packages/launchpad/web3-provider';
import { useLocale } from '../context/LocaleContext';

interface SessionAllowancePanelProps {
  isConnected: boolean;
}

interface ActiveDelegationSummary {
  delegateAddress: string;
  chainId: number;
  planId: string;
  effectiveDailySpendCapUsd: number;
  expiresAtIso: string;
  allowedActions: string[];
  digest: string;
  recoveredSigner: string;
  signatureVerified: boolean;
  signedAt: string;
  isExpired?: boolean;
}

export function SessionAllowancePanel({ isConnected }: SessionAllowancePanelProps) {
  const { tr } = useLocale();
  const [expanded, setExpanded] = useState(false);
  const [selectedChainId, setSelectedChainId] = useState<number>(8453);
  const [delegateAddress, setDelegateAddress] = useState('');
  const [dailyCapUsd, setDailyCapUsd] = useState(250);
  const [expiryDays, setExpiryDays] = useState(7);
  const [allowSwap, setAllowSwap] = useState(true);
  const [allowMint, setAllowMint] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [signingEip712, setSigningEip712] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [activeDelegation, setActiveDelegation] = useState<ActiveDelegationSummary | null>(null);
  const [preparedData, setPreparedData] = useState<{
    requestBody: Record<string, unknown>;
    eip712TypedData: any;
    signatureVerified?: boolean;
  } | null>(null);
  const [resultMsg, setResultMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isConnected) {
      setActiveDelegation(null);
      return;
    }
    let cancelled = false;
    fetch('/api/agent/session-allowance', { method: 'GET', credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!cancelled && json?.success && json?.data?.activeDelegation) {
          setActiveDelegation(json.data.activeDelegation as ActiveDelegationSummary);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isConnected]);

  const handleValidateAllowance = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isConnected) {
      setResultMsg(
        tr(
          'Auth: Connect your MetaMask wallet first.',
          'Auth: Hubungkan dompet MetaMask terlebih dahulu.',
          'Auth: 请先连接 MetaMask 钱包。'
        )
      );
      return;
    }
    const actions: Array<'SWAP_DEX' | 'MINT_NFT'> = [];
    if (allowSwap) actions.push('SWAP_DEX');
    if (allowMint) actions.push('MINT_NFT');
    if (actions.length === 0) {
      setResultMsg(
        tr(
          'Notice: Select at least one allowed action (SWAP_DEX or MINT_NFT).',
          'Notice: Pilih minimal satu izin aksi (SWAP_DEX atau MINT_NFT).',
          'Notice: 请至少选择一项允许的操作（SWAP_DEX 或 MINT_NFT）。'
        )
      );
      return;
    }

    setSubmitting(true);
    setResultMsg(null);
    try {
      const expiresAtIso = new Date(
        Date.now() + Math.max(1, Math.min(30, expiryDays)) * 24 * 60 * 60 * 1000
      ).toISOString();
      const requestBody = {
        ...(delegateAddress.trim() ? { delegateAddress: delegateAddress.trim() } : {}),
        chainId: selectedChainId,
        dailySpendCapUsd: dailyCapUsd,
        expiresAtIso,
        allowedContracts: actions.includes('SWAP_DEX')
          ? ['0x0000000000001fF3684f28c67538d4D072C22734']
          : [],
        allowedActions: actions,
      };
      const res = await fetch('/api/agent/session-allowance', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        setResultMsg(`Notice: ${json?.error || `HTTP ${res.status}`}`);
        return;
      }
      const d = json.data;
      if (d?.eip712TypedData) {
        setPreparedData({
          requestBody,
          eip712TypedData: d.eip712TypedData,
          signatureVerified: Boolean(d.signatureVerified),
        });
      }
      setResultMsg(
        tr(
          `OK: ${d.standard} spec validated (Tier ${d.planId} · Cap $${d.effectiveDailySpendCapUsd}/day · Valid until ${new Date(d.expiresAtIso).toLocaleDateString()} · 0% Custody).`,
          `OK: Spec ${d.standard} tervalidasi (Tier ${d.planId} · Cap $${d.effectiveDailySpendCapUsd}/hari · Berlaku s/d ${new Date(d.expiresAtIso).toLocaleDateString()} · 0% Custody).`,
          `OK: ${d.standard} 规范已验证（等级 ${d.planId} · 日限额 $${d.effectiveDailySpendCapUsd} · 有效期至 ${new Date(d.expiresAtIso).toLocaleDateString()} · 0% 托管）。`
        )
      );
    } catch (err: any) {
      setResultMsg(`Notice: ${err?.message || 'Network error'}`);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSignEip712 = async () => {
    if (!preparedData?.eip712TypedData || typeof window === 'undefined' || !(window as any).ethereum) {
      setResultMsg(
        tr(
          'Notice: MetaMask not detected for EIP-712 signing.',
          'Notice: MetaMask tidak terdeteksi untuk tanda tangan EIP-712.',
          'Notice: 未检测到用于 EIP-712 签名的 MetaMask。'
        )
      );
      return;
    }
    setSigningEip712(true);
    try {
      const targetChain = Number(preparedData.eip712TypedData?.domain?.chainId || selectedChainId);
      const netCheck = await ensureEvmNetwork(targetChain);
      if (!netCheck.success) {
        setResultMsg(
          `Notice: ${netCheck.error || `Please switch MetaMask to chain ${targetChain} before signing EIP-712.`}`
        );
        return;
      }
      const eth = (window as any).ethereum;
      const accounts: string[] = await eth.request({ method: 'eth_requestAccounts' });
      const activeAccount = accounts?.[0];
      if (!activeAccount) {
        setResultMsg(
          tr(
            'Notice: No active MetaMask account found.',
            'Notice: Tidak ada akun MetaMask aktif.',
            'Notice: 未找到活跃的 MetaMask 账户。'
          )
        );
        return;
      }
      const td = preparedData.eip712TypedData;
      const payload = JSON.stringify({
        types: {
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
          ],
          ...td.types,
        },
        primaryType: td.primaryType,
        domain: td.domain,
        message: td.message,
      });
      const signature: string = await eth.request({
        method: 'eth_signTypedData_v4',
        params: [activeAccount, payload],
      });
      const verifyRes = await fetch('/api/agent/session-allowance', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...preparedData.requestBody,
          nonce: td.message.nonce,
          signature,
        }),
      });
      const verifyJson = await verifyRes.json().catch(() => ({}));
      if (!verifyRes.ok || !verifyJson?.success) {
        setResultMsg(`Notice: ${formatApiErrorMessage(verifyJson?.error, `HTTP ${verifyRes.status}`)}`);
        return;
      }
      const d = verifyJson.data;
      setPreparedData((prev) => (prev ? { ...prev, signatureVerified: true } : prev));
      setActiveDelegation({
        delegateAddress: String(d?.delegateAddress || ''),
        chainId: Number(d?.chainId || selectedChainId),
        planId: String(d?.planId || 'FREE'),
        effectiveDailySpendCapUsd: Number(d?.effectiveDailySpendCapUsd || dailyCapUsd),
        expiresAtIso: String(d?.expiresAtIso || ''),
        allowedActions: Array.isArray(d?.allowedActions) ? d.allowedActions : [],
        digest: String(td.digest || ''),
        recoveredSigner: String(d?.recoveredSigner || activeAccount),
        signatureVerified: true,
        signedAt: new Date().toISOString(),
        isExpired: false,
      });
      setResultMsg(
        tr(
          `OK: EIP-712 Delegation cryptographically verified (Signer ${String(d?.recoveredSigner || activeAccount).slice(0, 10)}... · Digest ${String(td.digest || '').slice(0, 14)}...).`,
          `OK: EIP-712 Delegation terverifikasi kriptografis (Signer ${String(d?.recoveredSigner || activeAccount).slice(0, 10)}... · Digest ${String(td.digest || '').slice(0, 14)}...).`,
          `OK: EIP-712 委托已通过加密验证（签名者 ${String(d?.recoveredSigner || activeAccount).slice(0, 10)}... · 摘要 ${String(td.digest || '').slice(0, 14)}...）。`
        )
      );
    } catch (err: any) {
      setResultMsg(`Notice: ${err?.message || 'EIP-712 signing cancelled'}`);
    } finally {
      setSigningEip712(false);
    }
  };

  const handleRevokeDelegation = async () => {
    setRevoking(true);
    setResultMsg(null);
    try {
      const res = await fetch('/api/agent/session-allowance', {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) {
        setResultMsg(`Notice: ${json?.error || `HTTP ${res.status}`}`);
        return;
      }
      setActiveDelegation(null);
      setPreparedData(null);
      setResultMsg(
        tr(
          'OK: Active EIP-712 Session Allowance revoked immediately.',
          'OK: Delegasi EIP-712 aktif berhasil dicabut segera.',
          'OK: 已立即撤销活跃的 EIP-712 会话委托。'
        )
      );
    } catch (err: any) {
      setResultMsg(`Notice: ${err?.message || 'Revoke error'}`);
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div
      className="bg-panel"
      style={{
        border: '1px solid var(--color-border)',
        borderRadius: '10px',
        padding: '14px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <KeyRound size={15} color="var(--color-accent-info)" />
          <span style={{ fontSize: '13px', fontWeight: 800, color: 'var(--color-foreground)' }}>
            {tr(
              'ERC-7715 Non-Custodial Session Allowance (Semi-Auto DEX Guard)',
              'ERC-7715 Non-Custodial Session Allowance (Semi-Auto DEX Guard)',
              'ERC-7715 非托管会话额度（半自动 DEX 护栏）'
            )}
          </span>
          <span
            style={{
              fontSize: '9px',
              fontWeight: 800,
              padding: '2px 6px',
              borderRadius: '4px',
              background: 'rgba(16, 185, 129, 0.14)',
              color: 'var(--color-text-positive)',
            }}
          >
            <ShieldCheck size={10} style={{ display: 'inline', marginRight: '3px', verticalAlign: 'middle' }} />
            {tr('Zero Private Keys · Max 30 Days', 'Zero Private Keys · Max 30 Hari', '零私钥 · 最长 30 天')}
          </span>
        </div>

        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="btn-secondary"
          style={{ padding: '4px 9px', fontSize: '11px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
        >
          {expanded ? (
            <>
              {tr('Close', 'Tutup', '收起')} <ChevronUp size={12} />
            </>
          ) : (
            <>
              {tr('Configure Allowance', 'Atur Allowance', '配置额度')} <ChevronDown size={12} />
            </>
          )}
        </button>
      </div>

      {activeDelegation && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px',
            flexWrap: 'wrap',
            padding: '7px 10px',
            borderRadius: '8px',
            border: '1px solid var(--color-border)',
            background: activeDelegation.isExpired ? 'rgba(245, 158, 11, 0.08)' : 'rgba(16, 185, 129, 0.08)',
            fontSize: '11px',
          }}
        >
          <span style={{ fontWeight: 700, color: activeDelegation.isExpired ? '#FBBF24' : 'var(--color-text-positive)' }}>
            {activeDelegation.isExpired
              ? tr('Expired EIP-712 Delegation', 'Delegasi EIP-712 Kedaluwarsa', 'EIP-712 委托已过期')
              : tr('Active Verified EIP-712 Delegation', 'Delegasi EIP-712 Terverifikasi Aktif', '已验证的活跃 EIP-712 委托')}
          </span>
          <span className="text-muted" style={{ fontFamily: 'var(--font-mono)', fontSize: '10px' }}>
            Chain {activeDelegation.chainId} · Cap ${activeDelegation.effectiveDailySpendCapUsd}/d · Digest{' '}
            {activeDelegation.digest.slice(0, 12)}...
          </span>
          <button
            type="button"
            disabled={revoking}
            onClick={() => void handleRevokeDelegation()}
            className="btn-secondary"
            style={{
              padding: '3px 8px',
              fontSize: '10px',
              borderColor: 'rgba(239, 68, 68, 0.45)',
              color: 'var(--color-destructive)',
            }}
          >
            {revoking
              ? tr('Revoking...', 'Mencabut...', '撤销中...')
              : tr('Revoke Delegation', 'Cabut Delegasi', '撤销委托')}
          </button>
        </div>
      )}

      {expanded && (
        <form onSubmit={handleValidateAllowance} style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '8px' }}>
            <div className="flex-col gap-xs">
              <label style={{ fontSize: '10px', fontWeight: 700, color: 'var(--color-muted)' }}>
                {tr('EVM Network (6 Chains)', 'Jaringan EVM (6 Chain)', 'EVM 网络（6 条链）')}
              </label>
              <select
                aria-label="Session Allowance EVM Chain"
                value={selectedChainId}
                onChange={(e) => {
                  setSelectedChainId(Number(e.target.value) || 8453);
                  setPreparedData(null);
                }}
                className="input"
                style={{ padding: '6px 8px', fontSize: '11px', fontWeight: 700 }}
              >
                {Object.values(EVM_DEX_CHAINS).map((c) => (
                  <option key={c.chainId} value={c.chainId}>
                    {c.name} ({c.chainId})
                  </option>
                ))}
              </select>
            </div>
            <div className="flex-col gap-xs">
              <label style={{ fontSize: '10px', fontWeight: 700, color: 'var(--color-muted)' }}>
                {tr(
                  'Public Delegate Address (Optional — Defaults to Your Wallet)',
                  'Public Delegate Address (Opsional — Default Wallet Anda)',
                  '公开委托地址（可选 — 默认您的钱包）'
                )}
              </label>
              <input
                type="text"
                placeholder={tr(
                  '0x... (Public address only, never private key)',
                  '0x... (Hanya alamat publik, bukan private key)',
                  '0x...（仅限公钥地址，切勿输入私钥）'
                )}
                value={delegateAddress}
                onChange={(e) => {
                  setDelegateAddress(e.target.value);
                  setPreparedData(null);
                }}
                className="input"
                style={{ padding: '6px 8px', fontSize: '11px', fontFamily: 'var(--font-mono)' }}
              />
            </div>
            <div className="flex-col gap-xs">
              <label style={{ fontSize: '10px', fontWeight: 700, color: 'var(--color-muted)' }}>
                {tr(
                  'Daily Spend Cap ($ USD · Tier Clamped)',
                  'Daily Spend Cap ($ USD · Clamped ke Tier)',
                  '每日支出限额（$ USD · 按等级封顶）'
                )}
              </label>
              <input
                type="number"
                min={10}
                max={25000}
                value={dailyCapUsd}
                onChange={(e) => {
                  setDailyCapUsd(Math.max(10, Number(e.target.value) || 100));
                  setPreparedData(null);
                }}
                className="input"
                style={{ padding: '6px 8px', fontSize: '11px', fontFamily: 'var(--font-mono)' }}
              />
            </div>
            <div className="flex-col gap-xs">
              <label style={{ fontSize: '10px', fontWeight: 700, color: 'var(--color-muted)' }}>
                {tr('Validity (1 – 30 Days)', 'Masa Berlaku (1 – 30 Hari)', '有效期（1 – 30 天）')}
              </label>
              <input
                type="number"
                min={1}
                max={30}
                value={expiryDays}
                onChange={(e) => {
                  setExpiryDays(Math.max(1, Math.min(30, Number(e.target.value) || 7)));
                  setPreparedData(null);
                }}
                className="input"
                style={{ padding: '6px 8px', fontSize: '11px', fontFamily: 'var(--font-mono)' }}
              />
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
            <div style={{ display: 'flex', gap: '12px', fontSize: '11px', color: 'var(--color-muted)' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={allowSwap}
                  onChange={(e) => {
                    setAllowSwap(e.target.checked);
                    setPreparedData(null);
                  }}
                />
                SWAP_DEX (0x Base AllowanceHolder)
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={allowMint}
                  onChange={(e) => {
                    setAllowMint(e.target.checked);
                    setPreparedData(null);
                  }}
                />
                MINT_NFT (Agent Pass)
              </label>
            </div>
            <button type="submit" disabled={submitting || !isConnected} className="btn-primary" style={{ padding: '6px 12px', fontSize: '11px' }}>
              {submitting
                ? tr('Validating...', 'Memvalidasi...', '验证中...')
                : tr('Validate & Prepare ERC-7715 Spec', 'Validasi & Siapkan Spec ERC-7715', '验证并生成 ERC-7715 规范')}
            </button>
          </div>
        </form>
      )}

      {preparedData && !preparedData.signatureVerified && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span className="text-muted" style={{ fontSize: '10px', fontFamily: 'var(--font-mono)' }}>
            EIP-712 Digest: {String(preparedData.eip712TypedData?.digest || '').slice(0, 18)}...
          </span>
          <button
            type="button"
            disabled={signingEip712}
            onClick={() => void handleSignEip712()}
            className="btn-secondary"
            style={{ padding: '5px 12px', fontSize: '11px' }}
          >
            {signingEip712
              ? tr('Signing EIP-712...', 'Menandatangani EIP-712...', '正在签名 EIP-712...')
              : tr('Sign EIP-712 Delegation via MetaMask', 'Sign EIP-712 Delegation via MetaMask', '通过 MetaMask 签署 EIP-712 委托')}
          </button>
        </div>
      )}

      {resultMsg && (
        <div style={{ fontSize: '11px', color: resultMsg.startsWith('OK:') ? 'var(--color-text-positive)' : '#FBBF24' }}>
          {resultMsg}
        </div>
      )}
    </div>
  );
}
