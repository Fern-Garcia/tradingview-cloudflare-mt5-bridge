//+------------------------------------------------------------------+
//|                                          OF_Sniper_Receiver.mq5  |
//|        Receptor Cloudflare Queue -> Ejecución MT5 FTMO Seguro    |
//+------------------------------------------------------------------+
#property copyright "MIT License - Educational Trading Infrastructure"
#property version   "1.00"
#property strict
// AVISO DE CUMPLIMIENTO (FTMO / Prop Firms):
// Esta infraestructura de ejecucion NO incluye ni distribuye ninguna estrategia
// publica. Cada usuario debe conectar sus propias senales privadas, verificar
// las reglas vigentes de su cuenta de fondeo (noticias, fin de semana, drawdown)
// y probar primero en cuenta Demo antes de operar capital real o evaluaciones.

#include <Trade\Trade.mqh>

input group "1. Conexión Cloudflare Worker"
input string InpWorkerUrl         = "https://<tu-worker>.workers.dev/"; // URL base del Worker
input string InpWebhookSecret     = "";       // TV_WEBHOOK_SECRET (obligatorio)
input int    InpPollSeconds       = 5;        // Intervalo de consulta (seg)
input long   InpMagicNumber       = 65065;    // Magic Number exclusivo

input group "2. Protección FTMO (Frenos)"
input bool   InpAllowAutoTrade    = true;     // false = Modo sombra (solo avisa)
input bool   InpSkipRedNews       = true;     // Bloquear si hay noticia roja USD
input double InpDailyLossLimitPct = 3.0;      // Freno pérdida diaria (%)
input double InpMaxTotalDdPct     = 7.5;      // Freno DD total desde balance inicial (%)
input double InpInitialBalance    = 10000.0;  // Capital inicial cuenta FTMO ($)
input int    InpMaxOpenSymbols    = 2;        // Máx. símbolos abiertos simultáneos
input bool   InpAllowXau          = true;     // Permitir XAUUSD
input bool   InpAllowBtc          = true;     // Permitir BTCUSD
input bool   InpAllowNvda         = true;     // Permitir NVDA
input string InpSymbolXau         = "XAUUSD"; // Nombre en MT5 para Oro
input string InpSymbolBtc         = "BTCUSD"; // Nombre en MT5 para Bitcoin
input string InpSymbolNvda        = "NVDA";   // Nombre en MT5 para Nvidia

input group "3. Ejecución y Gestión M4"
input double InpMaxRiskPct        = 1.0;      // Tope riesgo por trade (%)
input double InpMaxDevRatioSL     = 0.40;     // Desvío máx TV vs MT5 (× distancia SL)
input double InpMaxSpreadRatioSL  = 0.15;     // Spread máx permitido (× distancia SL)
input bool   InpSplitTwoOrders    = true;     // Dividir 50/50 en TP1 y TP2/Runner
input double InpTrailAtrMult      = 1.50;     // Trailing Runner (× ATR14 M15)
input int    InpTimeStopBarsM15   = 60;       // Time-Stop máx (velas M15 = 15h)

struct ManagedTrade
{
   string   sym;
   string   side;
   double   entry;
   double   sl;
   double   beTrig;
   double   bePx;
   double   tp1;
   double   tp1Lock;
   double   tp2;
   bool     isRunner;
   datetime openTime;
   bool     beDone;
   bool     tp1Done;
   bool     tp2Done;
   ulong    ticket1;
   ulong    ticket2;
};

CTrade       g_trade;
ManagedTrade g_managed[];
string       g_processedIds[];
double       g_dayStartEq = 0.0;
int          g_lastDay    = -1;
string       g_lastStatus = "Iniciando...";
int          g_webErrCount = 0;

string BaseUrlClean()
{
   string u = InpWorkerUrl;
   int n = StringLen(u);
   while(n > 0 && StringSubstr(u, n - 1, 1) == "/")
   {
      u = StringSubstr(u, 0, n - 1);
      n--;
   }
   return u;
}

