// capabilities: a tool call carries a scoped, expiring grant. No grant, no execution.
import { randomUUID } from 'node:crypto';
import { resolve, sep } from 'node:path';

export class CapabilitySet {
  constructor(grants = []) {
    this.grants = grants.map((g) => ({
      id: g.id || randomUUID(),
      tool: g.tool,
      pathPrefix: g.pathPrefix ? resolve(g.pathPrefix) : null,
      expiresAt: g.expiresAt ?? Date.now() + 60_000,
      maxCalls: g.maxCalls ?? 1,
      calls: 0,
    }));
  }

  /** @returns {{ok: true, grant: any} | {ok: false, reason: string}} */
  check(tool, args, now = Date.now()) {
    for (const g of this.grants) {
      if (g.tool !== tool) continue;
      if (g.expiresAt < now) continue;
      if (g.calls >= g.maxCalls) continue;
      if (g.pathPrefix) {
        const target = resolve(String(args?.path ?? ''));
        if (target !== g.pathPrefix && !target.startsWith(g.pathPrefix + sep)) continue;
      }
      return { ok: true, grant: g };
    }
    return { ok: false, reason: `no live grant for ${tool}${args?.path ? ` on ${args.path}` : ''}` };
  }

  consume(grant) { grant.calls += 1; }

  describe() {
    return this.grants.map((g) => ({
      tool: g.tool, path: g.pathPrefix, calls: `${g.calls}/${g.maxCalls}`,
      ttl: Math.max(0, g.expiresAt - Date.now()),
    }));
  }
}
