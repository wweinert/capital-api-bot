import { startSession, pingSession, getHistorical, getSessionTokens } from "./api.js";
import { SYMBOLS, PORTFOLIO, TIMEFRAMES, SCHEDULE, HISTORY, CONNECTION, QUOTES, STRATEGY, ATR, EMA } from "./config.js";
import webSocketService from "./services/websocket.js";
import tradingService from "./services/trading.js";
import { calcIndicators } from "./indicators.js";
import { startMonitorOpenTrades } from "./monitors.js";

const { MAX_POSITIONS } = PORTFOLIO;

class TradingBot {
    constructor() {
        this.pingInterval = CONNECTION.SESSION_PING_MS;
        this.latestCandles = {}; // Store latest candles for each symbol
        this.marketContexts = {};
        this.quoteHistory = {};
        this.MONITOR_INTERVAL_MS = SCHEDULE.MONITOR_MS;
        this.checkInterval = SCHEDULE.POSITIONS_MS;
        this.openedBrockerDealIds = [];
    }

    // Initialize the bot and start necessary services
    async initialize() {
        await startSession();
        await this.startLiveTrading(getSessionTokens());
    }

    // Start live trading mode
    async startLiveTrading(tokens) {
        this.setupWebSocket(tokens);
        this.startSessionPing();
        this.startAnalysisInterval();
        this.startSignalInterval();
        await this.startMonitorOpenTrades();
    }

    // Set up WebSocket connection for real-time data
    setupWebSocket(tokens) {
        this.latestCandles = {};
        this.quoteHistory = {};
        webSocketService.connect(tokens, SYMBOLS, (data) => {
            try {
                const message = JSON.parse(data.toString());
                if (message.destination !== "quote" || message.status !== "OK") return;
                const { epic, bid, ofr, timestamp } = message.payload ?? {};
                const quote = { bid: Number(bid), ask: Number(ofr), timestamp: Number(timestamp) };
                if (!SYMBOLS.includes(epic) || ![quote.bid, quote.ask, quote.timestamp].every(Number.isFinite) ||
                    quote.bid <= 0 || quote.ask <= quote.bid || quote.timestamp <= 0 ||
                    Date.now() - quote.timestamp > QUOTES.MAX_AGE_MS || quote.timestamp > Date.now() + QUOTES.MAX_FUTURE_MS) return;
                const previous = this.latestCandles[epic];
                if (previous && quote.timestamp <= previous.timestamp) return;
                this.latestCandles[epic] = quote;

                let samples = this.quoteHistory[epic] ?? [];
                if (previous && quote.timestamp - previous.timestamp > QUOTES.MAX_AGE_MS) samples = [];
                samples = samples.filter((sample) => quote.timestamp - sample.time <= STRATEGY.WINDOW_MS);
                const sample = { time: quote.timestamp, bid: quote.bid, ask: quote.ask };
                if (samples.length && Math.floor(samples.at(-1).time / STRATEGY.SAMPLE_MS) === Math.floor(sample.time / STRATEGY.SAMPLE_MS)) samples[samples.length - 1] = sample;
                else samples.push(sample);
                this.quoteHistory[epic] = samples;
            } catch (error) {
                console.error("WebSocket message processing error:", error.message);
            }
        });
    }

    // Start session ping interval
    startSessionPing() {
        setInterval(async () => {
            try {
                await pingSession();
                console.log("Session pinged successfully");
            } catch (error) {
                console.error("Session ping failed:", error.message);
                try {
                    await startSession();
                    this.setupWebSocket(getSessionTokens());
                } catch (sessionError) {
                    console.error(`[Session] Recovery failed: ${sessionError.message}`);
                }
            }
        }, this.pingInterval);
    }

    // Start analysis interval
    startAnalysisInterval() {
        const interval = SCHEDULE.ANALYSIS_MS;
        console.log(`Starting analysis interval: ${interval / 1000}s`);
        const run = async () => {
            try {
                const now = new Date();
                const date = now.toLocaleDateString();
                const time = now.toLocaleTimeString();
                console.log(`[${date} ${time}] Running scheduled analysis...`);
                await this.analyzeAllSymbols();
            } catch (error) {
                console.error("Analysis interval error:", error);
            } finally {
                setTimeout(run, Math.min(SCHEDULE.MONITOR_MS, interval - (Date.now() % interval)));
            }
        };
        run();
    }

