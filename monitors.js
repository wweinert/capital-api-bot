import { getOpenPositions, getWorkingOrders, cancelWorkingOrder, closePosition } from "./api.js";
import { RISK, TRADING } from "./config.js";

import tradingService from "./services/trading.js";

const closingPositions = new Map();

// Every exit shares the existing API call and keeps its accepted result until reconciliation.
async function closePositionOnce(dealId) {
    let closing = closingPositions.get(dealId);
    if (!closing) {
        closing = { confirmed: false };
        closing.promise = closePosition(dealId)
            .then((confirmation) => {
                closing.confirmed = true;
                return confirmation;
            })
            .catch((error) => {
                closingPositions.delete(dealId);
                throw error;
            });
        closingPositions.set(dealId, closing);
    }
    return closing.promise;
}

// Price distances are fractions of the position's actual entry-to-TP distance.
const PROFIT_MONITOR = {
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
    MAX_QUOTE_AGE_MS: 30_000,
    RETRY_MS: 15_000,
};

export async function monitorProfit(bot, positions) {
    if (bot.monitorInProgress || !Array.isArray(positions)) return;
    const c = PROFIT_MONITOR;
    const states = (bot.profitMonitorStates ??= new Map());
    const activeIds = new Set(positions.map((item) => item?.position?.dealId));
    for (const id of states.keys()) if (!activeIds.has(id)) states.delete(id);

    for (const item of positions) {
        const { position, market } = item ?? {};
        const { dealId, direction } = position ?? {};
        if (!dealId || !TRADING.SYMBOLS.includes(market?.epic) || !["BUY", "SELL"].includes(direction)) continue;
        if (market.marketStatus && market.marketStatus !== "TRADEABLE") continue;
        const entry = Number(position.level);
        const target = Number(position.profitLevel);
        const bid = Number(market.bid);
        const ask = Number(market.offer ?? market.ask);
        const time = parseOpenTimeMs(market.updateTimeUTC);
        if (![entry, target, bid, ask, time].every(Number.isFinite) || entry <= 0 || target <= 0 || bid <= 0 || ask < bid) continue;
        if (Date.now() - time > c.MAX_QUOTE_AGE_MS || time > Date.now() + 1000) continue;
        const sign = direction === "BUY" ? 1 : -1;
        const distance = sign * (target - entry);
        if (distance <= 0) continue;

        let state = states.get(dealId);
        if (!state || state.entry !== entry || state.sign !== sign) {
            state = { entry, sign, distance, peak: 0, peakAt: time, floor: 0, samples: [], lastTime: 0 };
            states.set(dealId, state);
        }
        if (state.closed || time <= state.lastTime) continue;
        // A feed gap invalidates momentum history, but does not erase earned profit.
        if (time - state.lastTime > 3 * c.MOMENTUM_WINDOW_MS) state.samples = [];
        state.lastTime = time;
        const profit = sign * ((sign === 1 ? bid : ask) - entry) / state.distance;
        if (profit > state.peak) {
            state.peak = profit;
            state.peakAt = time;
        }
        const mid = (bid + ask) / 2;
        state.samples.push({ time, mid });
        state.samples = state.samples.filter((sample) => time - sample.time <= 3 * c.MOMENTUM_WINDOW_MS);
        if (state.peak < c.ACTIVATE_AT || state.closing) continue;

        const spread = 2 * (ask - bid) / state.distance;
        const trail = Math.max(c.TRAIL_DISTANCE, spread);
        state.floor = Math.max(state.floor, c.MIN_PROFIT, state.peak >= c.TRAIL_AT ? state.peak - trail : 0);
        const pullback = state.peak - profit;
        let reason = profit <= state.floor ? "profit_floor" : null;
        if (pullback >= Math.max(c.MAX_GIVEBACK, state.peak * c.GIVEBACK_FRACTION, spread)) reason = "profit_giveback";

        const start = state.samples[0];
        const middle = state.samples.find((sample) => sample.time >= time - c.MOMENTUM_WINDOW_MS);
        if (!reason && pullback >= Math.max(c.MIN_PULLBACK, state.peak * c.PULLBACK_FRACTION, spread) &&
            time - state.peakAt >= c.STALL_MS && time - start.time >= 2 * c.MOMENTUM_WINDOW_MS && middle.time > start.time) {
            const before = sign * (middle.mid - start.mid) / (middle.time - start.time);
            const recent = sign * (mid - middle.mid) / Math.max(1, time - middle.time);
            if (recent < 0 && recent < before) reason = "momentum_fading";
        }
        if (!reason || Date.now() - (state.lastCloseAttempt ?? 0) < c.RETRY_MS) continue;

        state.closing = true;
        state.lastCloseAttempt = Date.now();
        try {
            await closePositionOnce(dealId);
            state.closed = true;
            console.log(`[ProfitMonitor] Closed ${market.epic}: ${reason}, peak=${(state.peak * 100).toFixed(1)}% of TP distance`);
        } catch (error) {
            console.log(`[ProfitMonitor] Could not close ${market.epic}: ${error.message}`);
        } finally {
            state.closing = false;
        }
    }
}