string UrlEncodeBasic(const string s)
{
   string out = "";
   int len = StringLen(s);
   for(int i = 0; i < len; i++)
   {
      ushort ch = StringGetCharacter(s, i);
      if((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') ||
         ch == '-' || ch == '_' || ch == '.' || ch == '~')
         out += ShortToString(ch);
      else if(ch == ' ')
         out += "%20";
      else
         out += StringFormat("%%%02X", ch & 0xFF);
   }
   return out;
}

bool WasProcessed(const string id)
{
   for(int i = 0; i < ArraySize(g_processedIds); i++)
      if(g_processedIds[i] == id) return true;
   return false;
}

void MarkProcessed(const string id)
{
   if(WasProcessed(id)) return;
   int n = ArraySize(g_processedIds);
   if(n >= 200)
   {
      for(int i = 1; i < n; i++) g_processedIds[i - 1] = g_processedIds[i];
      g_processedIds[n - 1] = id;
   }
   else
   {
      ArrayResize(g_processedIds, n + 1);
      g_processedIds[n] = id;
   }
}

string MapBrokerSymbol(const string tvTicker, bool &allowed)
{
   string t = tvTicker;
   StringToUpper(t);
   if(StringFind(t, "XAU") == 0 || StringFind(t, "GOLD") == 0)
   {
      allowed = InpAllowXau;
      return InpSymbolXau;
   }
   if(StringFind(t, "BTC") == 0)
   {
      allowed = InpAllowBtc;
      return InpSymbolBtc;
   }
   if(t == "NVDA")
   {
      allowed = InpAllowNvda;
      return InpSymbolNvda;
   }
   allowed = false;
   return "";
}

void ResetDailyEquityIfNeeded()
{
   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   if(dt.day_of_year != g_lastDay || g_dayStartEq <= 0.0)
   {
      g_lastDay = dt.day_of_year;
      g_dayStartEq = AccountInfoDouble(ACCOUNT_EQUITY);
   }
}

bool CheckPropFirmsGuards(string &reason)
{
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   double dailyPct = (g_dayStartEq > 0.0) ? ((eq - g_dayStartEq) / g_dayStartEq) * 100.0 : 0.0;
   double totalPct = (InpInitialBalance > 0.0) ? ((eq - InpInitialBalance) / InpInitialBalance) * 100.0 : 0.0;
   if(dailyPct <= -InpDailyLossLimitPct)
   {
      reason = StringFormat("Freno diario %.2f%%", dailyPct);
      return false;
   }
   if(totalPct <= -InpMaxTotalDdPct)
   {
      reason = StringFormat("Freno DD total %.2f%%", totalPct);
      return false;
   }
   return true;
}

int CountOpenSymbolsAndCheck(const string sym, bool &symAlreadyOpen)
{
   symAlreadyOpen = false;
   string seen[];
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong tk = PositionGetTicket(i);
      if(tk == 0 || !PositionSelectByTicket(tk)) continue;
      if(PositionGetInteger(POSITION_MAGIC) != InpMagicNumber) continue;
      string ps = PositionGetString(POSITION_SYMBOL);
      if(ps == sym) symAlreadyOpen = true;
      bool found = false;
      for(int j = 0; j < ArraySize(seen); j++) if(seen[j] == ps) { found = true; break; }
      if(!found)
      {
         int n = ArraySize(seen);
         ArrayResize(seen, n + 1);
         seen[n] = ps;
      }
   }
   return ArraySize(seen);
}

double CalcSafeLots(const string sym, const double slDist, const double riskPct)
{
   double equity = AccountInfoDouble(ACCOUNT_EQUITY);
   double riskUsd = equity * (riskPct / 100.0);
   double tickVal = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_VALUE);
   double tickSz  = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE);
   double vStep   = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);
   double vMin    = SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN);
   double vMax    = SymbolInfoDouble(sym, SYMBOL_VOLUME_MAX);
   if(slDist <= 0.0 || tickVal <= 0.0 || tickSz <= 0.0 || vStep <= 0.0) return 0.0;
   double lossPerLot = (slDist / tickSz) * tickVal;
   if(lossPerLot <= 0.0) return 0.0;
   double raw = riskUsd / lossPerLot;
   double steps = MathFloor((raw + 1e-12) / vStep);
   double lots = steps * vStep;
   if(lots < vMin) return 0.0;
   if(lots > vMax) lots = vMax;
   return NormalizeDouble(lots, 2);
}

