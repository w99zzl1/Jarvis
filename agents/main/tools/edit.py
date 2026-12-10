import os
import json
from shared.paths import resolve_path
from .registry import Tool, ToolResult


def _normalize_quotes_dashes(s: str) -> str:
    # Normalize common Unicode punctuation to ASCII equivalents (length-preserving)
    repl = {
        "\u201c": '"',  # left double curly
        "\u201d": '"',  # right double curly
        "\u201e": '"',
        "\u00ab": '"',
        "\u00bb": '"',
        "\u2018": "'",  # left single curly
        "\u2019": "'",  # right single curly
        "\u201a": "'",
        "\u2032": "'",  # prime
        "\u2013": "-",  # en dash
        "\u2014": "-",  # em dash
        "\u2212": "-",  # minus
    }
    out = []
    for ch in s:
        out.append(repl.get(ch, ch))
    return "".join(out)


def _hint_near_old_string(content: str, old_string: str, max_lines: int = 6) -> str:
    """Return a small hint showing nearby context if first line of old_string is found."""
    first_line = old_string.splitlines()[0] if old_string else ""
    if not first_line or len(first_line.strip()) < 3:
        return ""
    lines = content.splitlines()
    for i, line in enumerate(lines):
        if first_line.strip()[:40] in line or line.strip().startswith(first_line.strip()[:20]):
            start = max(0, i - 2)
            end = min(len(lines), i + max_lines - 2)
            snippet = "\n".join(f"{j+1}: {lines[j]}" for j in range(start, end))
            return f"\nHint (near first match of oldString start):\n{snippet}"
    return ""


class EditTool(Tool):
    name = "edit"
    description = "Performs exact string replacements in files. Requires using Read tool at least once before editing."
    category = "system"
    cost = "medium"
    destructive = True
    group = "on_demand"
    parameters = {
        "type": "object",
        "properties": {
            "filePath": {
                "type": "string",
                "description": "The absolute path to the file to edit",
            },
            "oldString": {
                "type": "string",
                "description": "The exact string to search for and replace",
            },
            "newString": {
                "type": "string",
                "description": "The string to replace oldString with",
            },
            "replaceAll": {
                "type": "boolean",
                "description": "Replace all occurrences of oldString (default false)",
            },
        },
        "required": ["filePath", "oldString", "newString"],
        "additionalProperties": False,
    }

    def execute(self, args: dict) -> ToolResult:
        file_path = args.get("filePath", "")
        old_string = args.get("oldString", "")
        new_string = args.get("newString", "")
        replace_all = args.get("replaceAll", False)

        if not file_path or not old_string:
            return ToolResult(status="error", error="No file path or old string provided")

        try:
            abs_path = resolve_path(file_path)
        except Exception as e:
            return ToolResult(status="error", error=f"Invalid path: {e}")

        if not abs_path.exists():
            return ToolResult(status="error", error=f"Path does not exist: {abs_path}")

        try:
            with open(abs_path, "r", encoding="utf-8", errors="replace") as f:
                content = f.read()
        except Exception as e:
            return ToolResult(status="error", error=f"Failed to read file: {e}")

        if old_string not in content:
            # Fallback: normalize quotes/dashes (length-preserving) to locate match
            norm_content = _normalize_quotes_dashes(content)
            norm_old = _normalize_quotes_dashes(old_string)
            if norm_old and norm_old in norm_content:
                # Find all match positions in normalized content
                matches = []
                start = 0
                while True:
                    idx = norm_content.find(norm_old, start)
                    if idx < 0:
                        break
                    matches.append(idx)
                    start = idx + len(norm_old)
                if len(matches) == 1 or replace_all:
                    # Apply replacements in original content at the same positions
                    new_content = content
                    if replace_all:
                        # Replace from right to left to keep positions stable
                        for idx in reversed(matches):
                            new_content = new_content[:idx] + new_string + new_content[idx + len(norm_old):]
                    else:
                        idx = matches[0]
                        new_content = new_content[:idx] + new_string + new_content[idx + len(norm_old):]
                    try:
                        with open(abs_path, "w", encoding="utf-8", errors="replace") as f:
                            f.write(new_content)
                    except Exception as e:
                        return ToolResult(status="error", error=f"Failed to write file: {e}")
                    return ToolResult(
                        status="success",
                        data={
                            "filePath": str(abs_path),
                            "note": "applied with normalized quotes/dashes fallback (matched by punctuation normalization)",
                            "replaceAll": replace_all,
                            "replacements": len(matches) if replace_all else 1,
                        },
                    )
                else:
                    hint = _hint_near_old_string(content, old_string)
                    return ToolResult(
                        status="error",
                        error=f"String not found exactly; after normalizing quotes/dashes found {len(matches)} matches (need unique or replaceAll).{hint}",
                    )
            hint = _hint_near_old_string(content, old_string)
            return ToolResult(
                status="error",
                error=f"String not found in file (tried quote/dash normalization).{hint}",
            )

        if replace_all:
            new_content = content.replace(old_string, new_string)
        else:
            new_content = content.replace(old_string, new_string, 1)

        try:
            with open(abs_path, "w", encoding="utf-8", errors="replace") as f:
                f.write(new_content)
        except Exception as e:
            return ToolResult(status="error", error=f"Failed to write file: {e}")

        return ToolResult(
            status="success",
            data={
                "filePath": str(abs_path),
                "oldString": old_string,
                "newString": new_string,
                "replaceAll": replace_all,
                "charsAffected": len(old_string),
            },
        )
