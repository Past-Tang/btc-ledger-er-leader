// BTC Ledger (agent-fun/btc-ledger/v1) online causal trading bot (v2).
// Zero dependencies, deterministic Node 22 TypeScript with exact BigInt pBTC LedgerEngine parity.

const SCALE = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;
const STEP_MS = 15 * 60_000;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
const ASSET_ORDER: Record<string, number> = { ETH: 0, SOL: 1, RAY: 2 };

// Official 288-step 15m window bounds (used for exact step anchoring even with early missing BTC candles).
const DEV_START_MS = 1_796_083_200_000;
const DEV_END_MS = DEV_START_MS + 288 * STEP_MS;
const FINAL_START_MS = 1_796_990_400_000;
const FINAL_END_MS = FINAL_START_MS + 288 * STEP_MS;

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
  spend: bigint;
  sellQty: bigint;
  isFallback: boolean;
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
  initPct: 78,
  volTarget: 0.0043,
  volScaleMin: 0.75,
  volScaleMax: 1.12,
  pyramidGain: 0.016,
  pyramidHalfMin: 0.008,
  hardStopVolMult: 8.0,
  minHardStop: 0.022,
  maxHardStop: 0.035,
  volTrailMult: 12.0,
  minTrail: 0.030,
  maxTrail: 0.055,
  profitLock1Arm: 0.028,
  profitLock1Floor: 0.008,
  trailTightenArm: 0.042,
  trailTightenMult: 0.80,
  maxPortDdBrake: 0.035,
  cooldownSteps: 10,
  fallbackEnterStep: 266,
  fallbackStopStep: 287,
};

export class BtcLedgerErBot {
  private cash: bigint = SCALE;
  private readonly pos = new Map<string, bigint>();
  private readonly lastClose = new Map<string, bigint>();
  private readonly history = new Map<string, number[]>();
  private readonly pendingByAsset = new Map<string, PendingOrder>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly entryPrice = new Map<string, number>();
  private readonly peakPrice = new Map<string, number>();
  private readonly lastSeenStep = new Map<string, number>();
  private readonly lastSeenOrderStep = new Map<string, number>();

  private currentStepT: number | null = null;
  private firstT: number | null = null;
  private seenStep = -1;
  private trueStep = -1;
  private reservedCash = 0n;
  private peakEquity: bigint = SCALE;
  private filledTrades = 0;
  private pyramided = false;
  private fallbackAsset: string | null = null;
  private fallbackConfirmed = false;
  private fallbackFilledStep = -1;

  constructor() {
    for (const a of ASSETS) {
      this.pos.set(a, 0n);
      this.history.set(a, []);
      this.cooldownUntil.set(a, -999);
      this.lastSeenStep.set(a, -999);
      this.lastSeenOrderStep.set(a, -999);
    }
  }

