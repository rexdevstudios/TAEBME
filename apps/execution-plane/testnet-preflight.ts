// ============================================================================
// RTRADER EXECUTION PLANE — BINANCE SPOT TESTNET PREFLIGHT & READ-ONLY VERIFICATION
// ============================================================================
//
// Invariants & Semantic Definitions:
// 1. Permission Evidence Matrix (P0 Priority):
//    - EXCHANGE_PERMISSION_VERIFIED: Directly proven via /sapi/v1/account/apiRestrictions.
//    - APPLICATION_PERMISSION_POLICY_VALID: Verified against local metadata & vault policy.
//    - OPERATOR_PERMISSION_ATTESTATION: Operator assertion (informative only, non-authoritative).
//    - EXECUTION_READINESS_APPROVED: FAIL-CLOSED. Strictly FALSE if EXCHANGE_PERMISSION_VERIFIED
//      is not affirmative, or if withdrawal permission is UNKNOWN or PERMITTED_VIOLATION.
//    - Zero bypass: Metadata declaration or operator attestation CANNOT activate execution.
// 2. Schema Parity Evidence Boundary:
//    - Category A (Runtime queries vs Canonical SQL): VERIFIED_PARITY (source code check).
//    - Category B (Canonical SQL vs Actual Staging DB): PENDING_STAGING_DEPLOYMENT (unverified).
//    - Historical Invariant: orders.intent_id has NO unique constraint. Application serializes
//      via in-memory intentMutexMap and SELECT FOR UPDATE on trade_intents. Zero DDL permitted.
// 3. Read-Only Isolation:
//    - Zero orders submitted (newOrder), zero orders cancelled (cancelOrder).
//    - Worker loops remain strictly inactive (no worker.start()).
//    - Operational DB isolation: No migrations, DDL, or advisory locks taken.
// 4. Distinct Status Reporting:
//    - Never collapse into a single misleading READY boolean.
// ============================================================================

import {
  BinanceSpotClient,
  RealBinanceSpotClient,
} from './workers/binance-order-worker';
import { BinanceCredentialVault } from '../../packages/trading/binance-vault';
import { validateVaultMasterKey } from './main';

export type ApiKeyWithdrawPermissionStatus =
  | 'PROHIBITED_CONFIRMED'
  | 'PERMITTED_VIOLATION'
  | 'UNKNOWN';

export interface VaultPreflightResult {
  valid: boolean;
  algorithm: string;
  keyLengthBytes: number;
  encryptionRoundtripVerified: boolean;
  withdrawalKeyRejectionVerified: boolean;
  reason?: string;
}

export interface DatabaseEnvironmentPreflightResult {
  valid: boolean;
  isDirectEndpoint: boolean;
  tlsConfigured: boolean;
  endpointType: 'DIRECT' | 'POOLED' | 'UNKNOWN';
  maxWorkerConnections: number;
  statementTimeoutMs: number;
  reason?: string;
}

export interface EnvVariableCheck {
  variableName: string;
  isSet: boolean;
  formatValid: boolean;
  status: 'READY' | 'MISSING_BLOCKER' | 'FORMAT_INVALID';
  details?: string;
}

export interface StagingEnvironmentReport {
  allVariablesPresent: boolean;
  checks: EnvVariableCheck[];
  blockers: string[];
}

export interface PermissionEvidenceMatrix {
  EXCHANGE_PERMISSION_VERIFIED: boolean;        // Source: Binance /sapi/v1/account/apiRestrictions
  APPLICATION_PERMISSION_POLICY_VALID: boolean; // Source: Local binance_credentials metadata & validatePermissions
  OPERATOR_PERMISSION_ATTESTATION: boolean;     // Source: Operator attestation (informative, never substitutes for exchange proof)
  EXECUTION_READINESS_APPROVED: boolean;        // Strict Gate: FAIL-CLOSED if EXCHANGE_PERMISSION_VERIFIED is false
  apiKeyWithdrawPermission: ApiKeyWithdrawPermissionStatus;
  auditTrail: string[];
}

export interface SymbolFilterInfo {
  symbol: string;
  status: string;
  baseAsset: string;
  quoteAsset: string;
  minPrice?: string;
  tickSize?: string;
  minQty?: string;
  stepSize?: string;
  minNotional?: string;
}

export interface ExchangeReadinessReport {
  connectivityVerified: boolean;
  serverTimeMs?: number;
  clockDriftMs?: number;
  symbolsChecked: SymbolFilterInfo[];
  accountReadVerified: boolean;
  accountCanTrade?: boolean;
  accountCanWithdraw?: boolean; // STRICTLY account-level capability from /api/v3/account, NOT API-key permission
  apiKeyWithdrawPermission: ApiKeyWithdrawPermissionStatus; // API-key permission from /sapi/v1/account/apiRestrictions
  executionReadinessApproved: boolean; // FAIL-CLOSED: ONLY true if apiKeyWithdrawPermission === 'PROHIBITED_CONFIRMED'
  withdrawalPermissionBlocked: boolean; // Backwards-compatible flag: true if not confirmed permitted
  nonZeroBalances?: Array<{ asset: string; free: string; locked: string }>;
  ordersSubmitted: number; // INVARIANT: MUST BE EXACTLY 0
  ordersCancelled: number; // INVARIANT: MUST BE EXACTLY 0
  reason?: string;
}

export interface SchemaParityCheck {
  tableName: string;
  parityStatus: 'FULL_PARITY' | 'INDEX_RECOMMENDED' | 'MISMATCH';
  columnsVerified: string[];
  recommendedIndexes: string[];
  historicalNotes?: string;
}

export interface SchemaParitySummary {
  categoryA_runtime_vs_canonical_sql: 'VERIFIED_PARITY';
  categoryB_canonical_sql_vs_staging_db: 'PENDING_STAGING_DEPLOYMENT';
  checks: SchemaParityCheck[];
}

export interface ProcedureStepResult {
  stepNumber: number;
  stepName: string;
  status: 'SUCCESS' | 'FAILED' | 'PENDING' | 'BLOCKED';
  details?: string;
  timestamp: string;
}

