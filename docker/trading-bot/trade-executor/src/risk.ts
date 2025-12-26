export interface RiskConfig {
  riskPerTrade: number;
  maxTradesPerDay: number;
  maxDailyLoss: number;
  trailingStop: number;
  atrMax?: number;
}

export function parseRiskConfig(env: NodeJS.ProcessEnv): RiskConfig {
  const riskPerTrade = toNumber(env.RISK_PER_TRADE, 0.01);
  const maxTradesPerDay = toInt(env.MAX_TRADES_PER_DAY, 3);
  const maxDailyLoss = toNumber(env.MAX_DAILY_LOSS, 0.02);
  const trailingStop = toNumber(env.TRAILING_STOP, 0.03);
  const atrMax = env.ATR_MAX ? toNumber(env.ATR_MAX, NaN) : undefined;

  return {
    riskPerTrade,
    maxTradesPerDay,
    maxDailyLoss,
    trailingStop,
    atrMax: Number.isFinite(atrMax) ? atrMax : undefined
  };
}

export function calculatePositionSize(capital: number, price: number, riskPerTrade: number): number {
  if (!Number.isFinite(capital) || !Number.isFinite(price) || price <= 0) {
    return 0;
  }
  const riskAmount = capital * riskPerTrade;
  const rawQty = riskAmount / price;
  return Number(rawQty.toFixed(6));
}

export function shouldBlockForAtr(atr: number | undefined, atrMax?: number): boolean {
  if (!Number.isFinite(atr) || atr === undefined || atrMax === undefined) {
    return false;
  }
  return atr > atrMax;
}

export function formatDateUTC(date = new Date()): string {
  return date.toISOString().slice(0, 10);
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
