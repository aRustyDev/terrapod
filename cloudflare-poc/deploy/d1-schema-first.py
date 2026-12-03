"""Order the supported legacy D1 export by schema and foreign-key dependencies.

The exported dump is read from stdin and emitted to stdout. It must remain a
single import transaction so deferred foreign-key checks still apply.
"""
import re
import sqlite3
import sys


TABLE_ORDER = [
    "d1_migrations", "workspaces", "workspace_tokens", "state_versions", "transfers",
    "audit", "outbox", "secret_versions", "managed_runs", "run_attempts",
    "secret_access", "private_listeners", "listener_nonces",
]


def statement_kind(statement):
    # D1 dumps can begin a statement with whitespace or SQL comments.
    prefix = re.sub(r"\A(?:\s+|--[^\n]*(?:\n|$)|/\*[\s\S]*?\*/)*", "", statement)
    table = re.match(r'CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z_][\w]*))', prefix, re.I)
    if table:
        if (table.group(1) or table.group(2)) not in TABLE_ORDER:
            raise ValueError("unexpected exported table")
        return "table"
    if re.fullmatch(r"PRAGMA\s+defer_foreign_keys\s*=\s*(?:TRUE|1)\s*;\s*", prefix, re.I):
        return "pragma"
    insert = re.match(r'INSERT\s+INTO\s+(?:"([^"]+)"|([A-Za-z_][\w]*))\s*(?:\(|\s)', prefix, re.I)
    if insert:
        table = insert.group(1) or insert.group(2)
        if table in TABLE_ORDER:
            return table
        if table == "sqlite_sequence":
            return "other"
        raise ValueError("unexpected exported insert")
    if re.match(r'CREATE\s+(?:UNIQUE\s+)?INDEX\b|CREATE\s+TRIGGER\b|DELETE\s+FROM\s+"?sqlite_sequence"?\b', prefix, re.I):
        return "other"
    raise ValueError("unsupported exported statement")


def schema_first(sql):
    statements = []
    start = 0
    while True:
        end = sql.find(";", start)
        if end < 0:
            break
        # Semicolons inside quoted strings and trigger bodies are incomplete.
        while not sqlite3.complete_statement(sql[start:end + 1]):
            end = sql.find(";", end + 1)
            if end < 0:
                raise ValueError("incomplete SQL statement")
        statements.append(sql[start:end + 1])
        start = end + 1
    if sql[start:].strip():
        raise ValueError("unterminated SQL export")
    tables = [statement for statement in statements if statement_kind(statement) == "table"]
    if not tables:
        raise ValueError("D1 export has no CREATE TABLE statements")
    pragmas = [statement for statement in statements if statement_kind(statement) == "pragma"]
    data = [statement for table in TABLE_ORDER for statement in statements if statement_kind(statement) == table]
    rest = [statement for statement in statements if statement_kind(statement) == "other"]
    return "\n".join(pragmas + tables + data + rest) + sql[start:]


if __name__ == "__main__":
    try:
        source = sys.stdin.buffer.read().decode("utf-8")
        sys.stdout.buffer.write(schema_first(source).encode("utf-8"))
    except (ValueError, UnicodeError):
        sys.exit("Unsupported D1 SQL export structure")
