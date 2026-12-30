import { DomainError } from '../domain/errors.js';

export const emergencyReadOnly = env => env.EMERGENCY_READ_ONLY === 'true';
export const cronDisabled = env => emergencyReadOnly(env) || env.CRON_DISABLED === 'true';

export function isD1FreeLimit(error) {
  const messages = [];
  for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth++) {
    messages.push(String(current.message ?? current));
  }
  return /(?:exceeded|exceeds).*free (?:tier )?daily (?:row read|row write)|free (?:tier )?daily (?:row read|row write).*exceeded/i.test(messages.join(' '));
}

// Per invocation, never persist a stop decision into the exhausted database.
// Every execution entry point, including telemetry and batches, shares the latch.
export function guardedDatabase(db, { readOnly = false, onError } = {}) {
  let exhausted = false;
  const observed = error => { try { onError?.(error); } catch {} };
  const originals = new WeakMap();
  const execute = async (sqls, action) => {
    if (exhausted) throw new DomainError('d1_free_limit_exceeded', 'D1 free daily limit reached; do not retry before the UTC reset', 503);
    // Fail closed for mutation SQL, including WITH ... UPDATE and RETURNING.
    if (readOnly && sqls.some(sql => !/^\s*(SELECT\b|WITH\b)/i.test(sql) || /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA)\b/i.test(sql))) {
      throw new DomainError('emergency_read_only', 'Emergency read-only mode blocks writes', 503);
    }
    try { return await action(); }
    catch (error) {
      observed(error);
      if (isD1FreeLimit(error)) {
        exhausted = true;
        throw new DomainError('d1_free_limit_exceeded', 'D1 free daily limit reached; do not retry before the UTC reset', 503);
      }
      throw error;
    }
  };
  const wrap = (statement, sql) => {
    const result = {
      bind: (...values) => { try { return wrap(statement.bind(...values), sql); } catch (error) { observed(error); throw error; } },
      first: (...args) => execute([sql], () => statement.first(...args)),
      all: (...args) => execute([sql], () => statement.all(...args)),
      run: (...args) => execute([sql], () => statement.run(...args)),
      raw: (...args) => execute([sql], () => statement.raw(...args))
    };
    originals.set(result, { statement, sql });
    return result;
  };
  return {
    prepare: sql => { try { return wrap(db.prepare(sql), sql); } catch (error) { observed(error); throw error; } },
    batch: statements => {
      const items = statements.map(statement => {
        const item = originals.get(statement);
        if (!item) throw new DomainError('unguarded_statement', 'Database batch must use guarded statements', 503);
        return item;
      });
      return execute(items.map(item => item.sql), () => db.batch(items.map(item => item.statement)));
    },
    exec: sql => execute([sql], () => db.exec(sql)),
    get exhausted() { return exhausted; }
  };
}
