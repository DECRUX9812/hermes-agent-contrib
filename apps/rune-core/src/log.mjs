// append-only event log with fsync — the only source of truth in rune-core
import { openSync, writeSync, fsyncSync, closeSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export class EventLog {
  constructor(path) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.seq = 0;
    this.events = [];
    if (existsSync(path)) {
      const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        try {
          const e = JSON.parse(line);
          this.events.push(e);
          this.seq = Math.max(this.seq, e.seq);
        } catch {
          // a torn final line is a crash, not corruption: stop at the last good event
          break;
        }
      }
    }
  }

  /** Append one event; returns the stored record. Durable before it returns. */
  append(turnId, type, data = {}) {
    const event = { seq: ++this.seq, id: randomUUID(), ts: Date.now(), turnId, type, data };
    const line = JSON.stringify(event) + '\n';
    const fd = openSync(this.path, 'a');
    try {
      writeSync(fd, line);
      fsyncSync(fd);            // an event the caller has seen must survive a power cut
    } finally {
      closeSync(fd);
    }
    this.events.push(event);
    return event;
  }

  all() { return this.events; }
  of(turnId) { return this.events.filter((e) => e.turnId === turnId); }
}

/** Ids that must never be executed twice, whatever happens to the process. */
export function executedToolCallIds(events) {
  const done = new Set();
  for (const e of events) {
    if (e.type === 'tool.completed' || e.type === 'tool.failed' || e.type === 'tool.denied') {
      if (e.data?.callId) done.add(e.data.callId);
    }
  }
  return done;
}
