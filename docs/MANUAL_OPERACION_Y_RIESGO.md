# Manual de Operación y Gestión de Riesgo

Guía práctica de lectura de contexto macro, manejo de riesgo para cuentas de fondeo (prop firms) y mantenimiento operativo.

> [!NOTE]
> Este documento describe buenas prácticas técnicas y de gestión de riesgo para operar tu propia estrategia privada. No constituye recomendación de inversión.

## 1. Flujo Macro para Oro (`XAUUSD`): `DXY` + `US10Y` + `VIX` + `GLD`

El Oro suele mostrar correlación inversa con el dólar (`DXY`) y con los rendimientos reales/nominales del Tesoro de EE. UU. (`US10Y`). El Worker evalúa estas variables para clasificar cada señal:

| Escenario | Comportamiento típico | Lectura operativa |
|---|---|---|
| **A+ (Alineado)** | Compra `XAUUSD` con `DXY` y `US10Y` bajando (o venta con ambos subiendo). | Contexto macro favorable; riesgo normal (`1.0%` si no hay otras alertas). |
| **SMT / Divergencia** | `DXY` marca nuevo máximo/mínimo pero `XAUUSD` no acompaña (o viceversa). | Señal de absorción o agotamiento institucional; confirmar con estructura propia antes de arriesgar tamaño completo. |
| **Contra-Macro** | Compra `XAUUSD` mientras `DXY` y `US10Y` suben con fuerza (o venta mientras ambos caen). | Baja probabilidad estadística; reducir riesgo a `0.5%` o descartar la entrada. |
| **VIX Override (Refugio)** | `VIX` elevado / en spike de aversión al riesgo. | El Oro puede subir **junto con** el `DXY` como activo refugio; no operar en contra únicamente por el dólar fuerte. |

### Limitaciones de `GLD → XAUUSD`

El Worker puede convertir niveles de opciones del ETF `GLD` (`Call Wall`, `Put Wall`, `Max Pain`, `GEX`) hacia escala `XAUUSD` mediante ratio de spot:

- Los datos gratuitos de opciones CBOE tienen **retraso aproximado (~15 min)**.
- La liquidez relevante de opciones `GLD` se concentra en **horario regular de Nueva York**.
- `GLD` es un ETF físico; existen diferencias de prima/base frente a futuros `COMEX` o spot `LBMA`/`CFD`. Úsalos como **zonas de referencia amplia**, nunca como precios milimétricos.

## 2. Por qué NO Multiplicar Riesgo con Pares USD Correlacionados

Si ya mantienes exposición abierta en `XAUUSD` (u otro par contra `USD`), abrir simultáneamente `EURUSD`, `GBPUSD` o `USDJPY` en la misma dirección frente al dólar **no diversifica**:

- Un solo evento macro de EE. UU. (ej. `CPI`, `NFP`, `FOMC`) puede activar el stop loss en las 3 posiciones a la vez.
- Tres operaciones de `1.0%` correlacionadas equivalen en la práctica a **~`3.0%` de riesgo en una sola apuesta direccional**, suficiente para golpear el freno diario de una cuenta de fondeo.
- Por defecto, `OF_Sniper_Receiver.mq5` limita el número de símbolos abiertos simultáneos (`InpMaxOpenSymbols = 2`) para contener esta concentración.

## 3. Tamaño de Posición Dinámico y Gestión `50/50`

El cálculo de lotaje implementado en `worker.js` sigue reglas conservadoras para cuentas de fondeo:

- **Riesgo base:** `1.0%` en contexto normal; `0.5%` cuando el Worker detecta `RIESGO NOTICIA`, `CONTRA-MACRO`, `SATURADO` o `CERCA DE WALL`.
- **Redondeo estricto hacia abajo:** Siempre `floor` al paso `0.01` lotes para no superar el riesgo máximo permitido.
- **División `50/50` (Split):**
  - Orden 1 (`50%`): objetivo **`TP1` en `2.0R`** (y protección **Break-Even en `1.1R`**).
  - Orden 2 (`50%`): objetivo **`TP2` en `3.2R`** (modo `FIJO`) o gestión **`Runner`** con trailing por `ATR(14)` en `M15` tras alcanzar `TP1`.
- **Guardia de SL ancho:** Si el lotaje mínimo (`0.01`) supera el riesgo objetivo, el mensaje advierte `SL muy ancho` en lugar de forzar una sobreexposición.

## 4. Frenos de Cuenta de Fondeo y Tipo de Cuenta

| Control | Valor por defecto en EA | Propósito |
|---|---|---|
| `InpDailyLossLimitPct` | `3.0%` | Deja margen de seguridad frente al límite típico diario de `-5%`. |
| `InpMaxTotalDdPct` | `7.5%` | Deja margen frente al drawdown máximo total típico de `-10%`. |
| `InpSkipRedNews` | `true` | Omite nuevas órdenes cuando hay noticia de alto impacto USD (`-15` a `+45 min`). |
| `InpMaxDevRatioSL` | `0.40` | Rechaza entradas si el precio MT5 se desvió más del `40%` de la distancia SL respecto a TradingView. |
| `InpMaxSpreadRatioSL` | `0.15` | Rechaza entradas si el spread supera el `15%` de la distancia SL. |
| `InpAllowAutoTrade` | `true` *(usar `false` al inicio)* | Modo sombra para auditar señales reales sin abrir posiciones. |

### `Estándar` vs `Swing`

- **Estándar:** Suele ofrecer mayor apalancamiento (`1:100`), pero puede restringir operar durante noticias de alto impacto o mantener posiciones durante el fin de semana.
- **Swing:** Menor apalancamiento (`1:30`), pero suele permitir noticias y posiciones overnight/fin de semana. Elige la modalidad acorde a tu temporalidad y verifica siempre las reglas vigentes de tu prop firm.

## 5. Checklist Diario (10 segundos)

1. Abrir **MetaTrader 5** en PC y verificar que el botón **Algo Trading** esté en verde y `OF_Sniper_Receiver` siga adjunto al gráfico.
2. Confirmar que no existan errores de red en la pestaña **Experts** / **Journal**.
3. Revisar en el calendario del día si hay noticias de alto impacto USD (`CPI`, `NFP`, `FOMC`, tasas) o reportes de resultados (`earnings`) para acciones.
4. Al cerrar la sesión (o una vez por semana), ejecutar `SINCRONIZAR_FTMO_SHEETS.bat` para actualizar `Bitacora_Alertas` y `Resumen_KPI`.

## 6. Mantenimiento Periódico

- **Renovación de alertas en TradingView (cada ~60 días):** En planes como *Essential*, las alertas vencen automáticamente y deben renovarse antes de expirar para no interrumpir el flujo.
- **Revisión de contrato y sufijos:** Si cambias de broker o tipo de cuenta, confirma `Contract Size` (en la especificación del símbolo dentro de MT5) y los nombres `InpSymbolXau`, `InpSymbolBtc`, `InpSymbolNvda`.
- **Auditoría en Demo:** Tras cualquier cambio en tu estrategia privada, en el Worker o en el EA, vuelve a probar en Demo o en modo sombra antes de operar capital evaluado/fondeado.