export async function startMonitorOpenTrades(bot, intervalMs = 20 * 1000) {
    console.log(`[Monitoring] Checking open trades at ${new Date().toISOString()}`);
    if (bot.monitorInterval) clearInterval(bot.monitorInterval);
    if (!bot.dealIdMonitorInterval) logDeals(bot);

    bot.monitorInterval = setInterval(async () => {
        if (bot.monitorInProgress) {
            console.log("[Monitoring] Previous monitor tick still running; skipping.");
            return;
        }

        bot.monitorInProgress = true;

        try {
            await trailingStopCheck();
            await weekendFlatCheck(bot);
            await dailyFlatCheck(bot);
            await maxHoldCheck(bot);
        } catch (error) {
            console.log(`[Monitoring] Monitor cycle failed: ${error.message}`);
        } finally {
            bot.monitorInProgress = false;
        }
    }, intervalMs);
}

export async function trailingStopCheck() {
    try {
        const positions = await getOpenPositions();

        for (const item of positions?.positions || []) {
            try {
                const position = item?.position;
                const market = item?.market;
                if (!position || closingPositions.has(position.dealId)) continue;

                await tradingService.updateTrailingStopIfNeeded({
                    symbol: market?.epic ?? position?.epic,
                    dealId: position?.dealId,
                    direction: position?.direction,
                    entryPrice: position?.level,
                    takeProfit: position?.profitLevel,
                    currentPrice: position?.direction === "BUY" ? market?.bid : market?.offer ?? market?.ask,
                    trailingStop: position?.trailingStop,
                    stopLevel: position?.stopLevel,
                });
            } catch (error) {
                console.log(`[Monitoring] Trailing stop failed for ${item?.position?.dealId ?? "unknown"}: ${error.message}`);
            }
        }
    } catch (error) {
        console.log(`[Monitoring] Trailing stop error: ${error.message}`);
    }
}

async function cancelOrders(shouldCancel) {
    try {
        const result = await getWorkingOrders();
        const orders = result?.workingOrders || [];

        for (const item of orders) {
            const order = item?.workingOrderData;
            try {
                if (!order?.dealId || !(await shouldCancel(order))) continue;
                await cancelWorkingOrder(order.dealId);
                console.log(`[Orders] Cancelled ${order.epic}`);
            } catch (error) {
                console.log(`[Orders] Could not cancel ${order?.dealId ?? "unknown"}: ${error.message}`);
            }
        }
    } catch (error) {
        console.log(`[Orders] Could not read working orders: ${error.message}`);
    }
}

const getCloseMinute = () => RISK.DAILY_CLOSE_MINUTE_UTC;

export async function dailyFlatCheck(bot) {
    if (!RISK.DAILY_FORCED_CLOSE_UTC) return;

    const now = new Date();
    const currentMinute = now.getUTCHours() * 60 + now.getUTCMinutes();

    try {
        await cancelOrders((order) => {
            const closeMinute = getCloseMinute();

            return closeMinute < 24 * 60 && currentMinute >= closeMinute;
        });
        const positions = await getOpenPositions();
        if (!positions?.positions?.length) return;

        for (const pos of positions.positions) {
            const dealId = pos?.position?.dealId ?? pos?.dealId;
            const symbol = pos?.market?.epic ?? pos?.position?.epic ?? "unknown";
            const closeMinute = getCloseMinute();

            if (closeMinute >= 24 * 60 || currentMinute < closeMinute) {
                continue;
            }

            if (!dealId) {
                console.log(`[DailyFlat] Missing dealId for ${symbol}, cannot close.`);
                continue;
            }

            try {
                await closePositionOnce(dealId);
                console.log(`[DailyFlat] Closed ${symbol} before UTC day rollover at/after minute ${closeMinute}`);
            } catch (error) {
                console.log(`[DailyFlat] Could not close ${symbol} (${dealId}): ${error.message}`);
            }
        }
    } catch (error) {
        console.log("[DailyFlat] Error closing positions before UTC day rollover:", error.response?.data?.errorCode ?? error.response?.data?.message ?? error.message);
    }
}

export async function weekendFlatCheck(bot) {
    if (!RISK.WEEKEND_FLAT) return;

    const now = new Date();
    const closeHour = Number.isFinite(Number(RISK.FRIDAY_CLOSE_HOUR_UTC)) ? Number(RISK.FRIDAY_CLOSE_HOUR_UTC) : 20;
    if (now.getUTCDay() !== 5 || now.getUTCHours() < closeHour) return;

    try {
        await cancelOrders(() => true);
        const positions = await getOpenPositions();
        if (!positions?.positions?.length) return;

        for (const pos of positions.positions) {
            const dealId = pos?.position?.dealId ?? pos?.dealId;
            const symbol = pos?.market?.epic ?? pos?.position?.epic ?? "unknown";
            if (!dealId) {
                console.log(`[WeekendFlat] Missing dealId for ${symbol}, cannot close.`);
                continue;
            }

            try {
                await closePositionOnce(dealId);
                console.log(`[WeekendFlat] Closed ${symbol} before weekend at/after Friday ${closeHour}:00 UTC`);
            } catch (error) {
                console.log(`[WeekendFlat] Could not close ${symbol} (${dealId}): ${error.message}`);
            }
        }
    } catch (error) {
        console.log("[WeekendFlat] Error closing positions before weekend:", error.response?.data?.errorCode ?? error.response?.data?.message ?? error.message);
    }
}

