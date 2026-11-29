// ============================================================================
// KILL SWITCH ADMIN CLIENT — UI Governance, Dual-Control & SSOT Reconciliation
// ============================================================================
//
// Invariants (MASTER_PROMPT.md & SSOT.md):
// 1. PostgreSQL is the operational SSOT. UI never fabricates state from local guesses.
// 2. Strict Dual-Control is mandatory: UI pre-validates dualControlRequestId and
//    rejects unilateral mutations before network dispatch.
// 3. Notification visibility: UI strictly distinguishes DELIVERED, DEGRADED, and
//    SKIPPED notificationStatus states from the backend response.
// 4. Fail-closed reconciliation: If a client network timeout occurs after POST dispatch,
//    UI executes GET reconciliation against PostgreSQL SSOT to determine true state.
// ============================================================================

export interface KillSwitchToggleParams {
  currentActive: boolean;
  reason: string;
  dualControlRequestId: string;
  fetchFn?: typeof fetch;
}

export interface KillSwitchToggleResult {
  success: boolean;
  isNowActive: boolean;
  notificationStatus?: 'DELIVERED' | 'DEGRADED' | 'SKIPPED';
  feedbackMessage: string;
  reconciled?: boolean;
  error?: string;
}

export async function executeKillSwitchToggle(
  params: KillSwitchToggleParams
): Promise<KillSwitchToggleResult> {
  const { currentActive, reason, dualControlRequestId, fetchFn = fetch } = params;

  // 1. Mandatory UI Guard: dualControlRequestId must not be empty or whitespace
  const trimmedRequestId = dualControlRequestId?.trim();
  if (!trimmedRequestId) {
    return {
      success: false,
      isNowActive: currentActive, // Preserve current state, do not mutate locally
      feedbackMessage:
        '❌ Dual-Control Error: Approval Request ID wajib diisi. Mutasi Kill Switch memerlukan persetujuan dual-control yang sah.',
      error: 'DUAL_CONTROL_REQUIRED',
    };
  }

  const action = currentActive ? 'DEACTIVATE' : 'ACTIVATE';
  const targetScope = 'GLOBAL';

  try {
    const res = await fetchFn('/api/admin/kill-switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action,
        scope: targetScope,
        reason,
        dualControlRequestId: trimmedRequestId,
      }),
    });

    const json = await res.json().catch(() => null);

    if (!res.ok || !json?.success) {
      const errorMsg = json?.error?.message || json?.error?.code || `HTTP ${res.status}`;
      return {
        success: false,
        isNowActive: currentActive, // On failure, preserve current state
        feedbackMessage: `❌ Kill Switch Failed: ${errorMsg}`,
        error: errorMsg,
      };
    }

    const data = json.data;
    // Strictly derive new state from backend response (SSOT), never guess from local state
    const isNowActive = data?.isActive ?? (data?.status === 'ACTIVATED');
    const notificationStatus = data?.notificationStatus as 'DELIVERED' | 'DEGRADED' | 'SKIPPED' | undefined;
    const warning = data?.warning;

    let feedbackMessage = '';
    if (notificationStatus === 'DELIVERED') {
      feedbackMessage = isNowActive
        ? `🚨 GLOBAL KILL SWITCH ACTIVATED! Reason: "${reason}" • Persisted to PostgreSQL SSOT & Redis notification delivered.`
        : '✅ Global Kill Switch Deactivated. Persisted to PostgreSQL SSOT & Redis notification delivered.';
    } else if (notificationStatus === 'DEGRADED') {
      feedbackMessage = isNowActive
        ? `⚠️ GLOBAL KILL SWITCH ACTIVATED! Persisted to PostgreSQL SSOT, but Redis notification DEGRADED (${warning || 'Propagation impaired'}).`
        : `⚠️ Global Kill Switch Deactivated! Persisted to PostgreSQL SSOT, but Redis notification DEGRADED (${warning || 'Propagation impaired'}).`;
    } else if (notificationStatus === 'SKIPPED') {
      feedbackMessage = isNowActive
        ? `ℹ️ GLOBAL KILL SWITCH ACTIVATED! Persisted to PostgreSQL SSOT (Redis notification SKIPPED).`
        : 'ℹ️ Global Kill Switch Deactivated. Persisted to PostgreSQL SSOT (Redis notification SKIPPED).';
    } else {
      feedbackMessage = isNowActive
        ? `🚨 GLOBAL KILL SWITCH ACTIVATED! Persisted to PostgreSQL SSOT.`
        : '✅ Global Kill Switch Deactivated. Persisted to PostgreSQL SSOT.';
    }

    return {
      success: true,
      isNowActive,
      notificationStatus,
      feedbackMessage,
    };
  } catch (err: any) {
    const errMsg = err?.message || 'Server error';
    const isTimeoutOrNetwork =
      errMsg.includes('timeout') ||
      errMsg.includes('timed out') ||
      errMsg.includes('abort') ||
      errMsg.includes('NetworkError') ||
      errMsg.includes('Failed to fetch');

    if (isTimeoutOrNetwork) {
      // Client timeout after PostgreSQL commit -> GET reconciliation against PostgreSQL SSOT
      try {
        const reconcileRes = await fetchFn('/api/admin/kill-switch');
        const reconcileJson = await reconcileRes.json().catch(() => null);
        if (reconcileRes.ok && reconcileJson?.success && reconcileJson?.data) {
          const actualHalted = Boolean(reconcileJson.data.isGlobalHalted);
          return {
            success: false,
            isNowActive: actualHalted,
            reconciled: true,
            feedbackMessage: `⚠️ Network Timeout during Kill Switch mutation. Reconciled with PostgreSQL SSOT: State is ${
              actualHalted ? 'ACTIVE (HALTED)' : 'NORMAL (ONLINE)'
            }. Verify audit log before retrying.`,
            error: errMsg,
          };
        }
      } catch (recErr) {
        // Fallback if reconciliation also fails
      }
    }

    return {
      success: false,
      isNowActive: currentActive,
      feedbackMessage: `❌ Kill Switch Failed: ${errMsg}`,
      error: errMsg,
    };
  }
}
