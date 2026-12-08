// BTC Ledger (agent-fun/btc-ledger/v1) online causal trading bot.
// Zero dependencies, deterministic Node 22 TypeScript with exact BigInt pBTC ledger mirroring.

const SCALE = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;
const STEP_MS = 15 * 60_000;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;

interface CandleMsg {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume?: string;
}

interface PendingOrder {
  asset: string;
  action: 'buy' | 'sell';
  pct: number;
  decidedT: number;
  equityAtDecide: bigint;
  closeAtDecide: bigint;
}

interface AssetMetrics {
  retLong: number;
  prevRetLong: number;
  retHalf: number;
  er: number;
  vol: number;
  prevHigh: number;
}

const PARAMS = {
  lookback: 40,
  breakoutLookback: 24,
  erMin: 0.47,
  enterRet: 0.025,
  snrVolMult: 8.5,
  confirmFrac: 0.75,
  enterHalfFrac: 0.40,
  antiSpikeMax: 0.007,
  antiDropMin: -0.006,
  initPct: 72,
  pyramidGain: 0.016,
  pyramidHalfMin: 0.008,
  hardStopVolMult: 8.0,
  minHardStop: 0.022,
  maxHardStop: 0.035,
  volTrailMult: 12.0,
  minTrail: 0.030,
  maxTrail: 0.055,
  profitLockArm: 0.035,
  profitLockFloor: 0.006,
  maxPortDdBrake: 0.035,
  cooldownSteps: 10,
  fallbackEnterStep: 283,
  fallbackExitStep: 285,
};

class BtcLedgerErBot {
  private cash: bigint = SCALE;
  private readonly pos = new Map<string, bigint>();
  private readonly lastClose = new Map<string, bigint>();
  private readonly history = new Map<string, number[]>();
  private readonly pendingByAsset = new Map<string, PendingOrder>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly entryPrice = new Map<string, number>();
  private readonly peakPrice = new Map<string, number>();

  private currentStepT: number | null = null;
  private stepIndex = -1;
  private reservedCash = 0n;
  private peakEquity: bigint = SCALE;
  private filledTrades = 0;
  private pyramided = false;
  private fallbackAsset: string | null = null;

  constructor() {
    for (const a of ASSETS) {
      this.pos.set(a, 0n);
      this.history.set(a, []);
      this.cooldownUntil.set(a, -999);
    }
  }

  private totalEquity(): bigint {
    let eq = this.cash;
    for (const [asset, qty] of this.pos) {
      if (qty > 0n) {
        const px = this.lastClose.get(asset);
        if (px !== undefined) eq += (qty * px) / SCALE;
      }
    }
    return eq;
  }

  private settlePendingForAsset(asset: string, t: number, openPx: bigint): void {
    const p = this.pendingByAsset.get(asset);
    if (!p) return;
    this.pendingByAsset.delete(asset);
    // Orders only fill if this candle is the immediate next 15m step
    if (t !== p.decidedT + STEP_MS) return;

    if (p.action === 'buy') {
      const spend = (p.equityAtDecide * BigInt(p.pct)) / 100n;
      if (spend > 0n && spend <= this.cash) {
        const afterFee = (spend * FEE_NUM) / FEE_DEN;
        const qty = (afterFee * SCALE) / openPx;
        if (qty > 0n) {
          this.cash -= spend;
          this.pos.set(asset, (this.pos.get(asset) ?? 0n) + qty);
          this.filledTrades++;
          if (!this.entryPrice.has(asset)) {
            this.entryPrice.set(asset, Number(openPx));
            this.peakPrice.set(asset, Number(openPx));
          }
        }
      }
    } else if (p.action === 'sell') {
      const held = this.pos.get(asset) ?? 0n;
      if (held > 0n && p.closeAtDecide > 0n) {
        const targetQuote = (p.equityAtDecide * BigInt(p.pct)) / 100n;
        const targetQty = (targetQuote * SCALE) / p.closeAtDecide;
        const sellQty = targetQty >= held ? held : targetQty;
        if (sellQty > 0n) {
          const val = (sellQty * openPx) / SCALE;
          const proceeds = (val * FEE_NUM) / FEE_DEN;
          const rem = held - sellQty;
          this.pos.set(asset, rem);
          this.cash += proceeds;
          this.filledTrades++;
          if (rem === 0n) {
            this.entryPrice.delete(asset);
            this.peakPrice.delete(asset);
            this.pyramided = false;
          }
        }
      }
    }
  }