export async function maxHoldCheck(bot) {
    try {
        const positions = await getOpenPositions();
        if (!positions?.positions?.length) return;

        const nowMs = Date.now();

        for (const pos of positions.positions) {
            const openRaw = pos?.position?.openTime ?? pos?.position?.createdDateUTC ?? pos?.position?.createdDate ?? pos?.openTime;

            const openMs = parseOpenTimeMs(openRaw);

            if (Number.isNaN(openMs)) {
                console.log(`[Bot] Could not parse open time for ${pos?.market?.epic}: ${openRaw}`);
                continue;
            }

            const heldMs = Math.max(0, nowMs - openMs);
            const minutesHeld = heldMs / 60000;

            const dealId = pos?.position?.dealId ?? pos?.dealId;
            const symbol = pos?.market?.epic ?? pos?.position?.epic ?? "unknown";
            const maxHoldMinutes = RISK.MAX_HOLD_TIME;

            if (minutesHeld >= maxHoldMinutes) {
                if (!dealId) {
                    console.log(`[Bot] Missing dealId for ${pos?.market?.epic}, cannot close.`);
                    continue;
                }
                try {
                    await closePositionOnce(dealId);
                    console.log(`[Bot] Closed position ${pos?.market?.epic} after ${minutesHeld.toFixed(1)} minutes (max hold: ${maxHoldMinutes})`);
                } catch (error) {
                    console.log(`[MaxHold] Could not close ${symbol} (${dealId}): ${error.message}`);
                }
            }
        }
    } catch (error) {
        console.log("[Bot] Error in max hold monitor:", error.response?.data?.errorCode ?? error.response?.data?.message ?? error.message);
    }
}

export function logDeals(bot) {
    if (bot.dealIdMonitorInterval) {
        console.log("[DealID Monitor] Already running; skipping start.");
        return;
    }
    console.log(`[DealID Monitor] Starting (every ${bot.checkInterval}ms)`);

    const run = async () => {
        if (bot.dealIdMonitorInProgress) {
            console.log("[DealID Monitor] Previous tick still running; skipping.");
            return;
        }
        bot.dealIdMonitorInProgress = true;
        console.log(`[DealID Monitor] tick ${new Date().toISOString()}`);

        try {
            const res = await getOpenPositions();
            if (!Array.isArray(res?.positions)) throw new Error("Invalid open-position snapshot");
            const positions = res.positions;
            const brokerDealIds = positions.map((position) => position?.position?.dealId ?? position?.dealId).filter(Boolean);
            const activeIds = new Set(brokerDealIds);
            for (const [dealId, closing] of closingPositions) {
                if (closing.confirmed && !activeIds.has(dealId)) closingPositions.delete(dealId);
            }
            await monitorProfit(bot, positions);

            for (const dealId of brokerDealIds) {
                if (!bot.openedBrockerDealIds.includes(dealId)) {
                    bot.openedBrockerDealIds.push(dealId);
                }
            }

            const closedDealIds = bot.openedBrockerDealIds.filter((id) => !brokerDealIds.includes(id));

            bot.openedBrockerDealIds = bot.openedBrockerDealIds.filter((id) => brokerDealIds.includes(id));

            if (closedDealIds.length) {
                console.log(`[DealID Monitor] Closed deals: ${closedDealIds.join(", ")}`);
            }
            return [];
        } catch (error) {
            console.log("[DealID Monitor] Error:", error.response?.data?.errorCode ?? error.response?.data?.message ?? error.message);
            return [];
        } finally {
            bot.dealIdMonitorInProgress = false;
        }
    };

    run();
    bot.dealIdMonitorInterval = setInterval(run, bot.checkInterval);
}

function parseOpenTimeMs(openTime) {
    if (!openTime && openTime !== 0) return NaN;

    if (typeof openTime === "number") {
        return openTime < 1e12 ? openTime * 1000 : openTime;
    }

    if (typeof openTime === "string") {
        let s = openTime.trim();

        if (/^\d{4}[-/]\d{2}[-/]\d{2} \d{2}:\d{2}:\d{2}/.test(s)) {
            s = s.replace(" ", "T").replace(/\//g, "-");
        }

        if (!/[zZ]|[+\-]\d{2}:\d{2}$/.test(s)) {
            s += "Z";
        }

        const t = Date.parse(s);
        return Number.isNaN(t) ? NaN : t;
    }

    return NaN;
}
