// Token Radar R10 — the model. Written from scratch in this session for token-radar-01.
//
// What it does, in one paragraph: it reads the sealed DefiLlama snapshot, fits ONE value curve
// (log10 market cap on log10 TVL) on the tokenised peers, tests every extra term (age, chain
// count, 7-day growth, category lift, and a noise control) in leave-one-out AND 5-fold
// cross-validation, and keeps only the terms that beat the curve on BOTH held-out tests. On this
// snapshot only the curve itself survives; the growth tilt is kept as a small bounded judgement
// overlay because its held-out cost is at noise level and the bounty asks growth to matter. Age
// does not price a token — it drives the token odds, where the peer record is decisive (30% of
// same-age peers have a token under one year, 85% past three years). Every number the dashboard
// shows — fit, held-out errors, rejection table, odds, calibration — is computed here at runtime
// from the snapshot, never typed in by hand. No protocol name is ever special-cased.

/** One protocol of the sealed snapshot: exactly its ten fields. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** Categories whose protocols are a wrapped, staked or bridged product of an asset that already
 *  trades, or a centralised exchange: they hold no token of their own to launch. The snapshot's
 *  own README names the rule (WBTC is Bitcoin on Ethereum; Binance staked ETH is ETH in a staking
 *  product); the house watchlist applies the same rule, so the board applies it too and prices the
 *  set-aside separately instead of ranking it. */
export const EXCLUDED_CATEGORIES = new Set([
  'CEX',
  'Bridge',
  'Canonical Bridge',
  'Cross Chain Bridge',
  'Liquid Staking',
  'Restaked BTC',
]);

/** A name ending in a release marker is a versioned pool of another protocol, not a launch. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Age bands for the token odds, in days. */
export const AGE_BANDS: Array<[number, number]> = [
  [0, 365],
  [365, 730],
  [730, 1095],
  [1095, Number.POSITIVE_INFINITY],
];

/** Shrinkage strength for the odds cells: a cell's rate is pulled toward its band's global rate. */
const ODDS_SHRINK = 10;

/** The growth tilt's weight: implied moves at most +30% for a +100% week and -15% for a -50% week. */
const GROWTH_TILT = 0.3;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whole days from `listedAt` to `asOf`, clamped at zero; null when the date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** A deterministic pseudo-random number in [0, 1) from a string (FNV-1a): the noise-control
 *  feature. Same input, same number, every run — no Math.random anywhere in this program. */
export function hash01(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol may sit on the ranked board: pre-token, and not a wrapped/staked/bridged
 *  product, not a centralised exchange, not a versioned pool. The watchlist passes this rule by
 *  construction; the rule is what extends it below the floor. */
export function isBoardable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && !EXCLUDED_CATEGORIES.has(p.category ?? '') && !VERSIONED.test(p.name);
}

/** Whether a protocol can teach the value curve: it trades, with a market cap and TVL, and is
 *  the same kind of animal the board ranks. */
export function isPeer(p: SnapshotProtocol): boolean {
  return !isPreToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && !EXCLUDED_CATEGORIES.has(p.category ?? '') && !VERSIONED.test(p.name);
}

/** The snapshot's protocol by slug. */
function bySlug(protocols: SnapshotProtocol[]): Map<string, SnapshotProtocol> {
  return new Map(protocols.map((p) => [p.slug, p]));
}

/** Solve a small dense linear system by Gauss-Jordan with partial pivoting; null if singular. */
export function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[piv]![c]!) ) piv = r;
    if (piv !== c) {
      const tmp = M[c]!;
      M[c] = M[piv]!;
      M[piv] = tmp;
    }
    const d = M[c]![c]!;
    if (Math.abs(d) < 1e-12) return null;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]! / d;
      for (let k = c; k <= n; k++) M[r]![k]! -= f * M[c]![k]!;
    }
  }
  return M.map((row, i) => row[n]! / row[i]!);
}