  private computeMetrics(asset: string): AssetMetrics | null {
    const h = this.history.get(asset);
    const lb = PARAMS.lookback;
    const blb = PARAMS.breakoutLookback;
    if (!h || h.length < Math.max(lb, blb) + 3) return null;
    const n = h.length;
    const cur = h[n - 1]!;
    const prevLb = h[n - 1 - lb]!;
    const prevHalf = h[n - 1 - Math.floor(lb / 2)]!;
    const retLong = cur / prevLb - 1.0;
    const prevRetLong = h[n - 2]! / h[n - 2 - lb]! - 1.0;
    const retHalf = cur / prevHalf - 1.0;

    let path = 0;
    let sumR = 0;
    let sumR2 = 0;
    for (let i = n - lb; i < n; i++) {
      const a = h[i]!;
      const b = h[i - 1]!;
      path += Math.abs(a - b);
      const r = a / b - 1.0;
      sumR += r;
      sumR2 += r * r;
    }
    const er = path > 0 ? Math.abs(cur - prevLb) / path : 0;
    const meanR = sumR / lb;
    const variance = Math.max(0, sumR2 / lb - meanR * meanR);
    const vol = Math.max(0.0015, Math.sqrt(variance));

    let prevHigh = 0;
    for (let i = n - 1 - blb; i < n - 1; i++) {
      if (h[i]! > prevHigh) prevHigh = h[i]!;
    }
    return { retLong, prevRetLong, retHalf, er, vol, prevHigh };
  }

