"""One-time upgrade of an existing gpuq database to schema version 14.

Version 14 lets ``jobs.gpu_count`` and ``jobs.min_gpu_count`` be 0 so that a
CPU-only job can be queued.  SQLite cannot relax a CHECK constraint in place,
so the ``jobs`` table is rebuilt in a single transaction after a backup copy of
the database has been written next to it.
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import time
from pathlib import Path
from typing import Callable

FROM_VERSION = 13
TO_VERSION = 14


def _backup(connection: sqlite3.Connection, path: Path, error: type) -> Path:
    size = 0
    for suffix in ("", "-wal"):
        try:
            size += os.stat(str(path) + suffix).st_size
        except OSError:
            pass
    needed = size + size // 4 + 16 * 1024 * 1024
    free = shutil.disk_usage(path.parent).free
    if free < needed:
        raise error(
            "The queue database must be upgraded, but there is not enough free "
            f"disk space to back it up first. Free at least {needed // 2**20} MB "
            f"in {path.parent} and start the service again."
        )
    target = path.with_name(f"{path.name}.before-v{TO_VERSION}-{int(time.time())}.bak")
    partial = target.with_name(target.name + ".part")
    try:
        destination = sqlite3.connect(str(partial))
        try:
            connection.backup(destination)
        finally:
            destination.close()
        os.chmod(partial, 0o600)
        os.replace(partial, target)
    except (OSError, sqlite3.Error) as exc:
        try:
            partial.unlink()
        except OSError:
            pass
        raise error(
            "The queue database must be upgraded, but the backup copy could not "
            f"be written ({exc}). Check the disk next to {path} and start the "
            "service again."
        ) from exc
    return target


def upgrade_to_cpu_jobs(
    connection: sqlite3.Connection,
    path: Path,
    jobs_table_sql: str,
    now: Callable[[], float],
    error: type = RuntimeError,
) -> Path | None:
    """Upgrade a version-13 database; return the backup path, or None if no-op."""

    def version() -> int:
        return int(connection.execute("PRAGMA user_version").fetchone()[0])

    if version() != FROM_VERSION or connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'"
    ).fetchone() is None:
        return None
    backup = _backup(connection, path, error)
    # Foreign keys must be off while the parent table is replaced, otherwise
    # DROP TABLE would cascade-delete every attempt, action and event.
    connection.execute("PRAGMA foreign_keys=OFF")
    connection.execute("PRAGMA legacy_alter_table=ON")
    try:
        connection.execute("BEGIN EXCLUSIVE")
        try:
            if version() != FROM_VERSION:  # another process upgraded first
                connection.rollback()
                backup.unlink()
                return None
            extras = connection.execute(
                """SELECT type, name, sql FROM sqlite_master
                   WHERE tbl_name='jobs' AND type IN ('index','trigger')
                     AND sql IS NOT NULL ORDER BY rowid"""
            ).fetchall()
            old_columns = [r[1] for r in connection.execute("PRAGMA table_info(jobs)")]
            connection.execute("ALTER TABLE jobs RENAME TO jobs_before_v14")
            connection.execute(jobs_table_sql)
            new_columns = {r[1] for r in connection.execute("PRAGMA table_info(jobs)")}
            columns = ", ".join(c for c in old_columns if c in new_columns)
            connection.execute(
                f"INSERT INTO jobs({columns}) SELECT {columns} FROM jobs_before_v14"
            )
            old_count = connection.execute(
                "SELECT count(*) FROM jobs_before_v14"
            ).fetchone()[0]
            new_count = connection.execute("SELECT count(*) FROM jobs").fetchone()[0]
            if old_count != new_count:
                raise error("jobs table copy lost rows; upgrade rolled back")
            connection.execute("DROP TABLE jobs_before_v14")
            for _kind, _name, sql in extras:
                connection.execute(sql)
            if connection.execute("PRAGMA foreign_key_check").fetchall():
                raise error("upgrade would break table links; rolled back")
            connection.execute(
                "UPDATE schema_meta SET schema_version=? WHERE singleton=1",
                (TO_VERSION,),
            )
            connection.execute(f"PRAGMA user_version={TO_VERSION}")
            connection.commit()
        except BaseException:
            connection.rollback()
            raise
    finally:
        connection.execute("PRAGMA legacy_alter_table=OFF")
        connection.execute("PRAGMA foreign_keys=ON")
    return backup
