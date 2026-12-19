/**
 * Asset decimals cache for SEP-0041 compliance (#415).
 *
 * Queries asset contract decimals via Soroban RPC and caches metadata.
 * Prevents floating-point rounding inaccuracies by using BigInt arithmetic
 * exclusively. Rejects transactions specifying fractional subunits below
 * minimum asset decimal granularity.
 */

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * A decimal numeric string, optionally signed (#862). Same shape as the amount
 * pattern in `src/sdk/validation.js`, which is not exported and not owned by
 * this module; exponent notation, NaN and Infinity are rejected before BigInt
 * can throw a raw SyntaxError.
 */
const DECIMAL_AMOUNT_RE = /^[+-]?\d+(?:\.\d+)?$/;

/**
 * Builds a valid unsigned Soroban transaction envelope (base64 XDR) that
 * invokes `decimals()` on the given StrKey contract ID for `simulateTransaction` (#874).
 *
 * Uses `@stellar/stellar-sdk` Address and TransactionBuilder helpers rather than
 * manual byte decoding or hand-built muxed accounts.
 *
 * @param {string} contractId - StrKey contract ID (leading `C`, 56 chars)
 * @returns {Promise<string>} base64-encoded TransactionEnvelope XDR
 */
export async function buildDecimalsSimulationTx(contractId) {
  const { Account, Address, Keypair, Networks, Operation, TransactionBuilder, xdr } =
    await import('@stellar/stellar-sdk');
  const source = new Account(Keypair.random().publicKey(), '0');
  const contractAddress = Address.fromString(contractId).toScAddress();
  const hostFunction = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress,
      functionName: 'decimals',
      args: [],
    }),
  );

  const tx = new TransactionBuilder(source, {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.invokeHostFunction({ func: hostFunction, auth: [] }))
    .setTimeout(30)
    .build();

  return tx.toXDR();
}

/**
 * Creates an asset decimals cache.
 *
 * @param {object} [options]
 * @param {Function} [options.rpcCall] - async (rpcUrl, body) => parsed JSON; injected by tests
 * @param {string} [options.rpcUrl] - Soroban RPC URL for fetching decimals
 * @param {number} [options.ttlMs] - cache TTL in milliseconds
 * @param {Map<string, number>} [options.preloaded] - preloaded asset decimals (e.g. native XLM = 7)
 * @param {Function} [options.now] - clock seam (() => ms)
 * @param {Function} [options.fetchDecimals] - async (assetId) => number; injected by tests
 */
