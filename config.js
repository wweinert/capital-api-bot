import "dotenv/config";

export const API = {
    KEY: process.env.API_KEY,
    IDENTIFIER: process.env.API_IDENTIFIER,
    PASSWORD: process.env.API_PASSWORD,
    BASE_URL: `${process.env.BASE_URL}${process.env.API_PATH}`,
    WS_URL: process.env.WS_BASE_URL,
};

export const CONNECTION = {
    REQUEST_TIMEOUT_MS: 15_000,
    SESSION_PING_MS: 9 * 60 * 1000,
    SESSION_REFRESH_MS: 8.5 * 60 * 1000,
    WS_HEARTBEAT_MS: 4 * 60 * 1000,
    WS_RECONNECT_MS: 5_000,
};

export const SYMBOLS = ["EURUSD", "GBPUSD", "EURGBP", "AUDUSD", "USDCAD"];

export const PORTFOLIO = {
    MAX_POSITIONS: 5,
    MARGIN_USAGE: 0.9,
};

export const RISK = {
    PER_TRADE: 0.03,
    MAX_HOLD_TIME: 24 * 60,
    DAILY_FORCED_CLOSE_UTC: true,
    DAILY_LAST_ENTRY_MINUTE_UTC: 22 * 60,
    DAILY_CLOSE_MINUTE_UTC: 22 * 60,
    FRIDAY_LAST_ENTRY_HOUR_UTC: 18,
    FRIDAY_CLOSE_HOUR_UTC: 20,
    WEEKEND_FLAT: true,
    DYNAMIC_TRAIL_MIN_R: 1,
    DYNAMIC_TRAIL_DISTANCE_R: 0.35,
};

export const TIMEFRAMES = {
    TREND: "HOUR_4",
    SETUP: "HOUR",
    ENTRY: "MINUTE_15",
};

export const SCHEDULE = {
    ANALYSIS_MS: 15 * 60 * 1000,
    MONITOR_MS: 60 * 1000,
    POSITIONS_MS: 15 * 1000,
    ENTRY_START_HOUR_UTC: 6,
    ENTRY_END_HOUR_UTC: 22,
};

export const HISTORY = {
    BARS: 220,
    REQUEST_DELAY_MS: 1000,
};

export const QUOTES = {
    MAX_AGE_MS: 30_000,
    MAX_FUTURE_MS: 1000,
};

export const EMA = {
    TREND_FAST: 50,
    TREND_SLOW: 200,
    ENTRY_FAST: 9,
    ENTRY_SLOW: 21,
};

export const RSI = { PERIOD: 14 };
export const MACD = { FAST: 12, SLOW: 26, SIGNAL: 9 };
export const BOLLINGER = { PERIOD: 20, STD_DEV: 2 };
export const ATR = { PERIOD: 14 };

export const STRATEGY = {
    ID: "candidate_25881",
    SYMBOLS: ["AUDUSD", "EURGBP", "GBPUSD", "USDCAD"],
    HOURS_UTC: [13, 14, 15, 16, 17, 18, 19, 20],
    MIN_BUY_SCORE: 2,
    MIN_SELL_SCORE: 2,
    SCORE_EDGE: 0,
    RSI_BUY_MAX: 43,
    RSI_SELL_MIN: 43,
    BB_TOLERANCE: 0.00137,
    STOP_ATR_MULTIPLIER: 2.43,
    REWARD_RISK: 2.4,
};

export const PROFIT_MONITOR = {
    ACTIVATE_AT: 0.2,
    MIN_PROFIT: 0.02,
    TRAIL_AT: 0.33,
    TRAIL_DISTANCE: 0.15,
    MAX_GIVEBACK: 0.125,
    GIVEBACK_FRACTION: 0.5,
    MIN_PULLBACK: 0.08,
    PULLBACK_FRACTION: 0.25,
    MOMENTUM_WINDOW_MS: 30_000,
    STALL_MS: 60_000,
    RETRY_MS: 15_000,
};

// Mode Configuration
export const MODE = {
    BACKTEST_MODE: false,
    DEV_MODE: false, // Set to false in production
};

// Development overrides for faster testing
export const DEV = {
    TIMEFRAMES: {
        TREND: "MINUTE_15", // Trend direction (was HOUR_4)
        SETUP: "MINUTE_5", // Setup (was HOUR)
        ENTRY: "MINUTE", // Entry/Exit (was MINUTE_15)
    },
    ANALYSIS_INTERVAL_MS: 60 * 1000, // 1 minute between analyses (was 15 min)
};

export const SESSIONS_v2 = {
    sydney: {
        START: "22:00",
        END: "07:00",
        SYMBOLS: ["USDJPY", "GBPUSD", "AUDJPY", "EURUSD", "USDCHF"],
    },
    tokyo: {
        START: "00:00",
        END: "09:00",
        SYMBOLS: ["USDCHF", "AUDUSD", "EURJPY", "EURUSD", "AUDJPY"],
    },
    london: {
        START: "08:00",
        END: "17:00",
        SYMBOLS: ["EURUSD", "GBPUSD", "AUDUSD", "GBPCHF", "USDCHF"],
    },
    newYork: {
        START: "13:00",
        END: "21:00",
        SYMBOLS: ["USDJPY", "GBPUSD", "AUDUSD", "AUDJPY", "EURJPY"],
    },
};