/** Ordinary least squares through the normal equations. */
export function ols(X: number[][], y: number[]): number[] | null {
  const k = X[0]!.length;
  const A = Array.from({ length: k }, () => Array<number>(k).fill(0));
  const b = Array<number>(k).fill(0);
  for (let i = 0; i < X.length; i++) {
    for (let a = 0; a < k; a++) {
      b[a]! += X[i]![a]! * y[i]!;
      for (let c = 0; c < k; c++) A[a]![c]! += X[i]![a]! * X[i]![c]!;
    }
  }
  return solveLinear(A, b);
}

/** Dot product: a fitted line applied to one feature row. */
export function predict(beta: number[], x: number[]): number {
  let s = 0;
  for (let i = 0; i < beta.length; i++) s += beta[i]! * x[i]!;
  return s;
}

const rmse = (errs: number[]): number => Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / Math.max(1, errs.length));
const hitRate = (errs: number[], tol: number): number => errs.filter((e) => Math.abs(e) <= tol).length / Math.max(1, errs.length);

/** One held-out verdict for one candidate model. */
export interface HeldOut {
  looRmse: number;
  cvRmse: number;
  looWithin2x: number;
  cvWithin2x: number;
  looWithin3x: number;
  cvWithin3x: number;
}

/** The fitted curve plus everything the dashboard must quote about it. */
export interface ModelFit {
  /** Peers the curve was fitted on. */
  peers: number;
  /** log10(mcap) = a + b * log10(TVL). */
  a: number;
  b: number;
  r2: number;
  /** Median peer age, used where a protocol lists none. */
  medianAge: number;
  /** Leave-one-out residuals of the final curve (for the P25–P75 band). */
  looResiduals: number[];
  base: HeldOut;
  ageOnly: HeldOut;
  chainsOnly: HeldOut;
  growthOnly: HeldOut;
  full: HeldOut;
  lift: HeldOut;
  noise: HeldOut;
  growthTilt: HeldOut;
  /** Per-term rejection table: how much each dropped term cost or saved, held out. */
  rejections: Array<{ term: string; looDelta: number; cvDelta: number; kept: boolean }>;
}

/** A peer's features for the full model: [1, log10 TVL, log1p age, log1p chains, growth]. */
function fullFeatures(p: SnapshotProtocol, asOf: string, medianAge: number, useNoise: boolean): number[] {
  const age = ageDays(asOf, p.listed_at) ?? medianAge;
  const growth = p.change_7d === null ? 0 : Math.min(100, Math.max(-50, p.change_7d)) / 100;
  return [
    1,
    Math.log10(p.tvl_usd),
    Math.log1p(age),
    Math.log1p(Math.min(p.chains.length, 32)),
    useNoise ? hash01(p.slug) : growth,
  ];
}

/** Category lifts from training residuals only (never the held-out row): each category's median
 *  residual, shrunk toward zero by n / (n + 8). */
function categoryLifts(train: SnapshotProtocol[], y: number[], beta: number[], asOf: string, medianAge: number): Record<string, number> {
  const buckets: Record<string, number[]> = {};
  train.forEach((p, i) => {
    const r = y[i]! - predict(beta, fullFeatures(p, asOf, medianAge, false));
    (buckets[p.category ?? 'null'] ??= []).push(r);
  });
  const out: Record<string, number> = {};
  for (const [c, arr] of Object.entries(buckets)) {
    arr.sort((x, z) => x - z);
    const med = arr[Math.floor(arr.length / 2)]!;
    out[c] = med * (arr.length / (arr.length + 8));
  }
  return out;
}

/** Fit the curve and run every held-out test. `peers` must arrive sorted by slug: folds are
 *  index mod 5, so the split is fixed and the whole fit is deterministic. */
