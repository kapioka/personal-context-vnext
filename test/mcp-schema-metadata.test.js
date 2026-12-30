import test from 'node:test';
import assert from 'node:assert/strict';
import * as z from 'zod/v4';
import {prepareMcpSchema} from '../src/mcp/schema-metadata.js';
import {mcpDiagnostics} from '../src/mcp/diagnostics.js';

test('schema metadata is converted once per direction, while every value is validated', async () => {
  const source = z.object({id:z.string().trim().min(3)}).strict();
  const standard = source['~standard'];
  const counts = {input:0,output:0,validation:0};
  const schema = {'~standard':{...standard,
    validate(value) { counts.validation++; return standard.validate(value); },
    jsonSchema:Object.fromEntries(['input','output'].map(io=>[io,options=>{
      counts[io]++; return standard.jsonSchema[io](options);
    }]))}};
  const prepared = prepareMcpSchema(schema, 'input');
  assert.equal(prepareMcpSchema(prepared, 'input'),prepared);
  assert.equal(prepareMcpSchema(schema, 'output'),prepared);
  for(let i=0;i<5;i++) {
    assert.deepEqual(prepared['~standard'].jsonSchema.input({target:'draft-2020-12'}),standard.jsonSchema.input({target:'draft-2020-12'}));
  }
  assert.deepEqual(counts,{input:1,output:1,validation:0});
  assert.deepEqual(await prepared['~standard'].validate({id:' abc '}),{value:{id:'abc'}});
  assert.ok((await prepared['~standard'].validate({id:'x'})).issues);
  assert.equal(counts.validation,2);
  assert.deepEqual(prepared['~standard'].jsonSchema.input({target:'draft-7'}),standard.jsonSchema.input({target:'draft-7'}));
  assert.equal(counts.input,2);
});

test('shared schema metadata keeps request diagnostics independent during overlapping validation', async t => {
  const records=[];
  t.mock.method(console,'log',line=>records.push(line));
  const prepared=prepareMcpSchema(z.object({id:z.string().min(3)}).strict(),'input');
  const first=mcpDiagnostics('request:first'),second=mcpDiagnostics('request:second');
  const a=first.schema(prepared,'capture_context_event','sdk_input');
  const b=second.schema(prepared,'capture_context_event','sdk_input');
  const [invalid,valid]=await Promise.all([a['~standard'].validate({id:'x'}),b['~standard'].validate({id:'valid'})]);
  assert.ok(invalid.issues);
  assert.deepEqual(valid,{value:{id:'valid'}});
  assert.equal(first.outcome,'error');
  assert.equal(second.outcome,'unknown');
  assert.deepEqual(records.map(row=>[row.request_id,row.stage,row.error_code]),[['request:first','sdk_input','validation_error']]);
});

test('preparing input metadata does not require an output representation', () => {
  const schema=z.object({value:z.string().transform(value=>value.length)});
  assert.doesNotThrow(()=>prepareMcpSchema(schema,'input'));
});
