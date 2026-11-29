import {
  BinanceExecutionDbAdapter,
  BinanceSpotClient,
  RealBinanceSpotClient,
  TradeIntentRecord,
  BinanceOrderResponse,
} from './binance-order-worker';
import { BinanceCredentialVault } from '../../../packages/trading/binance-vault';
import { BinanceKeyPermissions } from '../../../packages/shared/types/domain';

export interface ReconciliationResult {
  reconciled: boolean;
  status: string;
  disposition?: 'SETTLED' | 'QUARANTINE' | 'IN_FLIGHT';
  missCount?: number;
  exchangeOrderId?: string;
  error?: string;
}

export interface BinanceReconciliationWorkerOptions {
  staleThresholdMs?: number;
}

/**
 * BinanceReconciliationWorker
 *
 * Dedicated worker for crash recovery and state reconciliation of trade intents.
 * Strictly queries exchange state using `origClientOrderId` (idempotencyKey).
 * Invariant: NEVER submits new orders (`newOrder` is never invoked).
 * Invariant: Settle confirmed fills and terminal states atomically via `recordOrderFill()`.
 * Invariant: Preserves partial fill quantities in `orders` upon cancellation or expiration.
 * Invariant: Repeated -2013 (Order not found) strictly retains EXECUTING in QUARANTINE disposition.
 */
export class BinanceReconciliationWorker {
  private readonly staleThresholdMs: number;
  private readonly intentMutexMap: Map<string, Promise<void>> = new Map();
  private readonly missCountMap: Map<string, number> = new Map();
  private isShuttingDown: boolean = false;
  private activeReconcilingCount: number = 0;

  constructor(
    private readonly db: BinanceExecutionDbAdapter,
    private readonly masterKeyHex: string,
    private readonly isTestnet: boolean = true,
    private readonly clientFactory?: (
      creds: { apiKey: string; secretKey: string },
      isTestnet: boolean
    ) => BinanceSpotClient,
    options?: BinanceReconciliationWorkerOptions
  ) {
    this.staleThresholdMs = options?.staleThresholdMs ?? 120_000; // 2 minutes default
  }

  /**
   * Signals the worker to halt gracefully at the next safe boundary.
   * In-flight or unprocessed intents remain EXECUTING without being failed.
   */
  public requestShutdown(): void {
    this.isShuttingDown = true;
  }

  /**
   * Returns true if a graceful shutdown has been requested.
   */
  public isShutdownRequested(): boolean {
    return this.isShuttingDown;
  }

  /**
   * Returns current observation miss count for an intent ID
   */
  public getMissCount(intentId: string): number {
    return this.missCountMap.get(intentId) || 0;
  }

  /**
   * Resets observation miss count for an intent ID
   */
  public resetMissCount(intentId: string): void {
    this.missCountMap.delete(intentId);
  }

  /**
   * Returns number of intents currently being actively reconciled.
   */
  public getActiveCount(): number {
    return this.activeReconcilingCount;
  }

  /**
   * Sweeps and reconciles all stale EXECUTING intents.
   */
  public async reconcileStaleIntents(
    customThresholdMs?: number
  ): Promise<{ reconciledCount: number; errors: any[] }> {
    const threshold = customThresholdMs ?? this.staleThresholdMs;
    const staleIntents = await this.db.getStaleExecutingIntents(threshold);

    let reconciledCount = 0;
    const errors: any[] = [];

    for (const intent of staleIntents) {
      if (this.isShuttingDown) {
        console.warn(
          `[BinanceReconciliationWorker] Graceful shutdown requested; halting stale intent sweep early. Remaining intents retain EXECUTING.`
        );
        break;
      }

      try {
        const result = await this.reconcileSingleIntent(intent);
        if (result.reconciled) {
          reconciledCount++;
        }
      } catch (err: any) {
        errors.push({ intentId: intent.id, error: err?.message || String(err) });
      }
    }

    return { reconciledCount, errors };
  }

  /**
   * Reconciles a single trade intent against exchange state.
   * Single-process serialized via local mutex on intent.id.
   */
  public async reconcileSingleIntent(
    intent: TradeIntentRecord
  ): Promise<ReconciliationResult> {
    // Acquire per-intent mutex to prevent concurrent runs on same intent in this process
    const currentMutex = this.intentMutexMap.get(intent.id) || Promise.resolve();
    let releaseMutex!: () => void;
    const nextMutex = new Promise<void>((resolve) => {
      releaseMutex = resolve;
    });
    this.intentMutexMap.set(intent.id, nextMutex);

    await currentMutex;
    this.activeReconcilingCount++;
    try {
      return await this.executeReconciliation(intent);
    } finally {
      this.activeReconcilingCount--;
      releaseMutex();
      if (this.intentMutexMap.get(intent.id) === nextMutex) {
        this.intentMutexMap.delete(intent.id);
      }
    }
  }

