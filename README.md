# OTS Supplier Portal Automation

End-to-end pipeline for https://suppliers.ots-system.net/:
scrape -> dedupe -> OSRM enrich -> OpenAI format -> append to Google Sheets -> archive expired.
Runs headless, with lockfile safety and global deduplication.

## Prerequisites
- Node.js 16+
- Python 3 with `openpyxl` (`pip install openpyxl`) for legacy Excel scripts only
- Playwright Chromium: `npx playwright install chromium`
- OSRM backend (see below) reachable at `http://localhost:5000`
- OpenAI-compatible API key in `OPENAI_API_KEY`

## Quick start
1) Install: `npm install`
2) One-time login: `npm run login` (headed), sign in manually, press Enter; confirms `storageState.json`.
3) Run full pipeline once: `npm run pipeline`
4) Long-running: `npm run watch` (default every 15 minutes; override `SCRAPE_INTERVAL_MINUTES`).

## Scripts
- `npm run login` -> `scripts/login_once.js`
- `npm run scrape:all` -> `scripts/scrape_all_cards.js` (raw cards to `output/raw_cards_*.json`)
- `npm run pipeline` -> `scripts/pipeline.js`
  - scrape_all_cards -> enrich_osrm -> format_openai (OpenAI) -> append_to_gsheet.js -> cleanup_expired_gsheet.js
- `npm run doctor` -> `scripts/doctor.js`
- `npm run doctor:gsheet` -> `scripts/doctor_gsheet.js` (credentials + tab access check)
- `npm run watch` -> `scripts/watch.js` looping `npm run pipeline`

## Outputs (`output/`)
- `raw_cards_YYYY-MM-DD_HH-mm.json` - all cards scraped
- `enriched_new_YYYY-MM-DD_HH-mm.json` - only unseen cards + geocode/OSRM/fare
- `formatted_rows_YYYY-MM-DD_HH-mm.json` - OpenAI-formatted rows for Master sheet
- `scrape.log` - summary lines for scrapes/pipeline runs
- `debug_no_cards.png`, `error_*.png`, `zero_card_streak.json`, `.scrape.lock`
- Legacy CSV/seen files remain untouched by the pipeline

## Deduplication
- Global store: `scripts/caches/seen_global.json` with first_seen/last_seen per reference.
- `enrich_osrm` drops already-seen references; pipeline marks references as seen only after successful append to master.

## Environment variables
- `SCRAPE_HEADLESS` (default true)
- `SCRAPE_INTERVAL_MINUTES` (default 15) - watch interval
- `ZERO_CARD_FAIL_AFTER` (default 3) - consecutive zero-card exits with non-zero
- `OSRM_BASE` (default `http://localhost:5000`)
- `NOMINATIM_BASE` (default OSM Nominatim) - geocode endpoint
- `OPENAI_API_KEY`, `OPENAI_MODEL` (default `gpt-4.1-mini`), `OPENAI_BASE_URL`
- `PYTHON_BIN` (legacy Excel scripts only)

## OSRM (UK) setup - MLD via Docker
```bash
mkdir -p osrm-data
# Download Great Britain map (Linux/macOS)
wget https://download.geofabrik.de/europe/great-britain-latest.osm.pbf -O osrm-data/gb.pbf
# Windows PowerShell equivalent:
# Invoke-WebRequest https://download.geofabrik.de/europe/great-britain-latest.osm.pbf -OutFile osrm-data/gb.pbf

# Preprocess (MLD)
docker run -t -v %cd%/osrm-data:/data osrm/osrm-backend osrm-extract -p /opt/car.lua /data/gb.pbf
docker run -t -v %cd%/osrm-data:/data osrm/osrm-backend osrm-partition /data/gb.osrm
docker run -t -v %cd%/osrm-data:/data osrm/osrm-backend osrm-customize /data/gb.osrm

# Run server
docker run -d --name osrm-gb -p 5000:5000 -v %cd%/osrm-data:/data osrm/osrm-backend osrm-routed --algorithm mld /data/gb.osrm
```

docker-compose snippet:
```yaml
version: '3'
services:
  osrm:
    image: osrm/osrm-backend
    command: osrm-routed --algorithm mld /data/gb.osrm
    volumes:
      - ./osrm-data:/data
    ports:
      - "5000:5000"
```

Set `OSRM_BASE=http://localhost:5000` (default) for the pipeline.

## Scheduler examples
- Windows Task Scheduler: run `node scripts\\pipeline.js` every 15 minutes.
- cron: `*/15 * * * * cd /path/to/project && /usr/bin/node scripts/pipeline.js >> output/scrape.log 2>&1`
- Service: run `npm run watch` under pm2/systemd/NSSM.

## Acceptance expectations
- `npm run pipeline` scrapes all cards, enriches only new references, formats via OpenAI, appends to Google Sheet tab "Master", and archives expired rows (>5 min past Expires) into "Archive".
- Back-to-back pipeline runs do not duplicate rows or re-call OpenAI for old references.