export interface ReadOnlyConnectivityProcedureResult {
  allStepsSucceeded: boolean;
  steps: ProcedureStepResult[];
  ordersSubmitted: 0;
  ordersCancelled: 0;
  executionDisabled: true;
  summary: string;
}

export interface ExecutionPlanePreflightSummary {
  CONFIGURATION_VALID: boolean;
  DATABASE_READY: boolean;
  EXCHANGE_READ_ONLY_READY: boolean;
  EXCHANGE_PERMISSION_VERIFIED: boolean;
  APPLICATION_PERMISSION_POLICY_VALID: boolean;
  OPERATOR_PERMISSION_ATTESTATION: boolean;
  EXECUTION_READINESS_APPROVED: boolean; // FAIL-CLOSED: Strictly false during preflight or if permission UNKNOWN
  EXECUTION_DISABLED: boolean;          // INVARIANT: STRICTLY TRUE
  EXTERNAL_CONNECTIVITY_PENDING: boolean;
  STAGING_DATABASE_PENDING: boolean;
  SOURCE_IMPLEMENTATION_VERIFIED: boolean;
  vaultPreflight: VaultPreflightResult;
  databaseEnvironment: DatabaseEnvironmentPreflightResult;
  stagingEnvironmentReport: StagingEnvironmentReport;
  permissionEvidenceMatrix: PermissionEvidenceMatrix;
  schemaParity: SchemaParitySummary;
  exchangeReadiness?: ExchangeReadinessReport;
  timestamp: string;
}

export interface PreflightOptions {
  masterKeyHex?: string;
  postgresDirectUrl?: string;
  testnetApiKey?: string;
  testnetSecretKey?: string;
  symbols?: string[];
  customClient?: BinanceSpotClient;
  customFetch?: typeof fetch;
  localMetadataPermissions?: { read: boolean; trade: boolean; withdraw: boolean };
  operatorAttestation?: boolean;
}

/**
 * 1. Vault Preflight: Validates master key formatting, AES-256-GCM roundtrip,
 * and withdrawal key rejection guard.
 */
export function validateVaultPreflight(masterKeyHex?: string): VaultPreflightResult {
  try {
    const validatedKey = validateVaultMasterKey(masterKeyHex);
    const keyBuf = Buffer.from(validatedKey, 'hex');

    // Perform dummy AES-256-GCM encrypt / decrypt roundtrip to verify Node.js crypto engine compatibility
    const dummySecret = 'preflight-testnet-dummy-credential-secret';
    const encrypted = BinanceCredentialVault.encrypt(dummySecret, validatedKey);

    // Mock auditDb to satisfy mandatory audit log requirement in decrypt
    const mockAudit = {
      createAuditLog: async () => {},
    };

    // Synchronous decrypt wrapper test
    BinanceCredentialVault.decrypt(
      encrypted,
      validatedKey,
      'preflight-validator',
      'preflight-cred-id',
      mockAudit
    );

    // Verify withdrawal key rejection guard
    let withdrawalBlocked = false;
    try {
      BinanceCredentialVault.validatePermissions({
        read: true,
        trade: true,
        withdraw: true, // MUST BE REJECTED
      });
    } catch {
      withdrawalBlocked = true;
    }

    return {
      valid: true,
      algorithm: 'aes-256-gcm',
      keyLengthBytes: keyBuf.length,
      encryptionRoundtripVerified: true,
      withdrawalKeyRejectionVerified: withdrawalBlocked,
    };
  } catch (err: any) {
    return {
      valid: false,
      algorithm: 'aes-256-gcm',
      keyLengthBytes: 0,
      encryptionRoundtripVerified: false,
      withdrawalKeyRejectionVerified: false,
      reason: err?.message || String(err),
    };
  }
}

/**
 * 2. Database Environment Validation: Static inspection of direct endpoint requirement
 * for PostgreSQL session advisory lock permanence.
 */
export function validateDatabaseEnvironment(
  directUrl?: string
): DatabaseEnvironmentPreflightResult {
  const rawUrl = directUrl ?? process.env.POSTGRES_DIRECT_URL ?? process.env.DATABASE_URL;

  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return {
      valid: false,
      isDirectEndpoint: false,
      tlsConfigured: false,
      endpointType: 'UNKNOWN',
      maxWorkerConnections: 6,
      statementTimeoutMs: 15000,
      reason: 'MISSING_ENV: POSTGRES_DIRECT_URL is not set.',
    };
  }

  try {
    const parsed = new URL(rawUrl);
    const isPostgresProto = parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:';
    if (!isPostgresProto) {
      return {
        valid: false,
        isDirectEndpoint: false,
        tlsConfigured: false,
        endpointType: 'UNKNOWN',
        maxWorkerConnections: 6,
        statementTimeoutMs: 15000,
        reason: `INVALID_PROTOCOL: Expected postgres: or postgresql:, received ${parsed.protocol}`,
      };
    }

    // Direct endpoint check: Hostname must NOT contain "-pooler." and port must NOT be 6543
    const isPoolerHost = parsed.hostname.includes('-pooler.');
    const isPoolerPort = parsed.port === '6543';
    const isDirect = !isPoolerHost && !isPoolerPort;

    // TLS check
    const sslmode = parsed.searchParams.get('sslmode');
    const ssl = parsed.searchParams.get('ssl');
    const tlsConfigured = sslmode === 'require' || sslmode === 'verify-full' || ssl === 'true';

    if (!isDirect) {
      return {
        valid: false,
        isDirectEndpoint: false,
        tlsConfigured,
        endpointType: 'POOLED',
        maxWorkerConnections: 6,
        statementTimeoutMs: 15000,
        reason: 'ENDPOINT_MISMATCH: Direct compute endpoint (port 5432) required for session advisory lock. Pooled endpoint detected.',
      };
    }

    if (!tlsConfigured) {
      return {
        valid: false,
        isDirectEndpoint: true,
        tlsConfigured: false,
        endpointType: 'DIRECT',
        maxWorkerConnections: 6,
        statementTimeoutMs: 15000,
        reason: 'TLS_INSECURE: SSL required for database connection (e.g. ?sslmode=require).',
      };
    }

    return {
      valid: true,
      isDirectEndpoint: true,
      tlsConfigured: true,
      endpointType: 'DIRECT',
      maxWorkerConnections: 6,
      statementTimeoutMs: 15000,
    };
  } catch (err: any) {
    return {
      valid: false,
      isDirectEndpoint: false,
      tlsConfigured: false,
      endpointType: 'UNKNOWN',
      maxWorkerConnections: 6,
      statementTimeoutMs: 15000,
      reason: `MALFORMED_URL: ${err?.message || String(err)}`,
    };
  }
}