void SendAck(const string id, const string status, const string msg)
{
   string url = BaseUrlClean() + "/?ack=" + UrlEncodeBasic(id) +
                "&status=" + UrlEncodeBasic(status) +
                "&msg=" + UrlEncodeBasic(msg) +
                "&secret=" + UrlEncodeBasic(InpWebhookSecret);
   char req[], res[];
   ArrayResize(req, 0);
   string hdr = "";
   ResetLastError();
   int code = WebRequest("GET", url, "", 4000, req, res, hdr);
   if(code < 200 || code >= 300)
      Print("[OF_Receiver] ACK falló id=", id, " http=", code, " err=", GetLastError());
}

void ExecuteSignalLine(const string line)
{
   string c[];
   int cnt = StringSplit(line, '|', c);
   if(cnt < 14) { Print("[OF_Receiver] Línea inválida (cols=", cnt, "): ", line); return; }

   string id      = c[0];
   string tvTick  = c[2];
   string side    = c[3];
   string setup   = c[4];
   string mode    = c[5];
   double tvEntry = StringToDouble(c[6]);
   double slPx    = StringToDouble(c[7]);
   double beTrig  = StringToDouble(c[8]);
   double tp1Px   = StringToDouble(c[9]);
   double tp2Px   = StringToDouble(c[10]);
   double sigRisk = StringToDouble(c[11]);
   bool   redNews = (c[12] == "1");
   StringToUpper(side);

   if(WasProcessed(id)) return;
   MarkProcessed(id);

   bool allowed = false;
   string sym = MapBrokerSymbol(tvTick, allowed);
   if(!allowed || sym == "") { SendAck(id, "SKIP", tvTick + " desactivado"); return; }
   if(!InpAllowAutoTrade)    { SendAck(id, "SKIP", sym + " modo sombra"); return; }
   if(InpSkipRedNews && redNews) { SendAck(id, "SKIP", sym + " noticia roja USD"); return; }

   string guardReason = "";
   if(!CheckPropFirmsGuards(guardReason)) { SendAck(id, "SKIP", sym + " " + guardReason); return; }
   bool symOpen = false;
   int openSyms = CountOpenSymbolsAndCheck(sym, symOpen);
   if(symOpen) { SendAck(id, "SKIP", sym + " ya tiene posicion abierta"); return; }
   if(openSyms >= InpMaxOpenSymbols) { SendAck(id, "SKIP", sym + " limite simbolos abiertos"); return; }

   if(!SymbolSelect(sym, true)) { SendAck(id, "SKIP", sym + " no encontrado en MT5"); return; }
   MqlTick tick;
   if(!SymbolInfoTick(sym, tick)) { SendAck(id, "SKIP", sym + " sin cotizacion"); return; }

   int digits = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
   bool isBuy = (side == "BUY");
   double execPx = isBuy ? tick.ask : tick.bid;
   double spread = tick.ask - tick.bid;
   double slDist = isBuy ? (execPx - slPx) : (slPx - execPx);
   if(slDist <= 0.0) { SendAck(id, "SKIP", sym + " SL invalido vs precio"); return; }

   if(spread > InpMaxSpreadRatioSL * slDist)
   {
      SendAck(id, "SKIP", StringFormat("%s spread alto (%.2f)", sym, spread));
      return;
   }
   double dev = MathAbs(execPx - tvEntry);
   if(dev > InpMaxDevRatioSL * slDist)
   {
      SendAck(id, "SKIP", StringFormat("%s desvio %.2f pts", sym, dev));
      return;
   }

   double effRisk = MathMin(InpMaxRiskPct, (sigRisk > 0.0 ? sigRisk : InpMaxRiskPct));
   double totalLot = CalcSafeLots(sym, slDist, effRisk);
   double vMin = SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN);
   double vStep = SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP);
   if(totalLot < vMin) { SendAck(id, "SKIP", sym + " SL muy ancho para lote min"); return; }

   bool isRunner = (mode == "RUNNER");
   double nSl  = NormalizeDouble(slPx, digits);
   double nTp1 = NormalizeDouble(tp1Px, digits);
   double nTp2 = isRunner ? 0.0 : NormalizeDouble(tp2Px, digits);
   string cmt  = "OFS|" + setup;

   ulong t1 = 0, t2 = 0;
   if(InpSplitTwoOrders && totalLot >= 2.0 * vMin - 1e-9 && vStep > 0.0)
   {
      double totalSteps = MathRound(totalLot / vStep);
      double step1 = MathCeil(totalSteps / 2.0);
      double lot1 = NormalizeDouble(step1 * vStep, 2);
      double lot2 = NormalizeDouble((totalSteps - step1) * vStep, 2);
      bool ok1 = isBuy ? g_trade.Buy(lot1, sym, 0.0, nSl, nTp1, cmt + "|TP1")
                       : g_trade.Sell(lot1, sym, 0.0, nSl, nTp1, cmt + "|TP1");
      if(ok1) t1 = g_trade.ResultOrder();
      bool ok2 = false;
      if(lot2 >= vMin - 1e-9)
      {
         ok2 = isBuy ? g_trade.Buy(lot2, sym, 0.0, nSl, nTp2, cmt + (isRunner ? "|RUN" : "|TP2"))
                     : g_trade.Sell(lot2, sym, 0.0, nSl, nTp2, cmt + (isRunner ? "|RUN" : "|TP2"));
         if(ok2) t2 = g_trade.ResultOrder();
      }
      if(!ok1 && !ok2)
      {
         SendAck(id, "SKIP", sym + " rechazo orden MT5: " + IntegerToString(g_trade.ResultRetcode()));
         return;
      }
   }
   else
   {
      bool ok1 = isBuy ? g_trade.Buy(totalLot, sym, 0.0, nSl, nTp1, cmt)
                       : g_trade.Sell(totalLot, sym, 0.0, nSl, nTp1, cmt);
      if(!ok1)
      {
         SendAck(id, "SKIP", sym + " rechazo orden MT5: " + IntegerToString(g_trade.ResultRetcode()));
         return;
      }
      t1 = g_trade.ResultOrder();
   }

   int idx = ArraySize(g_managed);
   ArrayResize(g_managed, idx + 1);
   g_managed[idx].sym      = sym;
   g_managed[idx].side     = side;
   g_managed[idx].entry    = execPx;
   g_managed[idx].sl       = nSl;
   g_managed[idx].beTrig   = beTrig;
   g_managed[idx].bePx     = NormalizeDouble(isBuy ? execPx + 0.05 * slDist : execPx - 0.05 * slDist, digits);
   g_managed[idx].tp1      = nTp1;
   g_managed[idx].tp1Lock  = NormalizeDouble(isBuy ? execPx + 0.50 * slDist : execPx - 0.50 * slDist, digits);
   g_managed[idx].tp2      = tp2Px;
   g_managed[idx].isRunner = isRunner;
   g_managed[idx].openTime = TimeCurrent();
   g_managed[idx].beDone   = false;
   g_managed[idx].tp1Done  = false;
   g_managed[idx].tp2Done  = false;
   g_managed[idx].ticket1  = t1;
   g_managed[idx].ticket2  = t2;

   string msg = StringFormat("%s %s %.2f @ %.*f (%s)", side, sym, totalLot, digits, execPx, mode);
   g_lastStatus = "Ejecutada: " + msg;
   SendAck(id, "OK", msg);
}