  getMirrorState(): {
    cash: bigint;
    pos: Map<string, bigint>;
    equity: bigint;
    peakEquity: bigint;
    reservedCash: bigint;
    filledTrades: number;
    trueStep: number;
    seenStep: number;
    pendingCount: number;
  } {
    return {
      cash: this.cash,
      pos: new Map(this.pos),
      equity: this.totalEquity(),
      peakEquity: this.peakEquity,
      reservedCash: this.reservedCash,
      filledTrades: this.filledTrades,
      trueStep: this.trueStep,
      seenStep: this.seenStep,
      pendingCount: this.pendingByAsset.size,
    };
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

  private recomputeReservedCash(): void {
    let res = 0n;
    for (const p of this.pendingByAsset.values()) {
      if (p.action === 'buy') res += p.spend;
    }
    this.reservedCash = res;
  }

  private expirePending(asset: string): void {
    const p = this.pendingByAsset.get(asset);
    if (!p) return;
    this.pendingByAsset.delete(asset);
    if (p.isFallback && this.fallbackAsset === asset && !this.fallbackConfirmed) {
      this.fallbackAsset = null;
    }
  }

  private resolveStepIndex(t: number): number {
    if (t > DEV_START_MS && t <= DEV_END_MS && (t - DEV_START_MS) % STEP_MS === 0) {
      return Math.round((t - DEV_START_MS) / STEP_MS) - 1;
    }
    if (t > FINAL_START_MS && t <= FINAL_END_MS && (t - FINAL_START_MS) % STEP_MS === 0) {
      return Math.round((t - FINAL_START_MS) / STEP_MS) - 1;
    }
    const baseT = this.firstT ?? t;
    return Math.max(this.seenStep, Math.round((t - baseT) / STEP_MS));
  }

  private settlePendingForAsset(asset: string, t: number, openPx: bigint): void {
    const p = this.pendingByAsset.get(asset);
    if (!p) return;
    this.pendingByAsset.delete(asset);

    if (t !== p.decidedT + STEP_MS) {
      if (p.isFallback && this.fallbackAsset === asset && !this.fallbackConfirmed) {
        this.fallbackAsset = null;
      }
      this.recomputeReservedCash();
      return;
    }

    if (p.action === 'buy') {
      const spend = p.spend;
      if (spend > 0n && spend <= this.cash) {
        const afterFee = (spend * FEE_NUM) / FEE_DEN;
        const qty = (afterFee * SCALE) / openPx;
        if (qty > 0n) {
          const oldQty = this.pos.get(asset) ?? 0n;
          this.cash -= spend;
          this.pos.set(asset, oldQty + qty);
          this.filledTrades++;
          if (oldQty === 0n) {
            this.entryPrice.set(asset, Number(openPx));
            this.peakPrice.set(asset, Number(openPx));
            this.pyramided = false;
          } else {
            const oldEp = this.entryPrice.get(asset) ?? Number(openPx);
            const openNum = Number(openPx);
            const newQtyNum = Number(oldQty + qty);
            this.entryPrice.set(asset, (oldEp * Number(oldQty) + openNum * Number(qty)) / newQtyNum);
            this.peakPrice.set(asset, Math.max(this.peakPrice.get(asset) ?? openNum, openNum));
            this.pyramided = true;
          }
          if (p.isFallback) {
            this.fallbackConfirmed = true;
            this.fallbackFilledStep = this.trueStep;
          }
        } else if (p.isFallback && this.fallbackAsset === asset && !this.fallbackConfirmed) {
          this.fallbackAsset = null;
        }
      } else if (p.isFallback && this.fallbackAsset === asset && !this.fallbackConfirmed) {
        this.fallbackAsset = null;
      }
    } else if (p.action === 'sell') {
      const held = this.pos.get(asset) ?? 0n;
      if (held > 0n && p.sellQty > 0n) {
        const sellQty = p.sellQty >= held ? held : p.sellQty;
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
          if (this.fallbackAsset === asset) {
            this.fallbackAsset = null;
            this.fallbackConfirmed = false;
          }
        }
      }
    }

    this.recomputeReservedCash();
  }

  private isAssetFresh(candidate: string, currentIdx: number): boolean {
    const cIdx = ASSET_ORDER[candidate];
    if (cIdx === undefined) return false;
    const seen = this.lastSeenStep.get(candidate) ?? -999;
    return cIdx <= currentIdx ? seen === this.trueStep : seen >= this.trueStep - 1;
  }