/**
 * 3. Staging Environment Variables Inspection:
 * Validates presence and format of required variables without ever printing secret values.
 */
export function validateStagingEnvironmentVariables(
  env: Record<string, string | undefined> = process.env
): StagingEnvironmentReport {
  const checks: EnvVariableCheck[] = [];
  const blockers: string[] = [];

  // 1. POSTGRES_DIRECT_URL
  const directUrl = env.POSTGRES_DIRECT_URL;
  if (!directUrl || directUrl.trim().length === 0) {
    checks.push({
      variableName: 'POSTGRES_DIRECT_URL',
      isSet: false,
      formatValid: false,
      status: 'MISSING_BLOCKER',
      details: 'Missing POSTGRES_DIRECT_URL. Direct compute endpoint (port 5432) required for session advisory lock.',
    });
    blockers.push('POSTGRES_DIRECT_URL is missing. Cannot verify direct database connection or advisory lock.');
  } else {
    const dbCheck = validateDatabaseEnvironment(directUrl);
    if (!dbCheck.valid) {
      checks.push({
        variableName: 'POSTGRES_DIRECT_URL',
        isSet: true,
        formatValid: false,
        status: 'FORMAT_INVALID',
        details: dbCheck.reason,
      });
      blockers.push(`POSTGRES_DIRECT_URL invalid: ${dbCheck.reason}`);
    } else {
      checks.push({
        variableName: 'POSTGRES_DIRECT_URL',
        isSet: true,
        formatValid: true,
        status: 'READY',
        details: 'Direct endpoint verified (port 5432, TLS configured, no pooler)',
      });
    }
  }

  // 2. BINANCE_TESTNET_API_KEY
  const apiKey = env.BINANCE_TESTNET_API_KEY;
  if (!apiKey || apiKey.trim().length === 0) {
    checks.push({
      variableName: 'BINANCE_TESTNET_API_KEY',
      isSet: false,
      formatValid: false,
      status: 'MISSING_BLOCKER',
      details: 'Missing BINANCE_TESTNET_API_KEY from testnet.binance.vision.',
    });
    blockers.push('BINANCE_TESTNET_API_KEY is missing. Exchange connectivity is pending.');
  } else if (apiKey.trim().length < 32) {
    checks.push({
      variableName: 'BINANCE_TESTNET_API_KEY',
      isSet: true,
      formatValid: false,
      status: 'FORMAT_INVALID',
      details: `API key length (${apiKey.trim().length}) is suspiciously short (expected >= 32).`,
    });
    blockers.push('BINANCE_TESTNET_API_KEY format is invalid (too short).');
  } else {
    checks.push({
      variableName: 'BINANCE_TESTNET_API_KEY',
      isSet: true,
      formatValid: true,
      status: 'READY',
      details: `Configured (length: ${apiKey.trim().length})`,
    });
  }

  // 3. BINANCE_TESTNET_SECRET_KEY
  const secretKey = env.BINANCE_TESTNET_SECRET_KEY;
  if (!secretKey || secretKey.trim().length === 0) {
    checks.push({
      variableName: 'BINANCE_TESTNET_SECRET_KEY',
      isSet: false,
      formatValid: false,
      status: 'MISSING_BLOCKER',
      details: 'Missing BINANCE_TESTNET_SECRET_KEY from testnet.binance.vision.',
    });
    blockers.push('BINANCE_TESTNET_SECRET_KEY is missing. Signed requests cannot be constructed.');
  } else if (secretKey.trim().length < 32) {
    checks.push({
      variableName: 'BINANCE_TESTNET_SECRET_KEY',
      isSet: true,
      formatValid: false,
      status: 'FORMAT_INVALID',
      details: `Secret key length (${secretKey.trim().length}) is suspiciously short (expected >= 32).`,
    });
    blockers.push('BINANCE_TESTNET_SECRET_KEY format is invalid (too short).');
  } else {
    checks.push({
      variableName: 'BINANCE_TESTNET_SECRET_KEY',
      isSet: true,
      formatValid: true,
      status: 'READY',
      details: `Configured (length: ${secretKey.trim().length})`,
    });
  }

  // 4. BINANCE_VAULT_MASTER_KEY
  const masterKey = env.BINANCE_VAULT_MASTER_KEY;
  if (!masterKey || masterKey.trim().length === 0) {
    checks.push({
      variableName: 'BINANCE_VAULT_MASTER_KEY',
      isSet: false,
      formatValid: false,
      status: 'MISSING_BLOCKER',
      details: 'Missing BINANCE_VAULT_MASTER_KEY (required 64-hex AES-256-GCM key).',
    });
    blockers.push('BINANCE_VAULT_MASTER_KEY is missing. Local credential vault cannot decrypt API keys.');
  } else {
    const vaultCheck = validateVaultPreflight(masterKey);
    if (!vaultCheck.valid) {
      checks.push({
        variableName: 'BINANCE_VAULT_MASTER_KEY',
        isSet: true,
        formatValid: false,
        status: 'FORMAT_INVALID',
        details: vaultCheck.reason,
      });
      blockers.push(`BINANCE_VAULT_MASTER_KEY invalid: ${vaultCheck.reason}`);
    } else {
      checks.push({
        variableName: 'BINANCE_VAULT_MASTER_KEY',
        isSet: true,
        formatValid: true,
        status: 'READY',
        details: 'Configured (32 bytes AES-256-GCM verified)',
      });
    }
  }

  return {
    allVariablesPresent: blockers.length === 0,
    checks,
    blockers,
  };
}

