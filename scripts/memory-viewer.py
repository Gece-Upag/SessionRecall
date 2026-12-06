#!/usr/bin/env python3
"""SessionRecall read-only SQLite memory viewer.

The viewer never creates, migrates, edits, exports, or contacts a network.  It
opens an existing database with SQLite's ``mode=ro`` URI and enables
``PRAGMA query_only``.  Data access and paging live outside the Tk callbacks so
the same behavior can be checked without a display.
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from pathlib import Path
from typing import Any, Mapping, Sequence

try:  # Keep --help usable on a Python build without Tk.
    import tkinter as tk
    from tkinter import filedialog, messagebox, ttk
    from tkinter.scrolledtext import ScrolledText
except ImportError:  # pragma: no cover - depends on the interpreter build
    tk = None
    ttk = None
    filedialog = None
    messagebox = None
    ScrolledText = None

APP_TITLE = "SessionRecall 记忆查看器（只读）"
PROJECT_SCOPE = "（项目主稿）"
DEFAULT_PAGE_SIZE = 50
DEFAULT_BODY_PAGE_CHARS = 32000
TYPE_LABELS = ("草稿历史", "资源", "交接", "归档证据", "规则", "关系", "分派")

SCHEMA_TABLES = {
    "projects", "tasks", "bindings", "revisions", "archive_watermarks", "events",
    "resources", "handoffs", "receipts", "rule_proposals", "rule_revisions", "active_rules",
}
# v3 relations, v4 embeddings, v5 handoff attempts. Older databases keep working;
# the viewer does not render embeddings, but must not reject a newer store.
SCHEMA_TABLES_V3 = SCHEMA_TABLES | {"relations"}
SCHEMA_TABLES_V4 = SCHEMA_TABLES_V3 | {"embeddings"}
SCHEMA_TABLES_V5 = SCHEMA_TABLES_V4 | {"handoff_attempts"}
SCHEMA_TABLES_V6 = SCHEMA_TABLES_V5 | {"task_dispatches", "dispatch_batches"}


def resolve_database(
    explicit: str | None,
    environ: Mapping[str, str] | None = None,
    home: Path | None = None,
) -> Path:
    """Resolve the database path: --db, then SESSIONRECALL_DATA_DIR, then ~/.sessionrecall."""
    env = os.environ if environ is None else environ
    if explicit:
        return Path(explicit).expanduser()
    configured = env.get("SESSIONRECALL_DATA_DIR")
    if configured:
        return Path(configured).expanduser() / "memory.sqlite"
    return (home or Path.home()) / ".sessionrecall" / "memory.sqlite"


def schema_version(connection: sqlite3.Connection) -> int:
    row = connection.execute("PRAGMA user_version").fetchone()
    return int(row[0]) if row is not None else 0


def table_columns(connection: sqlite3.Connection, table: str) -> set[str]:
    return {str(row[1]) for row in connection.execute(f"PRAGMA table_info({table})")}


def open_readonly(path: Path) -> sqlite3.Connection:
    """Open an existing SessionRecall SQLite file without any write capability."""
    path = Path(path).expanduser()
    if not path.exists():
        raise FileNotFoundError(f"数据库不存在：{path}")
    if not path.is_file():
        raise ValueError(f"不是文件：{path}")
    uri = path.resolve().as_uri() + "?mode=ro"
    connection = sqlite3.connect(uri, uri=True)
    try:
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA trusted_schema=OFF")
        connection.execute("PRAGMA query_only=ON")
        connection.execute("PRAGMA busy_timeout=2000")
        version = schema_version(connection)
        if version not in (1, 2, 3, 4, 5, 6):
            raise ValueError(f"不支持的 SessionRecall schema 版本：{version}（仅支持 1–6）")
        tables = {
            str(row[0]) for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")
        }
        required = (SCHEMA_TABLES if version < 3 else SCHEMA_TABLES_V3 if version == 3
                    else SCHEMA_TABLES_V4 if version == 4 else SCHEMA_TABLES_V5 if version == 5
                    else SCHEMA_TABLES_V6)
        missing = required - tables
        if missing:
            raise ValueError("不是可识别的 SessionRecall 数据库，缺少表：" + ", ".join(sorted(missing)))
    except Exception:
        connection.close()
        raise
    return connection


def _filter_clause(columns: Sequence[str], query: str) -> tuple[str, list[Any]]:
    text = (query or "").strip()
    if not text:
        return "1", []
    predicates = [f"instr(lower(CAST({column} AS TEXT)), lower(?)) > 0" for column in columns]
    return "(" + " OR ".join(predicates) + ")", [text] * len(predicates)


def _page(
    connection: sqlite3.Connection,
    count_sql: str,
    count_params: Sequence[Any],
    select_sql: str,
    select_params: Sequence[Any],
    offset: int,
    limit: int,
) -> dict[str, Any]:
    total = int(connection.execute(count_sql, list(count_params)).fetchone()[0])
    offset = max(0, int(offset))
    limit = max(1, min(int(limit), 500))
    rows = connection.execute(
        select_sql + " LIMIT ? OFFSET ?", [*select_params, limit, offset]
    ).fetchall()
    items = [dict(row) for row in rows]
    next_offset = offset + len(items) if offset + len(items) < total else None
    return {
        "items": items, "total": total, "offset": offset,
        "limit": limit, "next": next_offset,
    }


def pretty_json(text: str | None) -> str:
    """Decode internal JSON escapes for display, or return the original text."""
    if not text:
        return ""
    try:
        return json.dumps(json.loads(text), ensure_ascii=False, indent=2)
    except (TypeError, ValueError):
        return text


def format_bytes(value: Any) -> str:
    if not isinstance(value, int):
        return "—"
    if value < 1024:
        return f"{value} B"
    if value < 1024 * 1024:
        return f"{value / 1024:.1f} KiB"
    return f"{value / (1024 * 1024):.1f} MiB"


class ViewerModel:
    """Read-only queries and paging separated from Tk widgets."""

    def __init__(self, path: Path):
        self.path = Path(path).expanduser().resolve()
        self.connection = open_readonly(self.path)
        self.schema_version = schema_version(self.connection)
        self.resource_columns = table_columns(self.connection, "resources")
        self.resources_v2 = "writer" in self.resource_columns

    def close(self) -> None:
        self.connection.close()

    def projects(self) -> list[dict[str, Any]]:
        return [dict(row) for row in self.connection.execute(
            "SELECT id,root,current_revision FROM projects ORDER BY id")]

    def tasks(self, project: str) -> list[dict[str, Any]]:
        return [dict(row) for row in self.connection.execute(
            "SELECT id,current_revision FROM tasks WHERE project=? ORDER BY id", (project,))]

    # ---- drafts ---------------------------------------------------------
    def revisions(
        self, project: str, task: str | None, offset: int, limit: int, query: str = ""
    ) -> dict[str, Any]:
        scope = "task IS NULL" if task is None else "task=?"
        params: list[Any] = [project] + ([] if task is None else [task])
        predicate, filter_params = _filter_clause(("id", "body", "session"), query)
        where = f"project=? AND {scope} AND {predicate}"
        page = _page(
            self.connection,
            f"SELECT count(*) FROM revisions WHERE {where}",
            [*params, *filter_params],
            "SELECT id,parent,session,created,length(CAST(body AS BLOB)) AS bytes,"
            "substr(body,1,240) AS preview FROM revisions "
            f"WHERE {where} ORDER BY created DESC,id DESC",
            [*params, *filter_params], offset, limit,
        )
        if task is None:
            current_row = self.connection.execute(
                "SELECT current_revision FROM projects WHERE id=?", (project,)
            ).fetchone()
        else:
            current_row = self.connection.execute(
                "SELECT current_revision FROM tasks WHERE project=? AND id=?", (project, task)
            ).fetchone()
        current = current_row[0] if current_row is not None else None
        for item in page["items"]:
            item["current"] = item["id"] == current
        return page

    def revision_detail(self, revision_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT r.*, CASE WHEN "
            "(r.task IS NULL AND EXISTS(SELECT 1 FROM projects p "
            " WHERE p.id=r.project AND p.current_revision=r.id)) OR "
            "(r.task IS NOT NULL AND EXISTS(SELECT 1 FROM tasks t "
            " WHERE t.project=r.project AND t.id=r.task AND t.current_revision=r.id)) "
            "THEN 1 ELSE 0 END AS is_current FROM revisions r WHERE r.id=?",
            (revision_id,),
        ).fetchone()
        return dict(row) if row is not None else None

    # ---- resources ------------------------------------------------------
    def _resource_scope(self, project: str, task: str | None) -> tuple[str, list[Any]]:
        if task is None:
            return "r.project=? AND r.task IS NULL", [project]
        return "r.project=? AND (r.task IS NULL OR r.task=?)", [project, task]

    def _resource_extra(self) -> str:
        if self.resources_v2:
            return (
                "r.parent,r.withdrawn_at,r.withdrawn_by,r.writer,r.source_session,"
                "r.source_evidence_id,r.possible_duplicate_of,"
                "EXISTS(SELECT 1 FROM resources c WHERE c.parent=r.id) AS has_successor"
            )
        return (
            "NULL AS parent,NULL AS withdrawn_at,NULL AS withdrawn_by,NULL AS writer,"
            "NULL AS source_session,NULL AS source_evidence_id,NULL AS possible_duplicate_of,"
            "0 AS has_successor"
        )

    def resources(
        self, project: str, task: str | None, offset: int, limit: int, query: str = ""
    ) -> dict[str, Any]:
        scope, scope_params = self._resource_scope(project, task)
        predicate, filter_params = _filter_clause(("r.id", "r.label", "r.body"), query)
        where = f"{scope} AND {predicate}"
        select = (
            "SELECT r.id,r.label,r.created,r.task,length(CAST(r.body AS BLOB)) AS bytes,"
            "length(r.body) AS chars,substr(r.body,1,240) AS preview,"
            f"{self._resource_extra()} FROM resources r"
        )
        page = _page(
            self.connection,
            f"SELECT count(*) FROM resources r WHERE {where}",
            [*scope_params, *filter_params],
            f"{select} WHERE {where} ORDER BY r.created DESC,r.id DESC",
            [*scope_params, *filter_params], offset, limit,
        )
        for item in page["items"]:
            item["state"] = (
                "已作废" if item["withdrawn_at"] else
                "已被后继取代" if item["has_successor"] else "活动"
            )
        return page

    def resource_detail(self, resource_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT r.id,r.label,r.created,r.task,length(CAST(r.body AS BLOB)) AS bytes,"
            "length(r.body) AS chars,"
            f"{self._resource_extra()} FROM resources r WHERE r.id=?", (resource_id,)
        ).fetchone()
        if row is None:
            return None
        item = dict(row)
        item["state"] = (
            "已作废" if item["withdrawn_at"] else
            "已被后继取代" if item["has_successor"] else "活动"
        )
        item["legacy"] = item.get("writer") is None
        return item

    def resource_body_page(
        self, resource_id: str, offset: int, chars: int = DEFAULT_BODY_PAGE_CHARS
    ) -> dict[str, Any]:
        total_row = self.connection.execute(
            "SELECT length(body),length(CAST(body AS BLOB)) FROM resources WHERE id=?",
            (resource_id,),
        ).fetchone()
        total_chars = int(total_row[0]) if total_row and total_row[0] is not None else 0
        total_bytes = int(total_row[1]) if total_row and total_row[1] is not None else 0
        offset = max(0, min(int(offset), total_chars))
        chars = max(1, min(int(chars), 200000))
        row = self.connection.execute(
            "SELECT substr(body,?,?) FROM resources WHERE id=?", (offset + 1, chars, resource_id)
        ).fetchone()
        text = row[0] if row is not None and row[0] is not None else ""
        next_offset = offset + len(text) if offset + len(text) < total_chars else None
        return {
            "text": text, "offset": offset, "chars": len(text),
            "total_chars": total_chars, "total_bytes": total_bytes, "next": next_offset,
        }

    # ---- handoffs -------------------------------------------------------
    def handoffs(
        self, project: str, task: str | None, offset: int, limit: int, query: str = ""
    ) -> dict[str, Any]:
        predicate, filter_params = _filter_clause(("id", "revision", "evidence_ids", "created"), query)
        task_sql = "" if task is None else " AND task=?"
        params = [project] + ([] if task is None else [task])
        where = f"project=?{task_sql} AND {predicate}"
        return _page(
            self.connection,
            f"SELECT count(*) FROM handoffs WHERE {where}",
            [*params, *filter_params],
            "SELECT id,revision,host,session,end_seq,evidence_ids,created FROM handoffs "
            f"WHERE {where} ORDER BY created DESC,id DESC",
            [*params, *filter_params], offset, limit,
        )

    def handoff_detail(self, handoff_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT * FROM handoffs WHERE id=?", (handoff_id,)
        ).fetchone()
        return dict(row) if row is not None else None

    # ---- archived events -------------------------------------------------
    def events(
        self, project: str, task: str | None, offset: int, limit: int, query: str = ""
    ) -> dict[str, Any]:
        task_sql = "" if task is None else " AND b.task=?"
        params: list[Any] = [project] + ([] if task is None else [task])
        predicate, filter_params = _filter_clause(
            ("e.id", "e.type", "e.session", "e.searchable"), query)
        where = f"b.project=?{task_sql} AND {predicate}"
        count_sql = f"SELECT count(*) FROM events e JOIN bindings b USING(host,session) WHERE {where}"
        select_sql = (
            "SELECT e.id,e.host,e.session,e.seq,e.type,e.observed_at,e.inherited,"
            "e.completeness,length(CAST(e.body AS BLOB)) AS bytes,"
            "length(CAST(COALESCE(e.original,'') AS BLOB)) AS original_bytes,"
            "substr(e.searchable,1,240) AS preview FROM events e "
            f"JOIN bindings b USING(host,session) WHERE {where} "
            "ORDER BY e.observed_at DESC,e.seq DESC"
        )
        return _page(
            self.connection, count_sql, [*params, *filter_params],
            select_sql, [*params, *filter_params], offset, limit,
        )

    def event_detail(self, event_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT e.id,e.host,e.session,e.seq,e.type,e.observed_at,e.inherited,"
            "e.completeness,length(e.body) AS body_chars,length(e.original) AS original_chars,"
            "length(CAST(e.body AS BLOB)) AS body_bytes,"
            "length(CAST(e.original AS BLOB)) AS original_bytes,"
            "CASE WHEN e.original IS NULL THEN 0 ELSE 1 END AS has_original "
            "FROM events e WHERE e.id=?", (event_id,)
        ).fetchone()
        return dict(row) if row is not None else None

    def event_body_page(
        self, event_id: str, field: str, offset: int, chars: int = DEFAULT_BODY_PAGE_CHARS
    ) -> dict[str, Any]:
        if field not in ("body", "original"):
            raise ValueError("未知的事件字段")
        total_row = self.connection.execute(
            f"SELECT length({field}),length(CAST({field} AS BLOB)) FROM events WHERE id=?",
            (event_id,),
        ).fetchone()
        total_chars = int(total_row[0]) if total_row and total_row[0] is not None else 0
        total_bytes = int(total_row[1]) if total_row and total_row[1] is not None else 0
        offset = max(0, min(int(offset), total_chars))
        chars = max(1, min(int(chars), 200000))
        row = self.connection.execute(
            f"SELECT substr(COALESCE({field},''),?,?) FROM events WHERE id=?",
            (offset + 1, chars, event_id),
        ).fetchone()
        text = row[0] if row is not None and row[0] is not None else ""
        next_offset = offset + len(text) if offset + len(text) < total_chars else None
        return {
            "text": text, "offset": offset, "chars": len(text),
            "total_chars": total_chars, "total_bytes": total_bytes, "next": next_offset,
        }

    # ---- rules ----------------------------------------------------------
    def rules(
        self, project: str, offset: int, limit: int, query: str = ""
    ) -> dict[str, Any]:
        scope = f"project:{project}"
        text = (query or "").strip()
        cte = """
            WITH items AS (
              SELECT '已生效' AS kind, r.scope AS scope, r.id AS id, r.approved_at AS created,
                     substr(r.body,1,240) AS preview, r.body AS body
              FROM active_rules a JOIN rule_revisions r ON a.revision=r.id
              WHERE r.scope IN ('global',?)
              UNION ALL
              SELECT CASE WHEN rr.id IS NULL THEN '待审批' ELSE '已审批（历史）' END AS kind,
                     p.scope, p.id, p.created, substr(p.body,1,240), p.body
              FROM rule_proposals p LEFT JOIN rule_revisions rr ON rr.proposal=p.id
              WHERE p.scope IN ('global',?)
            )
        """
        predicate = "1"
        filter_params: list[Any] = []
        if text:
            predicate = ("(instr(lower(id),lower(?))>0 OR instr(lower(scope),lower(?))>0 "
                         "OR instr(lower(body),lower(?))>0)")
            filter_params = [text, text, text]
        count_sql = f"{cte} SELECT count(*) FROM items WHERE {predicate}"
        select_sql = (
            f"{cte} SELECT kind,scope,id,created,preview,length(CAST(body AS BLOB)) AS bytes "
            f"FROM items WHERE {predicate} "
            "ORDER BY CASE kind WHEN '已生效' THEN 0 WHEN '待审批' THEN 1 ELSE 2 END,"
            " created DESC,id DESC"
        )
        params = [scope, scope, *filter_params]
        return _page(
            self.connection, count_sql, params, select_sql, params, offset, limit,
        )

    def rule_detail(self, kind: str, rule_id: str) -> dict[str, Any] | None:
        if kind == "已生效":
            row = self.connection.execute(
                "SELECT r.*,a.revision AS active_revision FROM active_rules a "
                "JOIN rule_revisions r ON a.revision=r.id WHERE r.id=?", (rule_id,)
            ).fetchone()
        else:
            row = self.connection.execute(
                "SELECT p.id,p.scope,p.expected,p.digest,p.source_session,p.created,"
                "COALESCE(rr.body,p.body) AS body,"
                "CASE WHEN rr.id IS NULL THEN '待审批' ELSE '已审批（历史）' END AS kind,"
                "rr.id AS revision_id,rr.approver,rr.approved_at "
                "FROM rule_proposals p LEFT JOIN rule_revisions rr ON rr.proposal=p.id "
                "WHERE p.id=?", (rule_id,)
            ).fetchone()
        return dict(row) if row is not None else None

    # ---- relations -------------------------------------------------------
    def relations(
        self, project: str, task: str | None, offset: int, limit: int, query: str = ""
    ) -> dict[str, Any]:
        where = ["r.project=?"]
        params: list[Any] = [project]
        if task is not None:
            where.append("r.task=?")
            params.append(task)
        text = (query or "").strip()
        if text:
            where.append(
                "(instr(lower(r.id),lower(?))>0 OR instr(lower(r.batch_id),lower(?))>0 "
                "OR instr(lower(r.type),lower(?))>0 OR instr(lower(r.status),lower(?))>0 "
                "OR instr(lower(r.reason),lower(?))>0 OR instr(lower(r.source_id),lower(?))>0 "
                "OR instr(lower(r.target_id),lower(?))>0)"
            )
            params.extend([text] * 7)
        predicate = " AND ".join(where)
        count_sql = f"SELECT count(*) FROM relations r WHERE {predicate}"
        select_sql = (
            "SELECT r.id,r.batch_id,r.type,r.status,r.source_id,r.target_id,r.reason,"
            "r.proposer,r.created,r.approver,r.approved_at,r.rejected_by,r.rejected_at,"
            "r.reject_reason,r.withdrawn_by,r.withdrawn_at "
            f"FROM relations r WHERE {predicate} "
            "ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END,"
            " r.created DESC,r.rowid DESC"
        )
        return _page(self.connection, count_sql, params, select_sql, params, offset, limit)

    def relation_detail(self, relation_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT * FROM relations WHERE id=?", (relation_id,)
        ).fetchone()
        return dict(row) if row is not None else None

    # ---- dispatches ------------------------------------------------------
    def dispatches(
        self, project: str, task: str | None, offset: int, limit: int, query: str = ""
    ) -> dict[str, Any]:
        where = ["project=?"]
        params: list[Any] = [project]
        if task is not None:
            where.append("task=?")
            params.append(task)
        text = (query or "").strip()
        if text:
            where.append("(instr(lower(id),lower(?))>0 OR instr(lower(task),lower(?))>0 "
                         "OR instr(lower(status),lower(?))>0 OR instr(lower(model),lower(?))>0 "
                         "OR instr(lower(role),lower(?))>0)")
            params.extend([text] * 5)
        predicate = " AND ".join(where)
        count_sql = f"SELECT count(*) FROM task_dispatches WHERE {predicate}"
        select_sql = ("SELECT * FROM task_dispatches WHERE " + predicate
                      + " ORDER BY created DESC,rowid DESC")
        return _page(self.connection, count_sql, params, select_sql, params, offset, limit)

    def dispatch_detail(self, dispatch_id: str) -> dict[str, Any] | None:
        row = self.connection.execute(
            "SELECT * FROM task_dispatches WHERE id=?", (dispatch_id,)
        ).fetchone()
        return dict(row) if row is not None else None


# ---------------------------------------------------------------------------
# Tk presentation.  All model access above is independent of widget callbacks.
# ---------------------------------------------------------------------------

class MemoryViewer:
    def __init__(
        self,
        root: Any,
        db_path: str | Path | None = None,
        page_size: int = DEFAULT_PAGE_SIZE,
        body_page_chars: int = DEFAULT_BODY_PAGE_CHARS,
        show_errors: bool = True,
    ):
        if tk is None or ttk is None:
            raise RuntimeError("此 Python 未安装 tkinter")
        self.root = root
        self.page_size = max(5, min(int(page_size), 500))
        self.body_page_chars = max(1000, min(int(body_page_chars), 200000))
        self.show_errors = show_errors
        self.model: ViewerModel | None = None
        self.last_error = ""
        self.rows: list[dict[str, Any]] = []
        self.offset = 0
        self.total = 0
        self.next_offset: int | None = None
        self.content_ctx: dict[str, Any] | None = None
        self.original_ctx: dict[str, Any] | None = None
        self._task_initialized = False
        self._build()
        self.root.protocol("WM_DELETE_WINDOW", self.close)
        if db_path is not None:
            self.open_database(db_path, notify=False)

    def _build(self) -> None:
        self.root.title(APP_TITLE)
        self.root.geometry("1240x780")
        self.root.minsize(900, 560)
        style = ttk.Style(self.root)
        for theme in ("vista", "clam", "default"):
            if theme in style.theme_names():
                style.theme_use(theme)
                break

        top = ttk.Frame(self.root, padding=(8, 6))
        top.pack(fill="x")
        self.path_label = ttk.Label(top, text="数据库：未打开", anchor="w")
        self.path_label.pack(side="left", fill="x", expand=True)
        self.schema_label = ttk.Label(top, text="schema：—")
        self.schema_label.pack(side="left", padx=(8, 8))
        ttk.Button(top, text="打开数据库…", command=self._choose_database).pack(side="right")
        ttk.Button(top, text="刷新", command=self._refresh_all).pack(side="right", padx=(0, 6))

        filters = ttk.Frame(self.root, padding=(8, 0, 8, 4))
        filters.pack(fill="x")
        ttk.Label(filters, text="项目").pack(side="left")
        self.project_var = tk.StringVar()
        self.project_combo = ttk.Combobox(filters, textvariable=self.project_var, state="readonly", width=18)
        self.project_combo.pack(side="left", padx=(3, 8))
        self.project_combo.bind("<<ComboboxSelected>>", lambda _event: self._project_changed())
        ttk.Label(filters, text="任务").pack(side="left")
        self.task_var = tk.StringVar(value=PROJECT_SCOPE)
        self.task_combo = ttk.Combobox(filters, textvariable=self.task_var, state="readonly", width=20)
        self.task_combo.pack(side="left", padx=(3, 8))
        self.task_combo.bind("<<ComboboxSelected>>", lambda _event: self._refresh_records(reset=True))
        ttk.Label(filters, text="类型").pack(side="left")
        self.type_var = tk.StringVar(value=TYPE_LABELS[0])
        self.type_combo = ttk.Combobox(filters, textvariable=self.type_var, state="readonly",
                                       values=TYPE_LABELS, width=10)
        self.type_combo.pack(side="left", padx=(3, 8))
        self.type_combo.bind("<<ComboboxSelected>>", lambda _event: self._refresh_records(reset=True))
        ttk.Label(filters, text="过滤（文本/名称/ID）").pack(side="left")
        self.filter_var = tk.StringVar()
        filter_entry = ttk.Entry(filters, textvariable=self.filter_var, width=28)
        filter_entry.pack(side="left", padx=(3, 6))
        filter_entry.bind("<Return>", lambda _event: self._refresh_records(reset=True))
        ttk.Button(filters, text="筛选", command=lambda: self._refresh_records(reset=True)).pack(side="left")

        self.notice = ttk.Label(
            self.root,
            text="只读查看器：不会创建、迁移、编辑或导出数据库。归档证据仅包含已交接写入 SQLite 的事件；"
                 "未交接的实时会话和未落盘内容不在本界面范围。项目级（项目主稿）视图下，交接和归档证据均显示全项目范围。",
            foreground="#555555", padding=(8, 0, 8, 4), wraplength=1180,
        )
        self.notice.pack(fill="x")

        paned = ttk.PanedWindow(self.root, orient="horizontal")
        paned.pack(fill="both", expand=True, padx=8, pady=(0, 4))
        left = ttk.Frame(paned)
        right = ttk.Frame(paned)
        paned.add(left, weight=2)
        paned.add(right, weight=5)

        list_frame = ttk.Frame(left)
        list_frame.pack(fill="both", expand=True)
        self.tree = ttk.Treeview(list_frame, columns=("记录", "摘要"), show="headings", selectmode="browse")
        self.tree.heading("记录", text="记录")
        self.tree.heading("摘要", text="摘要")
        self.tree.column("记录", width=220, anchor="w")
        self.tree.column("摘要", width=330, anchor="w")
        tree_scroll = ttk.Scrollbar(list_frame, orient="vertical", command=self.tree.yview)
        self.tree.configure(yscrollcommand=tree_scroll.set)
        self.tree.pack(side="left", fill="both", expand=True)
        tree_scroll.pack(side="right", fill="y")
        self.tree.bind("<<TreeviewSelect>>", self._on_select)

        pager = ttk.Frame(left)
        pager.pack(fill="x", pady=(4, 0))
        ttk.Button(pager, text="上一页", command=lambda: self._list_page(-1)).pack(side="left")
        ttk.Button(pager, text="下一页", command=lambda: self._list_page(1)).pack(side="left", padx=(4, 0))
        self.list_page_label = ttk.Label(pager, text="0 / 0")
        self.list_page_label.pack(side="left", padx=(8, 0))

        notebook = ttk.Notebook(right)
        notebook.pack(fill="both", expand=True)
        self.notebook = notebook
        detail_tab = ttk.Frame(notebook)
        content_tab = ttk.Frame(notebook)
        original_tab = ttk.Frame(notebook)
        notebook.add(detail_tab, text="详情")
        notebook.add(content_tab, text="正文/内容")
        notebook.add(original_tab, text="外置原文")

        self.detail_text = self._text_widget(detail_tab)
        self.content_text = self._text_widget(content_tab)
        content_controls = ttk.Frame(content_tab)
        content_controls.pack(fill="x")
        self.content_prev = ttk.Button(content_controls, text="正文上一页", command=lambda: self._page_content(-1))
        self.content_prev.pack(side="left")
        self.content_next = ttk.Button(content_controls, text="正文下一页", command=lambda: self._page_content(1))
        self.content_next.pack(side="left", padx=(4, 0))
        self.content_page_label = ttk.Label(content_controls, text="")
        self.content_page_label.pack(side="left", padx=(8, 0))

        self.original_text = self._text_widget(original_tab)
        original_controls = ttk.Frame(original_tab)
        original_controls.pack(fill="x")
        self.original_prev = ttk.Button(original_controls, text="原文上一页", command=lambda: self._page_original(-1))
        self.original_prev.pack(side="left")
        self.original_next = ttk.Button(original_controls, text="原文下一页", command=lambda: self._page_original(1))
        self.original_next.pack(side="left", padx=(4, 0))
        self.original_page_label = ttk.Label(original_controls, text="")
        self.original_page_label.pack(side="left", padx=(8, 0))

        self.status = ttk.Label(self.root, text="请选择数据库", anchor="w", padding=(8, 3))
        self.status.pack(fill="x")

    @staticmethod
    def _text_widget(parent: Any) -> Any:
        text = ScrolledText(parent, wrap="word", undo=False, height=20)
        text.pack(fill="both", expand=True)
        text.configure(state="disabled")
        return text

    @staticmethod
    def _set_text(widget: Any, value: str) -> None:
        widget.configure(state="normal")
        widget.delete("1.0", "end")
        widget.insert("1.0", value)
        widget.configure(state="disabled")

    def _set_status(self, text: str) -> None:
        self.status.configure(text=text)

    def _choose_database(self) -> None:
        path = filedialog.askopenfilename(
            title="选择 SessionRecall memory.sqlite",
            filetypes=(("SQLite 数据库", "*.sqlite"), ("SQLite 数据库", "*.sqlite3"), ("所有文件", "*.*")),
        )
        if path:
            self.open_database(path, notify=True)

    def open_database(self, path: str | Path, notify: bool = True) -> bool:
        try:
            model = ViewerModel(Path(path))
        except Exception as error:  # noqa: BLE001 - surfaced to the operator
            self.last_error = str(error)
            self._set_status(f"打开失败：{error}")
            if notify and messagebox is not None:
                messagebox.showerror("无法打开数据库", str(error), parent=self.root)
            return False
        old_model = self.model
        self.model = model
        try:
            self._refresh_projects()
        except Exception as error:  # noqa: BLE001 - malformed data must not kill the window
            self.model = old_model
            model.close()
            self.last_error = str(error)
            self._set_status(f"读取数据库失败：{error}")
            if notify and messagebox is not None:
                messagebox.showerror("无法读取数据库", str(error), parent=self.root)
            return False
        if old_model is not None:
            old_model.close()
        self.last_error = ""
        self.path_label.configure(text=f"数据库：{model.path}")
        self.schema_label.configure(text=f"schema：v{model.schema_version}")
        self._set_status(f"已只读打开（schema v{model.schema_version}）：{model.path}")
        return True

    def _refresh_all(self) -> None:
        """Refresh project/task lists too, so externally added registrations appear."""
        self._refresh_projects()

    def _refresh_projects(self) -> None:
        if self.model is None:
            self.project_combo.configure(values=[])
            self.project_var.set("")
            self._refresh_tasks()
            return
        projects = self.model.projects()
        values = [item["id"] for item in projects]
        self.project_combo.configure(values=values)
        current = self.project_var.get()
        if current not in values:
            current = values[0] if values else ""
        self.project_var.set(current)
        self._refresh_tasks()

    def _refresh_tasks(self) -> None:
        values = [PROJECT_SCOPE]
        if self.model is not None:
            project = self.project_var.get()
            if project:
                values.extend(item["id"] for item in self.model.tasks(project))
        self.task_combo.configure(values=values)
        current = self.task_var.get()
        if not self._task_initialized or current not in values:
            # Prefer real task data on first open; the project-level entry remains selectable.
            current = values[1] if len(values) > 1 else values[0]
            self._task_initialized = True
        self.task_var.set(current)
        self._refresh_records(reset=True)

    def _project_changed(self) -> None:
        self._refresh_tasks()

    def _task_id(self) -> str | None:
        value = self.task_var.get()
        return None if value in ("", PROJECT_SCOPE) else value

    def _refresh_records(self, reset: bool = True) -> None:
        if reset:
            self.offset = 0
        if self.model is None or not self.project_var.get():
            self.rows = []
            self.total = 0
            self.next_offset = None
            self.tree.delete(*self.tree.get_children())
            self.list_page_label.configure(text="0 / 0")
            self._clear_detail()
            return
        project = self.project_var.get()
        task = self._task_id()
        query = self.filter_var.get()
        kind = self.type_var.get()
        try:
            if kind == "草稿历史":
                page = self.model.revisions(project, task, self.offset, self.page_size, query)
            elif kind == "资源":
                page = self.model.resources(project, task, self.offset, self.page_size, query)
            elif kind == "交接":
                page = self.model.handoffs(project, task, self.offset, self.page_size, query)
            elif kind == "归档证据":
                page = self.model.events(project, task, self.offset, self.page_size, query)
            elif kind == "关系":
                page = self.model.relations(project, task, self.offset, self.page_size, query)
            elif kind == "分派":
                page = self.model.dispatches(project, task, self.offset, self.page_size, query)
            else:
                page = self.model.rules(project, self.offset, self.page_size, query)
        except Exception as error:  # noqa: BLE001
            self.last_error = str(error)
            self._set_status(f"查询失败：{error}")
            return
        self.rows = page["items"]
        self.total = page["total"]
        self.offset = page["offset"]
        self.next_offset = page["next"]
        self.tree.delete(*self.tree.get_children())
        for index, row in enumerate(self.rows):
            self.tree.insert("", "end", iid=str(index), values=(
                self._row_title(kind, row), self._row_meta(kind, row)))
        shown_start = self.offset + 1 if self.rows else 0
        shown_end = self.offset + len(self.rows)
        self.list_page_label.configure(text=f"{shown_start}–{shown_end} / {self.total}")
        self._clear_detail()
        if self.rows:
            self.tree.selection_set("0")
            self.tree.focus("0")
        scope_note = "项目级（全项目）" if task is None else "当前任务"
        self._set_status(f"{scope_note} · {kind}：{len(self.rows)} 条当前页，共 {self.total} 条")

    def _row_title(self, kind: str, row: dict[str, Any]) -> str:
        if kind == "草稿历史":
            prefix = "【当前】" if row.get("current") else ""
            return f"{prefix}{row.get('created') or ''}  {(row.get('id') or '')[:10]}"
        if kind == "资源":
            return str(row.get("label") or row.get("id") or "")
        if kind == "交接":
            return str(row.get("id") or "")
        if kind == "归档证据":
            return f"seq {row.get('seq')} · {row.get('type')}"
        if kind == "关系":
            return f"{row.get('status')} · {row.get('type')} · {str(row.get('source_id') or '')[:18]} → {str(row.get('target_id') or '')[:18]}"
        if kind == "分派":
            return f"{row.get('status')} · {row.get('task')} · {row.get('role')} · {row.get('model')}"
        return f"{row.get('kind')} · {row.get('scope')}"

    def _row_meta(self, kind: str, row: dict[str, Any]) -> str:
        if kind == "草稿历史":
            current = " · 当前稿" if row.get("current") else ""
            return f"{row.get('id')} · {format_bytes(row.get('bytes'))} · parent={row.get('parent') or '—'}{current}"
        if kind == "资源":
            return f"{row.get('id')} · {row.get('state')} · {format_bytes(row.get('bytes'))}"
        if kind == "交接":
            return f"{row.get('created')} · rev={str(row.get('revision') or '')[:8]} · seq={row.get('end_seq')}"
        if kind == "归档证据":
            return f"{row.get('observed_at')} · {row.get('session')} · {row.get('completeness')}"
        if kind == "关系":
            return f"{row.get('batch_id')} · {row.get('created')} · {row.get('reason') or ''}"
        if kind == "分派":
            return f"{row.get('id')} · {row.get('batch_id')} · {row.get('updated')}"
        return f"{row.get('id')} · {row.get('created')}"

    def _list_page(self, direction: int) -> None:
        if self.model is None:
            return
        if direction < 0:
            self.offset = max(0, self.offset - self.page_size)
        elif self.next_offset is not None:
            self.offset = self.next_offset
        self._refresh_records(reset=False)

    def _clear_detail(self) -> None:
        self._set_text(self.detail_text, "")
        self._set_text(self.content_text, "")
        self._set_text(self.original_text, "此类型没有外置原文。")
        self.content_ctx = None
        self.original_ctx = None
        self.content_page_label.configure(text="")
        self.original_page_label.configure(text="")
        self.content_prev.state(["disabled"])
        self.content_next.state(["disabled"])
        self.original_prev.state(["disabled"])
        self.original_next.state(["disabled"])

    def _on_select(self, _event: Any = None) -> None:
        selection = self.tree.selection()
        if not selection:
            return
        try:
            row = self.rows[int(selection[0])]
        except (ValueError, IndexError):
            return
        self._show_detail(row)

    def _detail_lines(self, pair: Sequence[tuple[str, Any]]) -> str:
        return "\n".join(f"{label}：{'—' if value is None or value == '' else value}" for label, value in pair)

    def _show_detail(self, row: dict[str, Any]) -> None:
        if self.model is None:
            return
        kind = self.type_var.get()
        self._set_text(self.original_text, "此类型没有外置原文。")
        self.original_ctx = None
        self.content_ctx = None
        self.content_page_label.configure(text="")
        self.original_page_label.configure(text="")
        self.content_prev.state(["disabled"])
        self.content_next.state(["disabled"])
        self.original_prev.state(["disabled"])
        self.original_next.state(["disabled"])
        try:
            if kind == "草稿历史":
                detail = self.model.revision_detail(row["id"])
                if not detail:
                    return
                self._set_text(self.detail_text, self._detail_lines((
                    ("修订 ID", detail.get("id")), ("父修订", detail.get("parent")),
                    ("来源会话", detail.get("session")), ("创建时间", detail.get("created")),
                    ("当前稿", "是" if detail.get("is_current") else "否"),
                    ("正文字节", format_bytes(len(str(detail.get("body") or "").encode("utf-8")))),
                )))
                self._set_text(self.content_text, pretty_json(detail.get("body")))
            elif kind == "资源":
                detail = self.model.resource_detail(row["id"])
                if not detail:
                    return
                self._set_text(self.detail_text, self._detail_lines((
                    ("资源 ID", detail.get("id")), ("名称", detail.get("label")),
                    ("状态", detail.get("state")), ("项目", self.project_var.get()),
                    ("任务", detail.get("task") or "项目级"), ("创建时间", detail.get("created")),
                    ("字节", format_bytes(detail.get("bytes"))), ("字符数", detail.get("chars")),
                    ("父版本", detail.get("parent")), ("作废时间", detail.get("withdrawn_at")),
                    ("作废者", detail.get("withdrawn_by")), ("写入者", detail.get("writer")),
                    ("来源会话", detail.get("source_session")),
                    ("来源证据", detail.get("source_evidence_id")),
                    ("可能重复于", detail.get("possible_duplicate_of")),
                    ("旧行/未知（writer 缺失）", "是" if detail.get("legacy") else "否"),
                )))
                self._start_content("resource", row["id"], int(detail.get("chars") or 0))
            elif kind == "交接":
                detail = self.model.handoff_detail(row["id"])
                if not detail:
                    return
                self._set_text(self.detail_text, self._detail_lines((
                    ("交接 ID", detail.get("id")), ("修订 ID", detail.get("revision")),
                    ("宿主", detail.get("host")), ("来源会话", detail.get("session")),
                    ("归档截止 seq（排他）", detail.get("end_seq")), ("创建时间", detail.get("created")),
                    ("证据 IDs", detail.get("evidence_ids")),
                )))
                self._set_text(self.content_text, pretty_json(detail.get("evidence_ids")))
            elif kind == "归档证据":
                detail = self.model.event_detail(row["id"])
                if not detail:
                    return
                self._set_text(self.detail_text, self._detail_lines((
                    ("事件 ID", detail.get("id")), ("宿主", detail.get("host")),
                    ("会话", detail.get("session")), ("seq", detail.get("seq")),
                    ("类型", detail.get("type")), ("观察时间", detail.get("observed_at")),
                    ("继承事件", "是" if detail.get("inherited") else "否"),
                    ("完整性", detail.get("completeness")),
                    ("事件字节", format_bytes(detail.get("body_bytes"))),
                    ("外置原文字节", format_bytes(detail.get("original_bytes"))),
                    ("外置原文", "有" if detail.get("has_original") else "无"),
                )))
                body_chars = int(detail.get("body_chars") or 0)
                if body_chars <= 200000:
                    page = self.model.event_body_page(row["id"], "body", 0, max(1, body_chars))
                    self._set_text(self.content_text, pretty_json(page["text"]))
                    self.content_page_label.configure(text="完整事件原文已显示")
                else:
                    self._start_content("event", row["id"], body_chars, field="body")
                if detail.get("has_original"):
                    self._start_original(row["id"], int(detail.get("original_chars") or 0))
                else:
                    self._set_text(self.original_text, "此事件没有已保留的外置原文。")
            elif kind == "分派":
                detail = self.model.dispatch_detail(row["id"])
                if not detail:
                    return
                self._set_text(self.detail_text, self._detail_lines((
                    ("分派 ID", detail.get("id")), ("批号", detail.get("batch_id")),
                    ("任务", detail.get("task")), ("状态", detail.get("status")),
                    ("角色", detail.get("role")), ("模型", detail.get("model")),
                    ("回退模型", detail.get("fallback_model")), ("来源", detail.get("source")),
                    ("父分派", detail.get("parent")), ("摘要", detail.get("summary")),
                    ("错误", detail.get("error")), ("创建", detail.get("created")),
                    ("更新", detail.get("updated")),
                )))
                self._set_text(self.content_text,
                               "SessionRecall 只持久化分派意图与状态，不启动代理或模型调度。")
            elif kind == "关系":
                detail = self.model.relation_detail(row["id"])
                if not detail:
                    return
                status = str(detail.get("status") or "")
                pending = status == "pending"
                task = detail.get("task")
                command = (
                    f'node dist/admin.js relation-review {self.project_var.get()} {task} "{detail.get("batch_id")}"\n'
                    "再按 relation-review 输出的 digest 执行 relation-approve / relation-reject。"
                    if pending else "此关系不是待审状态；查看器保持只读。"
                )
                self._set_text(self.detail_text, self._detail_lines((
                    ("关系 ID", detail.get("id")), ("批号", detail.get("batch_id")),
                    ("状态", status), ("类型", detail.get("type")),
                    ("项目", detail.get("project")), ("任务", task),
                    ("源端点", detail.get("source_id")), ("目标端点", detail.get("target_id")),
                    ("方向", f"{detail.get('source_id')} → {detail.get('target_id')}"),
                    ("理由", detail.get("reason")), ("提议者", detail.get("proposer")),
                    ("创建时间", detail.get("created")), ("审批者", detail.get("approver")),
                    ("批准时间", detail.get("approved_at")), ("拒绝者", detail.get("rejected_by")),
                    ("拒绝时间", detail.get("rejected_at")), ("拒绝理由", detail.get("reject_reason")),
                    ("撤回者", detail.get("withdrawn_by")), ("撤回时间", detail.get("withdrawn_at")),
                    ("摘要", detail.get("summary")),
                )))
                read_paths = (
                    f'recall_read({{ "evidenceId": "{detail.get("source_id")}" }})\n'
                    f'recall_read({{ "evidenceId": "{detail.get("target_id")}" }})'
                )
                self._set_text(self.content_text,
                               pretty_json(detail.get("citations")) + "\n\n端点回读：\n" + read_paths
                               + "\n\n" + command)
            else:
                detail = self.model.rule_detail(row.get("kind"), row["id"])
                if not detail:
                    return
                self._set_text(self.detail_text, self._detail_lines((
                    ("规则 ID", detail.get("id")), ("状态", row.get("kind")),
                    ("作用域", detail.get("scope")), ("父版本", detail.get("parent")),
                    ("创建/批准时间", detail.get("created") or detail.get("approved_at")),
                    ("审批人", detail.get("approver")), ("期望版本", detail.get("expected")),
                    ("摘要", detail.get("digest")),
                )))
                self._set_text(self.content_text, str(detail.get("body") or ""))
        except Exception as error:  # noqa: BLE001
            self.last_error = str(error)
            self._set_status(f"读取详情失败：{error}")

    def _start_content(self, kind: str, identity: str, total_chars: int, field: str = "body") -> None:
        self.content_ctx = {"kind": kind, "id": identity, "field": field, "chars": total_chars}
        self._render_content(0)

    def _render_content(self, offset: int) -> None:
        if self.model is None or self.content_ctx is None:
            return
        context = self.content_ctx
        try:
            if context["kind"] == "resource":
                page = self.model.resource_body_page(context["id"], offset, self.body_page_chars)
            else:
                page = self.model.event_body_page(context["id"], context["field"], offset, self.body_page_chars)
        except Exception as error:  # noqa: BLE001
            self._set_status(f"正文分页失败：{error}")
            return
        self._set_text(self.content_text, page["text"])
        end = page["offset"] + page["chars"]
        self.content_page_label.configure(
            text=f"字符 {page['offset']}–{end} / {page['total_chars']}，字节 {format_bytes(page['total_bytes'])}")
        self.content_prev.state(["!disabled"] if page["offset"] > 0 else ["disabled"])
        self.content_next.state(["!disabled"] if page["next"] is not None else ["disabled"])
        self.content_ctx["offset"] = page["offset"]

    def _page_content(self, direction: int) -> None:
        if self.content_ctx is None or self.model is None:
            return
        offset = int(self.content_ctx.get("offset", 0))
        if direction < 0:
            offset = max(0, offset - self.body_page_chars)
        else:
            offset += self.body_page_chars
        self._render_content(offset)

    def _start_original(self, event_id: str, total_chars: int) -> None:
        self.original_ctx = {"id": event_id, "chars": total_chars, "offset": 0}
        self._render_original(0)

    def _render_original(self, offset: int) -> None:
        if self.model is None or self.original_ctx is None:
            return
        try:
            page = self.model.event_body_page(self.original_ctx["id"], "original", offset, self.body_page_chars)
        except Exception as error:  # noqa: BLE001
            self._set_status(f"外置原文分页失败：{error}")
            return
        self._set_text(self.original_text, page["text"])
        end = page["offset"] + page["chars"]
        self.original_page_label.configure(
            text=f"字符 {page['offset']}–{end} / {page['total_chars']}，字节 {format_bytes(page['total_bytes'])}")
        self.original_prev.state(["!disabled"] if page["offset"] > 0 else ["disabled"])
        self.original_next.state(["!disabled"] if page["next"] is not None else ["disabled"])
        self.original_ctx["offset"] = page["offset"]

    def _page_original(self, direction: int) -> None:
        if self.original_ctx is None or self.model is None:
            return
        offset = int(self.original_ctx.get("offset", 0))
        if direction < 0:
            offset = max(0, offset - self.body_page_chars)
        else:
            offset += self.body_page_chars
        self._render_original(offset)

    def close(self) -> None:
        if self.model is not None:
            self.model.close()
            self.model = None
        self.root.destroy()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="memory-viewer.py",
        description="SessionRecall 只读 SQLite 记忆查看器（tkinter，标准库）。",
    )
    parser.add_argument("--db", metavar="PATH", help="现有 memory.sqlite 路径；优先于 SESSIONRECALL_DATA_DIR")
    parser.add_argument("--page-size", type=int, default=DEFAULT_PAGE_SIZE,
                        help=f"列表每页条数，默认 {DEFAULT_PAGE_SIZE}")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if tk is None:
        print("此 Python 未安装 tkinter，无法启动图形界面。", file=sys.stderr)
        return 2
    root = tk.Tk()
    try:
        viewer = MemoryViewer(root, db_path=resolve_database(args.db), page_size=args.page_size)
    except Exception as error:  # noqa: BLE001
        root.destroy()
        print(f"无法启动查看器：{error}", file=sys.stderr)
        return 1
    try:
        root.mainloop()
    finally:
        if viewer.model is not None:
            viewer.model.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())