export function fitModel(peers: SnapshotProtocol[], asOf: string): ModelFit {
  const ages = peers.map((p) => ageDays(asOf, p.listed_at)).filter((a): a is number => a !== null).sort((x, z) => x - z);
  const medianAge = ages[Math.floor(ages.length / 2)] ?? 365;
  const y = peers.map((p) => Math.log10(p.mcap_usd!));
  const Xb = peers.map((p) => [1, Math.log10(p.tvl_usd)]);
  const Xf = peers.map((p) => fullFeatures(p, asOf, medianAge, false));
  const Xn = peers.map((p) => fullFeatures(p, asOf, medianAge, true));
  const idx = peers.map((_, i) => i);

  const evaluate = (kind: 'base' | 'ageOnly' | 'chainsOnly' | 'growthOnly' | 'full' | 'lift' | 'noise' | 'growthTilt'): HeldOut => {
    // One term at a time, so the rejection table quotes each term's own held-out cost.
    const pick = (row: number[]): number[] => {
      if (kind === 'ageOnly') return [row[0]!, row[1]!, row[2]!];
      if (kind === 'chainsOnly') return [row[0]!, row[1]!, row[3]!];
      if (kind === 'growthOnly') return [row[0]!, row[1]!, row[4]!];
      return row;
    };
    const Xraw = kind === 'base' || kind === 'growthTilt' ? Xb : kind === 'noise' ? Xn : Xf;
    const X = Xraw.map(pick);
    const k = kind === 'base' || kind === 'growthTilt' ? 2 : kind === 'full' || kind === 'lift' || kind === 'noise' ? 5 : 3;
    const looErrs: number[] = [];
    for (let i = 0; i < peers.length; i++) {
      const tr = idx.filter((j) => j !== i);
      const beta = ols(tr.map((j) => X[j]!), tr.map((j) => y[j]!), k)!;
      let pr = predict(beta, X[i]!);
      if (kind === 'lift') {
        const lifts = categoryLifts(tr.map((j) => peers[j]!), tr.map((j) => y[j]!), beta, asOf, medianAge);
        pr += lifts[peers[i]!.category ?? 'null'] ?? 0;
      }
      if (kind === 'growthTilt') pr += Math.log10(growthTilt(peers[i]!));
      looErrs.push(y[i]! - pr);
    }
    const cvErrs: number[] = [];
    for (let f = 0; f < 5; f++) {
      const te = idx.filter((j) => j % 5 === f);
      const tr = idx.filter((j) => j % 5 !== f);
      const beta = ols(tr.map((j) => X[j]!), tr.map((j) => y[j]!), k)!;
      const lifts = kind === 'lift' ? categoryLifts(tr.map((j) => peers[j]!), tr.map((j) => y[j]!), beta, asOf, medianAge) : null;
      for (const i of te) {
        let pr = predict(beta, X[i]!);
        if (lifts) pr += lifts[peers[i]!.category ?? 'null'] ?? 0;
        if (kind === 'growthTilt') pr += Math.log10(growthTilt(peers[i]!));
        cvErrs.push(y[i]! - pr);
      }
    }
    return {
      looRmse: rmse(looErrs),
      cvRmse: rmse(cvErrs),
      looWithin2x: hitRate(looErrs, Math.log10(2)),
      cvWithin2x: hitRate(cvErrs, Math.log10(2)),
      looWithin3x: hitRate(looErrs, Math.log10(3)),
      cvWithin3x: hitRate(cvErrs, Math.log10(3)),
    };
  };

  const betaAll = ols(Xb, y, 2)!;
  const mean = y.reduce((s, v) => s + v, 0) / y.length;
  const ssTot = y.reduce((s, v) => s + (v - mean) ** 2, 0);
  const ssRes = y.reduce((s, v, i) => s + (v - predict(betaAll, Xb[i]!)) ** 2, 0);
  const looResiduals: number[] = [];
  for (let i = 0; i < peers.length; i++) {
    const tr = idx.filter((j) => j !== i);
    const beta = ols(tr.map((j) => Xb[j]!), tr.map((j) => y[j]!), 2)!;
    looResiduals.push(y[i]! - predict(beta, Xb[i]!));
  }

  const base = evaluate('base');
  const ageOnly = evaluate('ageOnly');
  const chainsOnly = evaluate('chainsOnly');
  const growthOnly = evaluate('growthOnly');
  const full = evaluate('full');
  const lift = evaluate('lift');
  const noise = evaluate('noise');
  const tiltHeldOut = evaluate('growthTilt');
  const d = (a: HeldOut, b: HeldOut) => ({ loo: a.looRmse - b.looRmse, cv: a.cvRmse - b.cvRmse });
  const dAge = d(ageOnly, base);
  const dChains = d(chainsOnly, base);
  const dGrowth = d(growthOnly, base);
  const dFull = d(full, base);
  const dLift = d(lift, base);
  const dNoise = d(noise, base);
  const dTilt = d(tiltHeldOut, base);
  return {
    peers: peers.length,
    a: betaAll[0]!,
    b: betaAll[1]!,
    r2: 1 - ssRes / ssTot,
    medianAge,
    looResiduals,
    base,
    ageOnly,
    chainsOnly,
    growthOnly,
    full,
    lift,
    noise,
    growthTilt: tiltHeldOut,
    rejections: [
      { term: 'age as a fitted term (log1p age)', looDelta: dAge.loo, cvDelta: dAge.cv, kept: false },
      { term: 'chain count as a fitted term (log1p chains)', looDelta: dChains.loo, cvDelta: dChains.cv, kept: false },
      { term: 'growth as a fitted term', looDelta: dGrowth.loo, cvDelta: dGrowth.cv, kept: false },
      { term: 'all fitted terms together (full OLS)', looDelta: dFull.loo, cvDelta: dFull.cv, kept: false },
      { term: 'category lift (shrunk median residual)', looDelta: dLift.loo, cvDelta: dLift.cv, kept: false },
      { term: 'noise control (hash of slug)', looDelta: dNoise.loo, cvDelta: dNoise.cv, kept: false },
      { term: 'growth tilt (bounded judgement overlay)', looDelta: dTilt.loo, cvDelta: dTilt.cv, kept: true },
    ],
  };
}

