import express, { Request, Response } from "express";
import crypto from "crypto";
import dotenv from "dotenv";
import { verifySignature } from "./hmac";
import { calculatePositionSize, formatDateUTC, parseRiskConfig, shouldBlockForAtr } from "./risk";
import { Store } from "./store";

dotenv.config();

type SignalType = "ENTRY_LONG" | "EXIT_LONG" | "CHECK";

interface SignalPayload {
  signalId: string;
  symbol?: string;
  signal: SignalType;
  price: number;
  atr?: number;
  timeframe?: string;
  indicators?: Record<string, number>;
  timestamp?: number;
}

interface RawBodyRequest extends Request {
  rawBody?: string;
}

const app = express();
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as RawBodyRequest).rawBody = buf.toString("utf8");
    }
  })
);

const PORT = Number(process.env.PORT || 8080);
const SHARED_SECRET = process.env.SHARED_SECRET;
const TRADING_ENABLED = parseBoolean(process.env.TRADING_ENABLED, true);
const TRADING_MODE = (process.env.TRADING_MODE || "PAPER").toUpperCase();
const DEFAULT_SYMBOL = process.env.SYMBOL || "BTCUSDT";
const DB_PATH = process.env.DB_PATH || "/data/trading.db";
const CAPITAL_START = toNumber(process.env.CAPITAL_START, 1000);
const riskConfig = parseRiskConfig(process.env);

if (!SHARED_SECRET) {
  // eslint-disable-next-line no-console
  console.error("Missing SHARED_SECRET");
  process.exit(1);
}

const store = new Store(DB_PATH);
ensureMetaDefaults();

function ensureMetaDefaults(): void {
  const capital = store.getMetaNumber("capital", NaN);
  if (!Number.isFinite(capital)) {
    store.setMetaNumber("capital", CAPITAL_START);
  }
  const capitalStart = store.getMetaNumber("capital_start", NaN);
  if (!Number.isFinite(capitalStart)) {
    store.setMetaNumber("capital_start", CAPITAL_START);
  }
}

app.get("/status", (_req: Request, res: Response) => {
  const dateKey = formatDateUTC();
  const stats = store.ensureDailyStats(dateKey);
  const capital = store.getMetaNumber("capital", CAPITAL_START);

  res.json({
    status: "ok",
    mode: TRADING_MODE,
    tradingEnabled: TRADING_ENABLED,
    capital,
    daily: stats,
    uptimeSeconds: Math.floor(process.uptime())
  });
});

app.get("/logs", (req: Request, res: Response) => {
  const limit = toInt(req.query.limit as string | undefined, 50);
  const rows = store.listEvents(Math.min(Math.max(limit, 1), 200));
  res.json({ items: rows });
});