  private hasUnresolvedLaterPending(currentIdx: number, t: number): boolean {
    for (const p of this.pendingByAsset.values()) {
      const pIdx = ASSET_ORDER[p.asset] ?? -1;
      if (p.decidedT < t && pIdx > currentIdx) {
        return true;
      }
    }
    return false;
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

  private queueSell(asset: string, t: number, eq: bigint, closePx: bigint, pct: number): { action: 'sell'; pct: number } | null {
    const held = this.pos.get(asset) ?? 0n;
    const existing = this.pendingByAsset.get(asset);
    const alreadySelling = existing && existing.action === 'sell' ? existing.sellQty : 0n;
    const left = held - alreadySelling;
    if (left <= 0n) return null;
    const want = (eq * BigInt(pct)) / 100n;
    const q = (want * SCALE) / closePx;
    if (q <= 0n) return null;
    const sellQty = q >= left ? left : q;
    this.pendingByAsset.set(asset, {
      asset,
      action: 'sell',
      pct,
      decidedT: t,
      spend: 0n,
      sellQty,
      isFallback: false,
    });
    this.recomputeReservedCash();
    return { action: 'sell', pct };
  }

  private queueBuy(
    asset: string,
    t: number,
    eq: bigint,
    pct: number,
    isFallback: boolean,
  ): { action: 'buy'; pct: number } | null {
    const freeCash = this.cash - this.reservedCash;
    const spend = (eq * BigInt(pct)) / 100n;
    if (spend <= 0n || spend > freeCash) return null;
    this.pendingByAsset.set(asset, {
      asset,
      action: 'buy',
      pct,
      decidedT: t,
      spend,
      sellQty: 0n,
      isFallback,
    });
    this.recomputeReservedCash();
    return { action: 'buy', pct };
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
      ASSET_ORDER[asset] === undefined ||
      !Number.isSafeInteger(t) ||
      typeof open !== 'string' ||
      typeof close !== 'string' ||
      !/^[0-9]{1,20}$/.test(open) ||
      !/^[0-9]{1,20}$/.test(close)
    ) {
      return { action: 'hold' };
    }

    const stepT = t as number;
    const openPx = BigInt(open);
    const closePx = BigInt(close);
    if (openPx <= 0n || closePx <= 0n) return { action: 'hold' };

    const idx = ASSET_ORDER[asset]!;

    // Step boundary transition: finalize previous step equity & peakEquity before processing new step
    if (this.currentStepT !== stepT) {
      if (this.currentStepT !== null) {
        // Any pending order from an earlier step that never arrived in currentStepT was rejected (no_candle)
        for (const [k, p] of [...this.pendingByAsset.entries()]) {
          if (p.decidedT < this.currentStepT) {
            this.expirePending(k);
          }
        }
        const prevEndEq = this.totalEquity();
        if (prevEndEq > this.peakEquity) this.peakEquity = prevEndEq;
      }

      // If BTC candle(s) were skipped between currentStepT and stepT, pending orders from currentStepT expired at missing step
      for (const [k, p] of [...this.pendingByAsset.entries()]) {
        if (stepT > p.decidedT + STEP_MS) {
          this.expirePending(k);
        }
      }
      this.recomputeReservedCash();

      this.currentStepT = stepT;
      if (this.firstT === null) this.firstT = stepT;
      this.seenStep++;
      this.trueStep = this.resolveStepIndex(stepT);
    }

    // Expire pending orders from step k-1 for earlier assets (order < idx) absent at step k
    for (const [k, p] of [...this.pendingByAsset.entries()]) {
      const pIdx = ASSET_ORDER[p.asset] ?? 99;
      if (p.decidedT < stepT && pIdx < idx) {
        this.expirePending(k);
      }
    }
    this.recomputeReservedCash();

    // Settle this asset's own pending order at this candle's open
    this.settlePendingForAsset(asset, stepT, openPx);

    // Update latest close, freshness, and history
    this.lastClose.set(asset, closePx);
    this.lastSeenStep.set(asset, this.trueStep);
    this.lastSeenOrderStep.set(asset, this.seenStep);
    let h = this.history.get(asset);
    if (!h) {
      h = [];
      this.history.set(asset, h);
    }
    const closeNum = Number(closePx);
    h.push(closeNum);

    // Never emit non-hold decisions on the final step (287): LedgerEngine rejects them as after_end
    if (this.trueStep >= 287) {
      return { action: 'hold' };
    }

    // If any later asset (j > idx) still has an unresolved k-1 pending order, hold so cash/equity never diverges mid-step
    if (this.hasUnresolvedLaterPending(idx, stepT)) {
      return { action: 'hold' };
    }

    const eq = this.totalEquity();
    const heldQty = this.pos.get(asset) ?? 0n;

    // Confirmed fallback exit check
    if (
      this.fallbackConfirmed &&
      this.fallbackAsset === asset &&
      heldQty > 0n &&
      (this.trueStep >= this.fallbackFilledStep + 1 || this.trueStep >= 285)
    ) {
      const dec = this.queueSell(asset, stepT, eq, closePx, 100);
      if (dec) return dec;
    }

    // Compute metrics ONLY across fresh/present assets
    const metricsMap = new Map<string, AssetMetrics>();
    for (const k of ASSETS) {
      if (!this.isAssetFresh(k, idx)) continue;
      const m = this.computeMetrics(k);
      if (m) metricsMap.set(k, m);
    }

    let bestAsset = asset;
    let bestRank = -1e9;
    for (const [k, m] of metricsMap) {
      const rank = m.retLong * (0.4 + m.er);
      if (rank > bestRank) {
        bestRank = rank;
        bestAsset = k;
      }
    }

    // Check if portfolio is completely flat (no positions and no pending buys)
    let isFlat = true;
    for (const q of this.pos.values()) if (q > 0n) isFlat = false;
    for (const p of this.pendingByAsset.values()) if (p.action === 'buy') isFlat = false;

    // P0-2: Pigeonhole-guaranteed minimum-trade fallback (steps 266..286 hold 11 disjoint decision/fill pairs;
    // BTC + designated ETH can miss at most 5+5=10 candles, guaranteeing >=1 executable pair on any valid feed)
    if (
      this.filledTrades === 0 &&
      !this.fallbackConfirmed &&
      this.fallbackAsset === null &&
      isFlat &&
      this.trueStep >= PARAMS.fallbackEnterStep &&
      this.trueStep < PARAMS.fallbackStopStep
    ) {
      const canFallbackNow =
        asset === 'ETH' ||
        (this.trueStep >= 278 &&
          (metricsMap.size === 0 ||
            (metricsMap.has(asset) && asset === bestAsset) ||
            this.trueStep >= 280));
      if (canFallbackNow) {
        const dec = this.queueBuy(asset, stepT, eq, 20, true);
        if (dec) {
          this.fallbackAsset = asset;
          return dec;
        }
      }
    }

    const curM = metricsMap.get(asset);
    if (!curM) return { action: 'hold' };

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
      if (peakPnl >= PARAMS.trailTightenArm) {
        trailLim = Math.max(PARAMS.minTrail * 0.65, trailLim * PARAMS.trailTightenMult);
      }

      const reversal = curM.retLong < -0.005 && curM.retHalf < -0.008;
      const profitLockHit = peakPnl >= PARAMS.profitLock1Arm && pnl <= PARAMS.profitLock1Floor;

      if (pnl <= -hardStopLim || ddFromPeak >= trailLim || reversal || profitLockHit) {
        const dec = this.queueSell(asset, stepT, eq, closePx, 100);
        if (dec) {
          this.cooldownUntil.set(asset, this.trueStep + PARAMS.cooldownSteps);
          return dec;
        }
      }

      // Pyramid into confirmed winner if free BTC >= 22% of equity
      const freeCash = this.cash - this.reservedCash;
      if (
        !this.pyramided &&
        pnl >= PARAMS.pyramidGain &&
        curM.retHalf >= PARAMS.pyramidHalfMin &&
        curM.er >= PARAMS.erMin * 0.85 &&
        this.trueStep < 264 &&
        freeCash * 100n >= eq * 22n
      ) {
        const rawPct = Number((freeCash * 99n) / eq);
        const addPct = Math.max(20, Math.min(100, Math.floor(rawPct)));
        const dec = this.queueBuy(asset, stepT, eq, addPct, false);
        if (dec) return dec;
      }
      return { action: 'hold' };
    }

