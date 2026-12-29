# Exención de Responsabilidad Legal, Cumplimiento FTMO y Datos de Terceros

> [!CAUTION]
> **Este repositorio se publica únicamente con fines educativos y de infraestructura técnica.** No constituye asesoría financiera, legal, fiscal ni de inversión, ni garantiza rentabilidad alguna.

## 1. Exención Financiera y de Responsabilidad

- El trading de CFDs, divisas, materias primas, acciones y criptomonedas implica un **riesgo sustancial de pérdida de capital** y puede no ser adecuado para todos los inversores.
- Los resultados históricos, simulaciones o backtests **no garantizan resultados futuros**.
- Este software se distribuye **"TAL CUAL" ("AS IS")**, sin garantías expresas ni implícitas, bajo los términos de la [Licencia MIT](./LICENSE).
- Los autores y contribuyentes no asumen ninguna responsabilidad por pérdidas financieras, fallos de red, rechazos de órdenes, slippage, latencia de APIs externas, bloqueos de cuentas o incumplimientos regulatorios derivados del uso o modificación de este código.
- Prueba siempre cualquier cambio en una **cuenta Demo** (y/o en modo sombra `InpAllowAutoTrade = false`) antes de utilizarlo en evaluaciones o capital real.

## 2. Cumplimiento con FTMO y Empresas de Fondeo (Prop Firms)

Este repositorio está diseñado para **respetar las reglas de uso de plataformas de fondeo** como FTMO:

- **Solo infraestructura genérica:** Incluye únicamente el puente de mensajería (TradingView Webhook → Cloudflare Worker → Telegram / Google Sheets) y el receptor técnico para MetaTrader 5.
- **Sin estrategias públicas ni señales compartidas:** **NO** se incluyen scripts `.pine`, lógica de entrada, parámetros propietarios ni señales idénticas para terceros.
- **Riesgo de copia / estrategias idénticas:** La mayoría de las prop firms prohíben el *copy trading* masivo, las señales de terceros o el uso de EAs comerciales idénticos entre múltiples cuentas. Cada usuario es responsable de diseñar, validar y operar **su propia estrategia privada y única**.
- **Reglas operativas obligatorias:** Verifica las condiciones vigentes de tu cuenta antes de operar (por ejemplo, cuentas *Estándar* vs *Swing*, restricciones de noticias de alto impacto, mantenimiento de posiciones overnight/fin de semana, límite de pérdida diaria y drawdown total).
- **Los frenos técnicos incluidos en el EA son auxiliares:** No sustituyen tu propia gestión de riesgo ni garantizan evitar infracciones si existe volatilidad extrema, gaps de apertura o fallos de conexión.

## 3. Fuentes de Datos Externas y Términos de Uso

La arquitectura del Worker puede consultar endpoints públicos o de uso personal. Cada usuario debe revisar y cumplir los términos de servicio de cada proveedor y abstenerse de redistribuir comercialmente sus datos:

| Proveedor | Uso en la infraestructura | Consideración importante |
|---|---|---|
| **TradingView** | Origen de alertas Webhook (JSON). | Requiere plan compatible con Webhooks y cumplimiento de sus Términos de Uso. |
| **Cloudflare Workers & KV** | Puente serverless y cola de mensajes. | Sujeto a cuotas y límites del plan gratuito/pago de Cloudflare. |
| **Telegram Bot API** | Notificaciones y confirmaciones de ejecución. | Protege tu `TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID` como secretos. |
| **Google Sheets & Apps Script** | Bitácora automática y resumen de KPIs. | No expongas tu URL `/exec` públicamente sin secreto compartido. |
| **Yahoo Finance (v8 chart)** | Contexto macro (`DXY`, `US10Y`, `VIX`). | Datos referenciales no oficiales; pueden presentar retrasos o cambios de formato. |
| **CBOE (delayed options) / Nasdaq** | Lectura de cadena de opciones (`NVDA`, `GLD`). | Datos con retraso (~15 min) y cobertura limitada a horarios de EE. UU.; solo uso informativo/personal. |
| **ForexFactory / Myfxbook RSS** | Calendario de noticias de alto impacto USD. | Sirve como alerta informativa; confirma siempre el calendario oficial de tu broker/prop firm. |
| **Bybit v5 / OKX v5** | Derivados cripto (`Funding`, `OI`, `L/S`). | Solo lectura pública de mercado; sujeto a límites de tasa y disponibilidad regional. |
| **MetaTrader 5 (MetaQuotes)** | Ejecución local de órdenes y sincronización de historial. | Requiere terminal propio y cumplimiento de la licencia de tu broker/prop firm. |

## 4. Seguridad de Secretos

Nunca subas a un repositorio público:
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TV_WEBHOOK_SECRET`, `SHEETS_WEBHOOK_SECRET`
- URLs reales de Cloudflare Worker, Apps Script `/exec` o IDs de Google Sheets / KV
- Archivos locales como `.sheets_sync_url`, `.env`, logs, binarios `.ex5`, reportes `.csv` o scripts `.pine` privados.