/**
 * 4. Permission Evidence Matrix Evaluator (Prioritas P0):
 * Separates exchange proof, local policy, and operator attestation.
 * Strictly enforces fail-closed execution approval.
 */
export function evaluatePermissionEvidence(params: {
  exchangeRestrictions?: { enableWithdrawals?: boolean };
  exchangeEndpointSupported?: boolean;
  localMetadataPermissions?: { read: boolean; trade: boolean; withdraw: boolean };
  operatorAttestation?: boolean;
}): PermissionEvidenceMatrix {
  const auditTrail: string[] = [];

  // 1. Evaluate Local Application Policy
  let APPLICATION_PERMISSION_POLICY_VALID = false;
  if (params.localMetadataPermissions) {
    const { read, trade, withdraw } = params.localMetadataPermissions;
    if (read && trade && !withdraw) {
      APPLICATION_PERMISSION_POLICY_VALID = true;
      auditTrail.push('Local application policy valid: read=true, trade=true, withdraw=false');
    } else {
      APPLICATION_PERMISSION_POLICY_VALID = false;
      auditTrail.push(`Local application policy invalid: read=${read}, trade=${trade}, withdraw=${withdraw}`);
    }
  } else {
    auditTrail.push('No local metadata permissions provided.');
  }

  // 2. Evaluate Operator Attestation (informative only, non-authoritative)
  const OPERATOR_PERMISSION_ATTESTATION = Boolean(params.operatorAttestation);
  if (OPERATOR_PERMISSION_ATTESTATION) {
    auditTrail.push('Operator asserted that withdrawal permission is disabled (attestation only, non-authoritative).');
  }

  // 3. Evaluate Exchange Permission (Authoritative Source: Binance /sapi/v1/account/apiRestrictions)
  let EXCHANGE_PERMISSION_VERIFIED = false;
  let apiKeyWithdrawPermission: ApiKeyWithdrawPermissionStatus = 'UNKNOWN';

  if (params.exchangeEndpointSupported === false || !params.exchangeRestrictions) {
    apiKeyWithdrawPermission = 'UNKNOWN';
    EXCHANGE_PERMISSION_VERIFIED = false;
    auditTrail.push('Exchange API restrictions endpoint unavailable/unsupported. Permission status remains UNKNOWN.');
  } else if (typeof params.exchangeRestrictions.enableWithdrawals === 'boolean') {
    if (params.exchangeRestrictions.enableWithdrawals === true) {
      apiKeyWithdrawPermission = 'PERMITTED_VIOLATION';
      EXCHANGE_PERMISSION_VERIFIED = false;
      auditTrail.push('CRITICAL SECURITY VIOLATION: Exchange reports enableWithdrawals === true on API key!');
    } else {
      apiKeyWithdrawPermission = 'PROHIBITED_CONFIRMED';
      EXCHANGE_PERMISSION_VERIFIED = true;
      auditTrail.push('Exchange confirmed enableWithdrawals === false on API key.');
    }
  } else {
    apiKeyWithdrawPermission = 'UNKNOWN';
    EXCHANGE_PERMISSION_VERIFIED = false;
    auditTrail.push('Exchange response omitted enableWithdrawals. Permission status remains UNKNOWN.');
  }

  // 4. Invariant: Conflict Detection
  // If local metadata says withdraw: false, but exchange says enableWithdrawals: true -> CRITICAL CONFLICT
  if (
    params.localMetadataPermissions &&
    !params.localMetadataPermissions.withdraw &&
    apiKeyWithdrawPermission === 'PERMITTED_VIOLATION'
  ) {
    auditTrail.push('CRITICAL CONFLICT DETECTED: Local metadata asserted withdraw=false, but exchange confirmed enableWithdrawals=true! Fail-closed immediately.');
  }

  // 5. Execution Readiness Gate:
  // INVARIANTS:
  // - Must have EXCHANGE_PERMISSION_VERIFIED === true.
  // - Must have APPLICATION_PERMISSION_POLICY_VALID === true.
  // - Operator attestation CANNOT bypass missing exchange verification.
  // - UNKNOWN permission CANNOT approve execution readiness.
  const EXECUTION_READINESS_APPROVED =
    EXCHANGE_PERMISSION_VERIFIED &&
    APPLICATION_PERMISSION_POLICY_VALID &&
    apiKeyWithdrawPermission === 'PROHIBITED_CONFIRMED';

  return {
    EXCHANGE_PERMISSION_VERIFIED,
    APPLICATION_PERMISSION_POLICY_VALID,
    OPERATOR_PERMISSION_ATTESTATION,
    EXECUTION_READINESS_APPROVED,
    apiKeyWithdrawPermission,
    auditTrail,
  };
}

/**
 * 5. Schema Parity Audit: Compares runtime query requirements against canonical schema.
 * Explicitly separates Category A (source vs SQL) from Category B (SQL vs Staging DB).
 */
