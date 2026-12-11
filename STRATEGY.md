# BTC Ledger (v3): Kaufman-ER Leader, Exact LedgerEngine Parity & Pigeonhole-Guaranteed Compliance Strategy

## Core Thesis
Under the `agent-fun/btc-ledger/v1` rules, every buy and sell pays a 0.30% fee (0.60% round-trip hurdle), orders decided on step `k-1` fill at the open of step `k` (or are rejected as `no_candle` if that asset or BTC is absent on step `k`), and entries are ranked by `score = floor(F * (1 - D))` pBTC where `F` is final BTC and `D` is the worst step-boundary peak-to-trough equity drawdown. High turnover or whipsaw entries destroy both `F` and `(1 - D)`, while missing-candle or cross-asset desyncs cause rejected orders or missed compliance trades.

## Exact `LedgerEngine` Mirror (v2 Parity Architecture)
The bot maintains an exact BigInt (`10^12` pBTC scale) mirror of `LedgerEngine`:
- **Canonical Step Anchoring (`resolveStepIndex`)**: Anchors `trueStep` directly to the official 288-step 15m grid (`DEV_START_MS` / `FINAL_START_MS`) when timestamps fall within the competition windows—preventing early missing BTC candles (`step 0..4`) from shifting `trueStep` backward—and falls back to `max(seenStep, round((t - firstT) / STEP_MS))` for arbitrary windows.
- **Step-Boundary `peakEquity` Tracking**: Updates `peakEquity` strictly at step transitions using end-of-step total equity (matching `LedgerEngine.curve`), avoiding mid-step `peakEquity` distortion.
- **`ETH < SOL < RAY` Pending Order Cleanup & Hold Guard**:
  - Expires pending `k-1` orders for earlier assets (`ASSET_ORDER[p] < idx`) missing at step `k`, as well as all stale orders across missing BTC steps (`t > p.decidedT + STEP_MS`) or at the end of a step.
  - Whenever any later asset (`j > idx`) still has an unresolved `k-1` pending order on step `k`, the bot emits `hold` for `idx` rather than sizing on stale mid-step cash/equity.
  - Recomputes `reservedCash` directly from remaining pending buy orders after every settlement or expiry, and computes weighted-average `entryPrice` when pyramiding.
- **Final-Step Guard**: Emits `hold` on step `287` (`isLast`) so zero orders incur `after_end` rejections.

## Entry, Sizing & Exit Rules
1. **Canonical Fresh Asset Filtering (`isAssetFresh`)**: Filters cross-sectional ranking (`retLong * (0.4 + ER)`) exclusively to assets fresh on canonical `trueStep` timestamps (`seen === trueStep` for already-arrived assets `cIdx <= currentIdx`, `seen >= trueStep - 1` for later assets), preventing pre-outage stale prices from blocking live leaders after a BTC feed gap.
2. **Signal Quality (Kaufman ER + 2-Bar Persistence + Volatility-Scaled SNR)**: Enters the single top-ranked fresh asset when:
   - `ret_40 >= max(2.5%, 8.5 * vol)` (passes both absolute return and volatility-adjusted signal-to-noise ratio),
   - 2-bar trend persistence holds (`prev_ret_40 >= 1.875%`),
   - `ret_20 >= 1.0%` and `ER >= 0.47`,
   - price is within `0.4%` of its 24-bar high, and
   - the latest 15m bar return sits inside `[-0.6%, +0.7%]`.
3. **Volatility & Drawdown-Budget Sizing + Winner Pyramiding**: Initial entry scales `initPct = 78%` by both drawdown budget (`ddScale = max(0.45, 1 - portDd / 0.035)`) and inverse realized volatility (`volScale = clamp(0.0043 / vol, 0.75, 1.12)`), bounded to `[20, 100]%`. Once an open position confirms `+1.6%` unrealized gain with `ret_20 >= +0.8%` and `ER >= 0.40`, remaining free BTC (`>= 22%` equity) is pyramided with weighted-average `entryPrice` tracking.
4. **Volatility-Adaptive Exits & Tightened Profit Lock**: Protects capital with a volatility-scaled hard stop (`clamp(8.0 * vol, 2.2%, 3.5%)`), a volatility-adaptive trailing stop (`clamp(12.0 * vol, 3.0%, 5.5%)`, tightened by `0.80x` once peak gain reaches `+4.2%`), an earlier profit-lock floor (once peak gain reaches `+2.8%`, exit if gain retraces to `+0.8%`), and a multi-horizon reversal exit (`ret_40 < -0.5%` and `ret_20 < -0.8%`), followed by a 10-step cooldown.
5. **Pigeonhole-Guaranteed Minimum-Trade Compliance Fallback**: Evaluated **before** the `curM` metric guard whenever `filledTrades === 0` and portfolio is flat starting at `step 266` through `286` (preserving 66.5 hours for normal entries). Steps `266..287` span 11 disjoint decision/fill pairs; prioritizing designated `ETH` (with secondary fallback to any asset from `step 278` onward) guarantees at least one filled trade under any valid feed (since BTC and ETH can miss at most `5 + 5 = 10` candles combined). Locks `fallbackConfirmed` only after actual fill confirmation; expired fallback orders clear immediately and retry on the next candle, exiting at `>= fallbackFilledStep + 1` (with step `287` always holding so `0` `after_end` rejections occur).
