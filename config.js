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

export const PORTFOLIO = {
    MAX_POSITIONS: 4,
    MARGIN_USAGE: 0.9,
};

export const RISK = {
    PER_TRADE: 0.03,
    MAX_HOLD_TIME: 15,
    DAILY_FORCED_CLOSE_UTC: false,
    DAILY_LAST_ENTRY_MINUTE_UTC: 22 * 60,
    DAILY_CLOSE_MINUTE_UTC: 22 * 60,
    FRIDAY_LAST_ENTRY_HOUR_UTC: 18,
    FRIDAY_CLOSE_HOUR_UTC: 20,
    WEEKEND_FLAT: true,
    DYNAMIC_TRAIL_MIN_R: 0.25,
    DYNAMIC_TRAIL_DISTANCE_R: 0.15,
};

export const TIMEFRAMES = {
    TREND: "HOUR_4",
    ENTRY: "MINUTE_30",
};

export const SCHEDULE = {
    ANALYSIS_MS: 30 * 60 * 1000,
    SIGNAL_MS: 15 * 1000,
    MONITOR_MS: 60 * 1000,
    POSITIONS_MS: 15 * 1000,
};

export const HISTORY = {
    BARS: 220,
    REQUEST_INTERVAL_MS: 500,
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
    ID: "ws_direction_context",
    WINDOW_MS: 120_000,
    CONFIRM_MS: 15_000,
    SAMPLE_MS: 1000,
    MIN_COVERAGE: 0.75,
    MIN_SAMPLES: 20,
    MIN_MOVE_ATR: 0.03,
    MIN_MOVE_SPREAD: 2,
    MIN_CONFIRM_SPREAD: 0.5,
    MIN_SCORE: 2.5,
    MIN_SCORE_GAP: 1.5,
    LEVEL_LOOKBACK: 20,
    MIN_LEVEL_ROOM_ATR: 0.1,
    RSI_OVERBOUGHT: 70,
    RSI_OVERSOLD: 30,
    COOLDOWN_MS: 60_000,
    MAX_SPREAD_ATR: 0.2,
    STOP_ATR_MULTIPLIER: 0.25,
    STOP_SPREAD_MULTIPLIER: 4,
    MAX_ENTRY_DRIFT_ATR: 0.05,
    REWARD_RISK: 1.2,
    WEIGHTS: {
        RECENT: 3,
        WINDOW: 2,
        M30: 1,
        H4: 1,
        RSI: 0.5,
        LEVEL: 0.5,
        BREAKOUT: 0.5,
    },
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

export const SESSIONS = {
    sydney: {
        START: "22:00",
        END: "07:00",
        SYMBOLS: ["USDJPY", "AUDUSD", "AUDJPY", "EURUSD"],
    },
    tokyo: {
        START: "00:00",
        END: "09:00",
        SYMBOLS: ["USDJPY", "AUDUSD", "AUDJPY", "EURUSD"],
    },
    london: {
        START: "08:00",
        END: "17:00",
        SYMBOLS: ["EURUSD", "GBPUSD", "USDJPY", "USDCHF", "AUDUSD", "AUDJPY", "EURJPY", "GBPJPY"],
    },
    newYork: {
        START: "13:00",
        END: "21:00",
        SYMBOLS: ["EURUSD", "GBPUSD", "USDJPY", "USDCAD", "USDCHF", "AUDUSD", "AUDJPY", "EURJPY"],
    },
};

export const SYMBOLS = [...new Set(Object.values(SESSIONS).flatMap((session) => session.SYMBOLS))];
