import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewDay,expectedReview} from '../src/domain/time.js';
import {validateProduction} from '../scripts/preflight-production.mjs';

test('configured review day and grace deadline preserve day boundaries',()=>{
  assert.equal(reviewDay('2027-02-01T14:59:59Z'),'2027-02-01');
  assert.equal(reviewDay('2027-02-01T15:00:00Z'),'2027-02-02');
  assert.deepEqual(expectedReview('2027-02-01T22:59:59Z'),{day:'2027-02-01',at:'2027-01-31T21:00:00.000Z'});
  assert.deepEqual(expectedReview('2027-02-01T23:00:00Z'),{day:'2027-02-02',at:'2027-02-01T21:00:00.000Z'});
});
test('incomplete production setup fails closed',()=>{
  assert.ok(validateProduction({}).length>0);
  assert.ok(validateProduction({vars:{APP_ENV:'development'}}).length>0);
});
