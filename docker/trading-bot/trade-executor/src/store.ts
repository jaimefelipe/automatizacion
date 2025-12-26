import Database from "better-sqlite3";
import fs from "fs";
import path from "path";

export interface DailyStats {
  date: string;
  tradesCount: number;
  pnl: number;
  lossHit: boolean;
}

export interface Position {
  id: number;
  symbol: string;
  side: "LONG";
  qty: number;
  entryPrice: number;
  entryTime: string;
  maxPrice: number;
  trailingStop: number;
  tradeId: number;
}

export class Store {
  private db: Database.Database;

  constructor(dbPath: string) {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });

    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.migrate();
  }

  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS signals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        signal_id TEXT NOT NULL UNIQUE,
        payload_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        note TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS positions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        entry_price REAL NOT NULL,
        entry_time TEXT NOT NULL,
        max_price REAL NOT NULL,
        trailing_stop REAL NOT NULL,
        status TEXT NOT NULL,
        trade_id INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        qty REAL NOT NULL,
        entry_price REAL NOT NULL,
        exit_price REAL,
        pnl REAL,
        opened_at TEXT NOT NULL,
        closed_at TEXT,
        mode TEXT NOT NULL,
        reason TEXT
      );

      CREATE TABLE IF NOT EXISTS daily_stats (
        date TEXT PRIMARY KEY,
        trades_count INTEGER NOT NULL,
        pnl REAL NOT NULL,
        loss_hit INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        data_json TEXT
      );

      CREATE TABLE IF NOT EXISTS real_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL
      );
    `);
  }

  getMetaNumber(key: string, fallback: number): number {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    if (!row) {
      return fallback;
    }
    const parsed = Number(row.value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  setMetaNumber(key: string, value: number): void {
    this.db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, String(value));
  }

  insertSignal(signalId: string, payloadHash: string, status: string, note?: string): boolean {
    try {
      this.db
        .prepare(
          "INSERT INTO signals (signal_id, payload_hash, status, note, created_at) VALUES (?, ?, ?, ?, ?)"
        )
        .run(signalId, payloadHash, status, note ?? null, new Date().toISOString());
      return true;
    } catch (error: any) {
      if (String(error?.code).includes("SQLITE_CONSTRAINT")) {
        return false;
      }
      throw error;
    }
  }

  updateSignalStatus(signalId: string, status: string, note?: string): void {
    this.db
      .prepare("UPDATE signals SET status = ?, note = ? WHERE signal_id = ?")
      .run(status, note ?? null, signalId);
  }

  ensureDailyStats(date: string): DailyStats {
    const row = this.db
      .prepare("SELECT date, trades_count, pnl, loss_hit FROM daily_stats WHERE date = ?")
      .get(date) as { date: string; trades_count: number; pnl: number; loss_hit: number } | undefined;

    if (!row) {
      this.db
        .prepare("INSERT INTO daily_stats (date, trades_count, pnl, loss_hit) VALUES (?, ?, ?, ?)")
        .run(date, 0, 0, 0);
      return { date, tradesCount: 0, pnl: 0, lossHit: false };
    }

    return {
      date: row.date,
      tradesCount: row.trades_count,
      pnl: row.pnl,
      lossHit: row.loss_hit === 1
    };
  }

  updateDailyTrades(date: string, increment: number): void {
    this.db
      .prepare("UPDATE daily_stats SET trades_count = trades_count + ? WHERE date = ?")
      .run(increment, date);
  }

  updateDailyPnl(date: string, delta: number, lossHit: boolean): void {
    this.db
      .prepare("UPDATE daily_stats SET pnl = pnl + ?, loss_hit = ? WHERE date = ?")
      .run(delta, lossHit ? 1 : 0, date);
  }

  getOpenPosition(symbol: string): Position | null {
    const row = this.db
      .prepare(
        "SELECT id, symbol, side, qty, entry_price, entry_time, max_price, trailing_stop, trade_id FROM positions WHERE symbol = ? AND status = 'OPEN' ORDER BY id DESC LIMIT 1"
      )
      .get(symbol) as
      | {
          id: number;
          symbol: string;
          side: string;
          qty: number;
          entry_price: number;
          entry_time: string;
          max_price: number;
          trailing_stop: number;
          trade_id: number;
        }
      | undefined;

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      symbol: row.symbol,
      side: "LONG",
      qty: row.qty,
      entryPrice: row.entry_price,
      entryTime: row.entry_time,
      maxPrice: row.max_price,
      trailingStop: row.trailing_stop,
      tradeId: row.trade_id
    };
  }

  openPosition(params: {
    symbol: string;
    qty: number;
    entryPrice: number;
    maxPrice: number;
    trailingStop: number;
    mode: string;
    reason: string;
  }): Position {
    const openedAt = new Date().toISOString();
    const trade = this.db
      .prepare(
        "INSERT INTO trades (symbol, side, qty, entry_price, opened_at, mode, reason) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(params.symbol, "LONG", params.qty, params.entryPrice, openedAt, params.mode, params.reason);

    const tradeId = Number(trade.lastInsertRowid);
    const result = this.db
      .prepare(
        "INSERT INTO positions (symbol, side, qty, entry_price, entry_time, max_price, trailing_stop, status, trade_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        params.symbol,
        "LONG",
        params.qty,
        params.entryPrice,
        openedAt,
        params.maxPrice,
        params.trailingStop,
        "OPEN",
        tradeId
      );

    return {
      id: Number(result.lastInsertRowid),
      symbol: params.symbol,
      side: "LONG",
      qty: params.qty,
      entryPrice: params.entryPrice,
      entryTime: openedAt,
      maxPrice: params.maxPrice,
      trailingStop: params.trailingStop,
      tradeId
    };
  }

  updatePositionTrailing(positionId: number, maxPrice: number, trailingStop: number): void {
    this.db
      .prepare("UPDATE positions SET max_price = ?, trailing_stop = ? WHERE id = ?")
      .run(maxPrice, trailingStop, positionId);
  }

  closePosition(params: { positionId: number; tradeId: number; exitPrice: number; pnl: number; reason: string }): void {
    const closedAt = new Date().toISOString();
    this.db
      .prepare("UPDATE positions SET status = 'CLOSED' WHERE id = ?")
      .run(params.positionId);
    this.db
      .prepare("UPDATE trades SET exit_price = ?, pnl = ?, closed_at = ?, reason = ? WHERE id = ?")
      .run(params.exitPrice, params.pnl, closedAt, params.reason, params.tradeId);
  }

  insertEvent(level: string, message: string, data?: unknown): void {
    this.db
      .prepare("INSERT INTO events (ts, level, message, data_json) VALUES (?, ?, ?, ?)")
      .run(new Date().toISOString(), level, message, data ? JSON.stringify(data) : null);
  }

  listEvents(limit: number): Array<{ ts: string; level: string; message: string; data: unknown }> {
    const rows = this.db
      .prepare("SELECT ts, level, message, data_json FROM events ORDER BY id DESC LIMIT ?")
      .all(limit) as Array<{ ts: string; level: string; message: string; data_json: string | null }>;

    return rows.map((row) => ({
      ts: row.ts,
      level: row.level,
      message: row.message,
      data: row.data_json ? JSON.parse(row.data_json) : null
    }));
  }

  insertRealOrder(payload: unknown, status: string): void {
    this.db
      .prepare("INSERT INTO real_orders (ts, payload_json, status) VALUES (?, ?, ?)")
      .run(new Date().toISOString(), JSON.stringify(payload), status);
  }
}
