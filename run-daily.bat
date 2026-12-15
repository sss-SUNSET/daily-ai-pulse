@echo off
cd /d "%~dp0"
if not exist logs mkdir logs
if exist logs\cron.log (
  for %%A in ("logs\cron.log") do if %%~zA GTR 1048576 move /y "logs\cron.log" "logs\cron.log.bak" >nul
)
echo Starting DailyAI Pulse Aggregator (prefer remote cloud JSON from 07:30, send email at 08:00:10)...
node scripts/aggregate.js --prefer-remote --send-at=08:00:10 >> logs/cron.log 2>&1
echo Done.