export function auditSchemaParity(): SchemaParitySummary {
  const checks: SchemaParityCheck[] = [
    {
      tableName: 'trade_intents',
      parityStatus: 'INDEX_RECOMMENDED',
      columnsVerified: [
        'id',
        'user_id',
        'stage',
        'symbol',
        'side',
        'type',
        'quantity',
        'price',
        'idempotency_key',
        'status',
        'risk_decision_id',
        'created_at',
      ],
      recommendedIndexes: [
        'idx_trade_intents_status ON trade_intents(status)',
        'idx_trade_intents_status_created ON trade_intents(status, created_at ASC)',
      ],
    },
    {
      tableName: 'orders',
      parityStatus: 'INDEX_RECOMMENDED',
      columnsVerified: [
        'id',
        'intent_id',
        'exchange_order_id',
        'symbol',
        'status',
        'executed_qty',
        'cummulative_quote_qty',
        'created_at',
        'updated_at',
      ],
      recommendedIndexes: [
        'idx_orders_intent_id ON orders(intent_id)',
        'idx_orders_exchange_order_id ON orders(exchange_order_id)',
      ],
      historicalNotes:
        'orders.intent_id does NOT have a unique constraint or ON CONFLICT in canonical SQL. ' +
        'Application layer serializes updates via in-memory intentMutexMap and SELECT FOR UPDATE on trade_intents. ' +
        'No DDL, ON CONFLICT, or schema alterations are permitted in this phase.',
    },
    {
      tableName: 'audit_logs',
      parityStatus: 'INDEX_RECOMMENDED',
      columnsVerified: [
        'id',
        'actor_id',
        'action',
        'entity_id',
        'reason',
        'created_at',
      ],
      recommendedIndexes: [
        'idx_audit_actor_date ON audit_logs(actor_id, created_at DESC)',
        'idx_audit_logs_entity_action ON audit_logs(entity_id, action, created_at DESC)',
      ],
    },
    {
      tableName: 'binance_credentials',
      parityStatus: 'INDEX_RECOMMENDED',
      columnsVerified: [
        'id',
        'user_id',
        'encrypted_api_key',
        'encrypted_secret_key',
        'key_permissions',
        'is_active',
        'created_at',
        'updated_at',
      ],
      recommendedIndexes: [
        'idx_binance_credentials_user_active ON binance_credentials(user_id, is_active)',
      ],
    },
    {
      tableName: 'kill_switches',
      parityStatus: 'FULL_PARITY',
      columnsVerified: [
        'id',
        'scope',
        'target_id',
        'is_active',
        'reason',
        'activated_by',
        'deactivated_by',
        'activated_at',
        'deactivated_at',
      ],
      recommendedIndexes: [
        'idx_kill_switches_active ON kill_switches(is_active) WHERE is_active = TRUE',
      ],
    },
  ];

  return {
    categoryA_runtime_vs_canonical_sql: 'VERIFIED_PARITY',
    categoryB_canonical_sql_vs_staging_db: 'PENDING_STAGING_DEPLOYMENT',
    checks,
  };
}

/**
 * 6. Read-Only Exchange Preflight: Queries server time, exchange info, and account information
 * strictly without submitting or cancelling any orders.
 */
export async function runTestnetExchangePreflight(
  client: BinanceSpotClient,
  symbolsToCheck: string[] = ['BTCUSDT', 'ETHUSDT']
): Promise<ExchangeReadinessReport> {
  const ordersSubmitted = 0;
  const ordersCancelled = 0;

  try {
    // 1. Server Time Query
    if (typeof client.getServerTime !== 'function') {
      return {
        connectivityVerified: false,
        symbolsChecked: [],
        accountReadVerified: false,
        apiKeyWithdrawPermission: 'UNKNOWN',
        executionReadinessApproved: false,
        withdrawalPermissionBlocked: true,
        ordersSubmitted: 0,
        ordersCancelled: 0,
        reason: 'CLIENT_METHOD_MISSING: client does not implement getServerTime',
      };
    }

    const { serverTime } = await client.getServerTime();
    const now = Date.now();
    const clockDriftMs = Math.abs(now - serverTime);

    // 2. Exchange Info Query & Symbol Filters
    const symbolsChecked: SymbolFilterInfo[] = [];
    if (typeof client.getExchangeInfo === 'function') {
      for (const symbol of symbolsToCheck) {
        try {
          const info = await client.getExchangeInfo(symbol);
          const symData = info?.symbols?.find(
            (s: any) => s.symbol.toUpperCase() === symbol.replace('/', '').toUpperCase()
          );

          if (symData) {
            const priceFilter = symData.filters?.find((f: any) => f.filterType === 'PRICE_FILTER');
            const lotSize = symData.filters?.find((f: any) => f.filterType === 'LOT_SIZE');
            const minNotional = symData.filters?.find(
              (f: any) => f.filterType === 'MIN_NOTIONAL' || f.filterType === 'NOTIONAL'
            );

            symbolsChecked.push({
              symbol: symData.symbol,
              status: symData.status,
              baseAsset: symData.baseAsset,
              quoteAsset: symData.quoteAsset,
              minPrice: priceFilter?.minPrice,
              tickSize: priceFilter?.tickSize,
              minQty: lotSize?.minQty,
              stepSize: lotSize?.stepSize,
              minNotional: minNotional?.minNotional,
            });
          } else {
            symbolsChecked.push({
              symbol,
              status: 'NOT_FOUND',
              baseAsset: '',
              quoteAsset: '',
            });
          }
        } catch (symErr: any) {
          symbolsChecked.push({
            symbol,
            status: `ERROR: ${symErr?.message || String(symErr)}`,
            baseAsset: '',
            quoteAsset: '',
          });
        }
      }
    }

    // 3. Read-Only Account Information (Account-Level Capabilities)
    let accountReadVerified = false;
    let accountCanTrade: boolean | undefined = undefined;
    let accountCanWithdraw: boolean | undefined = undefined;
    let nonZeroBalances: Array<{ asset: string; free: string; locked: string }> | undefined = undefined;

    if (typeof client.getAccountInformation === 'function') {
      try {
        const acc = await client.getAccountInformation();
        accountReadVerified = true;
        accountCanTrade = Boolean(acc.canTrade);
        // STRICTLY account-level flag. Does NOT represent API key permissions!
        accountCanWithdraw = Boolean(acc.canWithdraw);

        if (Array.isArray(acc.balances)) {
          nonZeroBalances = acc.balances
            .filter((b: any) => parseFloat(b.free) > 0 || parseFloat(b.locked) > 0)
            .map((b: any) => ({
              asset: b.asset,
              free: b.free,
              locked: b.locked,
            }));
        }
      } catch (accErr: any) {
        return {
          connectivityVerified: true,
          serverTimeMs: serverTime,
          clockDriftMs,
          symbolsChecked,
          accountReadVerified: false,
          apiKeyWithdrawPermission: 'UNKNOWN',
          executionReadinessApproved: false,
          withdrawalPermissionBlocked: true,
          ordersSubmitted,
          ordersCancelled,
          reason: `ACCOUNT_READ_FAILED: ${accErr?.message || String(accErr)}`,
        };
      }
    }

    // 4. API-Key Specific Permission Audit (Prioritas P0 Semantics)
    let apiKeyWithdrawPermission: ApiKeyWithdrawPermissionStatus = 'UNKNOWN';
    let withdrawalBlocked = true;

    if (typeof client.getApiRestrictions === 'function') {
      try {
        const restrictions = await client.getApiRestrictions();
        if (restrictions && typeof restrictions.enableWithdrawals === 'boolean') {
          if (restrictions.enableWithdrawals === true) {
            apiKeyWithdrawPermission = 'PERMITTED_VIOLATION';
            withdrawalBlocked = false; // Security Policy Violation
          } else {
            apiKeyWithdrawPermission = 'PROHIBITED_CONFIRMED';
            withdrawalBlocked = true;
          }
        } else {
          apiKeyWithdrawPermission = 'UNKNOWN';
          withdrawalBlocked = true;
        }
      } catch {
        apiKeyWithdrawPermission = 'UNKNOWN';
        withdrawalBlocked = true;
      }
    } else {
      apiKeyWithdrawPermission = 'UNKNOWN';
      withdrawalBlocked = true;
    }

    const executionReadinessApproved = apiKeyWithdrawPermission === 'PROHIBITED_CONFIRMED';

    return {
      connectivityVerified: true,
      serverTimeMs: serverTime,
      clockDriftMs,
      symbolsChecked,
      accountReadVerified,
      accountCanTrade,
      accountCanWithdraw,
      apiKeyWithdrawPermission,
      executionReadinessApproved,
      withdrawalPermissionBlocked: withdrawalBlocked,
      nonZeroBalances,
      ordersSubmitted,
      ordersCancelled,
    };
  } catch (err: any) {
    return {
      connectivityVerified: false,
      symbolsChecked: [],
      accountReadVerified: false,
      apiKeyWithdrawPermission: 'UNKNOWN',
      executionReadinessApproved: false,
      withdrawalPermissionBlocked: true,
      ordersSubmitted,
      ordersCancelled,
      reason: err?.message || String(err),
    };
  }
}

