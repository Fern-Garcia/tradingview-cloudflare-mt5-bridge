# Manual de Instalación Paso a Paso

Esta guía cubre el despliegue completo usando servicios gratuitos o de bajo costo. **Nunca subas tus claves ni URLs reales a repositorios públicos.**

## Paso 1: Cloudflare Worker + Secrets + `SIGNALS_KV`

1. Crea un Worker nuevo en [Cloudflare Dashboard](https://dash.cloudflare.com/) (plan gratuito) y pega el contenido de [`cloudflare-worker/worker.js`](../cloudflare-worker/worker.js).
   - Alternativamente, si usas CLI (`wrangler`), copia [`cloudflare-worker/wrangler.toml`](../cloudflare-worker/wrangler.toml), reemplaza `<tu-worker-name>` y ejecuta `wrangler deploy`.
2. Crea un namespace KV llamado por ejemplo `SIGNALS_QUEUE` y enlázalo en **Settings → Bindings** con el nombre exacto:
   - Variable name: `SIGNALS_KV`
   - *(Si despliegas con `wrangler.toml`, descomenta `[[kv_namespaces]]` y reemplaza `<TU_KV_NAMESPACE_ID>`.)*
3. Configura los **Secrets** en **Settings → Variables and Secrets**:

| Secret | Obligatorio | Descripción |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Sí | Token generado por `@BotFather`. |
| `TELEGRAM_CHAT_ID` | Sí | ID de tu chat o grupo privado de Telegram. |
| `TV_WEBHOOK_SECRET` | Muy recomendado | Clave secreta que autentica webhooks, `/poll`, `/ack` y `/diag`. |
| `SHEETS_WEBHOOK_URL` | Opcional | URL `/exec` de tu Web App de Google Apps Script. |
| `SHEETS_WEBHOOK_SECRET` | Opcional | Debe coincidir con `SHARED_SECRET` dentro de `google_sheets_logger.gs`. |

4. Variables opcionales (texto plano, no secretas) si deseas ajustar el tamaño de cuenta o los contratos sin editar código:
   - `ACCOUNT_BALANCE_USD` (default: `10000`)
   - `RISK_PCT_NORMAL` (default: `1.0`)
   - `RISK_PCT_LOW` (default: `0.5`)
   - `XAU_CONTRACT_SIZE` (default: `100`), `BTC_CONTRACT_SIZE` (default: `1`), `STOCK_CONTRACT_SIZE` (default: `1`)
   - `VERBOSE_TELEGRAM` (`"1"` muestra líneas extra de macro y opciones en Telegram; `"0"` mantiene la tarjeta minimalista de 3 bloques).

5. Verifica el despliegue abriendo `https://<tu-worker>.workers.dev/`. Debe responder JSON con `"status": "ok"` y `"queue_mode": "kv"`.

## Paso 2: Alerta Webhook en TradingView

1. En TradingView, crea una alerta basada en **tu propia estrategia o indicador privado**.
2. Marca **Webhook URL** y pega:
   ```text
   https://<tu-worker>.workers.dev/?secret=<TU_TV_WEBHOOK_SECRET>
   ```
   *(También acepta header `x-webhook-secret`, `Authorization: Bearer <clave>`, o campo `"secret"` dentro del JSON).*
3. En **Message**, emite un JSON compatible con [`tradingview-webhook-schema/webhook_payload_example.json`](../tradingview-webhook-schema/webhook_payload_example.json).
   - Campos clave: `ticker`, `tf`, `side` (`BUY`/`SELL`), `reason`, `entry`, `sl`, `tp1`, `tp2`.
   - Campos opcionales: `engine`, `gamma`, `cw`, `pw`, `option`.
   - Si incluyes `BE <precio>` dentro de `reason` (ej. `BE 2011.00`), el Worker lo muestra tal cual; si no, lo calcula en `1.1R`.
   - Si incluyes la palabra `Runner` dentro de `reason`, la señal se marca en modo `RUNNER`.
4. Activa el disparo adecuado en tu alerta (recomendado: al cierre de vela para evitar repintado).

## Paso 3: Google Sheets (`Bitacora_Alertas` + `Resumen_KPI`) y Apps Script

1. Crea una hoja nueva en Google Sheets con dos pestañas:
   - `Bitacora_Alertas` (encabezados automáticos creados por el script al primer envío):
     `Fecha_CO`, `Ticker`, `TF`, `Side`, `Setup`, `Entrada`, `SL`, `TP1`, `TP2`, `Riesgo_Pts`, `Score`, `Noticia_Roja`, `Macro_Resumen`, `Opciones_Derivados`, `Resultado_Real`, `PnL_USD`, `Notas`.
     *(Opcional: agrega validación desplegable en `O2:O500` con `WIN_TP1_BE`, `WIN_TP2`, `BE`, `LOSS` y formato condicional en `PnL_USD`.)*
   - `Resumen_KPI` (opcional): agrega fórmulas `COUNTIF`/`SUMIF` sobre `Bitacora_Alertas` para medir win rate, PnL por activo, `Bot vs Manual` y desempeño según `Score`.
2. Ve a **Extensiones → Apps Script** y pega el contenido de [`google-sheets/google_sheets_logger.gs`](../google-sheets/google_sheets_logger.gs).
3. Si deseas proteger la escritura, define `SHARED_SECRET` igual que `SHEETS_WEBHOOK_SECRET` en Cloudflare.
4. Haz clic en **Implementar → Nueva implementación → Aplicación web**:
   - Ejecutar como: **Yo**
   - Quién tiene acceso: **Cualquier usuario**
5. Copia la URL `/exec` generada y guárdala en Cloudflare como secret `SHEETS_WEBHOOK_URL` (y localmente solo cuando ejecutes el sincronizador MT5).

## Paso 4: Receptor MetaTrader 5 (`OF_Sniper_Receiver.mq5`)

1. Copia [`mt5-receiver/OF_Sniper_Receiver.mq5`](../mt5-receiver/OF_Sniper_Receiver.mq5) en la carpeta `MQL5/Experts/` de tu terminal MT5 (**Archivo → Abrir carpeta de datos**).
2. Ábrelo en **MetaEditor** y compila (`F7`). Debe finalizar con `0 errors, 0 warnings`.
3. En MT5, ve a **Herramientas → Opciones → Asesores Expertos**:
   - Marca **Permitir trading algorítmico**.
   - Marca **Permitir WebRequest para las URLs listadas** y agrega:
     ```text
     https://<tu-worker>.workers.dev
     ```
     *(Sin barra final ni query params).*
4. Arrastra `OF_Sniper_Receiver` a cualquier gráfico abierto (por ejemplo `XAUUSD` M5 o M15) y configura los inputs:
   - `InpWorkerUrl`: `https://<tu-worker>.workers.dev/`
   - `InpWebhookSecret`: tu `TV_WEBHOOK_SECRET`
   - `InpAllowAutoTrade`: empieza en **`false` (modo sombra)** para validar conectividad y alertas antes de habilitar ejecución real en Demo.
   - `InpInitialBalance`: balance inicial de tu cuenta (ej. `10000.0`).
   - `InpDailyLossLimitPct`: `3.0` (freno interno antes del límite típico `-5%`).
   - `InpMaxTotalDdPct`: `7.5` (freno interno antes del límite típico `-10%`).
   - Ajusta `InpSymbolXau`, `InpSymbolBtc`, `InpSymbolNvda` si tu broker usa sufijos (ej. `.m`, `.r`, etc.).
5. Confirma que el botón **Algo Trading** en la barra superior de MT5 esté en verde.

## Paso 5: Sincronizador 1-Clic MT5 → Google Sheets y Pruebas

1. Requiere Python 3 y el paquete oficial de MT5:
   ```powershell
   pip install MetaTrader5
   ```
2. Con MT5 abierto en tu PC, ejecuta [`mt5-sync/SINCRONIZAR_FTMO_SHEETS.bat`](../mt5-sync/SINCRONIZAR_FTMO_SHEETS.bat) o directamente:
   ```powershell
   python mt5-sync/sincronizar_mt5_sheets.py
   ```
   - La primera vez te pedirá tu URL `/exec` de Apps Script y la guardará localmente en `.sheets_sync_url` (excluido por `.gitignore`).
   - Descarga el historial cerrado del servidor (incluyendo órdenes abiertas desde el celular), agrupa splits `50/50`, cruza con alertas previas y agrega operaciones manuales como `Setup=MANUAL` sin duplicar (`MT5#<ids>`).
3. **Endpoints de prueba y diagnóstico del Worker:**
   - Salud general: `GET https://<tu-worker>.workers.dev/`
   - Test de Telegram: `GET https://<tu-worker>.workers.dev/?test=1&secret=<CLAVE>`
   - Diagnóstico en vivo (macro, noticias, opciones y tarjeta):
     `GET https://<tu-worker>.workers.dev/?diag=XAUUSD&secret=<CLAVE>` (agrega `&send=1` para enviarla a Telegram; también soporta `NVDA` y `BTCUSD`).
   - Inspección de cola KV: `GET https://<tu-worker>.workers.dev/?poll=1&secret=<CLAVE>`
