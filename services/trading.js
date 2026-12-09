import { RISK, PORTFOLIO, STRATEGY, TIMEFRAMES, ATR, SCHEDULE, QUOTES, SESSIONS } from "../config.js";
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
        this.accountBalance = 0;
        this.profitThresholdReached = false;
        this.symbolMinSizes = {};
        this.virtualBalance = 10000;
        this.virtualPositions = [];
        this.orderAttempts = new Map();
        this.processingPrice = false;
    }

    setAccountBalance(balance) {
        this.accountBalance = balance;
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

    getSignalTimestampMs(message) {
        const raw = message?.timestamp || message?.snapshotTimeUTC || message?.snapshotTime || message?.updateTimeUTC || message?.updateTime;
        const numeric = Number(raw);
        if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
        const parsed = raw ? Date.parse(raw) : NaN;
        return Number.isFinite(parsed) ? parsed : Date.now();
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
        if (!params.size) return;
        // this.logTradeParameters(signal, params.size, params.stopLossPrice, params.takeProfitPrice, params.stopLossPips);
        try {
            await this.executePosition(signal, symbol, params);
        } catch (error) {
            console.error(`[TradeExecution] Failed for ${symbol}:`, error.message);
            throw error;
        }
    }

    async calculateTradeParameters(signal, symbol, bid, ask, indicators = {}) {
        const price = signal === "buy" ? ask : bid;
        const atr = Number.isFinite(indicators?.atr) && indicators.atr > 0 ? indicators.atr : await this.calculateATR(symbol);
        const stopLossDistance = STRATEGY.STOP_ATR_MULTIPLIER * atr;
        const stopLossPrice = signal === "buy" ? price - stopLossDistance : price + stopLossDistance;
        const takeProfitDistance = STRATEGY.REWARD_RISK * stopLossDistance;
        const takeProfitPrice = signal === "buy" ? price + takeProfitDistance : price - takeProfitDistance;
        const size = await this.positionSize(price, stopLossDistance, symbol);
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
        try {
            const positions = await getOpenPositions();
            this.setOpenTrades(positions.positions.map((position) => position.market.epic));
            const candle = message;
            symbol = candle.symbol || candle.epic;
            console.log(`\n=== Processing ${symbol} ===`);
            console.log(`[ProcessPrice] Open trades: ${this.openTrades.length}/${maxOpenTrades} | Balance: ${this.accountBalance}€`);
            if (this.openTrades.length >= maxOpenTrades) {
                console.log(`[ProcessPrice] Max trades reached. Skipping ${symbol}.`);
                return;
            }
            if (this.isSymbolTraded(symbol)) {
                console.log(`[ProcessPrice] ${symbol} already has an open position.`);
                return;
            }
            const bid = candle.bid ?? candle.closePrice?.bid;
            const ask = candle.ask ?? candle.offer ?? candle.closePrice?.ask;
            if (!this.validatePrices(bid, ask, symbol)) return;
            const quoteTime = this.getSignalTimestampMs(message);
            if (Date.now() - quoteTime > QUOTES.MAX_AGE_MS || quoteTime > Date.now() + QUOTES.MAX_FUTURE_MS) {
                console.warn(`[ProcessPrice] Stale or future quote for ${symbol}.`);
                return;
            }

            const { signal, reason } = this.generateSignals({ ...candle, symbol, bid, ask });
            console.log(`[Signal] ${symbol}: ${signal ?? reason} (${STRATEGY.ID})`);
            if (signal) {
                await this.executeTrade(signal === "buy" ? "sell" : "buy", symbol, bid, ask, candle.indicators || {});
            }
        } catch (error) {
            console.error(`[ProcessPrice] Error for ${symbol}:`, error.message);
        } finally {
            this.processingPrice = false;
        }
    }

    async positionSize(entryPrice, stopLossDistance, symbol) {
        const [accountData, market] = await Promise.all([getAccountInfo(), getMarketDetails(symbol)]);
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

    generateSignals({ symbol, bars, bid, ask, indicators } = {}) {
        if (!this.getActiveSymbols().includes(symbol)) return { signal: null, reason: "inactive_session" };
        const atr = indicators?.signalAtr;
        if (!this.validatePrices(bid, ask, symbol) || !Number.isFinite(atr) || atr <= 0 || !Array.isArray(bars) || bars.length < Math.max(STRATEGY.LOOKBACK + 1, ATR.PERIOD + 1)) {
            return { signal: null, reason: "invalid_data" };
        }
        const last = bars.at(-1);
        const boundary = Math.floor(Date.now() / SCHEDULE.ANALYSIS_MS) * SCHEDULE.ANALYSIS_MS;
        if (last.timestamp + SCHEDULE.ANALYSIS_MS !== boundary) return { signal: null, reason: "unclosed_or_stale_bar" };
        const window = bars.slice(-STRATEGY.LOOKBACK - 1);
        if (window.some((bar) => ![bar.open, bar.high, bar.low, bar.close].every((value) => Number.isFinite(value) && value > 0) || bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close))) {
            return { signal: null, reason: "invalid_bars" };
        }
        const body = Math.abs(last.close - last.open);
        const range = last.high - last.low;
        if (!(range > 0) || body / range < STRATEGY.MIN_BODY_FRACTION || body / atr < STRATEGY.MIN_BODY_ATR || (ask - bid) / atr > STRATEGY.MAX_SPREAD_ATR) {
            return { signal: null, reason: "weak_move_or_wide_spread" };
        }
        const previous = window.slice(0, -1);
        const buy = last.close > last.open && last.close > Math.max(...previous.map((bar) => bar.high));
        const sell = last.close < last.open && last.close < Math.min(...previous.map((bar) => bar.low));
        return { signal: buy ? "buy" : sell ? "sell" : null, reason: "breakout" };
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
