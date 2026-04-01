import sys
import os
from pathlib import Path
from datetime import datetime, timedelta, timezone
import re

try:
    import openpyxl
except ImportError:
    print("openpyxl is required. Install with `pip install openpyxl`.", file=sys.stderr)
    sys.exit(1)

ROOT = Path(__file__).resolve().parent.parent
MASTER_PATH = ROOT / "master" / "master.xlsx"

HEADERS = [
    "Refer",
    "Day & Date",
    "Starting",
    "Pickup",
    "Drop Off",
    "Distance",
    "Fare",
    "Required Vehicle",
    "Expires",
    "Expires UTC",
]

MONTHS = {
    "Jan": 1,
    "Feb": 2,
    "Mar": 3,
    "Apr": 4,
    "May": 5,
    "Jun": 6,
    "Jul": 7,
    "Aug": 8,
    "Sep": 9,
    "Oct": 10,
    "Nov": 11,
    "Dec": 12,
}

EXPIRES_PATTERNS = [
    # Expires on 11:18 am, Sat 21st Feb 2026 (GMT)
    re.compile(
        r"Expires on\s+(\d{1,2}):(\d{2})\s*(am|pm)\s*,\s*([A-Za-z]{3})\s+(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})\s+(\d{4})\s*\((GMT|BST)\)",
        re.IGNORECASE,
    ),
    # Sat 21st Feb 2026 11:18 GMT
    re.compile(
        r"([A-Za-z]{3})\s+(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{1,2}):(\d{2})\s+(GMT|BST)",
        re.IGNORECASE,
    ),
]


def to_24_hour(hour: int, ampm: str):
    marker = (ampm or "").lower()
    if marker == "pm" and hour < 12:
        return hour + 12
    if marker == "am" and hour == 12:
        return 0
    return hour


def parse_expires(text: str):
    if not text:
        return None
    for pattern in EXPIRES_PATTERNS:
        m = pattern.search(text)
        if not m:
            continue

        groups = m.groups()
        if len(groups) == 8:
            # Expires on 11:18 am, Sat 21st Feb 2026 (GMT)
            hh, mm, ampm, _, day, month, year, tz = groups
            hh24 = to_24_hour(int(hh), ampm)
        else:
            # Sat 21st Feb 2026 11:18 GMT
            _, day, month, year, hh, mm, tz = groups
            hh24 = int(hh)

        month_num = MONTHS.get(month.title())
        if not month_num:
            return None

        dt_local = datetime(int(year), month_num, int(day), hh24, int(mm))
        offset = 1 if tz.upper() == "BST" else 0
        return dt_local - timedelta(hours=offset)
    return None


def parse_expires_utc_iso(text: str):
    if not text:
        return None
    value = str(text).strip()
    if not value:
        return None
    try:
        normalized = value.replace("Z", "+00:00")
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is not None:
            dt = dt.astimezone(tz=timezone.utc).replace(tzinfo=None)
        return dt
    except Exception:
        return None


def ensure_headers(ws, include_archived=False):
    expected = HEADERS + (["archived_at"] if include_archived else [])
    if ws.max_row == 0:
        ws.append(expected)
        return
    row = [cell.value for cell in ws[1]]
    for idx, val in enumerate(expected, start=1):
        if len(row) < idx or row[idx - 1] != val:
            ws.cell(row=1, column=idx, value=val)


def main():
    if not MASTER_PATH.exists():
        print('{"archived_rows": 0}')
        return 0

    wb = openpyxl.load_workbook(MASTER_PATH)
    master_ws = wb["Master"] if "Master" in wb.sheetnames else wb[wb.sheetnames[0]]
    ensure_headers(master_ws)

    archive_ws = wb["Archive"] if "Archive" in wb.sheetnames else wb.create_sheet("Archive")
    ensure_headers(archive_ws, include_archived=True)

    now_utc = datetime.utcnow()
    try:
        grace_minutes = int(os.getenv("EXPIRE_GRACE_MINUTES", "0"))
    except ValueError:
        grace_minutes = 0
    to_delete = []

    for idx, row in enumerate(master_ws.iter_rows(min_row=2, values_only=False), start=2):
        refer = row[0].value
        expires_text = row[8].value if len(row) >= 9 else None
        expires_utc_iso = row[9].value if len(row) >= 10 else None
        expires_utc = parse_expires_utc_iso(expires_utc_iso)
        if not expires_utc:
            expires_utc = parse_expires(str(expires_text) if expires_text else "")
        if not expires_utc:
            continue
        if now_utc > expires_utc + timedelta(minutes=grace_minutes):
            values = [cell.value for cell in row]
            archive_ws.append(values + [now_utc.isoformat()])
            to_delete.append(idx)

    # delete rows bottom-up to preserve indexes
    for row_idx in reversed(to_delete):
        master_ws.delete_rows(row_idx, 1)

    wb.save(MASTER_PATH)
    print(f'{{"archived_rows": {len(to_delete)}}}')
    return 0


if __name__ == "__main__":
    sys.exit(main())