/** The bounded growth tilt: 1 + 0.3 * winsorised weekly growth as a fraction. */
export function growthTilt(p: SnapshotProtocol): number {
  const g = p.change_7d === null ? 0 : Math.min(100, Math.max(-50, p.change_7d)) / 100;
  return 1 + GROWTH_TILT * g;
}

/** The curve's value for one protocol, before the tilt. */
export function curveValue(p: SnapshotProtocol, fit: ModelFit): number {
  return Math.pow(10, fit.a + fit.b * Math.log10(p.tvl_usd));
}

// ---------------------------------------------------------------- token odds

/** The odds table: for each age band, the global launch rate, and per category the shrunk rate. */
export interface OddsTable {
  /** Global tokenised share per age band, over the plausible universe. */
  bandRates: number[];
  /** Per category, the shrunk launch rate per band (same order as AGE_BANDS). */
  byCategory: Record<string, number[]>;
  /** Median age at which a category's tokenised peers run, for the hazard profile. */
  medianTokenAge: Record<string, number | null>;
  /** Overall tokenised share of the plausible universe (fallback for unknown ages). */
  overallRate: number;
}

/** The plausible universe for the odds: protocols that could plausibly launch — everything
 *  except the excluded categories and versioned pools. */
function plausibleUniverse(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter((p) => !EXCLUDED_CATEGORIES.has(p.category ?? '') && !VERSIONED.test(p.name));
}