export function createAssetDecimalsCache({
  rpcCall = globalThis.fetch?.bind(globalThis),
  rpcUrl = 'https://soroban-testnet.stellar.org',
  ttlMs = DEFAULT_TTL_MS,
  preloaded = new Map([
    ['native', 7],
    ['XLM', 7],
    ['xlm', 7],
  ]),
  now = () => Date.now(),
  fetchDecimals: fetchDecimalsOverride,
} = {}) {
  const cache = new Map(); // assetId -> { decimals, expiresAt }
  const pending = new Map(); // assetId -> Promise<number>

  // Seed with preloaded values
  for (const [asset, decimals] of preloaded) {
    cache.set(normalizeAssetId(asset), { decimals, expiresAt: Infinity });
  }

  function normalizeAssetId(asset) {
    // Native XLM is represented as 'native' in Stellar
    if (asset === 'native' || asset === 'XLM' || asset === 'xlm') return 'native';
    // Contract IDs are case-sensitive, keep as-is
    return asset;
  }

  /**
   * Fetches decimals for a Stellar asset contract via Soroban RPC.
   * Uses the `getContractMetadata` or simulates the `decimals()` call.
   */
  async function fetchDecimals(assetId) {
    const normalized = normalizeAssetId(assetId);
    if (normalized === 'native') return 7;

    // Check if it's a contract ID (starts with C)
    if (!normalized.startsWith('C') || normalized.length !== 56) {
      throw new Error(`Invalid asset contract ID: "${assetId}"`);
    }

    // Simulate the decimals() call via Soroban RPC
    // This uses the standard ERC20/SEP-41 decimals() interface
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'simulateTransaction',
      params: {
        transaction: await buildDecimalsSimulationTx(normalized),
      },
    };

    if (!rpcCall) throw new Error('No RPC call implementation available');

    const res = await rpcCall(rpcUrl, body);
    const result = res?.result?.results?.[0]?.xdr;
    if (!result) {
      throw new Error(`Failed to fetch decimals for asset ${assetId}: ${JSON.stringify(res)}`);
    }

    // Parse the simulation result to extract the decimals value.
    // SEP-41 decimals() returns a u32 (scvU32); unwrap a single-element vec if
    // a mock or wrapper returns one.
    const { xdr } = await import('@stellar/stellar-sdk');
    const scVal = xdr.ScVal.fromXDR(result, 'base64');
    const decimalsVal = scVal.switch() === xdr.ScValType.scvVec() ? scVal.vec()?.[0] : scVal;
    if (!decimalsVal || decimalsVal.switch() !== xdr.ScValType.scvU32()) {
      throw new Error(`Unexpected decimals value type: ${decimalsVal?.switch()?.name}`);
    }
    return decimalsVal.u32();
  }

  /**
   * Gets the decimals for an asset, using cache or fetching from RPC.
   */
  async function getDecimals(assetId) {
    const normalized = normalizeAssetId(assetId);

    // Check cache
    const cached = cache.get(normalized);
    if (cached && cached.expiresAt > now()) {
      return cached.decimals;
    }

    // Deduplicate concurrent fetches
    if (pending.has(normalized)) {
      return pending.get(normalized);
    }

    const fetcher = fetchDecimalsOverride ?? fetchDecimals;
    const promise = fetcher(normalized)
      .then(decimals => {
        cache.set(normalized, { decimals, expiresAt: now() + ttlMs });
        pending.delete(normalized);
        return decimals;
      })
      .catch(err => {
        pending.delete(normalized);
        throw err;
      });

    pending.set(normalized, promise);
    return promise;
  }

  /**
   * Validates that an amount string doesn't exceed the asset's decimal precision.
   * Returns error message or null if valid.
   */
  async function validateAmountPrecision(amount, assetId) {
    if (typeof amount === 'bigint') return null; // Already in base units
    if (typeof amount !== 'string') return 'pricing.amount must be a decimal numeric string';

    const decimals = await getDecimals(assetId);
    const [, fracPart = ''] = amount.split('.');
    if (fracPart.length > decimals) {
      return `pricing.amount "${amount}" has ${fracPart.length} decimal places but asset "${assetId}" only supports ${decimals}`;
    }
    return null;
  }

  /**
   * Converts a human-readable amount to base units (stroops/atoms) for the asset.
   * Uses BigInt arithmetic exclusively to prevent floating-point inaccuracies.
   */
  async function toBaseUnits(amount, assetId) {
    if (typeof amount === 'bigint') return amount.toString();
    if (typeof amount !== 'string') {
      throw new Error('Amount must be a decimal numeric string or BigInt');
    }

    if (!DECIMAL_AMOUNT_RE.test(amount)) {
      throw new Error(
        `Amount "${amount}" is not a valid decimal numeric string (expected digits with an optional sign and fraction, e.g. "10" or "-1.5")`,
      );
    }

    const decimals = await getDecimals(assetId);
    const [intPart, fracPart = ''] = amount.split('.');
    const sign = intPart.startsWith('-') ? '-' : '';
    const cleanInt = intPart.replace(/^[+-]/, '');
    const truncatedFrac = fracPart.slice(0, decimals);
    const paddedFrac = truncatedFrac.padEnd(decimals, '0');
    return `${sign}${BigInt(cleanInt + paddedFrac).toString()}`;
  }

  /**
   * Converts base units to human-readable amount for the asset.
   *
   * Exact decimal-string arithmetic throughout: no Number() or float rounding,
   * so an 18-decimal asset keeps every digit of a large integer amount.
   */
  function fromBaseUnits(baseUnits, assetDecimals) {
    const decimals = typeof assetDecimals === 'number' ? assetDecimals : 7;
    const str = baseUnits.toString();
    const sign = str.startsWith('-') ? '-' : '';
    const clean = str.replace(/^-/, '');
    // A 0-decimal asset has no fractional part to slice; `slice(0, -0)` would
    // return '' and render as ".5", so whole units are formatted directly.
    if (decimals <= 0) {
      const normalized = clean.replace(/^0+/, '');
      return normalized === '' ? '0' : `${sign}${normalized}`;
    }
    if (clean.length <= decimals) {
      // Every base unit is a fraction of one unit: pad to exactly `decimals`
      // digits, then drop the meaningless trailing zeros (#755). 5 stroops is
      // 0.0000005, not the old 0.0.
      const fraction = clean.padStart(decimals, '0').replace(/0+$/, '');
      return fraction === '' ? '0' : `${sign}0.${fraction}`;
    }
    const intPart = clean.slice(0, -decimals);
    const fracPart = clean.slice(-decimals).replace(/0+$/, '');
    // Trailing zeros are trimmed from both branches, so an exact whole amount is
    // "1", not "1.0" — and never a negative zero.
    return fracPart === '' ? `${sign}${intPart}` : `${sign}${intPart}.${fracPart}`;
  }

  /**
   * Clears the cache (for testing).
   */
  function clear() {
    cache.clear();
    pending.clear();
    for (const [asset, decimals] of preloaded) {
      cache.set(normalizeAssetId(asset), { decimals, expiresAt: Infinity });
    }
  }

  return {
    getDecimals,
    validateAmountPrecision,
    toBaseUnits,
    fromBaseUnits,
    clear,
    cache,
  };
}

export default createAssetDecimalsCache;
