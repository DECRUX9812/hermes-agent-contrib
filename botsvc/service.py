"""BotService — a bot runtime where the invariants are schema constraints.

Why this exists at all: in the gateway, a "bot" is a profile home plus a session, delivery is a
file envelope drained by the desktop app, and memory is a ``bot:<profile>`` string. None of those
is an object, so "one writer per bot", "durable inbox" and "own memory" cannot be guaranteed —
they can only be re-implemented at each call site.

Here they are not features, they are constraints:

* ``turns(bot_id PRIMARY KEY)`` makes two live turns for one bot impossible, not discouraged.
* ``messages.state`` is the receipt: queued -> claimed -> done | failed | dead.
* ``bots.memory_scope`` is a typed column, so no other bot can address it by string accident.
* ``UNIQUE(bot_id, idempotency_key)`` makes a retried send land once.

SQLite with WAL, one connection per service instance, ``BEGIN IMMEDIATE`` around every mutation.
Single machine, single writer — the same guarantee a virtual object gives, without a cluster.
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any, Optional

MAX_ATTEMPTS = 3

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS bots (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    soul          TEXT NOT NULL DEFAULT '',
    model         TEXT NOT NULL DEFAULT '',
    tool_policy   TEXT NOT NULL DEFAULT '{}',
    memory_scope  TEXT NOT NULL UNIQUE,
    profile_generation TEXT NOT NULL DEFAULT '',
    created_at    REAL NOT NULL,
    UNIQUE (name, profile_generation)
);

CREATE TABLE IF NOT EXISTS messages (
    id               TEXT PRIMARY KEY,
    bot_id           TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    sender           TEXT NOT NULL,
    body             TEXT NOT NULL,
    idempotency_key  TEXT,
    state            TEXT NOT NULL DEFAULT 'queued'
                     CHECK (state IN ('queued', 'claimed', 'done', 'failed', 'dead')),
    attempts         INTEGER NOT NULL DEFAULT 0,
    error            TEXT NOT NULL DEFAULT '',
    created_at       REAL NOT NULL,
    claimed_at       REAL,
    finished_at      REAL,
    lease_until      REAL,
    UNIQUE (bot_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS messages_inbox ON messages (bot_id, state, created_at);

-- One row per bot, max. This is the single-writer invariant: a second live turn cannot exist,
-- so a message to a busy bot cannot race the running one; it waits in `messages`.
CREATE TABLE IF NOT EXISTS turns (
    bot_id       TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
    message_id   TEXT NOT NULL,
    started_at   REAL NOT NULL,
    lease_until  REAL NOT NULL
);
"""