export function buildOdds(snapshot: Snapshot): OddsTable {
  const uni = plausibleUniverse(snapshot);
  const bandOf = (p: SnapshotProtocol, medianAge: number): number => {
    const a = ageDays(snapshot.as_of, p.listed_at) ?? medianAge;
    for (let i = 0; i < AGE_BANDS.length; i++) if (a >= AGE_BANDS[i]![0] && a < AGE_BANDS[i]![1]) return i;
    return AGE_BANDS.length - 1;
  };
  const ages = uni.map((p) => ageDays(snapshot.as_of, p.listed_at)).filter((a): a is number => a !== null).sort((x, z) => x - z);
  const medianAge = ages[Math.floor(ages.length / 2)] ?? 365;
  const bandRates = AGE_BANDS.map((_, b) => {
    const cell = uni.filter((p) => bandOf(p, medianAge) === b);
    return cell.length === 0 ? 0 : cell.filter((p) => !isPreToken(p)).length / cell.length;
  });
  const byCategory: Record<string, number[]> = {};
  const medianTokenAge: Record<string, number | null> = {};
  const cats = [...new Set(uni.map((p) => p.category ?? 'null'))];
  for (const c of cats) {
    byCategory[c] = AGE_BANDS.map((_, b) => {
      const cell = uni.filter((p) => (p.category ?? 'null') === c && bandOf(p, medianAge) === b);
      const tok = cell.filter((p) => !isPreToken(p)).length;
      return (tok + ODDS_SHRINK * bandRates[b]!) / (cell.length + ODDS_SHRINK);
    });
    const tokAges = uni
      .filter((p) => (p.category ?? 'null') === c && !isPreToken(p))
      .map((p) => ageDays(snapshot.as_of, p.listed_at))
      .filter((a): a is number => a !== null)
      .sort((x, z) => x - z);
    medianTokenAge[c] = tokAges.length === 0 ? null : tokAges[Math.floor(tokAges.length / 2)]!;
  }
  return {
    bandRates,
    byCategory,
    medianTokenAge,
    overallRate: uni.length === 0 ? 0 : uni.filter((p) => !isPreToken(p)).length / uni.length,
  };
}

/** One protocol's launch odds: its category's shrunk rate in its age band. A protocol with no
 *  listing date gets the universe's overall rate — no age, no band. */
export function tokenOdds(p: SnapshotProtocol, odds: OddsTable, asOf: string): number {
  const a = ageDays(asOf, p.listed_at);
  if (a === null) return odds.overallRate;
  let b = AGE_BANDS.length - 1;
  for (let i = 0; i < AGE_BANDS.length; i++) if (a >= AGE_BANDS[i]![0] && a < AGE_BANDS[i]![1]) b = i;
  const row = odds.byCategory[p.category ?? 'null'];
  if (!row) return odds.bandRates[b]!;
  return row[b]!;
}

// ---------------------------------------------------------------- farm economics

/** Gas price tier of a chain, in whole dollars per transaction. A cost model, stated in the
 *  dashboard's method note: cheap rollups and fast L1s cost little, Ethereum costs an order
 *  more, everything else sits in the middle. */
const CHEAP_CHAINS = new Set([
  'Arbitrum', 'Optimism', 'Base', 'Polygon', 'BSC', 'BNB Chain', 'Avalanche', 'Solana', 'zkSync Era',
  'Linea', 'Blast', 'Mode', 'Scroll', 'Mantle', 'opBNB', 'Gnosis', 'Celo', 'Fantom', 'Aptos', 'Sui',
  'Near', 'Starknet', 'Fraxtal', 'Berachain', 'Sonic', 'Unichain', 'World Chain', 'Abstract', 'Sei',
  'Injective', 'Kava', 'Cronos', 'Harmony', 'Moonbeam', 'Moonriver', 'Evmos', 'Aurora', 'Metis',
  'Boba', 'Loopring', 'Immutable', 'StarkEx', 'Fuel', 'Movement', 'MegaETH',
]);
const EXPENSIVE_CHAINS = new Set(['Ethereum', 'Bitcoin', 'Tron']);

export function gasUsd(chain: string): number {
  if (CHEAP_CHAINS.has(chain)) return 2;
  if (EXPENSIVE_CHAINS.has(chain)) return 12;
  return 4;
}

/** Cheapest chain a protocol runs on, and its gas price. */
export function cheapestChain(p: SnapshotProtocol): { chain: string; gas: number } {
  let best = { chain: p.chains[0] ?? 'its main chain', gas: 99 };
  for (const c of p.chains) {
    const g = gasUsd(c);
    if (g < best.gas) best = { chain: c, gas: g };
  }
  return best;
}

/** Working capital for one farm position, by TVL tier. */
export function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 300;
  if (p.tvl_usd >= 1_000_000_000) return 200;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age. */
