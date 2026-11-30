// tools: one real tool (read_file) with a declared schema, size cap and no side effects
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

export const TOOLS = {
  read_file: {
    name: 'read_file',
    description: 'Read a UTF-8 text file from disk. Returns the file contents (truncated past 32 KiB).',
    schema: { path: { type: 'string', required: true } },
    /** idempotent: reading twice is safe, which is what makes resume-then-retry sound */
    idempotent: true,
    run(args) {
      const path = resolve(String(args.path));
      const st = statSync(path);
      if (!st.isFile()) throw new Error(`${args.path} is not a file`);
      if (st.size > 2 * 1024 * 1024) throw new Error(`${args.path} is too large (${st.size} bytes)`);
      const text = readFileSync(path, 'utf8');
      return { path, bytes: st.size, text: text.length > 32 * 1024 ? text.slice(0, 32 * 1024) + '\n…[truncated]' : text };
    },
  },
};

export function describeTools() {
  return Object.values(TOOLS).map((t) => ({ name: t.name, description: t.description, schema: t.schema }));
}