  private async executeReconciliation(
    intent: TradeIntentRecord
  ): Promise<ReconciliationResult> {
    // 1. Terminal State Check: If intent is already terminal, no-op
    if (intent.status && intent.status !== 'EXECUTING') {
      return { reconciled: true, status: intent.status };
    }

    let apiKey = '';
    let secretKey = '';

    try {
      // 2. Fetch Binance credentials for user
      const creds = await this.db.getBinanceCredentials(intent.userId);
      if (!creds || creds.isActive === false) {
        console.warn(`[BinanceReconciliationWorker] User ${intent.userId} has no active credentials; retaining EXECUTING under QUARANTINE (zero-execution unconfirmed)`);
        await this.db.createAuditLog(
          intent.userId,
          'BINANCE_RECONCILIATION_CREDENTIALS_UNAVAILABLE',
          intent.id,
          'Reconciliation: User has no active Binance API credentials registered. Retaining EXECUTING — zero-execution unconfirmed.'
        );
        return { reconciled: false, status: 'EXECUTING', disposition: 'QUARANTINE', error: 'BINANCE_CREDS_NOT_FOUND' };
      }

      // 3. Validate permissions (Fail-closed on withdrawal permission)
      const permissions: BinanceKeyPermissions = creds.permissions || {
        read: true,
        trade: true,
        withdraw: false,
      };
      try {
        BinanceCredentialVault.validatePermissions(permissions);
      } catch (permErr: any) {
        console.warn(`[BinanceReconciliationWorker] Key permissions invalid for user ${intent.userId}: ${permErr.message}; retaining EXECUTING under QUARANTINE`);
        await this.db.createAuditLog(
          intent.userId,
          'BINANCE_RECONCILIATION_SECURITY_REJECTION',
          intent.id,
          this.sanitizeMessage(permErr.message)
        );
        return { reconciled: false, status: 'EXECUTING', disposition: 'QUARANTINE', error: permErr.message };
      }

      // 4. Decrypt credentials with audit logging
      const apiKeyPayload = this.normalizePayload(creds.encryptedApiKey, creds.iv, creds.authTag);
      const secretKeyPayload = this.normalizePayload(creds.encryptedSecretKey, creds.iv, creds.authTag);

      apiKey = await BinanceCredentialVault.decrypt(
        apiKeyPayload,
        this.masterKeyHex,
        intent.userId,
        creds.id,
        this.db
      );
      secretKey = await BinanceCredentialVault.decrypt(
        secretKeyPayload,
        this.masterKeyHex,
        intent.userId,
        creds.id,
        this.db
      );

      // 5. Instantiate Binance Client strictly for querying
      const client = this.clientFactory
        ? this.clientFactory({ apiKey, secretKey }, this.isTestnet)
        : new RealBinanceSpotClient({ apiKey, secretKey, isTestnet: this.isTestnet });

      const normalizedSymbol = intent.symbol.replace('/', '').toUpperCase();

      // 6. Query exchange status using origClientOrderId (NEVER calls newOrder)
      let queriedOrder: BinanceOrderResponse | null = null;
      try {
        queriedOrder = await client.getOrder(normalizedSymbol, intent.idempotencyKey);
      } catch (queryErr: any) {
        const cleanErr = this.sanitizeMessage(queryErr?.message || 'Query error', apiKey, secretKey);
        console.warn(
          `[BinanceReconciliationWorker] Query error during reconciliation for ${intent.id}:`,
          cleanErr
        );
        // On network/server error, retain EXECUTING for next sweep
        return { reconciled: false, status: 'EXECUTING', error: cleanErr };
      }

      // 7. Process Exchange Status Responses

      // CASE A: FILLED — Settle atomically via recordOrderFill
      if (queriedOrder && queriedOrder.status === 'FILLED') {
        const executedQty =
          typeof queriedOrder.executedQty === 'string'
            ? parseFloat(queriedOrder.executedQty)
            : queriedOrder.executedQty;
        const cummulativeQuoteQty =
          typeof queriedOrder.cummulativeQuoteQty === 'string'
            ? parseFloat(queriedOrder.cummulativeQuoteQty)
            : queriedOrder.cummulativeQuoteQty || executedQty * (intent.price || 1.0);

        await this.db.recordOrderFill({
          intentId: intent.id,
          exchangeOrderId: String(queriedOrder.orderId),
          symbol: intent.symbol,
          status: 'FILLED',
          executedQty,
          cummulativeQuoteQty,
          audit: {
            actorId: intent.userId,
            action: 'BINANCE_ORDER_RECONCILED',
            reason: `Reconciliation: Order recovered via origClientOrderId ${intent.idempotencyKey}, Binance Order ID: ${queriedOrder.orderId}`,
          },
        });

        this.missCountMap.delete(intent.id);
        console.log(
          `[BinanceReconciliationWorker] Intent ${intent.id} reconciled as EXECUTED (orderId: ${queriedOrder.orderId})`
        );
        return {
          reconciled: true,
          status: 'EXECUTED',
          disposition: 'SETTLED',
          exchangeOrderId: String(queriedOrder.orderId),
        };
      }

      // CASE B: PARTIALLY_FILLED — Record cumulative fill snapshot, retain EXECUTING
      if (queriedOrder && queriedOrder.status === 'PARTIALLY_FILLED') {
        const executedQty =
          typeof queriedOrder.executedQty === 'string'
            ? parseFloat(queriedOrder.executedQty)
            : queriedOrder.executedQty;
        const cummulativeQuoteQty =
          typeof queriedOrder.cummulativeQuoteQty === 'string'
            ? parseFloat(queriedOrder.cummulativeQuoteQty)
            : queriedOrder.cummulativeQuoteQty || executedQty * (intent.price || 1.0);

        await this.db.recordOrderFill({
          intentId: intent.id,
          exchangeOrderId: String(queriedOrder.orderId),
          symbol: intent.symbol,
          status: 'PARTIALLY_FILLED',
          executedQty,
          cummulativeQuoteQty,
          audit: {
            actorId: intent.userId,
            action: 'BINANCE_ORDER_PARTIAL_FILL_SNAPSHOT',
            reason: `Reconciliation: PARTIALLY_FILLED snapshot recorded (executedQty=${executedQty}) — retaining EXECUTING`,
          },
        });

        this.missCountMap.delete(intent.id);
        console.log(
          `[BinanceReconciliationWorker] Intent ${intent.id} PARTIALLY_FILLED snapshot recorded — retaining EXECUTING`
        );
        return {
          reconciled: false,
          status: 'EXECUTING',
          disposition: 'IN_FLIGHT',
          exchangeOrderId: String(queriedOrder.orderId),
        };
      }

      // CASE C: NEW — Order open on exchange matching engine, not yet filled
      if (queriedOrder && queriedOrder.status === 'NEW') {
        this.missCountMap.delete(intent.id);
        console.log(
          `[BinanceReconciliationWorker] Intent ${intent.id} has exchange status NEW (open order) — retaining EXECUTING`
        );
        return {
          reconciled: false,
          status: 'EXECUTING',
          disposition: 'IN_FLIGHT',
          exchangeOrderId: String(queriedOrder.orderId),
        };
      }

      // CASE D: CANCELED / EXPIRED — Settle as CANCELLED, preserve partial fill in orders if executedQty > 0
      if (
        queriedOrder &&
        (queriedOrder.status === 'CANCELED' || queriedOrder.status === 'EXPIRED')
      ) {
        const executedQty =
          typeof queriedOrder.executedQty === 'string'
            ? parseFloat(queriedOrder.executedQty)
            : queriedOrder.executedQty || 0;
        const cummulativeQuoteQty =
          typeof queriedOrder.cummulativeQuoteQty === 'string'
            ? parseFloat(queriedOrder.cummulativeQuoteQty)
            : queriedOrder.cummulativeQuoteQty || executedQty * (intent.price || 1.0);

        await this.db.recordOrderFill({
          intentId: intent.id,
          exchangeOrderId: String(queriedOrder.orderId),
          symbol: intent.symbol,
          status: queriedOrder.status,
          executedQty,
          cummulativeQuoteQty,
          audit: {
            actorId: intent.userId,
            action: 'BINANCE_ORDER_CANCELLED',
            reason: `Reconciliation: Order was ${queriedOrder.status} on exchange (executedQty: ${executedQty})`,
          },
        });

        this.missCountMap.delete(intent.id);
        console.log(
          `[BinanceReconciliationWorker] Intent ${intent.id} settled as CANCELLED (executedQty: ${executedQty})`
        );
        return {
          reconciled: true,
          status: 'CANCELLED',
          disposition: 'SETTLED',
          exchangeOrderId: String(queriedOrder.orderId),
        };
      }

      // CASE E: REJECTED on exchange
      if (queriedOrder && queriedOrder.status === 'REJECTED') {
        await this.db.recordOrderFill({
          intentId: intent.id,
          exchangeOrderId: String(queriedOrder.orderId),
          symbol: intent.symbol,
          status: 'REJECTED',
          executedQty: 0,
          cummulativeQuoteQty: 0,
          audit: {
            actorId: intent.userId,
            action: 'BINANCE_ORDER_FAILED',
            reason: `Reconciliation: Order was REJECTED on exchange`,
          },
        });

        this.missCountMap.delete(intent.id);
        return {
          reconciled: true,
          status: 'FAILED',
          disposition: 'SETTLED',
          exchangeOrderId: String(queriedOrder.orderId),
        };
      }

      // CASE F: -2013 / null (Order not found on exchange)
      // CRITICAL INVARIANT (Gate 3B.5R / Safety Correction):
      // Repeated -2013 NEVER automatically transitions to FAILED or CANCELLED!
      // In-flight network delays, engine registration latency, or replication lag mean -2013 alone is not proof of zero-dispatch.
      // The intent strictly remains in EXECUTING with disposition QUARANTINE.
      // Attempt counts are strictly for observability, metrics, and sweep backoff, NOT for finalization.
      const currentMisses = (this.missCountMap.get(intent.id) || 0) + 1;
      this.missCountMap.set(intent.id, currentMisses);

      const quarantineMsg = `Reconciliation disposition QUARANTINE (observation sweep ${currentMisses}): Order not found on exchange (-2013). Retaining EXECUTING. Zero-execution unconfirmed; never auto-finalizing as FAILED/CANCELLED.`;
      console.warn(`[BinanceReconciliationWorker] Intent ${intent.id}: ${quarantineMsg}`);

      await this.db.createAuditLog(
        intent.userId,
        'BINANCE_ORDER_QUARANTINED',
        intent.id,
        quarantineMsg
      );

      return {
        reconciled: false,
        status: 'EXECUTING',
        disposition: 'QUARANTINE',
        missCount: currentMisses,
        error: 'ORDER_NOT_FOUND_QUARANTINE',
      };

    } catch (err: any) {
      const cleanErr = this.sanitizeMessage(
        err?.message || 'Reconciliation exception',
        apiKey,
        secretKey
      );
      console.error(
        `[BinanceReconciliationWorker] Stale reconciliation exception for ${intent.id}:`,
        cleanErr
      );
      // Invariant: Retain EXECUTING on unhandled exception during reconciliation
      return { reconciled: false, status: 'EXECUTING', error: cleanErr };
    }
  }

