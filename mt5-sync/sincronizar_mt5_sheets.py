"""
Sincronizador 1-clic: Historial cerrado de MetaTrader 5 (FTMO) -> Google Sheets (Bitacora_Alertas).
- Funciona aunque operes desde el celular (descarga el historial del servidor FTMO al abrir MT5 PC).
- Cruza automáticamente con alertas de OF Sniper ya guardadas (sin pisar Score/Macro/Opciones).
- Agrega operaciones aparte como Setup=MANUAL y nunca duplica tickets ya sincronizados.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

BOGOTA_TZ = timezone(timedelta(hours=-5))
URL_STORE = Path(__file__).with_name(".sheets_sync_url")


def normalize_ticker(raw: str) -> str:
    s = str(raw or "").strip()
    s = re.sub(r"\.(a|m|cash|perp|p|r|pro)$", "", s, flags=re.IGNORECASE)
    if re.match(r"^[A-Z0-9]{6}[mc]$", s):
        s = s[:-1]
    u = s.upper()
    if u in ("GOLD", "XAUUSD.M"):
        return "XAUUSD"
    if u == "BTCUSDT":
        return "BTCUSD"
    if u == "ETHUSDT":
        return "ETHUSD"
    return u


def classify_result(pnl_usd: float, leg_pnls: list[float] | None = None) -> str:
    if abs(pnl_usd) <= 2.5:
        return "BE"
    if pnl_usd < 0:
        return "LOSS"
    if leg_pnls and len(leg_pnls) >= 2:
        winners = sum(1 for p in leg_pnls if p > 2.5)
        non_winners = sum(1 for p in leg_pnls if p <= 2.5)
        if winners >= 1 and non_winners >= 1:
            return "WIN_TP1_BE"
    if pnl_usd >= 120.0:
        return "WIN_TP2"
    return "WIN_TP1_BE"


def merge_split_positions(positions: list[dict], window_sec: int = 180) -> list[dict]:
    """Agrupa splits 50/50 (mismo ticker y dirección abiertos con <= 180s de diferencia)."""
    ordered = sorted(positions, key=lambda p: p["open_epoch_utc"])
    groups: list[list[dict]] = []
    for pos in ordered:
        placed = False
        for grp in reversed(groups):
            ref = grp[0]
            if (
                ref["ticker"] == pos["ticker"]
                and ref["side"] == pos["side"]
                and abs(pos["open_epoch_utc"] - ref["open_epoch_utc"]) <= window_sec
            ):
                grp.append(pos)
                placed = True
                break
        if not placed:
            groups.append([pos])

    merged: list[dict] = []
    for grp in groups:
        pos_ids = sorted(str(p["position_id"]) for p in grp)
        total_lots = round(sum(float(p["lots"]) for p in grp), 4)
        total_pnl = round(sum(float(p["pnl_usd"]) for p in grp), 2)
        w_entry = sum(float(p["entry"]) * float(p["lots"]) for p in grp) / max(total_lots, 1e-9)
        w_close = sum(float(p["close_price"]) * float(p["lots"]) for p in grp) / max(total_lots, 1e-9)
        leg_pnls = [float(p["pnl_usd"]) for p in grp]
        sl_vals = [float(p["sl"]) for p in grp if p.get("sl")]
        tp_vals = [float(p["tp"]) for p in grp if p.get("tp")]
        sl = sl_vals[0] if sl_vals else ""
        tp1 = min(tp_vals) if (tp_vals and grp[0]["side"] == "BUY") else (max(tp_vals) if tp_vals else "")
        digits = 2 if grp[0]["ticker"] in ("XAUUSD", "BTCUSD", "ETHUSD", "NVDA") else 5
        entry_r = round(w_entry, digits)
        close_r = round(w_close, digits)
        riesgo_pts = round(abs(entry_r - sl), digits) if isinstance(sl, float) and sl > 0 else ""
        open_utc = min(p["open_epoch_utc"] for p in grp)
        dt_co = datetime.fromtimestamp(open_utc, tz=BOGOTA_TZ)
        tag = f"MT5#{','.join(pos_ids)}"
        resultado = classify_result(total_pnl, leg_pnls)
        notas = f"[{tag}] {total_lots:.2f} lotes · cierre {close_r}"
        merged.append(
            {
                "position_ids": pos_ids,
                "tag": tag,
                "fecha_co": dt_co.strftime("%Y-%m-%d %H:%M:%S"),
                "open_epoch_ms": int(open_utc * 1000),
                "ticker": grp[0]["ticker"],
                "side": grp[0]["side"],
                "lots": total_lots,
                "entry": entry_r,
                "close_price": close_r,
                "sl": round(sl, digits) if isinstance(sl, float) and sl > 0 else "",
                "tp1": round(tp1, digits) if isinstance(tp1, float) and tp1 > 0 else "",
                "riesgo_pts": riesgo_pts,
                "resultado": resultado,
                "pnl_usd": total_pnl,
                "notas": notas,
            }
        )
    return merged


def _detect_server_offset_sec(mt5) -> int:
    now_utc = time.time()
    for sym in ("XAUUSD", "EURUSD", "BTCUSD", "GBPUSD"):
        tick = mt5.symbol_info_tick(sym)
        if tick and getattr(tick, "time", 0) > 0:
            diff = tick.time - now_utc
            offset = int(round(diff / 1800.0) * 1800)
            if -43200 <= offset <= 50400:
                return offset
    return 7200  # Fallback UTC+2 (FTMO invierno)


def extract_closed_positions(mt5, days: int) -> list[dict]:
    offset_sec = _detect_server_offset_sec(mt5)
    date_to = datetime.now() + timedelta(days=2)
    date_from = datetime.now() - timedelta(days=max(1, days))
    deals = mt5.history_deals_get(date_from, date_to)
    if deals is None:
        return []
    open_pos = mt5.positions_get() or []
    open_ids = {int(p.ticket) for p in open_pos}

    by_pos: dict[int, dict] = {}
    for d in deals:
        if d.type not in (mt5.DEAL_TYPE_BUY, mt5.DEAL_TYPE_SELL):
            continue
        pid = int(d.position_id)
        if pid <= 0 or pid in open_ids:
            continue
        rec = by_pos.setdefault(
            pid,
            {"in_vol": 0.0, "in_pv": 0.0, "out_vol": 0.0, "out_pv": 0.0, "pnl": 0.0, "open_srv": None, "side": None, "sym": d.symbol},
        )
        vol = float(d.volume)
        price = float(d.price)
        if d.entry == mt5.DEAL_ENTRY_IN:
            rec["in_vol"] += vol
            rec["in_pv"] += price * vol
            if rec["open_srv"] is None or d.time < rec["open_srv"]:
                rec["open_srv"] = int(d.time)
                rec["side"] = "BUY" if d.type == mt5.DEAL_TYPE_BUY else "SELL"
        elif d.entry in (mt5.DEAL_ENTRY_OUT, mt5.DEAL_ENTRY_OUT_BY, mt5.DEAL_ENTRY_INOUT):
            rec["out_vol"] += vol
            rec["out_pv"] += price * vol
        rec["pnl"] += float(d.profit) + float(d.commission) + float(d.swap) + float(getattr(d, "fee", 0.0))

    closed: list[dict] = []
    for pid, r in by_pos.items():
        if r["in_vol"] <= 0 or r["out_vol"] < r["in_vol"] * 0.99 or r["open_srv"] is None:
            continue
        sl = 0.0
        tp = 0.0
        orders = mt5.history_orders_get(position=pid) or []
        for o in orders:
            if sl == 0.0 and getattr(o, "sl", 0.0) > 0:
                sl = float(o.sl)
            if tp == 0.0 and getattr(o, "tp", 0.0) > 0:
                tp = float(o.tp)
        closed.append(
            {
                "position_id": pid,
                "ticker": normalize_ticker(r["sym"]),
                "side": r["side"] or "BUY",
                "lots": r["in_vol"],
                "entry": r["in_pv"] / r["in_vol"],
                "close_price": r["out_pv"] / r["out_vol"],
                "open_epoch_utc": r["open_srv"] - offset_sec,
                "pnl_usd": r["pnl"],
                "sl": sl,
                "tp": tp,
            }
        )
    return closed


def resolve_webhook_url(cli_url: str | None, dry_run: bool) -> str | None:
    if cli_url:
        URL_STORE.write_text(cli_url.strip(), encoding="utf-8")
        return cli_url.strip()
    env_url = os.environ.get("SHEETS_WEBHOOK_URL", "").strip()
    if env_url:
        return env_url
    if URL_STORE.exists():
        saved = URL_STORE.read_text(encoding="utf-8").strip()
        if saved.startswith("https://"):
            return saved
    if dry_run:
        return None
    entered = input("Pega tu URL /exec de Google Apps Script (solo se pide 1 vez): ").strip()
    if not entered.startswith("https://script.google.com/"):
        raise SystemExit("URL inválida. Debe iniciar con https://script.google.com/")
    URL_STORE.write_text(entered, encoding="utf-8")
    return entered


def post_sync(url: str, secret: str, trades: list[dict]) -> dict:
    payload = json.dumps({"secret": secret, "action": "sync_mt5", "trades": trades}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json", "User-Agent": "OF-Sniper-MT5-Sync/1.0"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=25) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    ap = argparse.ArgumentParser(description="Sincroniza trades cerrados de MT5 hacia Google Sheets (Bitacora_Alertas).")
    ap.add_argument("--days", type=int, default=30, help="Días de historial a consultar (default: 30)")
    ap.add_argument("--dry-run", action="store_true", help="Muestra los trades sin enviarlos a Google Sheets")
    ap.add_argument("--url", default=None, help="URL /exec de Apps Script (se guarda en .sheets_sync_url)")
    ap.add_argument("--secret", default=os.environ.get("SHEETS_WEBHOOK_SECRET", ""), help="Clave opcional SHARED_SECRET")
    ap.add_argument("--mt5-path", default=None, help="Ruta opcional a terminal64.exe")
    args = ap.parse_args()

    try:
        import MetaTrader5 as mt5
    except ImportError:
        print("ERROR: falta el paquete MetaTrader5. Instala con: pip install MetaTrader5")
        return 1

    ok = mt5.initialize(path=args.mt5_path) if args.mt5_path else mt5.initialize()
    if not ok:
        print(f"ERROR al conectar con MT5: {mt5.last_error()}")
        print("Abre MetaTrader 5, inicia sesión en tu cuenta FTMO y vuelve a intentar.")
        return 1

    try:
        acc = mt5.account_info()
        if acc:
            print(f"Conectado: Login {acc.login} | {acc.server} | Balance ${acc.balance:,.2f} | Equity ${acc.equity:,.2f}")
        raw_closed = extract_closed_positions(mt5, args.days)
    finally:
        mt5.shutdown()

    trades = merge_split_positions(raw_closed)
    print(f"\nOperaciones cerradas (últimos {args.days} días): {len(raw_closed)} tickets -> {len(trades)} trades agrupados\n")
    if not trades:
        print("No hay operaciones cerradas para sincronizar.")
        return 0

    print(f"{'Fecha_CO':19} | {'Ticker':7} | {'Side':4} | {'Lotes':5} | {'Entrada':9} | {'Cierre':9} | {'PnL USD':9} | Resultado")
    print("-" * 92)
    for t in trades:
        print(
            f"{t['fecha_co']:19} | {t['ticker']:7} | {t['side']:4} | {t['lots']:5.2f} | "
            f"{t['entry']:9.2f} | {t['close_price']:9.2f} | {t['pnl_usd']:+9.2f} | {t['resultado']}"
        )

    if args.dry_run:
        print("\n[--dry-run] No se envió nada a Google Sheets.")
        return 0

    url = resolve_webhook_url(args.url, dry_run=False)
    res = post_sync(url, args.secret, trades)
    if not res.get("ok"):
        print(f"\nERROR del Apps Script: {res}")
        return 1
    print(
        f"\nSYNC OK -> Alertas OF Sniper emparejadas: {res.get('matched', 0)} | "
        f"Agregadas MANUAL: {res.get('added_manual', 0)} | "
        f"Ya sincronizadas (omitidas): {res.get('skipped', 0)}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