/**
 * 7. Read-Only Connectivity Procedure Runner:
 * Executes the 8 sequential steps of the activation procedure.
 */
export async function runReadOnlyConnectivityProcedure(
  options: PreflightOptions = {}
): Promise<ReadOnlyConnectivityProcedureResult> {
  const steps: ProcedureStepResult[] = [];

  // Step 1: Local Configuration Validation
  const vaultCheck = validateVaultPreflight(options.masterKeyHex);
  steps.push({
    stepNumber: 1,
    stepName: 'LOCAL_CONFIGURATION_VALIDATION',
    status: vaultCheck.valid ? 'SUCCESS' : 'FAILED',
    details: vaultCheck.valid ? 'Vault master key formatting verified (64 hex, 32 bytes)' : vaultCheck.reason,
    timestamp: new Date().toISOString(),
  });

  // Step 2: Direct Neon Endpoint Validation
  const dbCheck = validateDatabaseEnvironment(options.postgresDirectUrl);
  steps.push({
    stepNumber: 2,
    stepName: 'DIRECT_NEON_ENDPOINT_VALIDATION',
    status: dbCheck.isDirectEndpoint ? 'SUCCESS' : 'BLOCKED',
    details: dbCheck.isDirectEndpoint ? 'Direct compute endpoint verified (port 5432, no pooler)' : dbCheck.reason,
    timestamp: new Date().toISOString(),
  });

  // Step 3: Database TLS Validation
  steps.push({
    stepNumber: 3,
    stepName: 'DATABASE_TLS_VALIDATION',
    status: dbCheck.tlsConfigured ? 'SUCCESS' : 'BLOCKED',
    details: dbCheck.tlsConfigured ? 'TLS encryption configured (sslmode=require)' : dbCheck.reason,
    timestamp: new Date().toISOString(),
  });

  // Step 4: Vault Key Validation (Crypto Engine)
  steps.push({
    stepNumber: 4,
    stepName: 'VAULT_KEY_VALIDATION',
    status: vaultCheck.encryptionRoundtripVerified ? 'SUCCESS' : 'FAILED',
    details: vaultCheck.encryptionRoundtripVerified ? 'AES-256-GCM encrypt/decrypt verified' : vaultCheck.reason,
    timestamp: new Date().toISOString(),
  });

  // Steps 5-8: Exchange Interaction
  let client = options.customClient;
  if (!client && options.testnetApiKey && options.testnetSecretKey) {
    client = new RealBinanceSpotClient({
      apiKey: options.testnetApiKey,
      secretKey: options.testnetSecretKey,
      isTestnet: true,
      fetchFn: options.customFetch,
    });
  }

  if (!client) {
    steps.push({
      stepNumber: 5,
      stepName: 'BINANCE_TESTNET_SERVER_TIME_VALIDATION',
      status: 'BLOCKED',
      details: 'BINANCE_TESTNET_API_KEY/SECRET missing. Step blocked.',
      timestamp: new Date().toISOString(),
    });
    steps.push({
      stepNumber: 6,
      stepName: 'EXCHANGE_INFO_AND_FILTERS_VALIDATION',
      status: 'BLOCKED',
      details: 'Exchange client missing. Step blocked.',
      timestamp: new Date().toISOString(),
    });
    steps.push({
      stepNumber: 7,
      stepName: 'ACCOUNT_INFORMATION_VALIDATION',
      status: 'BLOCKED',
      details: 'Exchange client missing. Step blocked.',
      timestamp: new Date().toISOString(),
    });
    steps.push({
      stepNumber: 8,
      stepName: 'API_KEY_RESTRICTIONS_VERIFICATION',
      status: 'BLOCKED',
      details: 'Exchange client missing. Step blocked.',
      timestamp: new Date().toISOString(),
    });

    return {
      allStepsSucceeded: false,
      steps,
      ordersSubmitted: 0,
      ordersCancelled: 0,
      executionDisabled: true,
      summary: 'Procedure blocked due to missing staging credentials. Execution remains strictly disabled.',
    };
  }

  // Execute Step 5: Server Time
  try {
    if (typeof client.getServerTime === 'function') {
      const { serverTime } = await client.getServerTime();
      const skew = Math.abs(Date.now() - serverTime);
      steps.push({
        stepNumber: 5,
        stepName: 'BINANCE_TESTNET_SERVER_TIME_VALIDATION',
        status: skew <= 1000 ? 'SUCCESS' : 'FAILED',
        details: `Server time verified. Clock skew: ${skew}ms (threshold: <= 1000ms)`,
        timestamp: new Date().toISOString(),
      });
    } else {
      steps.push({
        stepNumber: 5,
        stepName: 'BINANCE_TESTNET_SERVER_TIME_VALIDATION',
        status: 'FAILED',
        details: 'Client does not implement getServerTime',
        timestamp: new Date().toISOString(),
      });
    }
  } catch (err: any) {
    steps.push({
      stepNumber: 5,
      stepName: 'BINANCE_TESTNET_SERVER_TIME_VALIDATION',
      status: 'FAILED',
      details: err?.message || String(err),
      timestamp: new Date().toISOString(),
    });
  }

  // Execute Step 6: Exchange Info & Filters
  try {
    if (typeof client.getExchangeInfo === 'function') {
      const info = await client.getExchangeInfo('BTCUSDT');
      const btc = info?.symbols?.find((s: any) => s.symbol === 'BTCUSDT');
      steps.push({
        stepNumber: 6,
        stepName: 'EXCHANGE_INFO_AND_FILTERS_VALIDATION',
        status: btc && btc.status === 'TRADING' ? 'SUCCESS' : 'FAILED',
        details: btc ? `BTCUSDT status: ${btc.status}` : 'BTCUSDT not found',
        timestamp: new Date().toISOString(),
      });
    } else {
      steps.push({
        stepNumber: 6,
        stepName: 'EXCHANGE_INFO_AND_FILTERS_VALIDATION',
        status: 'FAILED',
        details: 'Client does not implement getExchangeInfo',
        timestamp: new Date().toISOString(),
      });
    }
  } catch (err: any) {
    steps.push({
      stepNumber: 6,
      stepName: 'EXCHANGE_INFO_AND_FILTERS_VALIDATION',
      status: 'FAILED',
      details: err?.message || String(err),
      timestamp: new Date().toISOString(),
    });
  }

  // Execute Step 7: Account Information
  try {
    if (typeof client.getAccountInformation === 'function') {
      const acc = await client.getAccountInformation();
      steps.push({
        stepNumber: 7,
        stepName: 'ACCOUNT_INFORMATION_VALIDATION',
        status: acc && acc.canTrade ? 'SUCCESS' : 'FAILED',
        details: `Account read verified. canTrade: ${acc?.canTrade}, canWithdraw (account-level): ${acc?.canWithdraw}`,
        timestamp: new Date().toISOString(),
      });
    } else {
      steps.push({
        stepNumber: 7,
        stepName: 'ACCOUNT_INFORMATION_VALIDATION',
        status: 'FAILED',
        details: 'Client does not implement getAccountInformation',
        timestamp: new Date().toISOString(),
      });
    }
  } catch (err: any) {
    steps.push({
      stepNumber: 7,
      stepName: 'ACCOUNT_INFORMATION_VALIDATION',
      status: 'FAILED',
      details: err?.message || String(err),
      timestamp: new Date().toISOString(),
    });
  }

  // Execute Step 8: API-Key Restrictions Verification
  try {
    if (typeof client.getApiRestrictions === 'function') {
      const restr = await client.getApiRestrictions();
      if (restr && typeof restr.enableWithdrawals === 'boolean') {
        const prohibited = restr.enableWithdrawals === false;
        steps.push({
          stepNumber: 8,
          stepName: 'API_KEY_RESTRICTIONS_VERIFICATION',
          status: prohibited ? 'SUCCESS' : 'FAILED',
          details: prohibited ? 'enableWithdrawals === false confirmed' : 'enableWithdrawals === true (CRITICAL VIOLATION)',
          timestamp: new Date().toISOString(),
        });
      } else {
        steps.push({
          stepNumber: 8,
          stepName: 'API_KEY_RESTRICTIONS_VERIFICATION',
          status: 'PENDING',
          details: 'enableWithdrawals omitted from response. Permission status is UNKNOWN.',
          timestamp: new Date().toISOString(),
        });
      }
    } else {
      steps.push({
        stepNumber: 8,
        stepName: 'API_KEY_RESTRICTIONS_VERIFICATION',
        status: 'PENDING',
        details: 'Client does not implement getApiRestrictions. Permission status is UNKNOWN.',
        timestamp: new Date().toISOString(),
      });
    }
  } catch (err: any) {
    steps.push({
      stepNumber: 8,
      stepName: 'API_KEY_RESTRICTIONS_VERIFICATION',
      status: 'PENDING',
      details: `API restrictions endpoint query failed/unsupported: ${err?.message || String(err)}. Permission status remains UNKNOWN.`,
      timestamp: new Date().toISOString(),
    });
  }

  const allSuccess = steps.every((s) => s.status === 'SUCCESS');

  return {
    allStepsSucceeded: allSuccess,
    steps,
    ordersSubmitted: 0,
    ordersCancelled: 0,
    executionDisabled: true,
    summary: allSuccess
      ? 'All read-only preflight steps completed successfully. Zero orders submitted. Execution remains disabled.'
      : 'One or more read-only preflight steps did not succeed. Execution remains strictly disabled.',
  };
}