class BotService:
    def __init__(self, path: str | os.PathLike[str], *, scope_validator=None) -> None:
        self.path = Path(path)
        self.scope_validator = scope_validator
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(self.path), isolation_level=None, timeout=10.0)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)

    def close(self) -> None:
        self.db.close()

    # ---- transactions -------------------------------------------------------
    def _write(self):
        """Serialise every mutation; `BEGIN IMMEDIATE` takes the write lock up front so two
        claimers cannot both read an empty slot and then both write one."""
        class _Tx:
            def __enter__(tx):
                self.db.execute('BEGIN IMMEDIATE')
                return self.db
            def __exit__(tx, exc_type, exc, tb):
                self.db.execute('COMMIT' if exc_type is None else 'ROLLBACK')
                return False
        return _Tx()

    # ---- bots ---------------------------------------------------------------
    def register(self, name: str, *, soul: str = '', model: str = '',
                 tool_policy: Optional[dict[str, Any]] = None, bot_id: Optional[str] = None,
                 memory_scope: Optional[str] = None, profile_generation: str = '') -> dict:
        bot_id = bot_id or f'bot_{uuid.uuid4().hex}'
        memory_scope = memory_scope or f'bot.{bot_id}'
        if self.scope_validator is not None and not self.scope_validator(memory_scope):
            raise ValueError(f'memory scope does not resolve to a real owner: {memory_scope}')
        with self._write() as db:
            db.execute(
                'INSERT INTO bots (id, name, soul, model, tool_policy, memory_scope, profile_generation, created_at)'
                ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                (bot_id, name, soul, model, json.dumps(tool_policy or {}), memory_scope,
                 profile_generation, time.time()),
            )
        return self.get(bot_id)

    def ensure(self, bot_id: str, name: str, *, memory_scope: str,
               profile_generation: str = '', model: str = '', tool_policy: Optional[dict[str, Any]] = None) -> dict:
        """Register ``bot_id`` once, or verify the same identity when it already exists."""
        try:
            existing = self.get(bot_id)
        except KeyError:
            return self.register(name, model=model, tool_policy=tool_policy, bot_id=bot_id,
                                 memory_scope=memory_scope, profile_generation=profile_generation)
        if (existing['name'] != name or existing['memory_scope'] != memory_scope
                or existing.get('profile_generation', '') != profile_generation):
            raise ValueError(f'bot identity conflict: {bot_id}')
        return existing

    def get(self, bot_id: str) -> dict:
        row = self.db.execute('SELECT * FROM bots WHERE id = ?', (bot_id,)).fetchone()
        if row is None:
            raise KeyError(bot_id)
        bot = dict(row)
        bot['tool_policy'] = json.loads(bot['tool_policy'])
        return bot

    def list_bots(self) -> list[dict]:
        return [self.get(row['id']) for row in
                self.db.execute('SELECT id FROM bots ORDER BY created_at')]

    # ---- inbox --------------------------------------------------------------
    def send(self, bot_id: str, body: str, *, sender: str = 'user',
             idempotency_key: Optional[str] = None) -> dict:
        """Queue one message. Returns the receipt; `state` is the delivery truth.

        A duplicate idempotency key returns the message that already exists instead of a second
        one — the send is safe to retry, which is what makes a gateway crash mid-send survivable.
        """
        now = time.time()
        with self._write() as db:
            if idempotency_key is not None:
                row = db.execute(
                    'SELECT * FROM messages WHERE bot_id = ? AND idempotency_key = ?',
                    (bot_id, idempotency_key)).fetchone()
                if row is not None:
                    return dict(row)
            message_id = f'msg_{uuid.uuid4().hex}'
            db.execute(
                'INSERT INTO messages (id, bot_id, sender, body, idempotency_key, created_at)'
                ' VALUES (?, ?, ?, ?, ?, ?)',
                (message_id, bot_id, sender, body, idempotency_key, now),
            )
        return self.message(message_id)

    def message(self, message_id: str) -> dict:
        row = self.db.execute('SELECT * FROM messages WHERE id = ?', (message_id,)).fetchone()
        if row is None:
            raise KeyError(message_id)
        return dict(row)

    def inbox(self, bot_id: str) -> list[dict]:
        return [dict(r) for r in self.db.execute(
            'SELECT * FROM messages WHERE bot_id = ? AND state IN (\'queued\', \'claimed\')'
            ' ORDER BY created_at', (bot_id,))]

    # ---- turn slot ----------------------------------------------------------
    def claim(self, bot_id: str, *, lease_seconds: float = 900.0) -> Optional[dict]:
        """Take the bot's single turn slot and the oldest queued message, or return None.

        None is not an error: it means the bot is already thinking. The message stays queued.
        An expired lease is reclaimed here, so a crashed worker does not wedge the bot forever.
        """
        now = time.time()
        with self._write() as db:
            live = db.execute('SELECT * FROM turns WHERE bot_id = ?', (bot_id,)).fetchone()
            if live is not None:
                if live['lease_until'] > now:
                    return None
                db.execute("UPDATE messages SET state = 'queued', claimed_at = NULL, lease_until = NULL"
                           " WHERE id = ? AND state = 'claimed'", (live['message_id'],))
                db.execute('DELETE FROM turns WHERE bot_id = ?', (bot_id,))
            row = db.execute(
                "SELECT * FROM messages WHERE bot_id = ? AND state = 'queued'"
                ' ORDER BY created_at LIMIT 1', (bot_id,)).fetchone()
            if row is None:
                return None
            db.execute("UPDATE messages SET state = 'claimed', claimed_at = ?, lease_until = ?,"
                       ' attempts = attempts + 1 WHERE id = ?', (now, now + lease_seconds, row['id']))
            db.execute('INSERT INTO turns (bot_id, message_id, started_at, lease_until)'
                       ' VALUES (?, ?, ?, ?)', (bot_id, row['id'], now, now + lease_seconds))
        return self.message(row['id'])

    def heartbeat(self, bot_id: str, message_id: str, *, lease_seconds: float = 900.0) -> bool:
        """Extend one live claim's lease. False means the claim is gone or already expired."""
        now = time.time()
        with self._write() as db:
            turn = db.execute('SELECT lease_until FROM turns WHERE bot_id = ? AND message_id = ?',
                              (bot_id, message_id)).fetchone()
            if turn is None or turn['lease_until'] <= now:
                return False
            renewed = now + lease_seconds
            db.execute('UPDATE turns SET lease_until = ? WHERE bot_id = ?', (renewed, bot_id))
            db.execute("UPDATE messages SET lease_until = ? WHERE id = ? AND state = 'claimed'",
                       (renewed, message_id))
            return True

    def finish(self, bot_id: str, message_id: str, *, reply: str = '',
               error: str = '') -> dict:
        """Release the slot. A reply marks the message done; an error is retried up to
        MAX_ATTEMPTS and then dead-lettered, so a poison message cannot spin forever."""
        with self._write() as db:
            row = db.execute('SELECT attempts FROM messages WHERE id = ?', (message_id,)).fetchone()
            if row is None:
                raise KeyError(message_id)
            if error:
                state = 'dead' if row['attempts'] >= MAX_ATTEMPTS else 'queued'
                db.execute('UPDATE messages SET state = ?, error = ? WHERE id = ?',
                           (state, error, message_id))
            else:
                db.execute("UPDATE messages SET state = 'done', finished_at = ? WHERE id = ?",
                           (time.time(), message_id))
            db.execute('DELETE FROM turns WHERE bot_id = ?', (bot_id,))
        return self.message(message_id)

    def sweep(self, bot_id: Optional[str] = None) -> int:
        """Recovery pass: release slots whose lease expired. Returns how many were released.
        This is what the gateway tick calls — a crash costs one lease, not a restart."""
        now = time.time()
        with self._write() as db:
            rows = db.execute('SELECT bot_id, message_id FROM turns WHERE lease_until <= ?'
                              + (' AND bot_id = ?' if bot_id else ''),
                              ((now, bot_id) if bot_id else (now,))).fetchall()
            for row in rows:
                db.execute("UPDATE messages SET state = 'queued', claimed_at = NULL, lease_until = NULL"
                           " WHERE id = ? AND state = 'claimed'", (row['message_id'],))
                db.execute('DELETE FROM turns WHERE bot_id = ?', (row['bot_id'],))
        return len(rows)

    # ---- observation --------------------------------------------------------
    def status(self, bot_id: str) -> dict:
        bot = self.get(bot_id)
        row = self.db.execute('SELECT * FROM turns WHERE bot_id = ?', (bot_id,)).fetchone()
        counts = {r['state']: r['n'] for r in self.db.execute(
            'SELECT state, COUNT(*) AS n FROM messages WHERE bot_id = ? GROUP BY state', (bot_id,))}
        return {
            'bot': bot,
            'state': 'thinking' if row is not None and row['lease_until'] > time.time() else 'idle',
            'inbox': counts,
        }

