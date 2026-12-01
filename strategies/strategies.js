class Strategy {
    #accumulationBars = 6;
    #maxManipulationBars = 3;
    #maxRangeAtr = 3;

    // Accumulation: a compact range formed before the sweep.
    detectAccumulation(candles, atr) {
        if (candles.length !== this.#accumulationBars || !(atr > 0)) return null;

        const high = Math.max(...candles.map((candle) => candle.high));
        const low = Math.min(...candles.map((candle) => candle.low));
        const width = high - low;

        if (width <= 0 || width > atr * this.#maxRangeAtr) return null;

        return {
            high,
            low,
            width,
            structureHigh: Math.max(...candles.slice(-3).map((candle) => candle.high)),
            structureLow: Math.min(...candles.slice(-3).map((candle) => candle.low)),
        };
    }

    // Manipulation: sweep one boundary, then close back inside within three bars.
    detectManipulation(candles, accumulation) {
        const first = candles[0];
        const sweptLow = first.low < accumulation.low;
        const sweptHigh = first.high > accumulation.high;

        if (sweptLow === sweptHigh) return null;

        const depth = sweptLow ? accumulation.low - first.low : first.high - accumulation.high;
        if (depth < accumulation.width * 0.05) return null;

        let extreme = sweptLow ? first.low : first.high;

        for (let i = 0; i < candles.length; i++) {
            const candle = candles[i];
            if (sweptLow ? candle.high > accumulation.high : candle.low < accumulation.low) return null;

            extreme = sweptLow ? Math.min(extreme, candle.low) : Math.max(extreme, candle.high);

            if (candle.close > accumulation.low && candle.close < accumulation.high) {
                return { direction: sweptLow ? "bullish" : "bearish", extreme, reclaimIndex: i };
            }
        }

        return null;
    }

    // Distribution: the first strong close through the pre-sweep structure.
    detectDistribution(candles, accumulation, manipulation) {
        const bullish = manipulation.direction === "bullish";
        const structureLevel = bullish ? accumulation.structureHigh : accumulation.structureLow;

        for (let i = manipulation.reclaimIndex + 1; i < candles.length; i++) {
            const candle = candles[i];
            if (bullish ? candle.low < manipulation.extreme : candle.high > manipulation.extreme) return null;

            const body = bullish ? candle.close - candle.open : candle.open - candle.close;
            const breaksStructure = bullish ? candle.close > structureLevel : candle.close < structureLevel;
            const strongBody = body >= accumulation.width * 0.1 && body >= (candle.high - candle.low) * 0.6;

            if (breaksStructure && strongBody) {
                return i === candles.length - 1 ? manipulation.direction : null;
            }
        }

        return null;
    }

    getSignal({ symbol, indicators, candles } = {}) {
        const result = { symbol, signal: null };
        const history = candles?.h1;
        const atr = Number(indicators?.h1?.atr);

        if (!Array.isArray(history) || history.length < this.#accumulationBars + 2 || !Number.isFinite(atr) || atr <= 0) return result;

        const rows = history.slice(-(this.#accumulationBars + this.#maxManipulationBars + 1));

        for (let i = 0; i < rows.length; i++) {
            const candle = rows[i];
            if (
                !candle ||
                ![candle.open, candle.high, candle.low, candle.close].every(Number.isFinite) ||
                candle.low > Math.min(candle.open, candle.close) ||
                candle.high < Math.max(candle.open, candle.close) ||
                !Number.isFinite(Date.parse(candle.timestamp))
            )
                return result;
            if (i > 0 && Date.parse(candle.timestamp) - Date.parse(rows[i - 1].timestamp) !== 3_600_000) return result;
        }

        for (let sweep = this.#accumulationBars; sweep < rows.length - 1; sweep++) {
            const accumulation = this.detectAccumulation(rows.slice(sweep - this.#accumulationBars, sweep), atr);
            if (!accumulation) continue;

            const manipulation = this.detectManipulation(rows.slice(sweep, -1), accumulation);
            if (!manipulation) continue;

            const signal = this.detectDistribution(rows.slice(sweep), accumulation, manipulation);
            if (signal) return { symbol, signal };
        }

        return result;
    }
}

export default new Strategy();