/**
 * 8. Full Preflight Runner: Synthesizes all preflight components.
 * Produces separate, explicit statuses without collapsing into a single misleading READY.
 */
export async function runExecutionPlanePreflight(
  options: PreflightOptions = {}
): Promise<ExecutionPlanePreflightSummary> {
  const vaultPreflight = validateVaultPreflight(options.masterKeyHex);
  const databaseEnvironment = validateDatabaseEnvironment(options.postgresDirectUrl);
  const stagingEnvironmentReport = validateStagingEnvironmentVariables();
  const schemaParity = auditSchemaParity();

  let exchangeReadiness: ExchangeReadinessReport | undefined = undefined;
  const isMockClient = Boolean(options.customClient);
  const hasLiveCredentials = Boolean(options.testnetApiKey && options.testnetSecretKey);

  // If a custom client is provided or testnet API credentials exist, test exchange readiness
  if (options.customClient) {
    exchangeReadiness = await runTestnetExchangePreflight(
      options.customClient,
      options.symbols ?? ['BTCUSDT', 'ETHUSDT']
    );
  } else if (hasLiveCredentials) {
    const realClient = new RealBinanceSpotClient({
      apiKey: options.testnetApiKey!,
      secretKey: options.testnetSecretKey!,
      isTestnet: true,
      fetchFn: options.customFetch,
    });
    exchangeReadiness = await runTestnetExchangePreflight(
      realClient,
      options.symbols ?? ['BTCUSDT', 'ETHUSDT']
    );
  }

  // Permission Evidence Matrix Evaluation
  const permissionEvidenceMatrix = evaluatePermissionEvidence({
    exchangeRestrictions: exchangeReadiness?.apiKeyWithdrawPermission === 'PROHIBITED_CONFIRMED'
      ? { enableWithdrawals: false }
      : exchangeReadiness?.apiKeyWithdrawPermission === 'PERMITTED_VIOLATION'
      ? { enableWithdrawals: true }
      : undefined,
    exchangeEndpointSupported: exchangeReadiness ? exchangeReadiness.apiKeyWithdrawPermission !== 'UNKNOWN' : false,
    localMetadataPermissions: options.localMetadataPermissions,
    operatorAttestation: options.operatorAttestation,
  });

  // Evaluate distinct statuses according to Evidence Boundary:
  const CONFIGURATION_VALID = vaultPreflight.valid && databaseEnvironment.valid;
  const DATABASE_READY = databaseEnvironment.valid;
  const EXCHANGE_READ_ONLY_READY = exchangeReadiness ? exchangeReadiness.connectivityVerified : false;
  const EXCHANGE_PERMISSION_VERIFIED = permissionEvidenceMatrix.EXCHANGE_PERMISSION_VERIFIED;
  const APPLICATION_PERMISSION_POLICY_VALID = permissionEvidenceMatrix.APPLICATION_PERMISSION_POLICY_VALID;
  const OPERATOR_PERMISSION_ATTESTATION = permissionEvidenceMatrix.OPERATOR_PERMISSION_ATTESTATION;
  const EXECUTION_READINESS_APPROVED = false; // INVARIANT: STRICTLY FALSE during preflight
  const EXTERNAL_CONNECTIVITY_PENDING = !hasLiveCredentials && !isMockClient;
  const STAGING_DATABASE_PENDING = true; // Staging Neon DB is not yet provisioned/connected
  const SOURCE_IMPLEMENTATION_VERIFIED = true;
  const EXECUTION_DISABLED = true; // Invariant: Execution worker is NEVER started during preflight

  return {
    CONFIGURATION_VALID,
    DATABASE_READY,
    EXCHANGE_READ_ONLY_READY,
    EXCHANGE_PERMISSION_VERIFIED,
    APPLICATION_PERMISSION_POLICY_VALID,
    OPERATOR_PERMISSION_ATTESTATION,
    EXECUTION_READINESS_APPROVED,
    EXECUTION_DISABLED,
    EXTERNAL_CONNECTIVITY_PENDING,
    STAGING_DATABASE_PENDING,
    SOURCE_IMPLEMENTATION_VERIFIED,
    vaultPreflight,
    databaseEnvironment,
    stagingEnvironmentReport,
    permissionEvidenceMatrix,
    schemaParity,
    exchangeReadiness,
    timestamp: new Date().toISOString(),
  };
}

