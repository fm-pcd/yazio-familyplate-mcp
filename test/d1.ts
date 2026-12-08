/**
 * A D1 stand-in for tests: the subset the Worker uses, on bun:sqlite, with the
 * real migrations applied. The SQL under test is the SQL that ships.
 */

import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Value = string | number | boolean | null;

class Statement {
  private values: Value[] = [];

  constructor(
    private readonly sqlite: Database,
    readonly sql: string,
  ) {}

  bind(...values: unknown[]): Statement {
    const bound = new Statement(this.sqlite, this.sql);
    bound.values = values.map((value) => (value === undefined ? null : (value as Value)));
    return bound;
  }

  first<T>(): Promise<T | null> {
    const row = this.sqlite.query(this.sql).get(...this.values) as T | undefined;
    return Promise.resolve(row ?? null);
  }

  all<T>(): Promise<{ results: T[]; success: true; meta: object }> {
    const results = this.sqlite.query(this.sql).all(...this.values) as T[];
    return Promise.resolve({ results, success: true, meta: {} });
  }

  run(): Promise<{ success: true; meta: { changes: number } }> {
    return Promise.resolve(this.runSync());
  }

  runSync() {
    const result = this.sqlite.query(this.sql).run(...this.values);
    return { success: true as const, meta: { changes: result.changes } };
  }
}

export function createTestDb(): { db: D1Database; sqlite: Database } {
  const sqlite = new Database(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const dir = join(import.meta.dir, "..", "migrations");
  for (const file of readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(join(dir, file), "utf8"));
  }

  const db = {
    prepare: (sql: string) => new Statement(sqlite, sql),
    batch: (statements: Statement[]) =>
      Promise.resolve(
        sqlite.transaction(() => statements.map((statement) => statement.runSync()))(),
      ),
  };

  return { db: db as unknown as D1Database, sqlite };
}