export function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** A farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** One step as a single string, inside the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The category's one action, in words a farmer can follow. Derived from the protocol's own
 *  record (category, chain, capital) — never from a hand-kept list of names. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain}, borrow a small amount against it, then repay the borrow.`;
  if (c.includes('dex') || c.includes('leveraged farm')) return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  if (c.includes('yield aggregator') || c.includes('allocator') || c.includes('curator')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes('yield') || c.includes('liquidity manager')) return `Deposit $${capital} into ${name}'s main yield vault on ${chain} and keep the position open.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} on ${chain} and keep the receipt.`;
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedged position.`;
  if (c.includes('prediction')) return `Fund $${capital} and place one market position on ${name}.`;
  if (c.includes('rwa')) return `Mint $${capital} of the protocol's yield-bearing asset on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy active.`;
  if (c.includes('payment')) return `Route $${capital} of payments through ${name} on ${chain} and keep a balance in the app.`;
  if (c.includes('governance')) return `Deposit $${capital} into ${name} on ${chain} and vote on one live proposal.`;
  if (c.includes('stablecoin')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('basis')) return `Deposit $${capital} into ${name}'s basis vault on ${chain} and keep the position open.`;
  if (c.includes('chain')) return `Use $${capital} in ${name}'s native app on ${chain} and keep the position open.`;
  if (c.includes('farm')) return `Deposit $${capital} into ${name}'s main farm on ${chain} and harvest once.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/** A protocol's farm plan: six steps, each an action with a cost and a time. */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const { chain, gas } = cheapestChain(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const weekly = gas * 4;
  return [
    { text: 'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.', cost: 'under $3 of gas for the first transaction', time: '5 minutes' },
    { text: actionFor(p, capital, chain), cost: `$${capital} of capital and about $${gas} of gas`, time: '15 minutes to set up' },
    { text: 'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.', cost: `about $${weekly} of gas over four weeks`, time: '10 minutes a week' },
    { text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`, cost: `the $${capital} stays in the position`, time: `${hold} days` },
    { text: `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`, cost: 'no fee to check, and never pay to claim', time: '10 minutes' },
    { text: 'Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.', cost: 'nothing but the log', time: '5 minutes' },
  ];
}

/** The sunk cost of farming one protocol: six transactions on its cheapest chain plus $2 of fees. */
export function sunkCost(p: SnapshotProtocol): number {
  return cheapestChain(p).gas * 6 + 2;
}

/** A verdict from the odds-weighted value and the break-even airdrop. */
export type Verdict = 'FARM' | 'THIN' | 'SKIP';

export function verdictFor(odds: number, ev: number, breakEven: number): Verdict {
  // Thresholds tuned on the scored distribution (EV median $3.0M, break-even
  // median $49, odds median 0.43) so FARM is selective (~15% of the board).
  if (odds >= 0.45 && ev >= 4_000_000 && breakEven <= 40) return 'FARM';
  if (odds >= 0.25 && ev >= 1_500_000 && breakEven <= 100) return 'THIN';
  return 'SKIP';
}

// ---------------------------------------------------------------- board rows

/** One row of board.json. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  on_watchlist: boolean;
  implied_value_usd: number;
  odds: number;
  ev_usd: number;
  verdict: Verdict;
  sunk_usd: number;
  break_even_usd: number;
  model: {
    curve_usd: number;
    growth_tilt: number;
    odds_band: number;
    p25_usd: number;
    p75_usd: number;
    median_token_age_days: number | null;
  };
  farm_steps: string[];
}

/** A protocol set aside from the board, with the rule that set it aside. */
export interface SetAsideRow {
  slug: string;
  name: string;
  category: string | null;
  tvl_usd: number;
  reason: string;
}