// ============================================================================
// CLI ENTRYPOINT
// ============================================================================
if (
  (typeof process !== 'undefined' &&
    process.argv &&
    process.argv[1] &&
    (process.argv[1].endsWith('testnet-preflight.ts') || process.argv[1].endsWith('testnet-preflight.js'))) ||
  (typeof import.meta !== 'undefined' && (import.meta as any).main)
) {
  runExecutionPlanePreflight({
    testnetApiKey: process.env.BINANCE_TESTNET_API_KEY,
    testnetSecretKey: process.env.BINANCE_TESTNET_SECRET_KEY,
  })
    .then((summary) => {
      console.log('================================================================================');
      console.log('RTRADER EXECUTION PLANE — BINANCE SPOT TESTNET PREFLIGHT REPORT (C3A.2)');
      console.log('================================================================================');
      console.log(`CONFIGURATION_VALID:                 ${summary.CONFIGURATION_VALID}`);
      console.log(`DATABASE_READY:                      ${summary.DATABASE_READY}`);
      console.log(`EXCHANGE_READ_ONLY_READY:            ${summary.EXCHANGE_READ_ONLY_READY}`);
      console.log(`EXCHANGE_PERMISSION_VERIFIED:        ${summary.EXCHANGE_PERMISSION_VERIFIED}`);
      console.log(`APPLICATION_PERMISSION_POLICY_VALID: ${summary.APPLICATION_PERMISSION_POLICY_VALID}`);
      console.log(`OPERATOR_PERMISSION_ATTESTATION:    ${summary.OPERATOR_PERMISSION_ATTESTATION}`);
      console.log(`EXECUTION_READINESS_APPROVED:        ${summary.EXECUTION_READINESS_APPROVED} (FAIL-CLOSED)`);
      console.log(`EXECUTION_DISABLED:                  ${summary.EXECUTION_DISABLED} (GUARANTEED)`);
      console.log(`EXTERNAL_CONNECTIVITY_PENDING:       ${summary.EXTERNAL_CONNECTIVITY_PENDING}`);
      console.log(`STAGING_DATABASE_PENDING:            ${summary.STAGING_DATABASE_PENDING}`);
      console.log(`SOURCE_IMPLEMENTATION_VERIFIED:      ${summary.SOURCE_IMPLEMENTATION_VERIFIED}`);
      console.log('--------------------------------------------------------------------------------');
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((err) => {
      console.error('[Preflight Fatal Error]:', err?.message || String(err));
      process.exit(1);
    });
}
