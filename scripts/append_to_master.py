import sys
import json
from pathlib import Path

try:
    import openpyxl
    from openpyxl.utils import get_column_letter
except ImportError:
    print("openpyxl is required. Install with `pip install openpyxl`.", file=sys.stderr)
    sys.exit(1)

ROOT = Path(__file__).resolve().parent.parent
MASTER_PATH = ROOT / "master" / "master.xlsx"
SAFE_SCAN_LIMIT = 50000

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


def ensure_headers(ws):
    for idx, header in enumerate(HEADERS, start=1):
        ws.cell(row=1, column=idx, value=header)


def normalize_ref(value):
    if value is None:
        return ""
    return str(value).strip()


def is_blank_cell(cell):
    if cell is None:
        return True
    value = cell.value
    if value is None:
        return True
    if isinstance(value, str) and value.strip() == "":
        return True
    if cell.data_type == "f":
        if isinstance(value, str) and value.strip() in ['=""', "=''", '=""']:
            return True
    return False


def is_blank_row(ws, r):
    for c in range(1, 11):  # A..J
        if not is_blank_cell(ws.cell(row=r, column=c)):
            return False
    return True


def find_first_empty_row(ws, safe_limit=SAFE_SCAN_LIMIT):
    for r in range(2, safe_limit + 1):
        if is_blank_row(ws, r):
            return r
    return ws.max_row + 1


def find_first_data_row(ws):
    for r in range(2, ws.max_row + 1):
        val = ws.cell(row=r, column=1).value
        if isinstance(val, str) and ('OTS-' in val or 'OTS_' in val):
            return r
    return 2


def normalize_sheet(ws):
    first_data_row = find_first_data_row(ws)
    if first_data_row <= 2:
        return None, None

    max_col = max(ws.max_column, len(HEADERS))
    dest_row = 2
    shift_count = ws.max_row - first_data_row + 1

    for src in range(first_data_row, ws.max_row + 1):
        dest = dest_row + (src - first_data_row)
        for c in range(1, max_col + 1):
            ws.cell(row=dest, column=c).value = ws.cell(row=src, column=c).value

    clear_start = dest_row + shift_count
    for r in range(clear_start, ws.max_row + 1):
        for c in range(1, max_col + 1):
            ws.cell(row=r, column=c).value = None

    return first_data_row, dest_row


def load_rows(json_path: Path):
    data = json.loads(json_path.read_text())
    if not isinstance(data, list):
        raise ValueError("Input JSON must be an array.")
    return data


def sheet_by_name(wb, name: str):
    if name in wb.sheetnames:
        return wb[name]
    return wb.create_sheet(name)


def collect_existing_refs(ws):
    refs = set()
    for row in ws.iter_rows(min_row=2, values_only=True):
        if row:
            refer = normalize_ref(row[0])
            if refer:
                refs.add(refer)
    return refs


def append_rows(ws, rows, existing_refs, start_row=None):
    added = 0
    skipped_existing = 0
    first_insert_row = None
    last_insert_row = None
    target_row = start_row if start_row is not None else find_first_empty_row(ws)

    for r in rows:
        refer = normalize_ref(r.get("refer"))
        if not refer:
            continue
        if refer in existing_refs:
            skipped_existing += 1
            continue

        ws.cell(row=target_row, column=1).value = refer
        ws.cell(row=target_row, column=2).value = r.get("day_date", "")
        ws.cell(row=target_row, column=3).value = r.get("start_time", "")
        ws.cell(row=target_row, column=4).value = r.get("pickup", "")
        ws.cell(row=target_row, column=5).value = r.get("drop_off", "")
        ws.cell(row=target_row, column=6).value = r.get("distance_miles", r.get("distance", ""))
        ws.cell(row=target_row, column=7).value = r.get("est_fare", r.get("fare", ""))
        ws.cell(row=target_row, column=8).value = r.get("required_vehicle", "")
        ws.cell(row=target_row, column=9).value = r.get("expires_text", r.get("expires", ""))
        ws.cell(row=target_row, column=10).value = r.get("expires_utc_iso", "")

        if first_insert_row is None:
            first_insert_row = target_row
        last_insert_row = target_row
        target_row += 1

        existing_refs.add(refer)
        added += 1

    return added, skipped_existing, first_insert_row, last_insert_row


def autosize(ws):
    for col in ws.columns:
        max_length = 0
        col_letter = get_column_letter(col[0].column)
        for cell in col:
            try:
                if cell.value:
                    max_length = max(max_length, len(str(cell.value)))
            except Exception:
                pass
        ws.column_dimensions[col_letter].width = min(max_length + 2, 40)


def verify_after_save(master_path: Path, first_insert_row, last_insert_row):
    wb = openpyxl.load_workbook(master_path)
    try:
        if "Master" not in wb.sheetnames:
            raise ValueError('Sheet "Master" missing after save.')

        ws = wb["Master"]
        total_rows = ws.max_row

        return total_rows, first_insert_row, last_insert_row
    finally:
        wb.close()


def main():
    if len(sys.argv) < 2:
        print("Usage: python scripts/append_to_master.py <formatted_rows.json>", file=sys.stderr)
        sys.exit(1)

    input_path = Path(sys.argv[1])
    if not input_path.exists():
        print(f"Input not found: {input_path}", file=sys.stderr)
        sys.exit(1)

    rows = load_rows(input_path)

    if not MASTER_PATH.exists():
        MASTER_PATH.parent.mkdir(parents=True, exist_ok=True)
        wb = openpyxl.Workbook()
    else:
        wb = openpyxl.load_workbook(MASTER_PATH)

    master_ws = sheet_by_name(wb, "Master")
    ensure_headers(master_ws)
    normalized_from_row, normalized_to_row = normalize_sheet(master_ws)
    existing_refs = collect_existing_refs(master_ws)
    start_row = 2 if len(existing_refs) == 0 else None

    added, skipped_existing, first_insert_row, last_insert_row = append_rows(
        master_ws, rows, existing_refs, start_row=start_row
    )
    autosize(master_ws)

    if "Archive" not in wb.sheetnames:
        archive_ws = wb.create_sheet("Archive")
        for idx, header in enumerate(HEADERS + ["archived_at"], start=1):
            archive_ws.cell(row=1, column=idx, value=header)

    wb.save(MASTER_PATH)
    total_rows, first_insert_row, last_insert_row = verify_after_save(
        MASTER_PATH, first_insert_row, last_insert_row
    )
    print(
        json.dumps(
            {
                "appended_rows": added,
                "skipped_existing": skipped_existing,
                "sheet_used": "Master",
                "total_rows": total_rows,
                "normalized_from_row": normalized_from_row,
                "normalized_to_row": normalized_to_row,
                "first_insert_row": first_insert_row,
                "last_insert_row": last_insert_row,
                "target_row_start": start_row if start_row is not None else find_first_empty_row(master_ws),
                "existing_refs_count": len(existing_refs),
            }
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