void PollCloudflare()
{
   string url = BaseUrlClean() + "/?poll=1&fmt=mt5&secret=" + UrlEncodeBasic(InpWebhookSecret);
   char req[], res[];
   ArrayResize(req, 0);
   string hdr = "";
   ResetLastError();
   int code = WebRequest("GET", url, "", 4000, req, res, hdr);
   if(code == -1)
   {
      int err = GetLastError();
      g_webErrCount++;
      if(err == 4014) g_lastStatus = "ERROR 4014: agrega URL en Permitir WebRequest";
      else g_lastStatus = "ERROR WebRequest: " + IntegerToString(err);
      if(g_webErrCount <= 3) Print("[OF_Receiver] ", g_lastStatus);
      return;
   }
   g_webErrCount = 0;
   if(code != 200) { g_lastStatus = "HTTP " + IntegerToString(code); return; }
   string body = CharArrayToString(res, 0, WHOLE_ARRAY, CP_UTF8);
   StringTrimLeft(body);
   StringTrimRight(body);
   if(body == "" || body == "EMPTY") { g_lastStatus = "En linea (sin señales pendientes)"; return; }

   string lines[];
   int nLines = StringSplit(body, '\n', lines);
   for(int i = 0; i < nLines; i++)
   {
      string ln = lines[i];
      StringTrimLeft(ln);
      StringTrimRight(ln);
      if(ln != "") ExecuteSignalLine(ln);
   }
}

