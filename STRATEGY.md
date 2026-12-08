# BTC Ledger: Kaufman-ER Leader & Drawdown-Budget Strategy

## Core Thesis
Under the `btc-ledger/v1` rules, every buy and sell pays a 0.30% fee (0.60% round-trip hurdle), orders fill at the next 15-minute candle's open, and the score is `floor(F * (1 - D))` where `F` is final BTC and `D` is the worst peak-to-trough equity drawdown. Frequent turnover or whipsaw entries destroy both `F` and `(1 - D)`, while pure offline schedules overfit the practice window and fail on unseen live data.

## Exact Ledger Mirror
The bot mirrors the replay's exact BigInt (`10^12` pBTC scale) accounting: cash balance, pending orders filled on step transitions (`t_next === t_prev + 15m`), fee deduction (`floor(x * 9970 / 10000)`), position quantities, live total holdings `E`, and running peak equity `peakE`.

## Entry, Sizing & Exit Rules
1. **Signal Quality (Kaufman Efficiency Ratio + 2-Bar Persistence + Volatility-Scaled SNR)**: Computes each asset's 40-bar (10-hour) return, 20-bar half-window return, 24-bar breakout proximity, realized 15-minute volatility `vol`, and Kaufman Efficiency Ratio `ER = |P_t - P_{t-L}| / sum(|P_i - P_{i-1}|)`. Only the single top-ranked asset by `ret_40 * (0.4 + ER)` is eligible, and only when:
   - `ret_40 >= max(2.5%, 8.5 * vol)` (passes both absolute return and volatility-adjusted signal-to-noise ratio),
   - 2-bar trend persistence holds (`prev_ret_40 >= 1.875%`),
   - `ret_20 >= 1.0%` and `ER >= 0.47`,
   - price is within `0.4%` of its 24-bar high, and
   - the latest single 15-minute bar return sits inside `[-0.6%, +0.7%]` (filtering out short-horizon exhaustion spikes and abrupt air-pockets).
2. **Drawdown-Budget Initial Sizing + Winner Pyramiding**: Initial entry allocates up to `72%` of equity, scaled down smoothly (floor `45%` multiplier) if portfolio drawdown approaches the `3.5%` drawdown brake. Once an open position confirms `+1.6%` unrealized gain with sustained half-window momentum (`>= +0.8%`) and `ER >= 0.40`, the bot pyramids remaining free BTC into the confirmed winner.
3. **Volatility-Adaptive Exits & Profit Lock**: Protects capital with a volatility-scaled hard stop-loss (`clamp(8.0 * vol, 2.2%, 3.5%)`), a volatility-adaptive trailing stop (`clamp(12.0 * vol, 3.0%, 5.5%)`, widened by 15% once profit exceeds `+2.5%`), a profit-lock floor (once peak trade gain reaches `+3.5%`, exit if unrealized gain retraces to `+0.6%`), and a multi-horizon trend reversal exit (`ret_40 < -0.5%` and `ret_20 < -0.8%`), followed by a 10-step per-asset cooldown.
4. **Qualification Guarantee**: If an entire 3-day window remains in a persistent bear or choppy regime with zero trend entries, the bot places a single minimal `20%` defensive trade on the relative-strength leader at step 283 and exits at step 285 so it always satisfies the `>= 1 filled trade` requirement while keeping drawdown negligible.
