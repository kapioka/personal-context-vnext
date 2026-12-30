// Local harness instrumentation. Never opens a remote database or stores input bodies.
export function measureD1(db) {
 const usage={queries:0,meta_samples:0,rows_read:0,rows_written:0,duration_ms:0};
 const collect=result=>{usage.queries++;if(result?.meta){usage.meta_samples++;usage.rows_read+=result.meta.rows_read??0;usage.rows_written+=result.meta.rows_written??0;usage.duration_ms+=result.meta.duration??0;}return result};
 const wrap=statement=>({_statement:statement,bind(...args){return wrap(statement.bind(...args))},
  async all(){return collect(await statement.all())},async run(){return collect(await statement.run())},
  async first(column){const result=collect(await statement.all());return column?result.results?.[0]?.[column]??null:result.results?.[0]??null}});
 return {usage,db:{prepare:sql=>wrap(db.prepare(sql)),batch:async statements=>{const results=await db.batch(statements.map(s=>s._statement??s));results.forEach(collect);return results;}}};
}
