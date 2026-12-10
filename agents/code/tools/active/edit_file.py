import os
from typing import Dict, Any
from ..base import Tool, resolve_path, python_syntax_error


def _normalize_quotes_dashes(s: str) -> str:
    repl = {
        "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u00ab": '"', "\u00bb": '"',
        "\u2018": "'", "\u2019": "'", "\u201a": "'",
        "\u2013": "-", "\u2014": "-", "\u2212": "-",
    }
    return "".join(repl.get(ch, ch) for ch in s)


def _hint_near_old_string(content: str, old_string: str) -> str:
    first_line = old_string.splitlines()[0] if old_string else ""
    if not first_line or len(first_line.strip()) < 3:
        return ""
    lines = content.splitlines()
    for i, line in enumerate(lines):
        if first_line.strip()[:40] in line:
            start = max(0, i - 2)
            end = min(len(lines), i + 4)
            snippet = "\n".join(f"{j+1}: {lines[j]}" for j in range(start, end))
            return f" Hint near: {snippet[:500]}"
    return ""


class EditFileTool(Tool):
    name = "edit_file"
    description = "Replaces a specific text fragment in a file (like IDE editing). oldString must be unique, otherwise use replace_all."
    parameters = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Path to a file. Can be absolute to edit any file on the system, or relative to the project root."},
            "old_string": {"type": "string", "description": "Text to replace (must match exactly)"},
            "new_string": {"type": "string", "description": "New text"},
            "replace_all": {"type": "boolean", "default": False, "description": "Replace all occurrences of old_string"}
        },
        "required": ["path", "old_string", "new_string"]
    }

    def __init__(self, project_path: str):
        self.project_path = project_path

    def execute(self, path: str, old_string: str, new_string: str, replace_all: bool = False) -> Dict[str, Any]:
        full_path = resolve_path(self.project_path, path)

        if not os.path.exists(full_path):
            return {"success": False, "error": f"File not found: {full_path}"}

        try:
            with open(full_path, 'r', encoding='utf-8') as f:
                content = f.read()

            count = content.count(old_string)
            if count == 0:
                norm_content = _normalize_quotes_dashes(content)
                norm_old = _normalize_quotes_dashes(old_string)
                if norm_old and norm_old in norm_content:
                    matches = []
                    start = 0
                    while True:
                        idx = norm_content.find(norm_old, start)
                        if idx < 0:
                            break
                        matches.append(idx)
                        start = idx + len(norm_old)
                    if len(matches) == 1 or replace_all:
                        if replace_all:
                            new_content = content
                            for idx in reversed(matches):
                                new_content = new_content[:idx] + new_string + new_content[idx + len(norm_old):]
                        else:
                            idx = matches[0]
                            new_content = content[:idx] + new_string + new_content[idx + len(norm_old):]
                        with open(full_path, 'w', encoding='utf-8') as f:
                            f.write(new_content)
                        result = {"success": True, "path": full_path, "replacements": len(matches) if replace_all else 1, "note": "applied with normalized quotes/dashes fallback"}
                        syntax_error = python_syntax_error(full_path)
                        if syntax_error:
                            result["syntax_ok"] = False
                            result["warning"] = f"Edit applied but file no longer parses as Python: {syntax_error}"
                        return result
                    else:
                        return {"success": False, "error": f"old_string not found exactly; after quote/dash normalization found {len(matches)} matches. Be more specific or use replace_all." + _hint_near_old_string(content, old_string)}
                return {"success": False, "error": "old_string not found in file (tried quote/dash normalization)." + _hint_near_old_string(content, old_string)}

            if not replace_all and count > 1:
                return {"success": False, "error": f"old_string is not unique ({count} occurrences found). Be more specific or enable replace_all."}

            new_content = content.replace(old_string, new_string, -1 if replace_all else 1)
            with open(full_path, 'w', encoding='utf-8') as f:
                f.write(new_content)

            result = {
                "success": True,
                "path": full_path,
                "replacements": count if replace_all else 1,
                "bytes_written": len(new_content.encode('utf-8')),
            }
            syntax_error = python_syntax_error(full_path)
            if syntax_error:
                result["syntax_ok"] = False
                result["warning"] = (
                    f"Edit was applied but the file no longer parses as Python: "
                    f"{syntax_error}. Fix it before continuing."
                )
            return result
        except Exception as e:
            return {"success": False, "error": str(e)}