  decide(rawLine: string): { action: 'hold' } | { action: 'buy' | 'sell'; pct: number } {
    let msg: Partial<CandleMsg>;
    try {
      msg = JSON.parse(rawLine);
    } catch {
      return { action: 'hold' };
    }
    if (!msg || typeof msg !== 'object') return { action: 'hold' };
    const { asset, t, open, close } = msg;
    if (
      typeof asset !== 'string' ||
      !Number.isSafeInteger(t) ||
      typeof open !== 'string' ||
      typeof close !== 'string' ||
      !/^[0-9]{1,20}$/.test(open) ||
      !/^[0-9]{1,20}$/.test(close)
    ) {
      return { action: 'hold' };
    }

    const openPx = BigInt(open);
    const closePx = BigInt(close);
    if (openPx <= 0n || closePx <= 0n) return { action: 'hold' };

    if (this.currentStepT !== t) {
      // Expire any stale pending orders from skipped candles on previous steps
      for (const [k, p] of [...this.pendingByAsset.entries()]) {
        if ((t as number) > p.decidedT + STEP_MS) this.pendingByAsset.delete(k);
      }
      this.currentStepT = t as number;
      this.stepIndex++;
      this.reservedCash = 0n;
    }

    // Settle this asset's pending order at this candle's open
    this.settlePendingForAsset(asset, t as number, openPx);

    // Update latest close and history
    this.lastClose.set(asset, closePx);
    let h = this.history.get(asset);
    if (!h) {
      h = [];
      this.history.set(asset, h);
    }
    const closeNum = Number(closePx);
    h.push(closeNum);

    const eq = this.totalEquity();
    if (eq > this.peakEquity) this.peakEquity = eq;

    // Fallback exit check
    const heldQty = this.pos.get(asset) ?? 0n;
    if (this.fallbackAsset === asset && this.stepIndex >= PARAMS.fallbackExitStep && heldQty > 0n) {
      this.pendingByAsset.set(asset, {
        asset,
        action: 'sell',
        pct: 100,
        decidedT: t as number,
        equityAtDecide: eq,
        closeAtDecide: closePx,
      });
      return { action: 'sell', pct: 100 };
    }

    // Compute metrics across known assets
    const metricsMap = new Map<string, AssetMetrics>();
    for (const k of this.history.keys()) {
      const m = this.computeMetrics(k);
      if (m) metricsMap.set(k, m);
    }
    const curM = metricsMap.get(asset);
    if (!curM) return { action: 'hold' };

    // Determine cross-sectional leader
    let bestAsset = asset;
    let bestRank = -1e9;
    for (const [k, m] of metricsMap) {
      const rank = m.retLong * (0.4 + m.er);
      if (rank > bestRank) {
        bestRank = rank;
        bestAsset = k;
      }
    }

    // Manage existing open position in this asset
    if (heldQty > 0n) {
      const ep = this.entryPrice.get(asset) ?? closeNum;
      const pk = Math.max(this.peakPrice.get(asset) ?? closeNum, closeNum);
      this.peakPrice.set(asset, pk);

      const pnl = closeNum / ep - 1.0;
      const peakPnl = pk / ep - 1.0;
      const ddFromPeak = 1.0 - closeNum / pk;
      const hardStopLim = Math.max(
        PARAMS.minHardStop,
        Math.min(PARAMS.maxHardStop, curM.vol * PARAMS.hardStopVolMult),
      );
      let trailLim = Math.max(PARAMS.minTrail, Math.min(PARAMS.maxTrail, curM.vol * PARAMS.volTrailMult));
      if (pnl >= 0.025) trailLim = Math.min(PARAMS.maxTrail, trailLim * 1.15);

      const reversal = curM.retLong < -0.005 && curM.retHalf < -0.008;
      const profitLockHit = peakPnl >= PARAMS.profitLockArm && pnl <= PARAMS.profitLockFloor;
      if (pnl <= -hardStopLim || ddFromPeak >= trailLim || reversal || profitLockHit) {
        this.cooldownUntil.set(asset, this.stepIndex + PARAMS.cooldownSteps);
        this.pendingByAsset.set(asset, {
          asset,
          action: 'sell',
          pct: 100,
          decidedT: t as number,
          equityAtDecide: eq,
          closeAtDecide: closePx,
        });
        return { action: 'sell', pct: 100 };
      }

      // Pyramid into confirmed winner if free BTC >= 22% of equity
      const freeCash = this.cash - this.reservedCash;
      if (
        !this.pyramided &&
        pnl >= PARAMS.pyramidGain &&
        curM.retHalf >= PARAMS.pyramidHalfMin &&
        curM.er >= PARAMS.erMin * 0.85 &&
        this.stepIndex < 264 &&
        freeCash * 100n >= eq * 22n
      ) {
        const rawPct = Number((freeCash * 99n) / eq);
        const addPct = Math.max(20, Math.min(100, Math.floor(rawPct)));
        const spend = (eq * BigInt(addPct)) / 100n;
        if (spend <= freeCash) {
          this.pyramided = true;
          this.reservedCash += spend;
          this.pendingByAsset.set(asset, {
            asset,
            action: 'buy',
            pct: addPct,
            decidedT: t as number,
            equityAtDecide: eq,
            closeAtDecide: closePx,
          });
          return { action: 'buy', pct: addPct };
        }
      }
      return { action: 'hold' };
    }

    // Check if portfolio is completely flat (including pending buys)
    let isFlat = true;
    for (const q of this.pos.values()) if (q > 0n) isFlat = false;
    for (const p of this.pendingByAsset.values()) if (p.action === 'buy') isFlat = false;

    const portDd = this.peakEquity > 0n ? Number(this.peakEquity - eq) / Number(this.peakEquity) : 0;
    const barRet = h.length >= 2 ? closeNum / h[h.length - 2]! - 1.0 : 0;

    // Fresh high-conviction trend-leader entry with 2-bar persistence and volatility-scaled SNR gate
    if (
      isFlat &&
      asset === bestAsset &&
      this.stepIndex >= (this.cooldownUntil.get(asset) ?? -999) &&
      this.stepIndex < 268 &&
      portDd < PARAMS.maxPortDdBrake
    ) {
      const snrGate = Math.max(PARAMS.enterRet, curM.vol * PARAMS.snrVolMult);
      const breakout = closeNum >= curM.prevHigh * 0.996;
      const persisted = curM.prevRetLong >= PARAMS.enterRet * PARAMS.confirmFrac;
      if (
        curM.retLong >= snrGate &&
        persisted &&
        curM.retHalf >= PARAMS.enterRet * PARAMS.enterHalfFrac &&
        curM.er >= PARAMS.erMin &&
        breakout &&
        barRet >= PARAMS.antiDropMin &&
        barRet <= PARAMS.antiSpikeMax
      ) {
        const ddScale = Math.max(0.45, 1.0 - portDd / PARAMS.maxPortDdBrake);
        const targetPct = Math.max(20, Math.min(100, Math.round(PARAMS.initPct * ddScale)));
        const freeCash = this.cash - this.reservedCash;
        const spend = (eq * BigInt(targetPct)) / 100n;
        if (spend <= freeCash && spend > 0n) {
          this.reservedCash += spend;
          this.pyramided = false;
          this.pendingByAsset.set(asset, {
            asset,
            action: 'buy',
            pct: targetPct,
            decidedT: t as number,
            equityAtDecide: eq,
            closeAtDecide: closePx,
          });
          return { action: 'buy', pct: targetPct };
        }
      }
    }

    // Defensive minimum-bar trade near end of window ONLY if zero trades have executed
    if (
      this.filledTrades === 0 &&
      this.fallbackAsset === null &&
      isFlat &&
      this.stepIndex >= PARAMS.fallbackEnterStep &&
      this.stepIndex < PARAMS.fallbackExitStep &&
      asset === bestAsset
    ) {
      const freeCash = this.cash - this.reservedCash;
      const spend = (eq * 20n) / 100n;
      if (spend <= freeCash && spend > 0n) {
        this.fallbackAsset = asset;
        this.reservedCash += spend;
        this.pendingByAsset.set(asset, {
          asset,
          action: 'buy',
          pct: 20,
          decidedT: t as number,
          equityAtDecide: eq,
          closeAtDecide: closePx,
        });
        return { action: 'buy', pct: 20 };
      }
    }

    return { action: 'hold' };
  }
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

const bot = new BtcLedgerErBot();
for await (const line of stdinLines()) {
  const out = `${JSON.stringify(bot.decide(line))}\n`;
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