    startSignalInterval() {
        const run = async () => {
            try {
                const symbols = tradingService.getActiveSymbols();
                console.log(`\n\n${"=".repeat(70)}\nMARKET SCAN | ${new Date().toISOString()} | ${symbols.length} active pairs\nEvery ${SCHEDULE.SIGNAL_MS / 1000}s | OK / FAIL = entry rules, INFO = context, -- = no data\n${"=".repeat(70)}`);
                const candidates = symbols.map((symbol) => {
                    const message = { ...this.latestCandles[symbol], ...this.marketContexts[symbol], symbol, samples: this.quoteHistory[symbol] ?? [] };
                    return { message, analysis: tradingService.generateSignals(message) };
                }).sort((a, b) => Number(Boolean(b.analysis.signal)) - Number(Boolean(a.analysis.signal)) ||
                    (b.analysis.snapshot.score ?? -Infinity) - (a.analysis.snapshot.score ?? -Infinity));
                for (const { message } of candidates) await tradingService.processPrice(message, MAX_POSITIONS);
            } catch (error) {
                console.error("Signal scan failed:", error.message);
            } finally {
                setTimeout(run, SCHEDULE.SIGNAL_MS - (Date.now() % SCHEDULE.SIGNAL_MS));
            }
        };
        setTimeout(run, SCHEDULE.SIGNAL_MS - (Date.now() % SCHEDULE.SIGNAL_MS));
    }

    // Get entry-timeframe history
    async fetchHistoricalData(symbol, resolution = TIMEFRAMES.ENTRY) {
        const [unit, count = 1] = resolution.split("_");
        const duration = { MINUTE: 60_000, HOUR: 3_600_000, DAY: 86_400_000 }[unit] * Number(count);
        if (!(duration > 0)) throw new Error(`Unsupported context timeframe: ${resolution}`);
        const data = await getHistorical(symbol, resolution, HISTORY.BARS);
        const now = Date.now();
        const boundary = Math.floor(now / duration) * duration;
        const bars = data.prices.map((bar) => ({
            ...bar,
            timestamp: typeof bar.timestamp === "number" ? bar.timestamp : Date.parse(
                /(?:Z|[+-]\d{2}:\d{2})$/i.test(bar.timestamp) ? bar.timestamp : `${bar.timestamp}Z`,
            ),
        })).filter((bar) => bar.timestamp + duration <= now).sort((a, b) => a.timestamp - b.timestamp);
        if (bars.length < Math.max(ATR.PERIOD + 1, EMA.ENTRY_SLOW + 1, STRATEGY.LEVEL_LOOKBACK) ||
            bars.at(-1).timestamp + duration !== boundary || bars.some((bar, i) =>
                ![bar.open, bar.high, bar.low, bar.close].every((value) => Number.isFinite(value) && value > 0) ||
                bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close) ||
                (i > 0 && bar.timestamp <= bars[i - 1].timestamp))) throw new Error(`Invalid or stale ${resolution} context for ${symbol}`);
        return { bars, indicators: await calcIndicators(bars), validUntil: boundary + duration };
    }

    // Analyze a single symbol
    async analyzeSymbol(symbol) {
        console.log(`Analyzing ${symbol}...`);

        const cachedTrend = this.marketContexts[symbol]?.trend;
        const [entry, trend] = await Promise.all([
            this.fetchHistoricalData(symbol),
            cachedTrend?.validUntil > Date.now() ? cachedTrend : this.fetchHistoricalData(symbol, TIMEFRAMES.TREND),
        ]);
        this.marketContexts[symbol] = { ...entry, trend };
    }

    // Analyze all symbols
    async analyzeAllSymbols() {
        for (const symbol of tradingService.getActiveSymbols()) {
            const context = this.marketContexts[symbol];
            if (context?.validUntil > Date.now() && context.trend.validUntil > Date.now()) continue;
            try {
                await this.analyzeSymbol(symbol);
            } catch (error) {
                console.error(`Error analyzing ${symbol}:`, error.message);
            }
            await new Promise((resolve) => setTimeout(resolve, HISTORY.REQUEST_INTERVAL_MS));
        }
    }

    // Fetch and store minDealSize and dealSizeIncrement for all symbols
    async fetchAndStoreSymbolMinSizes() {
        const minSizes = {};
        for (const symbol of SYMBOLS) {
            try {
                const details = await import("./api.js").then((api) => api.getMarketDetails(symbol));
                const minDealSize = details.instrument?.minDealSize || 1;
                const dealSizeIncrement = details.instrument?.dealSizeIncrement || 1;
                minSizes[symbol] = { minDealSize, dealSizeIncrement };
                console.log(`[SymbolConfig] ${symbol}: minDealSize=${minDealSize}, dealSizeIncrement=${dealSizeIncrement}`);
            } catch (e) {
                console.warn(`[SymbolConfig] Could not fetch min size for ${symbol}:`, e.message);
                minSizes[symbol] = { minDealSize: 1, dealSizeIncrement: 1 };
            }
        }
        tradingService.setSymbolMinSizes(minSizes);
    }

    async startMonitorOpenTrades() {
        return startMonitorOpenTrades(this, this.MONITOR_INTERVAL_MS);
    }
}

// Create and start the bot
const bot = new TradingBot();
bot.initialize().catch((error) => {
    console.error("Bot initialization failed:", error.message);
    process.exit(1);
});
