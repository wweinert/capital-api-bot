import { TRADING, ANALYSIS, RISK } from "../config.js";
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

const AUTORESEARCH_ENTRY_PROFILE = {
    id: "candidate_25881",
    symbols: ["AUDUSD", "EURGBP", "GBPUSD", "USDCAD"],
    allowedHoursUtc: [13, 14, 15, 16, 17, 18, 19, 20],
    minBuyScore: 2,
    minSellScore: 2,
    scoreEdge: 0,
    m15RsiBuyMax: 43,
    m15RsiSellMin: 43,
    bbTolerance: 0.00137,
    stopAtrMultiplier: 2.43,
    rewardRisk: 2.4,
};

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

    validateIndicatorData(h4Data, h4Indicators, h1Indicators, m15Indicators, trendAnalysis) {
        const values = [
            h4Indicators?.macd?.histogram,
            h1Indicators?.ema9, h1Indicators?.ema21,
            m15Indicators?.rsi, m15Indicators?.atr,
            m15Indicators?.bb?.lower, m15Indicators?.bb?.upper,
        ];
        if (!Array.isArray(h4Data) || !h4Data.length || !trendAnalysis || !values.every(Number.isFinite) || !(m15Indicators.atr > 0)) {
            console.log("[Signal] Missing required indicators data");
            return false;
        }
        return true;
    }

    logMarketConditions(symbol, bid, ask, h4Indicators, h1Indicators, m15Indicators, trendAnalysis) {
        // console.log(`\n=== Analyzing ${symbol} ===`);
        // console.log("Current price:", { bid, ask });
        // console.log("[H4] EMA Fast:", h4Indicators.emaFast, "EMA Slow:", h4Indicators.emaSlow, "MACD:", h4Indicators.macd?.histogram);
        // console.log("[H1] EMA9:", h1Indicators.ema9, "EMA21:", h1Indicators.ema21, "RSI:", h1Indicators.rsi);
        // console.log("[M15] EMA9:", m15Indicators.ema9, "EMA21:", m15Indicators.ema21, "RSI:", m15Indicators.rsi, "BB:", m15Indicators.bb);
        // console.log("Trend:", trendAnalysis.h4Trend);
    }

    evaluateSignals(buyConditions, sellConditions) {
        const buyScore = buyConditions.filter(Boolean).length;
        const sellScore = sellConditions.filter(Boolean).length;
        console.log(`[Signal] BuyScore: ${buyScore}/${buyConditions.length}, SellScore: ${sellScore}/${sellConditions.length}`);
        let signal = null;
        if (buyScore >= AUTORESEARCH_ENTRY_PROFILE.minBuyScore && buyScore >= sellScore + AUTORESEARCH_ENTRY_PROFILE.scoreEdge) {
            signal = "buy";
        } else if (sellScore >= AUTORESEARCH_ENTRY_PROFILE.minSellScore && sellScore >= buyScore + AUTORESEARCH_ENTRY_PROFILE.scoreEdge) {
            signal = "sell";
        }
        return { signal, buyScore, sellScore };
    }

    getSignalTimestampMs(message) {
        const raw = message?.timestamp || message?.snapshotTimeUTC || message?.snapshotTime || message?.updateTimeUTC || message?.updateTime;
        const numeric = Number(raw);
        if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
        const parsed = raw ? Date.parse(raw) : NaN;
        return Number.isFinite(parsed) ? parsed : Date.now();
    }

    isAutoresearchProfileActive(symbol, timestampMs = Date.now()) {
        const upperSymbol = String(symbol || "").toUpperCase();
        if (!AUTORESEARCH_ENTRY_PROFILE.symbols.includes(upperSymbol)) {
            return { active: false, reason: "symbol_not_in_profile" };
        }
        const now = new Date(timestampMs);
        const hourUtc = now.getUTCHours();
        const minuteUtc = hourUtc * 60 + now.getUTCMinutes();
        if (now.getUTCDay() === 0 || now.getUTCDay() === 6) return { active: false, reason: "weekend" };
        if (RISK.DAILY_FORCED_CLOSE_UTC && minuteUtc >= Math.min(RISK.DAILY_LAST_ENTRY_MINUTE_UTC, RISK.DAILY_CLOSE_MINUTE_UTC)) {
            return { active: false, reason: "daily_entry_cutoff" };
        }
        if (RISK.WEEKEND_FLAT && now.getUTCDay() === 5 && hourUtc >= Math.min(RISK.FRIDAY_LAST_ENTRY_HOUR_UTC, RISK.FRIDAY_CLOSE_HOUR_UTC)) {
            return { active: false, reason: "friday_entry_cutoff" };
        }
        if (!AUTORESEARCH_ENTRY_PROFILE.allowedHoursUtc.includes(hourUtc)) {
            return { active: false, reason: `outside_profile_hours_${hourUtc}` };
        }
        return { active: true, reason: "active" };
    }

    async generateAndValidateSignal(candle, message, symbol, bid, ask) {
        const indicators = candle.indicators || {};
        // Log all indicator values for debugging
        // console.log(`[Signal] Generating signal for ${symbol}`);
        // console.log("[Indicators] H4:", indicators.h4);
        // console.log("[Indicators] H1:", indicators.h1);
        // console.log("[Indicators] M15:", indicators.m15);
        const trendAnalysis = message.trendAnalysis;
        const timestampMs = this.getSignalTimestampMs(message);
        const result = this.generateSignals(symbol, message.h4Data, indicators.h4, indicators.h1, indicators.m15, trendAnalysis, bid, ask, timestampMs);
        if (!result.signal) {
            console.log(
                `[Signal] No valid signal for ${symbol}. Reason: ${result.reason || "no_signal"} BuyScore: ${result.buyScore}, SellScore: ${result.sellScore}`,
            );
        } else {
            console.log(`[Signal] Signal for ${symbol}: ${result.signal.toUpperCase()} (${AUTORESEARCH_ENTRY_PROFILE.id})`);
        }
        return result;
    }
    generateBuyConditions(h4Indicators, h1Indicators, m15Indicators, trendAnalysis, bid) {
        return [
            h4Indicators.macd?.histogram > 0,
            h1Indicators.ema9 > h1Indicators.ema21,
            m15Indicators.rsi < AUTORESEARCH_ENTRY_PROFILE.m15RsiBuyMax,
            bid <= (m15Indicators.bb?.lower ?? -Infinity) * (1 + AUTORESEARCH_ENTRY_PROFILE.bbTolerance),
        ];
    }

    generateSellConditions(h4Indicators, h1Indicators, m15Indicators, trendAnalysis, ask) {
        return [
            h4Indicators.macd?.histogram < 0,
            h1Indicators.ema9 < h1Indicators.ema21,
            m15Indicators.rsi > AUTORESEARCH_ENTRY_PROFILE.m15RsiSellMin,
            ask >= (m15Indicators.bb?.upper ?? Infinity) * (1 - AUTORESEARCH_ENTRY_PROFILE.bbTolerance),
        ];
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
        const atr = Number.isFinite(indicators?.m15?.atr) && indicators.m15.atr > 0 ? indicators.m15.atr : await this.calculateATR(symbol);
        const stopLossDistance = AUTORESEARCH_ENTRY_PROFILE.stopAtrMultiplier * atr;
        const stopLossPrice = signal === "buy" ? price - stopLossDistance : price + stopLossDistance;
        const takeProfitDistance = AUTORESEARCH_ENTRY_PROFILE.rewardRisk * stopLossDistance;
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
            const data = await getHistorical(symbol, ANALYSIS.TIMEFRAMES.ENTRY, 15);
            if (!data?.prices || data.prices.length < 14) {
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
            const atr = tr.slice(-14).reduce((sum, val) => sum + val, 0) / 14;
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
            const hour = new Date().getUTCHours();
            if (hour < 6 || hour > 22) {
                console.log(`[ProcessPrice] Outside main trading session. Skipping ${symbol}.`);
                return;
            }
            const bid = candle.bid ?? candle.closePrice?.bid;
            const ask = candle.ask ?? candle.offer ?? candle.closePrice?.ask;
            if (!this.validatePrices(bid, ask, symbol)) return;
            const quoteTime = this.getSignalTimestampMs(message);
            if (Date.now() - quoteTime > 30_000 || quoteTime > Date.now() + 1000) {
                console.warn(`[ProcessPrice] Stale or future quote for ${symbol}.`);
                return;
            }

            const { signal } = await this.generateAndValidateSignal(candle, message, symbol, bid, ask);
            if (signal) {
                await this.executeTrade(signal, symbol, bid, ask, candle.indicators || {});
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
        const riskPct = TRADING.RISK_PER_TRADE;
        const marginUse = TRADING.MAX_MARGIN_USAGE;
        const spread = Number(market.snapshot.offer) - Number(market.snapshot.bid);
        const quote = symbol.slice(-3);
        let quotePerCurrency = 1;
        if (!account.currency) return 0;
        if (account.currency !== quote) {
            const conversion = await getMarketDetails(`${account.currency}${quote}`);
            quotePerCurrency = (Number(conversion.snapshot.bid) + Number(conversion.snapshot.offer)) / 2;
        }
        if (
            market.instrument.marginFactorUnit !== "PERCENTAGE" ||
            !Number.isFinite(spread) || spread < 0 || !Number.isFinite(marginUse) || marginUse <= 0 || marginUse > 1 ||
            ![balance, availableMargin, entryPrice, stopLossDistance, minSize, sizeStep, leverage, riskPct, quotePerCurrency].every(
                (value) => Number.isFinite(value) && value > 0,
            )
        )
            return 0;

        const riskSize = (balance * riskPct * quotePerCurrency) / stopLossDistance;
        const marginReserve = balance * (1 - marginUse);
        const marginBudget = Math.min(Math.max(0, availableMargin - marginReserve), (balance * marginUse) / TRADING.MAX_POSITIONS);
        // Include the opening spread so the new position preserves the account-wide reserve.
        const marginSize = (marginBudget * quotePerCurrency) / (entryPrice / leverage + spread);
        const size = Math.floor(Math.min(riskSize, marginSize) / sizeStep) * sizeStep;
        return size >= minSize ? size : 0;
    }

    //  pip value determination
    getPipValue(symbol) {
        return symbol.includes("JPY") ? 0.01 : 0.0001;
    }

    generateSignals(symbol, h4Data, h4Indicators, h1Indicators, m15Indicators, trendAnalysis, bid, ask, timestampMs = Date.now()) {
        if (!this.validateIndicatorData(h4Data, h4Indicators, h1Indicators, m15Indicators, trendAnalysis)) {
            return { signal: null };
        }
        const profileStatus = this.isAutoresearchProfileActive(symbol, timestampMs);
        if (!profileStatus.active) {
            return { signal: null, reason: profileStatus.reason, buyScore: 0, sellScore: 0 };
        }
        // this.logMarketConditions(symbol, bid, ask, h4Indicators, h1Indicators, m15Indicators, trendAnalysis);
        const buyConditions = this.generateBuyConditions(h4Indicators, h1Indicators, m15Indicators, trendAnalysis, bid);
        const sellConditions = this.generateSellConditions(h4Indicators, h1Indicators, m15Indicators, trendAnalysis, ask);
        const { signal, buyScore, sellScore } = this.evaluateSignals(buyConditions, sellConditions);
        return {
            signal,
            buyScore,
            sellScore,
        };
    }

    async updateTrailingStopIfNeeded(position) {
        const { symbol, dealId, direction, entryPrice, takeProfit, currentPrice, trailingStop, stopLevel } = position;
        if ([entryPrice, takeProfit, currentPrice].some((value) => value === null || value === undefined || value === "")) return;
        const entry = Number(entryPrice);
        const target = Number(takeProfit);
        const price = Number(currentPrice);

        if (!symbol || !dealId || trailingStop || !["BUY", "SELL"].includes(direction) || ![entry, target, price].every(Number.isFinite)) return;

        const riskDistance = Math.abs(target - entry) / AUTORESEARCH_ENTRY_PROFILE.rewardRisk;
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
