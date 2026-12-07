import { startSession, pingSession, getHistorical, getAccountInfo, getOpenPositions, getSessionTokens } from "./api.js";
import { TRADING, ANALYSIS } from "./config.js";
import webSocketService from "./services/websocket.js";
import tradingService from "./services/trading.js";
import { calcIndicators } from "./indicators.js";
import { startMonitorOpenTrades } from "./monitors.js";

const { SYMBOLS, MAX_POSITIONS } = TRADING;

class TradingBot {
    constructor() {
        this.pingInterval = 9 * 60 * 1000;
        this.latestCandles = {}; // Store latest candles for each symbol
        this.MONITOR_INTERVAL_MS = 60 * 1000; // 1 minute
        this.checkInterval = 15 * 1000;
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
        await this.startMonitorOpenTrades();
    }

    // Set up WebSocket connection for real-time data
    setupWebSocket(tokens) {
        webSocketService.connect(tokens, SYMBOLS, (data) => {
            try {
                const message = JSON.parse(data.toString());
                if (message.payload?.epic) {
                    const candle = message.payload;
                    // Improved: log every received candle for debugging
                    // console.log("[WebSocket] Received candle for", candle.epic, candle);
                    // Store the latest candle for the symbol
                    const quote = { ...this.latestCandles[candle.epic], ...candle, timestamp: candle.timestamp ?? Date.now() };
                    if (candle.bid != null) quote.bid = Number(candle.bid);
                    const ask = candle.ofr ?? candle.offer ?? candle.ask;
                    if (ask != null) quote.ask = Number(ask);
                    if (candle.priceType === "bid") quote.bid = candle.c;
                    if (candle.priceType === "ask") quote.ask = candle.c;
                    this.latestCandles[candle.epic] = quote;
                    // Only analyze on completed candles (avoid duplicates)
                    if (candle.complete || candle.snapshotTimeUTC) {
                        this.analyzeSymbol(candle.epic).catch((error) => {
                            console.error(`[Analysis] Failed for ${candle.epic}:`, error.message);
                        });
                    }
                } else {
                    // Log all other messages for debugging
                    // console.log("[WebSocket] Message received but no epic:", message);
                }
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
        const interval = ANALYSIS.INTERVAL_MS;
        console.log(`Starting analysis interval: ${interval / 1000}s`);
        setInterval(async () => {
            try {
                const now = new Date();
                const date = now.toLocaleDateString();
                const time = now.toLocaleTimeString();
                console.log(`[${date} ${time}] Running scheduled analysis...`);
                await this.updateAccountInfo();
                await this.analyzeAllSymbols();
            } catch (error) {
                console.error("Analysis interval error:", error);
            }
        }, interval);
    }

    // Update account information and positions
    async updateAccountInfo() {
        try {
            const accountData = await getAccountInfo();
            if (accountData?.accounts?.[0]?.balance?.balance) {
                tradingService.setAccountBalance(accountData.accounts[0].balance.balance);
            } else {
                throw new Error("Invalid account data structure");
            }

            const positions = await getOpenPositions();
            if (positions?.positions) {
                tradingService.setOpenTrades(positions.positions.map((p) => p.market.epic));
                console.log(`Current open positions: ${positions.positions.length}`);
            }
        } catch (error) {
            console.error("Failed to update account info:", error);
            throw error;
        }
    }

    // Get historical data for all timeframes
    async fetchHistoricalData(symbol) {
        const { TREND, SETUP, ENTRY } = ANALYSIS.TIMEFRAMES;
        const timeframes = [TREND, SETUP, ENTRY];

        const count = 220; // Fetch enough candles for EMA200
        const delays = [1000, 1000, 1000];
        const results = [];
        for (let i = 0; i < timeframes.length; i++) {
            if (i > 0) await new Promise((resolve) => setTimeout(resolve, delays[i - 1]));
            const data = await getHistorical(symbol, timeframes[i], count);
            results.push(data);
        }
        return {
            h4Data: results[0],
            h1Data: results[1],
            m15Data: results[2],
        };
    }

    // Analyze a single symbol
    async analyzeSymbol(symbol) {
        console.log(`Analyzing ${symbol}...`);

        // Fetch and calculate all required data
        const { h4Data, h1Data, m15Data } = await this.fetchHistoricalData(symbol);

        const indicators = {
            h4: await calcIndicators(h4Data.prices), // Trend direction
            h1: await calcIndicators(h1Data.prices), // Setup confirmation
            m15: await calcIndicators(m15Data.prices), // Entry/Exit timing
        };

        // We don't need separate trend analysis anymore as it's part of the H4 indicators
        const trendAnalysis = {
            h4Trend: indicators.h4.isBullishTrend ? "bullish" : "bearish",
            h4Indicators: indicators.h4,
        };

        // Use the latest real-time candle for bid/ask
        const latestCandle = this.latestCandles[symbol];
        if (!latestCandle) {
            console.log(`[Bot] No latest candle for ${symbol}, skipping analysis.`);
            return;
        }
        await tradingService.processPrice(
            {
                ...latestCandle,
                symbol: symbol,
                indicators,
                trendAnalysis,
                h4Data: h4Data.prices,
                h1Data: h1Data.prices,
                m15Data: m15Data.prices,
            },
            MAX_POSITIONS,
        );
    }

    // Analyze all symbols
    async analyzeAllSymbols() {
        for (const symbol of SYMBOLS) {
            if (!this.latestCandles[symbol]) continue; // Only analyze if we have a candle
            try {
                await this.analyzeSymbol(symbol);
            } catch (error) {
                console.error(`Error analyzing ${symbol}:`, error.message);
            }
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
