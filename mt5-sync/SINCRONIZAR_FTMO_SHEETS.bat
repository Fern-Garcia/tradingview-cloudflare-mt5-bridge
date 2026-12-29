@echo off
chcp 65001 >nul
echo === Sincronizador FTMO MT5 -^> Google Sheets (Bitacora_Alertas) ===
echo.
python "%~dp0sincronizar_mt5_sheets.py" --days 30
echo.
pause