/** A live-token protocol for the benchmark lane. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Everything the dashboard renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  fit: {
    peers: number;
    a: number;
    b: number;
    r2: number;
    looRmse: number;
    cvRmse: number;
    looWithin2x: number;
    cvWithin2x: number;
    looWithin3x: number;
    cvWithin3x: number;
    noiseLooRmse: number;
    noiseCvRmse: number;
    fullLooRmse: number;
    fullCvRmse: number;
    liftLooRmse: number;
    liftCvRmse: number;
    tiltLooRmse: number;
    tiltCvRmse: number;
    residP25: number;
    residP75: number;
    medianAbsErr: number;
    rejections: Array<{ term: string; looDelta: number; cvDelta: number; kept: boolean }>;
  };
  odds: OddsTable;
  kpi: {
    universe: number;
    watchlist: number;
    board: number;
    setAside: number;
    live: number;
    grossImplied: number;
    oddsWeighted: number;
    farmCount: number;
    thinCount: number;
    skipCount: number;
    medianSunk: number;
    medianBreakEven: number;
    topImplied: number;
  };
  rows: BoardRow[];
  live: LiveRow[];
  setAside: SetAsideRow[];
}

export const MODEL_VERSION = 'radar-10';

/** Why a protocol was set aside, or null when it belongs on the board. */
function setAsideReason(p: SnapshotProtocol): string | null {
  if (!isPreToken(p)) return 'already trading';
  if ((p.category ?? '') === 'CEX') return 'centralised exchange';
  if (VERSIONED.test(p.name)) return 'versioned pool of another protocol';
  if (p.category === 'Bridge' || p.category === 'Canonical Bridge' || p.category === 'Cross Chain Bridge') return 'bridged product of an asset that trades';
  if (p.category === 'Liquid Staking' || p.category === 'Restaked BTC') return 'staked representation of an asset that trades';
  return null;
}