void TryModifySl(const ulong ticket, const string sym, const bool isBuy, const double newSlRaw)
{
   if(ticket == 0 || !PositionSelectByTicket(ticket)) return;
   int digits = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
   double pt = SymbolInfoDouble(sym, SYMBOL_POINT);
   double stopsDist = (double)SymbolInfoInteger(sym, SYMBOL_TRADE_STOPS_LEVEL) * pt;
   double curSl = PositionGetDouble(POSITION_SL);
   double curTp = PositionGetDouble(POSITION_TP);
   double newSl = NormalizeDouble(newSlRaw, digits);
   MqlTick tick;
   if(!SymbolInfoTick(sym, tick)) return;

   if(isBuy)
   {
      if(curSl > 0.0 && newSl <= curSl + pt) return;
      if(tick.bid - newSl <= stopsDist) return;
   }
   else
   {
      if(curSl > 0.0 && newSl >= curSl - pt) return;
      if(newSl - tick.ask <= stopsDist) return;
   }
   g_trade.PositionModify(ticket, newSl, curTp);
}

void GetM15TrailValues(const string sym, double &atr14, double &ema21)
{
   atr14 = 0.0; ema21 = 0.0;
   int hAtr = iATR(sym, PERIOD_M15, 14);
   int hEma = iMA(sym, PERIOD_M15, 21, 0, MODE_EMA, PRICE_CLOSE);
   double bAtr[], bEma[];
   if(hAtr != INVALID_HANDLE && CopyBuffer(hAtr, 0, 1, 1, bAtr) == 1) atr14 = bAtr[0];
   if(hEma != INVALID_HANDLE && CopyBuffer(hEma, 0, 1, 1, bEma) == 1) ema21 = bEma[0];
   if(hAtr != INVALID_HANDLE) IndicatorRelease(hAtr);
   if(hEma != INVALID_HANDLE) IndicatorRelease(hEma);
}

