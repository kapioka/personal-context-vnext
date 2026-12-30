#!/usr/bin/env python3
"""Extract a pinned XLSX snapshot into deterministic JSON for vNext migration.

This tool is local-only. It never writes to Google Drive or the legacy system.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
from io import BytesIO
from pathlib import Path
from typing import Any

from openpyxl import load_workbook


def normalize_cell(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (dt.datetime, dt.date, dt.time)):
        return value.isoformat()
    if isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def extract_sheet(worksheet) -> dict[str, Any]:
    iterator = worksheet.iter_rows(values_only=True)
    try:
        first = next(iterator)
    except StopIteration:
        return {"name": worksheet.title, "headers": [], "rows": []}

    headers = []
    for index, value in enumerate(first):
        text = "" if value is None else str(value).strip()
        headers.append(text or f"column_{index + 1}")

    while headers and headers[-1].startswith("column_"):
        headers.pop()

    rows: list[dict[str, Any]] = []
    for raw in iterator:
        values = [
            normalize_cell(raw[index] if index < len(raw) else None)
            for index in range(len(headers))
        ]
        if not any(value not in (None, "") for value in values):
            continue
        rows.append({headers[index]: values[index] for index in range(len(headers))})

    return {
        "name": worksheet.title,
        "headers": headers,
        "rows": rows,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, help="Path to static XLSX snapshot")
    parser.add_argument("--output", required=True, help="Destination JSON file")
    parser.add_argument("--source-system", required=True)
    parser.add_argument("--source-revision", required=True)
    parser.add_argument("--expected-sha256")
    args = parser.parse_args()

    source = Path(args.input).resolve()
    destination = Path(args.output).resolve()

    source_bytes = source.read_bytes()
    actual_sha = hashlib.sha256(source_bytes).hexdigest()
    if args.expected_sha256 and actual_sha.lower() != args.expected_sha256.lower():
        raise SystemExit(
            f"SHA-256 mismatch: expected {args.expected_sha256}, got {actual_sha}"
        )

    workbook = load_workbook(BytesIO(source_bytes), read_only=True, data_only=False)
    try:
        sheets = [extract_sheet(sheet) for sheet in workbook.worksheets]
    finally:
        workbook.close()

    payload = {
        "schema_version": 1,
        "source_system": args.source_system,
        "source_revision": args.source_revision,
        "source_file": source.name,
        "source_sha256": actual_sha,
        "sheets": sheets,
    }

    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )


if __name__ == "__main__":
    main()