app.post("/signal", (req: RawBodyRequest, res: Response) => {
  const rawBody = req.rawBody ?? "";
  const timestamp = req.header("x-timestamp") ?? "";
  const signature = req.header("x-signature") ?? "";

  const auth = verifySignature(SHARED_SECRET, timestamp, rawBody, signature, 5 * 60 * 1000);
  if (!auth.ok) {
    store.insertEvent("warn", "auth_failed", { reason: auth.reason });
    return res.status(401).json({ ok: false, error: auth.reason });
  }

  const payload = req.body as SignalPayload;
  if (!payload?.signalId || !payload?.signal) {
    return res.status(400).json({ ok: false, error: "missing_signal_fields" });
  }

  const signalId = String(payload.signalId);
  const payloadHash = crypto.createHash("sha256").update(rawBody).digest("hex");
  const inserted = store.insertSignal(signalId, payloadHash, "received");
  if (!inserted) {
    store.insertEvent("info", "duplicate_signal", { signalId });
    return res.json({ ok: true, status: "duplicate", signalId });
  }

  const signal = String(payload.signal).toUpperCase() as SignalType;
  if (!["ENTRY_LONG", "EXIT_LONG", "CHECK"].includes(signal)) {
    store.updateSignalStatus(signalId, "rejected", "invalid_signal");
    return res.status(400).json({ ok: false, error: "invalid_signal" });
  }
  const symbol = payload.symbol || DEFAULT_SYMBOL;
  const price = Number(payload.price);

  if (!Number.isFinite(price) || price <= 0) {
    store.updateSignalStatus(signalId, "rejected", "invalid_price");
    return res.status(400).json({ ok: false, error: "invalid_price" });
  }

  const atr = payload.atr !== undefined ? Number(payload.atr) : undefined;
  const dateKey = formatDateUTC();

  const result = store.runInTransaction(() => {
    const daily = store.ensureDailyStats(dateKey);
    const capital = store.getMetaNumber("capital", CAPITAL_START);
    const capitalStart = store.getMetaNumber("capital_start", CAPITAL_START);

    if (!TRADING_ENABLED) {
      store.updateSignalStatus(signalId, "ignored", "trading_disabled");
      return { status: "ignored", reason: "trading_disabled" };
    }

    if (daily.lossHit) {
      store.updateSignalStatus(signalId, "ignored", "daily_loss_hit");
      return { status: "halted", reason: "daily_loss_hit" };
    }

    if (signal === "ENTRY_LONG" && daily.tradesCount >= riskConfig.maxTradesPerDay) {
      store.updateSignalStatus(signalId, "ignored", "max_trades_reached");
      return { status: "ignored", reason: "max_trades_reached" };
    }

    if (shouldBlockForAtr(atr, riskConfig.atrMax)) {
      store.updateSignalStatus(signalId, "ignored", "atr_block");
      return { status: "ignored", reason: "atr_block" };
    }

    const position = store.getOpenPosition(symbol);
    const trailingStopPct = riskConfig.trailingStop;

    if (position) {
      // Always refresh trailing stop with the latest price before evaluating exits.
      if (price > position.maxPrice) {
        const newMax = price;
        const newStop = Number((newMax * (1 - trailingStopPct)).toFixed(6));
        store.updatePositionTrailing(position.id, newMax, newStop);
      }

      const refreshed = store.getOpenPosition(symbol);
      const stopPrice = refreshed ? refreshed.trailingStop : position.trailingStop;
      if (price <= stopPrice) {
        const pnl = Number(((price - position.entryPrice) * position.qty).toFixed(8));
        store.closePosition({
          positionId: position.id,
          tradeId: position.tradeId,
          exitPrice: price,
          pnl,
          reason: "TRAILING_STOP"
        });
        const newDailyPnl = daily.pnl + pnl;
        const lossHit = newDailyPnl <= -capitalStart * riskConfig.maxDailyLoss;
        store.updateDailyPnl(dateKey, pnl, lossHit);
        store.setMetaNumber("capital", Number((capital + pnl).toFixed(8)));
        store.updateSignalStatus(signalId, "executed", "trailing_stop");

        if (TRADING_MODE === "REAL") {
          // Real mode is prepared only; orders are stored but not sent to an exchange.
          store.insertRealOrder(buildRealOrder("SELL", symbol, position.qty, price), "prepared");
        }

        return { status: "exited", reason: "trailing_stop", pnl };
      }

      if (signal === "EXIT_LONG") {
        const pnl = Number(((price - position.entryPrice) * position.qty).toFixed(8));
        store.closePosition({
          positionId: position.id,
          tradeId: position.tradeId,
          exitPrice: price,
          pnl,
          reason: "EXIT_SIGNAL"
        });
        const newDailyPnl = daily.pnl + pnl;
        const lossHit = newDailyPnl <= -capitalStart * riskConfig.maxDailyLoss;
        store.updateDailyPnl(dateKey, pnl, lossHit);
        store.setMetaNumber("capital", Number((capital + pnl).toFixed(8)));
        store.updateSignalStatus(signalId, "executed", "exit_signal");

        if (TRADING_MODE === "REAL") {
          // Real mode is prepared only; orders are stored but not sent to an exchange.
          store.insertRealOrder(buildRealOrder("SELL", symbol, position.qty, price), "prepared");
        }

        return { status: "exited", reason: "exit_signal", pnl };
      }

      if (signal === "CHECK") {
        store.updateSignalStatus(signalId, "checked", "position_open");
        return { status: "checked", reason: "position_open" };
      }

      store.updateSignalStatus(signalId, "ignored", "position_open");
      return { status: "ignored", reason: "position_open" };
    }

    if (signal === "ENTRY_LONG") {
      const qty = calculatePositionSize(capital, price, riskConfig.riskPerTrade);
      if (qty <= 0) {
        store.updateSignalStatus(signalId, "ignored", "invalid_qty");
        return { status: "ignored", reason: "invalid_qty" };
      }

      const trailingStop = Number((price * (1 - trailingStopPct)).toFixed(6));
      store.openPosition({
        symbol,
        qty,
        entryPrice: price,
        maxPrice: price,
        trailingStop,
        mode: TRADING_MODE,
        reason: "ENTRY_SIGNAL"
      });
      store.updateDailyTrades(dateKey, 1);
      store.updateSignalStatus(signalId, "executed", "entry_signal");

      if (TRADING_MODE === "REAL") {
        // Real mode is prepared only; orders are stored but not sent to an exchange.
        store.insertRealOrder(buildRealOrder("BUY", symbol, qty, price), "prepared");
      }

      return { status: "entered", reason: "entry_signal", qty };
    }

    if (signal === "CHECK") {
      store.updateSignalStatus(signalId, "checked", "no_open_position");
      return { status: "checked", reason: "no_open_position" };
    }

    store.updateSignalStatus(signalId, "ignored", "no_open_position");
    return { status: "ignored", reason: "no_open_position" };
  });

  store.insertEvent("info", "signal_processed", {
    signalId,
    symbol,
    signal,
    result
  });

  return res.json({ ok: true, signalId, ...result });
});

app.listen(PORT, () => {
  store.insertEvent("info", "service_started", {
    port: PORT,
    mode: TRADING_MODE,
    tradingEnabled: TRADING_ENABLED
  });
});

function buildRealOrder(side: "BUY" | "SELL", symbol: string, quantity: number, price: number) {
  return {
    type: "LIMIT",
    timeInForce: "GTC",
    side,
    symbol,
    quantity: Number(quantity.toFixed(6)),
    price: Number(price.toFixed(2))
  };
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  return ["true", "1", "yes", "y"].includes(value.toLowerCase());
}

function toNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toInt(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}