  private normalizePayload(payload: any, iv?: string, authTag?: string): any {
    if (typeof payload === 'string') {
      try {
        return JSON.parse(payload);
      } catch {
        if (iv && authTag) {
          return { encryptedData: payload, iv, authTag };
        }
        return payload;
      }
    }
    return payload;
  }

  private sanitizeMessage(msg: string, apiKey?: string, secretKey?: string): string {
    let sanitized = msg;
    if (apiKey && apiKey.length > 4) {
      sanitized = sanitized.replaceAll(apiKey, `***${apiKey.slice(-4)}`);
    }
    if (secretKey && secretKey.length > 4) {
      sanitized = sanitized.replaceAll(secretKey, `***${secretKey.slice(-4)}`);
    }
    return sanitized;
  }
}

/**
 * Manual entrypoint for on-demand reconciliation sweep.
 * Ensures the worker is only executed via explicit caller invocation
 * (e.g. CLI, scheduled task, or admin trigger), never automatically on module import.
 */
export async function runManualReconciliationSweep(
  db: BinanceExecutionDbAdapter,
  masterKeyHex: string,
  isTestnet: boolean = true,
  clientFactory?: (
    creds: { apiKey: string; secretKey: string },
    isTestnet: boolean
  ) => BinanceSpotClient,
  options?: BinanceReconciliationWorkerOptions
): Promise<{ reconciledCount: number; errors: any[] }> {
  const worker = new BinanceReconciliationWorker(
    db,
    masterKeyHex,
    isTestnet,
    clientFactory,
    options
  );
  return await worker.reconcileStaleIntents();
}