void ManageOpenPositions()
{
   for(int i = ArraySize(g_managed) - 1; i >= 0; i--)
   {
      bool alive1 = (g_managed[i].ticket1 > 0 && PositionSelectByTicket(g_managed[i].ticket1));
      bool alive2 = (g_managed[i].ticket2 > 0 && PositionSelectByTicket(g_managed[i].ticket2));
      if(!alive1 && !alive2)
      {
         int last = ArraySize(g_managed) - 1;
         if(i < last) g_managed[i] = g_managed[last];
         ArrayResize(g_managed, last);
         continue;
      }

      string sym = g_managed[i].sym;
      bool isBuy = (g_managed[i].side == "BUY");
      MqlTick tick;
      if(!SymbolInfoTick(sym, tick)) continue;
      double px = isBuy ? tick.bid : tick.ask;

      if(!g_managed[i].beDone && g_managed[i].beTrig > 0.0 &&
         ((isBuy && px >= g_managed[i].beTrig) || (!isBuy && px <= g_managed[i].beTrig)))
      {
         g_managed[i].beDone = true;
         TryModifySl(g_managed[i].ticket1, sym, isBuy, g_managed[i].bePx);
         TryModifySl(g_managed[i].ticket2, sym, isBuy, g_managed[i].bePx);
      }

      bool hitTp1 = (!alive1 && alive2) ||
                    (isBuy && px >= g_managed[i].tp1) || (!isBuy && px <= g_managed[i].tp1);
      if(!g_managed[i].tp1Done && hitTp1)
      {
         g_managed[i].tp1Done = true;
         if(alive2) TryModifySl(g_managed[i].ticket2, sym, isBuy, g_managed[i].tp1Lock);
      }

      if(g_managed[i].isRunner && alive2 && g_managed[i].tp2 > 0.0)
      {
         bool hitTp2 = (isBuy && px >= g_managed[i].tp2) || (!isBuy && px <= g_managed[i].tp2);
         if(!g_managed[i].tp2Done && hitTp2)
         {
            g_managed[i].tp2Done = true;
            TryModifySl(g_managed[i].ticket2, sym, isBuy, g_managed[i].tp1);
         }
         if(g_managed[i].tp2Done)
         {
            double atr14 = 0.0, ema21 = 0.0;
            GetM15TrailValues(sym, atr14, ema21);
            if(atr14 > 0.0 && ema21 > 0.0)
            {
               double trailPx = isBuy
                  ? MathMax(g_managed[i].tp1, MathMin(px - 0.25 * atr14, MathMax(ema21 - 0.50 * atr14, px - InpTrailAtrMult * atr14)))
                  : MathMin(g_managed[i].tp1, MathMax(px + 0.25 * atr14, MathMin(ema21 + 0.50 * atr14, px + InpTrailAtrMult * atr14)));
               TryModifySl(g_managed[i].ticket2, sym, isBuy, trailPx);
            }
         }
      }

      bool expired = (TimeCurrent() - g_managed[i].openTime >= InpTimeStopBarsM15 * 900);
      if(expired && !(g_managed[i].isRunner && g_managed[i].tp1Done))
      {
         if(alive1) g_trade.PositionClose(g_managed[i].ticket1);
         if(alive2) g_trade.PositionClose(g_managed[i].ticket2);
      }
   }
}

void UpdateHud()
{
   double eq = AccountInfoDouble(ACCOUNT_EQUITY);
   double dailyPct = (g_dayStartEq > 0.0) ? ((eq - g_dayStartEq) / g_dayStartEq) * 100.0 : 0.0;
   double totalPct = (InpInitialBalance > 0.0) ? ((eq - InpInitialBalance) / InpInitialBalance) * 100.0 : 0.0;
   Comment(
      "OF Sniper Receiver v1.0 | ", (InpAllowAutoTrade ? "AUTO ON" : "MODO SOMBRA"), "\n",
      "Equity: $", DoubleToString(eq, 2),
      " | Dia: ", DoubleToString(dailyPct, 2), "% (lim -", DoubleToString(InpDailyLossLimitPct, 1), "%)",
      " | Total: ", DoubleToString(totalPct, 2), "%\n",
      "Gestionadas: ", ArraySize(g_managed), " | Estado: ", g_lastStatus
   );
}

int OnInit()
{
   if(InpWebhookSecret == "")
   {
      Print("[OF_Receiver] ALERTA: InpWebhookSecret esta vacio. Configuralo antes de operar.");
      Alert("OF_Sniper_Receiver: falta InpWebhookSecret en Entradas de datos.");
   }
   g_trade.SetExpertMagicNumber(InpMagicNumber);
   g_trade.SetDeviationInPoints(30);
   g_dayStartEq = AccountInfoDouble(ACCOUNT_EQUITY);
   MqlDateTime dt;
   TimeToStruct(TimeCurrent(), dt);
   g_lastDay = dt.day_of_year;
   EventSetTimer(MathMax(2, InpPollSeconds));
   UpdateHud();
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   EventKillTimer();
   Comment("");
}

void OnTimer()
{
   ResetDailyEquityIfNeeded();
   ManageOpenPositions();
   if(InpWebhookSecret != "") PollCloudflare();
   UpdateHud();
}
//+------------------------------------------------------------------+
