#!/usr/bin/env python
"""Checks for shared/shell_exec.py PowerShell output formatting.

A listing is a normal way to find a file, so its shape matters. The wrapper used
to pipe every pipeline object through Out-String on its own, which made the
formatter restart its table for each item: `dir` printed "Каталог:" and the
column titles once per file (4.5 KB for 18 entries) and buried the row the model
was looking for. These checks pin the contract that replaced it:

  * a directory listing is formatted once - one header for the whole table;
  * no entry is lost on the way, including names with Cyrillic characters;
  * the RC sentinel still carries the real exit code and failures keep their
    message.

Run:
    python tests/test_shell_output.py

No pytest, no network. Windows only: the wrapper is PowerShell.
"""

import os
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from shared.shell_exec import run_shell  # noqa: E402


def _make_tree(base: str) -> list[str]:
    """A folder with enough entries that the old per-object format was obvious."""
    names = [f"note-{i:02d}.txt" for i in range(12)]
    names.append("Top Christmas Songs 2024.mp4")
    names.append("новогодний сборник.mp4")
    for name in names:
        with open(os.path.join(base, name), "w", encoding="utf-8") as fh:
            fh.write("x")
    return names


def test_listing_formats_once(base: str, names: list[str]) -> None:
    result = run_shell(f'dir "{base}" -File')
    assert result.exit_code == 0, f"dir failed: exit={result.exit_code} out={result.stdout[:300]!r}"
    headers = result.stdout.count("LastWriteTime")
    assert headers == 1, f"expected one table header, got {headers}:\n{result.stdout[:800]}"
    missing = [n for n in names if n not in result.stdout]
    assert not missing, f"entries lost from the listing: {missing}"
    assert result.stdout.count("Каталог:") <= 1, "directory heading repeated per entry"
    print(f"  ok: {len(names)} entries, {len(result.stdout)} chars, one header")


def test_failure_keeps_message(base: str) -> None:
    missing = os.path.join(base, "NoSuchDir")
    result = run_shell(f'dir "{missing}" -File')
    assert result.exit_code != 0, "a missing directory must not look successful"
    assert "NoSuchDir" in result.stdout, f"failure message lost: {result.stdout[:300]!r}"
    print(f"  ok: failure surfaced, exit={result.exit_code}")


def test_exit_code_passthrough() -> None:
    result = run_shell('cmd /c "exit 7"')
    assert result.exit_code == 7, f"expected exit code 7, got {result.exit_code}"
    print("  ok: native exit code preserved")


def main() -> int:
    if os.name != "nt":
        print("skip: PowerShell wrapper is Windows only")
        return 0

    with tempfile.TemporaryDirectory(prefix="jarvis_shell_fmt_") as base:
        names = _make_tree(base)
        test_listing_formats_once(base, names)
        test_failure_keeps_message(base)
    test_exit_code_passthrough()

    print("shell output checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
