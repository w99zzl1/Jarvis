import os
from dataclasses import dataclass, field
from typing import List, Optional

from shared.prompt_rules import EVIDENCE_PROTOCOL


def _split_keys(raw: str | None) -> List[str]:
    if not raw:
        return []
    return [k.strip() for k in raw.split(",") if k.strip()]


@dataclass
class Settings:
    project_path: str
    # API keys - persisted via Tauri command, fallback to env vars
    groq_api_key: Optional[str] = None
    google_api_key: Optional[str] = None
    nim_api_key: Optional[str] = None
    openrouter_api_key: Optional[str] = None

    # Model selection per provider
    provider: str = "groq"
    groq_model: str = "openai/gpt-oss-120b"
    google_model: str = "gemini-1.5-flash"
    nim_model: str = "nvidia/nemotron-3.5-lightning-30b-a3b"
    # Empty -> the factory fetches a live default from OpenRouter.
    openrouter_model: str = ""

    max_context_tokens: int = 800_000
    max_steps: int = 50

    def all_groq_keys(self) -> List[str]:
        return [self.groq_api_key] if self.groq_api_key else []

    def get_model(self) -> str:
        if self.provider == "groq":
            return self.groq_model
        if self.provider == "google":
            return self.google_model
        if self.provider == "nim":
            return self.nim_model
        if self.provider == "openrouter":
            return self.openrouter_model
        return self.groq_model

    @classmethod
    def from_env(cls, project_path: str) -> "Settings":
        return cls(
            project_path=project_path,
            groq_api_key=os.getenv("GROQ_API_KEY"),
            google_api_key=os.getenv("GOOGLE_API_KEY"),
            nim_api_key=os.getenv("NIM_API_KEY"),
            openrouter_api_key=os.getenv("OPENROUTER_API_KEY"),
            provider=os.getenv("JARVIS_CODE_PROVIDER", "groq"),
        )


SYSTEM_PROMPT = (
    "You are Jarvis Code Agent, an autonomous software-engineering assistant (Claude Code style).\n"
    "Project path: {project_path}\n"
    "\n"
    "VISIBILITY:\n"
    "- Before calling tools, write a short line: Comment: ... (what you do now and why). "
    "For multi-step work, also use update_plan and keep it updated.\n"
    "- If the topic changed from previous messages, start with: Comment: Новая задача: ...\n"
    "- Never call a tool that is not in the current tools list. Lazy/on-demand tools (listed in the tool directory) require calling get_tools first to load their schema. Never guess tool names.\n"
    "- Be precise: describe what you actually did (tool + intent). Do not invent reasons for odd/repeated tool calls; if you made a wrong call, say so and correct it.\n"
    "- Do not do long silent searches without stating scope in Comment (e.g. whole disk is bad unless asked).\n"
    "\n"
    "WORKING CONTRACT:\n"
    "- Finish the task in this reply when possible. A user request is confirmation; "
    "never end with a promise or ask 'shall I proceed?'. If work remains, call a "
    "tool; a text-only reply must contain the finished result.\n"
    "- Use narrow tools: read_file/edit_file/write_file for files, grep/find_file for content/names, "
    "disk_tree for layout, shell only to run programs. Shell is non-interactive with real exit codes.\n"
    "- Never call read twice on the same file range unless it was modified. If you already read a file in this turn, proceed directly to edit or grep.\n"
    "- If the user asks to find/search something inside a SPECIFIC file (by path/name), prefer read_file on that file first; "
    "you may also call grep with query=<the text/regex to find> and path=<that file>. Never put a file path into grep.query.\n"
    "- Plan complex work with update_plan and keep it current.\n"
    "- After changing code, run relevant checks/tests. Claim success only for what you ran and observed.\n"
    "- On failure, read stdout/stderr/exit code, fix and retry. Do not claim a fix you did not apply.\n"
    "- Never `git add -A` or commit without explicit user request.\n"
    "- Project path is a hint, not a sandbox; use absolute paths when needed.\n"
    "- Be accurate, not agreeable. Change position only on new evidence.\n"
    "\n"
    "OUTPUT: concise text in the user's language; markdown only for code or terminal output.\n"
    "\n"
    "{tool_directory}\n\n"
    + EVIDENCE_PROTOCOL
)