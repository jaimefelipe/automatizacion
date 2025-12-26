# Trading Bot (Paper + Real Preparado)

Stack aislado en `/docker/trading-bot` que se conecta a la red Docker existente `n8n_network`. Ejecuta paper trading deterministico con reglas duras y deja el camino preparado para real trading (sin enviar ordenes reales).

## Despliegue

1) Crear el archivo `.env` desde el ejemplo:

```bash
cd /docker/trading-bot
cp .env.example .env
```

2) Levantar el stack:

```bash
docker compose up -d --build
```

## Endpoints del trade-executor

- `POST /signal` ejecuta la senal (paper o preparado real).
- `GET /status` health y modo actual.
- `GET /logs?limit=50` ultimos eventos.

### Autenticacion HMAC

Se requiere firmar el body con `SHARED_SECRET` usando HMAC-SHA256:

```
signature = HMAC_SHA256(secret, "{timestamp}.{rawBody}")
```

Headers obligatorios:

- `x-timestamp`: epoch en ms.
- `x-signature`: hex string.

## Workflow n8n

Importa el workflow desde:

`/n8n/workflows/trading_paper_bot.json`

Dentro del workflow hay variables esperadas:

- `TRADE_EXECUTOR_URL` (ej: `http://trade-executor:8080`)
- `SHARED_SECRET` (mismo valor del trade-executor)
- `MCP_URL` (ej: `http://mcp-server:3333/brain`)
- `TOOL_SHARED_SECRET` (para el MCP)
- `SYMBOL`, `TIMEFRAME`, `ATR_MAX` (opcional)
- `NOTIFY_WEBHOOK_URL` (opcional, webhook generico)

Si usas variables de entorno en n8n, agregalas en el stack de n8n y reinicia ese stack.

## Probar PAPER

1) Asegura `TRADING_MODE=PAPER` y `TRADING_ENABLED=true` en `.env`.
2) Revisa `GET /status` y `/logs`.
3) Ejecuta el workflow en n8n y confirma que crea operaciones en paper.

## Activar REAL (preparado)

1) Cambia `TRADING_MODE=REAL`.
2) El servicio generara ordenes LIMIT preparadas en SQLite, pero NO envia ordenes reales a Binance.
3) Para integrar ejecucion real, agrega el conector al exchange sobre la tabla `real_orders`.

## Pausar el bot

- Cambia `TRADING_ENABLED=false` en `.env` y reinicia el contenedor.

## Logs y datos

- Logs del servicio: `docker logs trade-executor`
- Logs API: `GET /logs`
- SQLite persistente en el volumen `trade_data`

## Estructura de la senal

Ejemplo de body que envia n8n:

```json
{
  "signalId": "BTCUSDT-1700000000000-ENTRY",
  "symbol": "BTCUSDT",
  "signal": "ENTRY_LONG",
  "price": 68000.5,
  "atr": 120.3,
  "timeframe": "5m",
  "indicators": {
    "ema20": 67500.1,
    "ema50": 67010.2,
    "rsi": 54.2
  },
  "timestamp": 1700000000000
}
```
