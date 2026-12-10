import { RISK, PORTFOLIO, STRATEGY, TIMEFRAMES, ATR, QUOTES, SESSIONS } from "../config.js";
import {
    placePosition,
    updateTrailingStop,
    getHistorical,
    enableTrailingStop,
    getOpenPositions,
    getAccountInfo,
    getMarketDetails,
    getDealConfirmation,
} from "../api.js";

class TradingService {
    constructor() {
        this.openTrades = [];
        this.profitThresholdReached = false;
        this.symbolMinSizes = {};
        this.virtualBalance = 10000;
        this.virtualPositions = [];
        this.orderAttempts = new Map();
        this.processingPrice = false;
    }

    setOpenTrades(trades) {
        this.openTrades = trades;
    }
    setProfitThresholdReached(reached) {
        this.profitThresholdReached = reached;
    }
    setSymbolMinSizes(minSizes) {
        this.symbolMinSizes = minSizes;
    }
    isSymbolTraded(symbol) {
        return this.openTrades.includes(symbol);
    }

    validatePrices(bid, ask, symbol) {
        if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid) {
            console.error(`[PriceValidation] Invalid prices for ${symbol}. Bid: ${bid}, Ask: ${ask}`);
            return false;
        }
        return true;
    }

    getActiveSymbols(timestampMs = Date.now()) {
        const now = new Date(timestampMs);
        const day = now.getUTCDay();
        const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
        if (day === 0 || day === 6) return [];
        if (RISK.DAILY_FORCED_CLOSE_UTC && minute >= Math.min(RISK.DAILY_LAST_ENTRY_MINUTE_UTC, RISK.DAILY_CLOSE_MINUTE_UTC)) return [];
        if (RISK.WEEKEND_FLAT && day === 5 && now.getUTCHours() >= Math.min(RISK.FRIDAY_LAST_ENTRY_HOUR_UTC, RISK.FRIDAY_CLOSE_HOUR_UTC)) return [];

        return [...new Set(Object.values(SESSIONS).filter((session) => {
            const [startHour, startMinute] = session.START.split(":").map(Number);
            const [endHour, endMinute] = session.END.split(":").map(Number);
            const start = startHour * 60 + startMinute;
            const end = endHour * 60 + endMinute;
            return start < end ? minute >= start && minute < end : minute >= start || minute < end;
        }).flatMap((session) => session.SYMBOLS))];
    }

    async executeTrade(signal, symbol, bid, ask, indicators = {}) {
        console.log(`\n🎯 ${symbol} ${signal.toUpperCase()} signal generated!`);
        const params = await this.calculateTradeParameters(signal, symbol, bid, ask, indicators);
        if (!params.size) return params.reason ?? "no_trade_size";
        if (indicators.quoteTime != null && (Date.now() - indicators.quoteTime > QUOTES.MAX_AGE_MS ||
            !(indicators.contextValidUntil > Date.now()) || !this.getActiveSymbols().includes(symbol))) return "signal_expired_before_order";
        // this.logTradeParameters(signal, params.size, params.stopLossPrice, params.takeProfitPrice, params.stopLossPips);
        try {
            const position = await this.executePosition(signal, symbol, params);
            return position?.dealReference ? "entry_accepted" : "missing_order_reference";
        } catch (error) {
            console.error(`[TradeExecution] Failed for ${symbol}:`, error.message);
            throw error;
        }
    }

    async calculateTradeParameters(signal, symbol, bid, ask, indicators = {}) {
        const atr = Number.isFinite(indicators?.atr) && indicators.atr > 0 ? indicators.atr : await this.calculateATR(symbol);
        const market = await getMarketDetails(symbol);
        const currentBid = Number(market.snapshot?.bid);
        const currentAsk = Number(market.snapshot?.offer);
        if (!this.validatePrices(currentBid, currentAsk, symbol) || market.snapshot.marketStatus !== "TRADEABLE") return { size: 0, reason: "market_unavailable" };
        const spread = Math.max(ask - bid, currentAsk - currentBid);
        if (!(spread > 0) || spread / atr > STRATEGY.MAX_SPREAD_ATR) return { size: 0, reason: "spread_widened_before_order" };
        const price = signal === "buy" ? currentAsk : currentBid;
        const quotedPrice = signal === "buy" ? ask : bid;
        if (Math.abs(price - quotedPrice) > Math.max(atr * STRATEGY.MAX_ENTRY_DRIFT_ATR, spread)) return { size: 0, reason: "price_moved_before_order" };

        const rule = market.dealingRules.minStopOrProfitDistance;
        const minimum = rule?.unit === "PERCENTAGE" ? price * Number(rule.value) / 100 : rule?.unit === "POINTS" ? Number(rule.value) : NaN;
        if (!Number.isFinite(minimum) || minimum < 0) return { size: 0, reason: "invalid_stop_rule" };
        const decimals = symbol.includes("JPY") ? 3 : 5;
        const tick = 10 ** -decimals;
        const distance = Math.max(STRATEGY.STOP_ATR_MULTIPLIER * atr, STRATEGY.STOP_SPREAD_MULTIPLIER * spread, minimum + spread + tick);
        const rawStop = signal === "buy" ? price - distance : price + distance;
        const stopLossPrice = Number(((signal === "buy" ? Math.floor(rawStop / tick) : Math.ceil(rawStop / tick)) * tick).toFixed(decimals));
        const stopLossDistance = Math.abs(price - stopLossPrice);
        const takeProfitDistance = STRATEGY.REWARD_RISK * stopLossDistance;
        const rawTarget = signal === "buy" ? price + takeProfitDistance : price - takeProfitDistance;
        const takeProfitPrice = Number(((signal === "buy" ? Math.ceil(rawTarget / tick) : Math.floor(rawTarget / tick)) * tick).toFixed(decimals));
        if (!(stopLossPrice > 0) || !(takeProfitPrice > 0)) return { size: 0, reason: "invalid_trade_levels" };
        const size = await this.positionSize(price, stopLossDistance, symbol, market);
        console.log(`[calculateTradeParameters] Size: ${size}`);

        // Trailing stop parameters
        const trailingStopParams = {
            activationPrice:
                signal === "buy"
                    ? price + stopLossDistance // Activate at 1R profit
                    : price - stopLossDistance,
            trailingDistance: atr, // Trail by 1 ATR
        };

        return {
            size,
            stopLossPrice,
            takeProfitPrice,
            stopLossPips: stopLossDistance / this.getPipValue(symbol),
            takeProfitPips: takeProfitDistance / this.getPipValue(symbol),
            trailingStopParams,
            partialTakeProfit:
                signal === "buy"
                    ? price + stopLossDistance // Take partial at 1R
                    : price - stopLossDistance,
        };
    }

    logTradeParameters(signal, size, stopLossPrice, takeProfitPrice, stopLossPips) {
        console.log(`[TradeParams] Entry: ${signal.toUpperCase()} | Size: ${size} | SL: ${stopLossPrice} (${stopLossPips}) | TP: ${takeProfitPrice}`);
    }

    async executePosition(signal, symbol, params) {
        const { size, stopLossPrice, takeProfitPrice } = params;
        try {
            const position = await placePosition(symbol, signal, size, null, stopLossPrice, takeProfitPrice);
            if (position?.dealReference) {
                // Fetch and log deal confirmation
                const confirmation = await getDealConfirmation(position.dealReference);
                if (confirmation.dealStatus !== "ACCEPTED" && confirmation.dealStatus !== "OPEN") {
                    throw new Error(`[Order] Not placed: ${confirmation.reason || confirmation.reasonCode}`);
                }
                this.openTrades.push(symbol);
            }
            return position;
        } catch (error) {
            console.error(`[Position] Failed for ${symbol}:`, error.message);
            throw error;
        }
    }

    async setupTrailingStop(symbol, signal, dealId, params) {
        if (!dealId || !params?.trailingDistance) {
            console.warn("[TrailingStop] Missing required parameters");
            return;
        }

        setTimeout(
            async () => {
                try {
                    const positions = await getOpenPositions();
                    const position = positions?.positions?.find((p) => p.market.epic === symbol);
                    if (position && position.profit > 0) {
                        await updateTrailingStop(dealId, params.trailingDistance);
                    }
                } catch (error) {
                    console.error("[TrailingStop] Error:", error.message);
                }
            },
            5 * 60 * 1000,
        );
    }

    async calculateATR(symbol) {
        try {
            const data = await getHistorical(symbol, TIMEFRAMES.ENTRY, ATR.PERIOD + 1);
            if (!data?.prices || data.prices.length < ATR.PERIOD) {
                throw new Error("Insufficient data for ATR calculation");
            }
            let tr = [];
            const prices = data.prices;
            for (let i = 1; i < prices.length; i++) {
                const high = prices[i].highPrice?.ask || prices[i].high;
                const low = prices[i].lowPrice?.bid || prices[i].low;
                const prevClose = prices[i - 1].closePrice?.bid || prices[i - 1].close;
                const tr1 = high - low;
                const tr2 = Math.abs(high - prevClose);
                const tr3 = Math.abs(low - prevClose);
                tr.push(Math.max(tr1, tr2, tr3));
            }
            const atr = tr.slice(-ATR.PERIOD).reduce((sum, val) => sum + val, 0) / ATR.PERIOD;
            return atr;
        } catch (error) {
            console.error("[ATR] Error:", error.message);
            throw error;
        }
    }

    async processPrice(message, maxOpenTrades) {
        if (!message || this.processingPrice) return;
        this.processingPrice = true;
        let symbol = null;
        let signal = null;
        let reason = "invalid_data";
        let snapshot = {};
        try {
            symbol = message.symbol || message.epic;
            const bid = message.bid;
            const ask = message.ask;
            ({ signal, reason, snapshot } = this.generateSignals({ ...message, symbol, bid, ask }));
            if (bid == null || ask == null) {
                reason = "waiting_for_quote";
                return;
            }
            if (!this.validatePrices(bid, ask, symbol)) {
                reason = "invalid_quote";
                return;
            }
            const quoteTime = Number(message.timestamp);
            if (!Number.isFinite(quoteTime) || Date.now() - quoteTime > QUOTES.MAX_AGE_MS || quoteTime > Date.now() + QUOTES.MAX_FUTURE_MS) {
                reason = "stale_or_future_quote";
                return;
            }
            if (!signal) return;
            snapshot.cooldownSec = Math.max(0, (STRATEGY.COOLDOWN_MS - (Date.now() - (this.orderAttempts.get(symbol) ?? 0))) / 1000);
            if (snapshot.cooldownSec > 0) {
                reason = "entry_cooldown";
                return;
            }

            // Quote scans are local; REST is used only when an actionable entry exists.
            const positions = await getOpenPositions();
            this.setOpenTrades(positions.positions.map((position) => position.market.epic));
            console.log(`\n=== Processing ${symbol} ===`);
            console.log(`[ProcessPrice] Open trades: ${this.openTrades.length}/${maxOpenTrades}`);
            if (this.openTrades.length >= maxOpenTrades) {
                reason = "position_limit";
                console.log(`[ProcessPrice] Max trades reached. Skipping ${symbol}.`);
                return;
            }
            if (this.isSymbolTraded(symbol)) {
                reason = "position_already_open";
                console.log(`[ProcessPrice] ${symbol} already has an open position.`);
                return;
            }
            if (Date.now() - quoteTime > QUOTES.MAX_AGE_MS || this.generateSignals({ ...message, symbol, bid, ask }).signal !== signal) {
                reason = "signal_expired_during_entry_check";
                return;
            }
            console.log(`[Signal] ${symbol}: ${signal ?? reason} (${STRATEGY.ID})`);
            this.orderAttempts.set(symbol, Date.now());
            reason = await this.executeTrade(signal, symbol, bid, ask, { ...message.indicators, quoteTime, contextValidUntil: Math.min(message.validUntil, message.trend.validUntil) });
        } catch (error) {
            reason = "entry_check_error";
            console.error(`[ProcessPrice] Error for ${symbol}:`, error.message);
        } finally {
            this.processingPrice = false;
            this.printMarketSnapshot(symbol, signal, reason, snapshot);
        }
    }

    printMarketSnapshot(symbol, signal, reason, snapshot = {}) {
        const c = STRATEGY;
        const s = snapshot;
        const number = (value, digits = 3) => Number.isFinite(value) ? value.toFixed(digits) : "--";
        const candidate = signal?.toUpperCase();
        const status = reason === "entry_accepted" ? `OPENED ${candidate}` : candidate ? `${candidate} CANDIDATE` : "NO ENTRY";
        const description = (reason ?? "unknown").replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
        const decimals = symbol?.includes("JPY") ? 3 : 5;
        const rows = [
            ["Quote age (s)", s.quoteAgeSec, `<= ${QUOTES.MAX_AGE_MS / 1000}`, s.quoteAgeSec <= QUOTES.MAX_AGE_MS / 1000 && s.quoteAgeSec >= -QUOTES.MAX_FUTURE_MS / 1000],
            ["Price window (s)", s.windowSec, `>= ${c.WINDOW_MS * c.MIN_COVERAGE / 1000}`, s.windowSec >= c.WINDOW_MS * c.MIN_COVERAGE / 1000, 1],
            ["Price samples", s.samples, `>= ${c.MIN_SAMPLES}`, s.samples >= c.MIN_SAMPLES, 0],
            ["Spread / ATR", s.spreadATR, `> 0 and <= ${c.MAX_SPREAD_ATR}`, s.spreadATR > 0 && s.spreadATR <= c.MAX_SPREAD_ATR],
            ["Move / ATR", s.moveATR, `>= ${c.MIN_MOVE_ATR}`, s.moveATR >= c.MIN_MOVE_ATR],
            ["Move / spread", s.moveSpread, `>= ${c.MIN_MOVE_SPREAD}`, s.moveSpread >= c.MIN_MOVE_SPREAD],
            [`Last ${c.CONFIRM_MS / 1000}s / spread`, s.confirmSpread, `>= ${c.MIN_CONFIRM_SPREAD}`, s.confirmSpread >= c.MIN_CONFIRM_SPREAD],
            ["Direction score", s.score, `>= ${c.MIN_SCORE}`, s.score >= c.MIN_SCORE],
            ["Score advantage", s.scoreGap, `>= ${c.MIN_SCORE_GAP}`, s.scoreGap >= c.MIN_SCORE_GAP],
            ["Efficiency (15s)", s.efficiency, "Context", null],
            ["Price breakout", s.breakout, "Context", null],
            ["RSI", s.rsi, "Context", null, 2],
            ["Level room / ATR", s.levelRoomATR, "Context", null],
        ];
        if (s.cooldownSec > 0) rows.push(["Entry pause (s)", s.cooldownSec, "0", false, 1]);
        const lines = rows.map(([label, value, rule, passed, digits]) => {
            const available = typeof value === "boolean" || Number.isFinite(value);
            const display = typeof value === "boolean" ? (value ? "YES" : "NO") : number(value, digits);
            const check = !available ? "--" : rule === "Context" ? "INFO" : passed == null ? "--" : passed ? "OK" : "FAIL";
            return `  ${label.padEnd(19)} ${display.padStart(10)}  ${rule.padEnd(21)} ${check}`;
        });
        console.log([
            "", `  ${symbol ?? "UNKNOWN"} | ${status} | ${new Date().toISOString().slice(11, 19)} UTC`,
            `  Reason: ${description}`, `  ${"-".repeat(66)}`,
            `  Bid ${number(s.bid, decimals)} | Ask ${number(s.ask, decimals)} | ATR ${number(s.atr, decimals)}`,
            `  Trend: live ${s.momentum ?? "--"} | M30 ${s.m30 ?? "--"} | H4 ${s.h4 ?? "--"}`,
            `  Historical context: ${s.contextFresh ? "FRESH" : "MISSING / STALE"}`,
            `  BUY ${number(s.buyScore, 2)} | SELL ${number(s.sellScore, 2)} | ${s.preferredSide ?? "--"} ${s.setup ?? ""}`,
            "", `  ${"FILTER".padEnd(19)} ${"VALUE".padStart(10)}  ${"REQUIRED".padEnd(21)} CHECK`,
            ...lines, "",
        ].join("\n"));
    }

    async positionSize(entryPrice, stopLossDistance, symbol, marketDetails = null) {
        const [accountData, market] = await Promise.all([getAccountInfo(), marketDetails ?? getMarketDetails(symbol)]);
        const account = accountData.accounts[0];
        const balance = Number(account.balance.balance);
        const availableMargin = Number(account.balance.available);
        const minSize = Number(market.dealingRules.minDealSize.value);
        const sizeStep = Number(market.dealingRules.minSizeIncrement.value);
        const leverage = 100 / Number(market.instrument.marginFactor);
        const riskPct = RISK.PER_TRADE;
        const marginUse = PORTFOLIO.MARGIN_USAGE;
        const spread = Number(market.snapshot.offer) - Number(market.snapshot.bid);
        const quote = symbol.slice(-3);
        let quotePerCurrency = 1;
        if (!account.currency) return 0;
        if (account.currency !== quote) {
            const conversion = await getMarketDetails(`${account.currency}${quote}`);
            quotePerCurrency = (Number(conversion.snapshot.bid) + Number(conversion.snapshot.offer)) / 2;
        }
        if (
            market.snapshot.marketStatus !== "TRADEABLE" ||
            market.instrument.marginFactorUnit !== "PERCENTAGE" ||
            !Number.isFinite(spread) || spread < 0 || !Number.isFinite(marginUse) || marginUse <= 0 || marginUse > 1 ||
            ![balance, availableMargin, entryPrice, stopLossDistance, minSize, sizeStep, leverage, riskPct, quotePerCurrency].every(
                (value) => Number.isFinite(value) && value > 0,
            )
        )
            return 0;

        const riskSize = (balance * riskPct * quotePerCurrency) / stopLossDistance;
        const marginReserve = balance * (1 - marginUse);
        const marginBudget = Math.min(Math.max(0, availableMargin - marginReserve), (balance * marginUse) / PORTFOLIO.MAX_POSITIONS);
        // Include the opening spread so the new position preserves the account-wide reserve.
        const marginSize = (marginBudget * quotePerCurrency) / (entryPrice / leverage + spread);
        const size = Math.floor(Math.min(riskSize, marginSize) / sizeStep) * sizeStep;
        return size >= minSize ? size : 0;
    }

    //  pip value determination
    getPipValue(symbol) {
        return symbol.includes("JPY") ? 0.01 : 0.0001;
    }

    generateSignals({ symbol, bars, bid, ask, timestamp, indicators, trend, validUntil, samples } = {}) {
        const c = STRATEGY;
        const now = Date.now();
        const atr = indicators?.atr;
        const [m30, h4] = [indicators, trend?.indicators].map((data) =>
            [data?.ema9, data?.ema21].every(Number.isFinite) ? Math.sign(data.ema9 - data.ema21) : null);
        const window = (Array.isArray(samples) ? samples : []).filter((sample) => now - sample.time <= c.WINDOW_MS);
        const snapshot = {
            bid: bid ?? null, ask: ask ?? null, quoteAgeSec: (now - Number(timestamp)) / 1000,
            m30: m30 == null ? "MISSING" : m30 > 0 ? "UP" : m30 < 0 ? "DOWN" : "FLAT",
            h4: h4 == null ? "MISSING" : h4 > 0 ? "UP" : h4 < 0 ? "DOWN" : "FLAT",
            rsi: indicators?.rsi ?? null, atr: atr ?? null,
            contextFresh: validUntil > now && trend?.validUntil > now,
            spreadATR: (ask - bid) / atr, samples: window.length,
            windowSec: window.length > 1 ? (window.at(-1).time - window[0].time) / 1000 : 0,
            momentum: null, moveATR: null, moveSpread: null, efficiency: null, confirmSpread: null,
            breakout: null, levelRoomATR: null, buyScore: null, sellScore: null, score: null, scoreGap: null,
        };
        if (!this.getActiveSymbols().includes(symbol)) return { signal: null, reason: "inactive_session", snapshot };
        if (!snapshot.contextFresh || ![atr, indicators?.rsi, m30, h4].every(Number.isFinite) ||
            atr <= 0 || !Array.isArray(bars) || bars.length < c.LEVEL_LOOKBACK) return { signal: null, reason: "missing_or_stale_context", snapshot };
        const spread = ask - bid;
        if (!this.validatePrices(bid, ask, symbol) || spread <= 0 || spread / atr > c.MAX_SPREAD_ATR) return { signal: null, reason: "wide_spread", snapshot };
        if (window.length < c.MIN_SAMPLES || window.some((sample, i) =>
            ![sample.time, sample.bid, sample.ask].every(Number.isFinite) || sample.bid <= 0 || sample.ask < sample.bid ||
            sample.time > now + QUOTES.MAX_FUTURE_MS || (i > 0 && (sample.time <= window[i - 1].time || sample.time - window[i - 1].time > QUOTES.MAX_AGE_MS)))) return { signal: null, reason: "warming_up_or_feed_gap", snapshot };
        const first = window[0];
        const last = window.at(-1);
        const previous = window.filter((sample) => sample.time <= last.time - c.CONFIRM_MS);
        if (snapshot.windowSec * 1000 < c.WINDOW_MS * c.MIN_COVERAGE || now - last.time > QUOTES.MAX_AGE_MS ||
            previous.length < 2 || last.bid !== bid || last.ask !== ask) return { signal: null, reason: "incomplete_price_window", snapshot };
        const levels = bars.slice(-c.LEVEL_LOOKBACK);
        if (levels.some((bar) => ![bar?.high, bar?.low].every((value) => Number.isFinite(value) && value > 0))) return { signal: null, reason: "invalid_levels", snapshot };

        // One price per confirmation interval keeps tick noise out of the path length.
        const steps = [];
        for (const sample of window) {
            const bucket = Math.floor(sample.time / c.CONFIRM_MS);
            const point = { bucket, mid: (sample.bid + sample.ask) / 2 };
            if (steps.at(-1)?.bucket === bucket) steps[steps.length - 1] = point;
            else steps.push(point);
        }
        const move = (last.bid + last.ask - first.bid - first.ask) / 2;
        const distance = steps.reduce((sum, point, i) => sum + Math.abs(point.mid - (i > 0 ? steps[i - 1].mid : (first.bid + first.ask) / 2)), 0);
        const efficiency = distance > 0 ? Math.max(-1, Math.min(1, move / distance)) : 0;
        const anchor = previous.at(-1);
        const recent = (last.bid + last.ask - anchor.bid - anchor.ask) / 2;
        snapshot.momentum = recent > 0 ? "UP" : recent < 0 ? "DOWN" : "FLAT";
        snapshot.efficiency = Math.abs(efficiency);
        const w = c.WEIGHTS;
        const sides = [1, -1].map((direction) => {
            const movement = Math.min(direction * (last.bid - first.bid), direction * (last.ask - first.ask));
            const confirmation = Math.min(direction * (last.bid - anchor.bid), direction * (last.ask - anchor.ask));
            const breakout = direction > 0 ? bid > Math.max(...previous.map((sample) => sample.ask)) : ask < Math.min(...previous.map((sample) => sample.bid));
            const ahead = levels.map((bar) => direction > 0 ? bar.high - ask : bid - bar.low).filter((value) => value >= 0);
            const room = ahead.length ? Math.min(...ahead) / atr : null;
            const score = direction * (w.RECENT * Math.max(-1, Math.min(1, recent / (spread * c.MIN_CONFIRM_SPREAD))) +
                w.WINDOW * efficiency + w.M30 * m30 + w.H4 * h4 + w.RSI * Math.max(-1, Math.min(1, (indicators.rsi - 50) / 50))) +
                w.BREAKOUT * Number(breakout) + w.LEVEL * (room == null || room >= c.MIN_LEVEL_ROOM_ATR ? 1 : -1);
            return { direction, movement, confirmation, breakout, room, score };
        }).sort((a, b) => b.score - a.score);
        const best = sides[0];
        snapshot.buyScore = sides.find((side) => side.direction === 1).score;
        snapshot.sellScore = sides.find((side) => side.direction === -1).score;
        snapshot.score = best.score;
        snapshot.scoreGap = best.score - sides[1].score;
        snapshot.preferredSide = best.direction > 0 ? "BUY" : "SELL";
        snapshot.moveATR = best.movement / atr;
        snapshot.moveSpread = best.movement / spread;
        snapshot.confirmSpread = best.confirmation / spread;
        snapshot.breakout = best.breakout;
        snapshot.levelRoomATR = best.room;
        snapshot.setup = best.direction === h4 ? (best.direction === m30 ? "TREND" : "REBOUND") : "COUNTERTREND";
        if (best.movement < Math.max(atr * c.MIN_MOVE_ATR, spread * c.MIN_MOVE_SPREAD) ||
            best.confirmation < spread * c.MIN_CONFIRM_SPREAD) return { signal: null, reason: "move_too_small_or_not_confirmed", snapshot };
        if (best.score < c.MIN_SCORE || snapshot.scoreGap < c.MIN_SCORE_GAP) return { signal: null, reason: "no_clear_directional_edge", snapshot };
        return { signal: best.direction > 0 ? "buy" : "sell", reason: "directional_edge", snapshot };
    }

    async updateTrailingStopIfNeeded(position) {
        const { symbol, dealId, direction, entryPrice, takeProfit, currentPrice, trailingStop, stopLevel } = position;
        if ([entryPrice, takeProfit, currentPrice].some((value) => value === null || value === undefined || value === "")) return;
        const entry = Number(entryPrice);
        const target = Number(takeProfit);
        const price = Number(currentPrice);

        if (!symbol || !dealId || trailingStop || !["BUY", "SELL"].includes(direction) || ![entry, target, price].every(Number.isFinite)) return;

        const riskDistance = Math.abs(target - entry) / STRATEGY.REWARD_RISK;
        const favorableMove = direction === "BUY" ? price - entry : entry - price;

        if (!(riskDistance > 0) || favorableMove < riskDistance * RISK.DYNAMIC_TRAIL_MIN_R) return;

        const decimals = symbol.includes("JPY") ? 3 : 5;
        const stopDistance = Number((riskDistance * RISK.DYNAMIC_TRAIL_DISTANCE_R).toFixed(decimals));

        if (!(stopDistance > 0)) return;

        const market = await getMarketDetails(symbol);
        const rule = market.dealingRules.minStopOrProfitDistance;
        const minimum = rule.unit === "PERCENTAGE" ? price * Number(rule.value) / 100 : Number(rule.value);
        const tick = 10 ** -decimals;
        const distance = Math.ceil(Math.max(stopDistance, minimum + tick) / tick) * tick;
        if (market.dealingRules.trailingStopsPreference === "NOT_AVAILABLE") {
            const rawStop = direction === "BUY" ? price - distance : price + distance;
            const roundedStop = direction === "BUY" ? Math.floor(rawStop / tick) : Math.ceil(rawStop / tick);
            const nextStop = Number((roundedStop * tick).toFixed(decimals));
            const previousStop = Number(stopLevel);
            if (Number.isFinite(previousStop) && previousStop > 0 && (direction === "BUY" ? nextStop <= previousStop : nextStop >= previousStop)) return;
            await updateTrailingStop(dealId, nextStop, target);
        } else {
            await enableTrailingStop(dealId, distance, target);
        }
        console.info(`[Trail] ${symbol}: update requested at ${(favorableMove / riskDistance).toFixed(2)}R, distance=${distance}`);
    }
}

export default new TradingService();
