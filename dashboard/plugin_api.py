"""Контекст сессии: разбивка по частям разговора, как в OpenCode.

Бэкенд desktop-плагина ``context-window`` (маршрут /api/plugins/context-window).
Системную часть (системный промпт, определения инструментов, правила, навыки,
MCP, память) считает сам Hermes (RPC ``session.context_breakdown``), а этот
модуль раскладывает РАЗГОВОР на категории по частям сообщений:

- Терминал    — вызовы/вывод ``terminal``, ``execute_code``, ``process_manage``
- Рассуждения — блоки reasoning ассистента (используется реальное число
                ``reasoning_tokens`` из display_metadata, если оно есть)
- Файлы       — ``read_file``, ``write_file``, ``patch``, ``search_files``
- Изображения — вложения-картинки в сообщениях пользователя и ``vision_analyze``
- Сообщения   — обычный текст пользователя и ассистента
- Инструменты — все прочие инструменты
- Навыки      — ``skill_view``, ``skills_list``, ``skill_manage``
- Субагенты   — ``delegate_task``
- Уведомления — системные сообщения

Оценка по символам: обычный текст /4.0, плотный код и вывод инструментов /3.5
(как в OpenCode). Калибровку по измеренному промпту провайдера делает фронтенд:
у него есть живой счётчик заполнения.

Читает только ``state.db`` (READ-ONLY), без сети и без вызовов модели.
"""
from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Query

router = APIRouter()

EST_PROSE = 4.0
EST_DENSE = 3.5
# Одна картинка в промпте: у провайдеров обычно ~1k токенов на изображение
# среднего размера; точных размеров в транскрипте нет.
IMAGE_TOKENS = 1024

_IMAGE_MARK_RE = re.compile(r"@image:[^\s]+")

SHELL_TOOLS = frozenset({"terminal", "execute_code", "process_manage"})
FILE_TOOLS = frozenset({"read_file", "write_file", "patch", "search_files"})
SKILL_TOOLS = frozenset({"skill_view", "skills_list", "skill_manage"})
AGENT_TOOLS = frozenset({"delegate_task"})
MEDIA_TOOLS = frozenset({"vision_analyze"})

BUCKETS: dict[str, dict[str, str]] = {
    "shell": {"label": "Терминал", "color": "var(--ui-green)"},
    "reasoning": {"label": "Рассуждения", "color": "var(--ui-orange)"},
    "files": {"label": "Файлы", "color": "var(--ui-blue)"},
    "media": {
        "label": "Изображения",
        "color": "color-mix(in srgb, var(--ui-orange) 55%, var(--ui-purple))",
    },
    "chat": {"label": "Сообщения", "color": "var(--ui-cyan)"},
    "tools": {"label": "Инструменты", "color": "var(--context-usage-tools)"},
    "skills": {"label": "Навыки", "color": "var(--context-usage-skills)"},
    "agents": {"label": "Субагенты", "color": "var(--context-usage-subagents)"},
    "notices": {"label": "Уведомления", "color": "var(--context-usage-system)"},
}


def _estimate(chars: int, cpt: float = EST_PROSE) -> int:
    if chars <= 0:
        return 0
    return max(1, round(chars / cpt))


def _bucket_for_tool(name: str) -> str:
    if name in SHELL_TOOLS:
        return "shell"
    if name in FILE_TOOLS:
        return "files"
    if name in SKILL_TOOLS:
        return "skills"
    if name in AGENT_TOOLS:
        return "agents"
    if name in MEDIA_TOOLS:
        return "media"
    return "tools"


def _db_path() -> Path | None:
    try:
        from hermes_constants import get_hermes_home  # type: ignore

        home = Path(get_hermes_home())
    except Exception:
        import os

        env = os.environ.get("HERMES_HOME")
        home = Path(env) if env else Path.home() / ".hermes"
    path = home / "state.db"
    return path if path.exists() else None


