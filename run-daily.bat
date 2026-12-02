@echo off
cd /d "%~dp0"
if not exist logs mkdir logs
echo Starting DailyAI Pulse Aggregator (prepare at 07:30, send email at 08:00)...
node scripts/aggregate.js --send-at=08:00 >> logs/cron.log 2>&1
echo Done.
