# tradingview-cloudflare-mt5-bridge

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange.svg)](https://workers.cloudflare.com/)
[![MetaTrader 5](https://img.shields.io/badge/MetaTrader_5-MQL5-blue.svg)](https://www.metatrader5.com/)
[![Cost: $0/mo](https://img.shields.io/badge/Serverless-%240%2Fmo-brightgreen.svg)](./docs/MANUAL_INSTALACION.md)

> **Free serverless TradingView Webhook → Cloudflare Workers → Telegram, Google Sheets & MetaTrader 5 (MT5) execution bridge** with live macro/options/crypto enrichment and prop-firm risk guards. No private strategies included — bring your own TradingView alerts. *(Full documentation below in Spanish.)*

Infraestructura modular, gratuita/serverless y de código abierto (MIT) para recibir alertas Webhook desde TradingView, enriquecerlas con contexto macro/noticias/opciones/derivados, notificarlas en Telegram, registrarlas en Google Sheets y ejecutarlas opcionalmente en MetaTrader 5 con frenos de riesgo para cuentas de fondeo.

> [!IMPORTANT]
> **Este repositorio NO contiene estrategias ni indicadores privados (`.pine`).** Es únicamente la infraestructura técnica genérica para que cada usuario conecte sus propias señales privadas. Lee el [DISCLAIMER.md](./DISCLAIMER.md) antes de usarlo.

## Arquitectura

```mermaid
flowchart LR
    TV["TradingView Alert (Private Strategy JSON)"] -->|POST Webhook + Secret| CF["Cloudflare Worker (worker.js)"]
    CF -->|Consulta contexto| DATA["Macro / Noticias / Opciones / Derivados"]
    CF -->|Tarjeta limpia| TG["Telegram Bot"]
    CF -->|Registro async| GS["Google Apps Script -> Sheets"]
    CF -->|Cola TTL 3 min| KV["Cloudflare KV (SIGNALS_KV)"]
    MT5["MT5 EA (OF_Sniper_Receiver.mq5)"] -->|GET /?poll=1&fmt=mt5| CF
    MT5 -->|GET /?ack=id| CF
    SYNC["sincronizar_mt5_sheets.py"] -->|Batch sync_mt5| GS
```

## Estructura del Repositorio

| Carpeta / Archivo | Propósito |
|---|---|
| [`cloudflare-worker/worker.js`](./cloudflare-worker/worker.js) | Worker todo-en-uno: autenticación, deduplicación, enriquecimiento, cálculo de lotaje prop-firm, tarjeta Telegram, cola KV y endpoints de diagnóstico. |
| [`cloudflare-worker/wrangler.toml`](./cloudflare-worker/wrangler.toml) | Plantilla de configuración de Wrangler con binding `SIGNALS_KV` comentado. |
| [`tradingview-webhook-schema/webhook_payload_example.json`](./tradingview-webhook-schema/webhook_payload_example.json) | Contrato JSON genérico que debe emitir tu alerta de TradingView. |
| [`google-sheets/google_sheets_logger.gs`](./google-sheets/google_sheets_logger.gs) | Script de Google Apps Script para registrar alertas y sincronizar trades cerrados de MT5 (idempotente). |
| [`mt5-receiver/OF_Sniper_Receiver.mq5`](./mt5-receiver/OF_Sniper_Receiver.mq5) | Expert Advisor receptor para MT5 con frenos de drawdown, filtro de noticias rojas, split 50/50, BE/trailing y modo sombra. |
| [`mt5-sync/sincronizar_mt5_sheets.py`](./mt5-sync/sincronizar_mt5_sheets.py) | Sincronizador 1-clic del historial cerrado de MT5 hacia Google Sheets. |
| [`mt5-sync/SINCRONIZAR_FTMO_SHEETS.bat`](./mt5-sync/SINCRONIZAR_FTMO_SHEETS.bat) | Lanzador rápido en Windows para ejecutar el sincronizador. |
| [`docs/MANUAL_INSTALACION.md`](./docs/MANUAL_INSTALACION.md) | Guía paso a paso de despliegue desde cero. |
| [`docs/MANUAL_OPERACION_Y_RIESGO.md`](./docs/MANUAL_OPERACION_Y_RIESGO.md) | Flujo operativo, lectura macro (`DXY`/`US10Y`/`VIX`/`GLD`), gestión de riesgo y checklist diario. |
| [`DISCLAIMER.md`](./DISCLAIMER.md) | Exención de responsabilidad legal, cumplimiento FTMO y términos de datos de terceros. |
| [`LICENSE`](./LICENSE) | Licencia MIT. |

## Características Principales

- **Seguridad y deduplicación:** Verificación de secreto en tiempo constante (`TV_WEBHOOK_SECRET`), límite de payload (`16 KB`) y deduplicación por SHA-256 (memoria + Cache API, TTL `60s`).
- **Enriquecimiento automático (sin dependencias externas):**
  - Noticias High USD (ForexFactory JSON primario + Myfxbook RSS XML fallback) y calendario de earnings (`NVDA`).
  - Macro Oro en vivo vía Yahoo Finance (`DXY`, `US10Y`, `VIX`).
  - Cadena de opciones real en streaming desde CBOE (con fallback Nasdaq) para `NVDA` y conversión de ratio `GLD → XAUUSD` (`Call Wall`, `Put Wall`, `PCR`, `GEX`).
  - Derivados cripto (`Funding Rate`, `OI`, `L/S Ratio`) desde Bybit v5 (con fallback OKX v5).
- **Gestión de riesgo prop-firm integrada:** Cálculo automático de lotaje redondeado hacia abajo a `0.01`, riesgo normal (`1.0%`) o cautela (`0.5%`), división `50/50` para `TP1` y `TP2`/`Runner`.
- **Cola persistente con ACK:** Basada en Cloudflare KV (`SIGNALS_KV`, máximo `10` señales, TTL `3 min`) con fallback en memoria.
- **Bitácora y conciliación automática:** Registra cada señal en Google Sheets (`Bitacora_Alertas`) y permite cruzar operaciones ejecutadas/manuales desde MT5 sin duplicar tickets (`MT5#<ids>`).
- **Receptor MT5 defensivo:** Freno de pérdida diaria, freno de drawdown total desde balance inicial, límite de símbolos simultáneos, control de desvío de precio y spread, filtro de noticias rojas y modo sombra (`InpAllowAutoTrade = false`).

## Documentación

1. [Manual de Instalación](./docs/MANUAL_INSTALACION.md)
2. [Manual de Operación y Riesgo](./docs/MANUAL_OPERACION_Y_RIESGO.md)
3. [Disclaimer Legal, FTMO y Datos de Terceros](./DISCLAIMER.md)

## Aviso Legal, FTMO y Licencia

- **Sin asesoría financiera:** Proyecto exclusivamente educativo; opera bajo tu propio riesgo.
- **Cumplimiento Prop Firms:** No distribuye estrategias públicas ni señales idénticas; configura tu propia estrategia privada y valida en Demo.
- **Licencia:** Distribuido bajo la [Licencia MIT](./LICENSE).