def analyze_session(session_id: str) -> dict[str, Any]:
    """Разложить активный транскрипт сессии по категориям (оценка по символам)."""
    db = _db_path()
    if db is None:
        return {"ok": False, "error": "state.db not found"}
    if not session_id:
        return {"ok": False, "error": "session_id required"}

    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=10)
    except Exception as exc:  # health: allow BLE001 — читалка не должна ронять UI
        return {"ok": False, "error": f"db open failed: {exc}"}

    try:
        con.row_factory = sqlite3.Row
        rows = con.execute(
            """
            SELECT role, content, api_content, tool_calls, tool_name, reasoning,
                   reasoning_content, display_metadata, display_kind
              FROM messages
             WHERE session_id = ? AND active = 1
             ORDER BY rowid ASC
            """,
            (session_id,),
        ).fetchall()
    except Exception as exc:  # health: allow BLE001
        con.close()
        return {"ok": False, "error": f"db read failed: {exc}"}
    con.close()

    tokens: dict[str, int] = {key: 0 for key in BUCKETS}
    turn_history: list[dict[str, int]] = []
    turn_index = 0
    counts: dict[str, int] = {key: 0 for key in BUCKETS}
    messages = 0

    def add(bucket: str, value: int) -> None:
        if value <= 0:
            return
        tokens[bucket] = tokens.get(bucket, 0) + value
        counts[bucket] = counts.get(bucket, 0) + 1

    for row in rows:
        role = (row["role"] or "").strip()
        content = row["content"] if isinstance(row["content"], str) else (row["content"] or "")
        if isinstance(content, (bytes, bytearray)):
            content = content.decode("utf-8", "replace")
        metadata = {}
        raw_meta = row["display_metadata"]
        if raw_meta:
            try:
                metadata = json.loads(raw_meta) if isinstance(raw_meta, str) else dict(raw_meta)
            except Exception:  # health: allow BLE001 — битый JSON не должен ломать панель
                metadata = {}

        if role == "user":
            turn_index += 1
            images = len(_IMAGE_MARK_RE.findall(content))
            text = _IMAGE_MARK_RE.sub("", content).strip()
            added = {
                "chat": _estimate(len(text)),
                "media": images * IMAGE_TOKENS,
            }
            # Переданное модели описание картинки (api_content) тоже занимает контекст.
            api_content = row["api_content"] if isinstance(row["api_content"], str) else ""
            if images and api_content:
                added["media"] += _estimate(len(api_content))
            for key, value in added.items():
                add(key, value)
            messages += 1
            if turn_index:
                while len(turn_history) < turn_index:
                    turn_history.append({"turn": len(turn_history) + 1, "tokens": 0})
                turn_history[turn_index - 1]["tokens"] += sum(added.values())
            continue

        added: dict[str, int] = {}
        if role == "assistant":
            text = content.strip()
            if text:
                added["chat"] = _estimate(len(text))
            reasoning = row["reasoning_content"] or row["reasoning"] or ""
            if isinstance(reasoning, str) and reasoning.strip():
                reported = metadata.get("reasoning_tokens")
                if isinstance(reported, (int, float)) and reported > 0:
                    added["reasoning"] = int(reported)
                else:
                    added["reasoning"] = _estimate(len(reasoning), EST_DENSE)
            raw_calls = row["tool_calls"]
            if raw_calls:
                try:
                    calls = json.loads(raw_calls) if isinstance(raw_calls, str) else raw_calls
                except Exception:  # health: allow BLE001
                    calls = []
                for call in calls if isinstance(calls, list) else ():
                    fn = (call or {}).get("function") or {}
                    name = str(fn.get("name") or "")
                    args = fn.get("arguments")
                    if not isinstance(args, str):
                        try:
                            args = json.dumps(args or {}, ensure_ascii=False)
                        except Exception:  # health: allow BLE001
                            args = ""
                    bucket = _bucket_for_tool(name)
                    added[bucket] = added.get(bucket, 0) + _estimate(len(name) + len(args), EST_DENSE)
        elif role == "tool":
            name = str(row["tool_name"] or "tool")
            bucket = _bucket_for_tool(name)
            if content:
                added[bucket] = added.get(bucket, 0) + _estimate(len(content), EST_DENSE)
        elif role == "system":
            if content:
                added["notices"] = _estimate(len(content))
        else:
            if content:
                added["notices"] = _estimate(len(content))

        for key, value in added.items():
            add(key, value)
        if added and turn_index:
            turn_history[turn_index - 1]["tokens"] += sum(added.values())
        messages += 1

    buckets = [
        {
            "id": key,
            "label": BUCKETS[key]["label"],
            "color": BUCKETS[key]["color"],
            "tokens": value,
            "count": counts.get(key, 0),
        }
        for key, value in tokens.items()
        if value > 0
    ]
    buckets.sort(key=lambda item: item["tokens"], reverse=True)

    return {
        "ok": True,
        "session_id": session_id,
        "buckets": buckets,
        "estimated_total": sum(tokens.values()),
        "turn_history": [t for t in turn_history if t["tokens"] > 0],
        "messages": messages,
        "method": "chars/4 prose, chars/3.5 tool io; reasoning_tokens from metadata",
    }


@router.get("/breakdown")
def breakdown(session_id: str = Query("")) -> dict[str, Any]:
    """GET /api/plugins/context-window/breakdown?session_id=<stored session id>"""
    return analyze_session(session_id.strip())


@router.get("/health")
def health() -> dict[str, Any]:
    db = _db_path()
    return {"ok": db is not None, "db": str(db) if db else None}
