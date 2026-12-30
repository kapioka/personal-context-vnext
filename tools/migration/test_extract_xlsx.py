import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from datetime import datetime
from pathlib import Path

from openpyxl import Workbook
import extract_xlsx


class ExtractXlsxTest(unittest.TestCase):
    def test_extracts_the_same_bytes_that_were_hashed_after_path_replacement(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "fixture.xlsx"
            output = root / "fixture.json"
            workbook = Workbook()
            workbook.active.append(["id", "text"])
            workbook.active.append(["memo:1", "reviewed content"])
            workbook.save(source)
            expected = hashlib.sha256(source.read_bytes()).hexdigest()
            real_load = extract_xlsx.load_workbook

            def replace_before_parse(input_value, **kwargs):
                workbook.active.cell(2, 2, "substituted content")
                workbook.save(source)
                return real_load(input_value, **kwargs)

            with patch.object(sys, "argv", [
                "extract_xlsx.py", "--input", str(source), "--output", str(output),
                "--source-system", "fixture", "--source-revision", "r1",
                "--expected-sha256", expected,
            ]), patch.object(extract_xlsx, "load_workbook", replace_before_parse):
                extract_xlsx.main()

            payload = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(payload["source_sha256"], expected)
            self.assertEqual(payload["sheets"][0]["rows"][0]["text"], "reviewed content")

    def test_extracts_rows_and_verifies_sha256(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "fixture.xlsx"
            output = root / "fixture.json"

            workbook = Workbook()
            sheet = workbook.active
            sheet.title = "Memos"
            sheet.append(["id", "created_at", "text", "pinned"])
            sheet.append([
                "memo:1",
                datetime(2026, 9, 30, 12, 34, 56),
                "日本語のメモ",
                True,
            ])
            workbook.save(source)

            expected = hashlib.sha256(source.read_bytes()).hexdigest()
            script = Path(__file__).with_name("extract_xlsx.py")

            subprocess.run(
                [
                    sys.executable,
                    str(script),
                    "--input",
                    str(source),
                    "--output",
                    str(output),
                    "--source-system",
                    "fixture_system",
                    "--source-revision",
                    "fixture-v1",
                    "--expected-sha256",
                    expected,
                ],
                check=True,
            )

            payload = json.loads(output.read_text(encoding="utf-8"))
            self.assertEqual(payload["source_system"], "fixture_system")
            self.assertEqual(payload["source_revision"], "fixture-v1")
            self.assertEqual(payload["source_sha256"], expected)
            self.assertEqual(payload["sheets"][0]["name"], "Memos")
            self.assertEqual(payload["sheets"][0]["rows"][0]["id"], "memo:1")
            self.assertEqual(
                payload["sheets"][0]["rows"][0]["created_at"],
                "2026-09-30T12:34:56",
            )
            self.assertEqual(payload["sheets"][0]["rows"][0]["text"], "日本語のメモ")
            self.assertIs(payload["sheets"][0]["rows"][0]["pinned"], True)
            expected_bytes = (
                json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
            ).encode("utf-8")
            self.assertEqual(output.read_bytes(), expected_bytes)
            self.assertNotIn(b"\r\n", output.read_bytes())

    def test_pads_short_rows_after_trailing_empty_header_trim(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "short-row.xlsx"
            output = root / "short-row.json"

            workbook = Workbook()
            sheet = workbook.active
            sheet.title = "Rows"
            sheet.append(["id", "value", "optional"])
            sheet.append(["row:1"])
            workbook.save(source)

            expected = hashlib.sha256(source.read_bytes()).hexdigest()
            script = Path(__file__).with_name("extract_xlsx.py")

            subprocess.run(
                [
                    sys.executable,
                    str(script),
                    "--input",
                    str(source),
                    "--output",
                    str(output),
                    "--source-system",
                    "fixture_system",
                    "--source-revision",
                    "fixture-v1",
                    "--expected-sha256",
                    expected,
                ],
                check=True,
            )

            payload = json.loads(output.read_text(encoding="utf-8"))
            row = payload["sheets"][0]["rows"][0]
            self.assertEqual(row["id"], "row:1")
            self.assertIsNone(row["value"])
            self.assertIsNone(row["optional"])

    def test_rejects_wrong_sha256(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "fixture.xlsx"
            output = root / "fixture.json"

            workbook = Workbook()
            workbook.active.append(["id"])
            workbook.active.append(["memo:1"])
            workbook.save(source)

            script = Path(__file__).with_name("extract_xlsx.py")
            result = subprocess.run(
                [
                    sys.executable,
                    str(script),
                    "--input",
                    str(source),
                    "--output",
                    str(output),
                    "--source-system",
                    "fixture_system",
                    "--source-revision",
                    "fixture-v1",
                    "--expected-sha256",
                    "0" * 64,
                ],
                capture_output=True,
                text=True,
            )

            self.assertNotEqual(result.returncode, 0)
            self.assertIn("SHA-256 mismatch", result.stderr + result.stdout)
            self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
