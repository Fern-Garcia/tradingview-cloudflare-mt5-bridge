/**
 * Bitácora automática para Cloudflare Worker + MT5 Sync -> Google Sheets (Gratis)
 * 1. Abre tu Google Sheet -> Extensiones -> Apps Script.
 * 2. Pega este código (opcional: define SHARED_SECRET igual que SHEETS_WEBHOOK_SECRET en Cloudflare).
 * 3. Primera vez: Implementar -> Nueva implementación -> Aplicación web -> Yo / Cualquier usuario.
 *    Actualizaciones: Implementar -> Administrar implementaciones -> Editar -> Nueva versión -> Implementar.
 *    (Mantiene la misma URL /exec; no tienes que tocar Cloudflare.)
 */

const SHEET_NAME = "Bitacora_Alertas";
const SHARED_SECRET = ""; // Opcional: debe coincidir con SHEETS_WEBHOOK_SECRET si lo usas

const HEADERS = [
  "Fecha_CO",
  "Ticker",
  "TF",
  "Side",
  "Setup",
  "Entrada",
  "SL",
  "TP1",
  "TP2",
  "Riesgo_Pts",
  "Score",
  "Noticia_Roja",
  "Macro_Resumen",
  "Opciones_Derivados",
  "Resultado_Real",
  "PnL_USD",
  "Notas",
];

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function getOrInitSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) sh = ss.insertSheet(SHEET_NAME);
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEADERS);
    sh.getRange(1, 1, 1, HEADERS.length)
      .setFontWeight("bold")
      .setBackground("#0f172a")
      .setFontColor("#f8fafc");
    sh.setFrozenRows(1);
  }
  return sh;
}

function parseBogotaMs(val) {
  if (val instanceof Date) return val.getTime();
  const s = String(val || "").trim();
  if (!s) return NaN;
  const iso = s.replace(" ", "T");
  const withTz = /([zZ]|[+-]\d{2}:\d{2})$/.test(iso) ? iso : iso + "-05:00";
  return Date.parse(withTz);
}

function collectSyncedIds(rows) {
  const seen = {};
  const re = /MT5#([\d,]+)/g;
  for (let i = 1; i < rows.length; i++) {
    const notes = String(rows[i][16] || "");
    let m;
    while ((m = re.exec(notes)) !== null) {
      const parts = m[1].split(",");
      for (let j = 0; j < parts.length; j++) {
        if (parts[j]) seen[parts[j]] = true;
      }
    }
  }
  return seen;
}

function handleSyncMt5(sh, trades) {
  const data = sh.getDataRange().getValues();
  const seenIds = collectSyncedIds(data);
  let matched = 0;
  let addedManual = 0;
  let skipped = 0;

  for (let t = 0; t < trades.length; t++) {
    const tr = trades[t] || {};
    const ids = Array.isArray(tr.position_ids) ? tr.position_ids.map(String) : [];
    if (ids.length > 0 && ids.every(function (id) { return Boolean(seenIds[id]); })) {
      skipped++;
      continue;
    }

    const ticker = String(tr.ticker || "").toUpperCase();
    const side = String(tr.side || "").toUpperCase();
    const openMs = Number(tr.open_epoch_ms);
    let bestIdx = -1;
    let bestDiff = Infinity;

    for (let i = 1; i < data.length; i++) {
      const rowTicker = String(data[i][1] || "").toUpperCase();
      const rowSide = String(data[i][3] || "").toUpperCase();
      const rowSetup = String(data[i][4] || "").toUpperCase();
      const rowResult = String(data[i][14] || "").trim();
      if (rowTicker !== ticker || rowSide !== side || rowSetup === "MANUAL" || rowResult !== "") continue;
      const alertMs = parseBogotaMs(data[i][0]);
      if (!isFinite(alertMs) || !isFinite(openMs)) continue;
      const diffMs = openMs - alertMs;
      if (diffMs >= -300000 && diffMs <= 3600000 && Math.abs(diffMs) < bestDiff) {
        bestDiff = Math.abs(diffMs);
        bestIdx = i;
      }
    }

    const pnlVal = Number.isFinite(Number(tr.pnl_usd)) ? Number(tr.pnl_usd) : "";
    const notasTxt = String(tr.notas || "");
    if (bestIdx >= 0) {
      const prevNotes = String(data[bestIdx][16] || "").trim();
      const mergedNotes = prevNotes ? prevNotes + " | " + notasTxt : notasTxt;
      sh.getRange(bestIdx + 1, 15, 1, 3).setValues([[tr.resultado || "", pnlVal, mergedNotes]]);
      data[bestIdx][14] = tr.resultado || "";
      data[bestIdx][15] = pnlVal;
      data[bestIdx][16] = mergedNotes;
      matched++;
    } else {
      const newRow = [
        tr.fecha_co || "",
        ticker,
        "MT5",
        side,
        "MANUAL",
        tr.entry !== undefined ? tr.entry : "",
        tr.sl !== undefined ? tr.sl : "",
        tr.tp1 !== undefined ? tr.tp1 : "",
        "",
        tr.riesgo_pts !== undefined ? tr.riesgo_pts : "",
        "MANUAL",
        "",
        "",
        "",
        tr.resultado || "",
        pnlVal,
        notasTxt,
      ];
      sh.appendRow(newRow);
      data.push(newRow);
      addedManual++;
    }
    for (let j = 0; j < ids.length; j++) seenIds[ids[j]] = true;
  }
  return { ok: true, matched: matched, added_manual: addedManual, skipped: skipped };
}

function doGet() {
  return jsonOut({ ok: true, status: "Bitacora_Alertas ready (Worker + MT5 Sync)" });
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) || "{}";
    const p = JSON.parse(raw);
    if (SHARED_SECRET && String(p.secret || "") !== SHARED_SECRET) {
      return jsonOut({ ok: false, error: "Unauthorized" });
    }
    const sh = getOrInitSheet();
    if (p.action === "sync_mt5" && Array.isArray(p.trades)) {
      return jsonOut(handleSyncMt5(sh, p.trades));
    }
    sh.appendRow([
      p.fecha_co || "",
      p.ticker || "",
      p.tf || "",
      p.side || "",
      p.setup || "",
      p.entry !== undefined ? p.entry : "",
      p.sl !== undefined ? p.sl : "",
      p.tp1 !== undefined ? p.tp1 : "",
      p.tp2 !== undefined ? p.tp2 : "",
      p.riesgo_pts !== undefined ? p.riesgo_pts : "",
      p.score || "",
      p.noticia_roja || "",
      p.macro_resumen || "",
      p.opciones_derivados || "",
      "",
      "",
      "",
    ]);
    return jsonOut({ ok: true });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  }
}