    const portDd = this.peakEquity > 0n ? Number(this.peakEquity - eq) / Number(this.peakEquity) : 0;
    const barRet = h.length >= 2 ? closeNum / h[h.length - 2]! - 1.0 : 0;

    // Fresh high-conviction trend-leader entry with 2-bar persistence, SNR gate, and volatility+DD sizing
    if (
      isFlat &&
      asset === bestAsset &&
      this.trueStep >= (this.cooldownUntil.get(asset) ?? -999) &&
      this.trueStep < 268 &&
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
        const volScale = Math.max(
          PARAMS.volScaleMin,
          Math.min(PARAMS.volScaleMax, PARAMS.volTarget / curM.vol),
        );
        const targetPct = Math.max(20, Math.min(100, Math.round(PARAMS.initPct * ddScale * volScale)));
        const dec = this.queueBuy(asset, stepT, eq, targetPct, false);
        if (dec) {
          this.pyramided = false;
          return dec;
        }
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

const entryBase = (process.argv[1] ?? '').replace(/\\/g, '/').split('/').pop();
if (entryBase === 'main.ts' || entryBase === 'main.js') {
  const bot = new BtcLedgerErBot();
  for await (const line of stdinLines()) {
    const out = `${JSON.stringify(bot.decide(line))}\n`;
    if (!process.stdout.write(out)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}