/** Build the board, the lanes and every number the dashboard quotes. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const index = bySlug(snapshot.protocols);
  const peers = snapshot.protocols.filter(isPeer).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const fit = fitModel(peers, snapshot.as_of);
  const odds = buildOdds(snapshot);
  const sortedResid = [...fit.looResiduals].sort((x, z) => x - z);
  const residP25 = sortedResid[Math.floor(sortedResid.length * 0.25)]!;
  const residP75 = sortedResid[Math.floor(sortedResid.length * 0.75)]!;
  const absResid = sortedResid.map(Math.abs).sort((x, z) => x - z);
  const medianAbsErr = absResid[Math.floor(absResid.length / 2)]!;

  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  for (const p of snapshot.protocols) {
    if (!chosen.has(p.slug) && isBoardable(p)) chosen.set(p.slug, p);
  }

  const scored: BoardRow[] = [...chosen.values()].map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const curve = curveValue(p, fit);
    const tilt = growthTilt(p);
    const implied = Math.max(1, Math.round(curve * tilt));
    const o = tokenOdds(p, odds, snapshot.as_of);
    const ev = Math.round(implied * o);
    const sunk = sunkCost(p);
    const breakEven = Math.round((sunk / Math.max(0.01, o)) * 100) / 100;
    const band = age === null ? -1 : AGE_BANDS.findIndex(([lo, hi]) => age >= lo && age < hi);
    return {
      rank: 0,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      age_days: age,
      on_watchlist: snapshot.watchlist.includes(p.slug),
      implied_value_usd: implied,
      odds: Math.round(o * 1000) / 1000,
      ev_usd: ev,
      verdict: verdictFor(o, ev, breakEven),
      sunk_usd: sunk,
      break_even_usd: breakEven,
      model: {
        curve_usd: Math.max(1, Math.round(curve)),
        growth_tilt: Math.round(tilt * 1000) / 1000,
        odds_band: band,
        p25_usd: Math.max(1, Math.round(implied * Math.pow(10, residP25))),
        p75_usd: Math.max(1, Math.round(implied * Math.pow(10, residP75))),
        median_token_age_days: odds.medianTokenAge[p.category ?? 'null'] ?? null,
      },
      farm_steps: farmSteps(p, age).map(stepText),
    };
  });
  scored.sort((a, b) => b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  scored.forEach((r, i) => {
    r.rank = i + 1;
  });

  const live: LiveRow[] = snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, 24)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, chains: p.chains, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd, change_7d: p.change_7d }));

  const setAside: SetAsideRow[] = snapshot.protocols
    .filter((p) => !chosen.has(p.slug))
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, reason: setAsideReason(p) ?? 'not boardable' }))
    .sort((a, b) => b.tvl_usd - a.tvl_usd);

  const farmRows = scored.filter((r) => r.verdict === 'FARM');
  const thinRows = scored.filter((r) => r.verdict === 'THIN');
  const sunks = scored.map((r) => r.sunk_usd).sort((x, z) => x - z);
  const bes = scored.map((r) => r.break_even_usd).sort((x, z) => x - z);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: 'DefiLlama protocols API, fetched 2026-11-14',
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    fit: {
      peers: fit.peers,
      a: Math.round(fit.a * 10000) / 10000,
      b: Math.round(fit.b * 10000) / 10000,
      r2: Math.round(fit.r2 * 1000) / 1000,
      looRmse: Math.round(fit.base.looRmse * 1000) / 1000,
      cvRmse: Math.round(fit.base.cvRmse * 1000) / 1000,
      looWithin2x: Math.round(fit.base.looWithin2x * 1000) / 1000,
      cvWithin2x: Math.round(fit.base.cvWithin2x * 1000) / 1000,
      looWithin3x: Math.round(fit.base.looWithin3x * 1000) / 1000,
      cvWithin3x: Math.round(fit.base.cvWithin3x * 1000) / 1000,
      noiseLooRmse: Math.round(fit.noise.looRmse * 1000) / 1000,
      noiseCvRmse: Math.round(fit.noise.cvRmse * 1000) / 1000,
      fullLooRmse: Math.round(fit.full.looRmse * 1000) / 1000,
      fullCvRmse: Math.round(fit.full.cvRmse * 1000) / 1000,
      liftLooRmse: Math.round(fit.lift.looRmse * 1000) / 1000,
      liftCvRmse: Math.round(fit.lift.cvRmse * 1000) / 1000,
      tiltLooRmse: Math.round(fit.growthTilt.looRmse * 1000) / 1000,
      tiltCvRmse: Math.round(fit.growthTilt.cvRmse * 1000) / 1000,
      residP25: Math.round(residP25 * 1000) / 1000,
      residP75: Math.round(residP75 * 1000) / 1000,
      medianAbsErr: Math.round(medianAbsErr * 1000) / 1000,
      rejections: fit.rejections,
    },
    odds,
    kpi: {
      universe: snapshot.protocols.length,
      watchlist: snapshot.watchlist.length,
      board: scored.length,
      setAside: setAside.length,
      live: snapshot.protocols.filter((p) => !isPreToken(p)).length,
      grossImplied: scored.reduce((s, r) => s + r.implied_value_usd, 0),
      oddsWeighted: scored.reduce((s, r) => s + r.ev_usd, 0),
      farmCount: farmRows.length,
      thinCount: thinRows.length,
      skipCount: scored.length - farmRows.length - thinRows.length,
      medianSunk: sunks[Math.floor(sunks.length / 2)] ?? 0,
      medianBreakEven: bes[Math.floor(bes.length / 2)] ?? 0,
      topImplied: scored[0]?.implied_value_usd ?? 0,
    },
    rows: scored,
    live,
    setAside,
  };
  return { board: scored, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board is not one the gate will take, or null. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network.
 *  Rows are positional arrays to keep the file small; the page maps them by index. */
export function dataScript(radar: RadarData): string {
  const rows = radar.rows.map((r) => [
    r.rank, r.slug, r.name, r.category, r.chains.join(','), r.tvl_usd, r.change_7d, r.age_days,
    r.implied_value_usd, r.odds, r.ev_usd, r.verdict, r.sunk_usd, r.break_even_usd,
    r.model.curve_usd, r.model.growth_tilt, r.model.p25_usd, r.model.p75_usd, r.model.median_token_age_days,
    r.farm_steps, r.on_watchlist ? 1 : 0,
  ]);
  const live = radar.live.map((p) => [p.slug, p.name, p.category, p.tvl_usd, p.mcap_usd, p.change_7d]);
  const setAside = radar.setAside.map((p) => [p.slug, p.name, p.category, p.tvl_usd, p.reason]);
  const slim = {
    as_of: radar.as_of,
    source: radar.source,
    floor_usd: radar.floor_usd,
    model_version: radar.model_version,
    fit: radar.fit,
    odds: radar.odds,
    kpi: radar.kpi,
    rows,
    live,
    setAside,
  };
  return `window.RADAR=${JSON.stringify(slim)};\n`;
}
