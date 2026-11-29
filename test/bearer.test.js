import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openBearerStore } from '../src/bearer.js';
import { readConfig } from '../src/config.js';

test('Bearer keys are scoped, rotate atomically, expire and revoke',()=>{
  let time = 1000;
  const store = openBearerStore(':memory:',()=>time);
  const auth = token=>store.identity('Bearer '+token.token);
  try {
    const old = store.create(['files:read','whatsapp:draft'],60);
    assert.deepEqual(auth(old).scopes,['files:read','whatsapp:draft']);
    assert.throws(()=>store.create(['apps:run'],60));
    const next = store.rotate(old.id,120);
    assert.equal(auth(old),undefined);
    assert.equal(auth(next).id,next.id);
    time += 121;
    assert.equal(auth(next),undefined);
    const active = store.create(['files:write'],60);
    assert.equal(store.revoke(active.id),true);
    assert.equal(auth(active),undefined);
  } finally { store.close(); }
  assert.equal(readConfig({MCP_AUTH_MODE:'bearer',MCP_STATE:'./state'}).bearerEnabled,true);
  assert.throws(()=>readConfig({MCP_AUTH_MODE:'both',MCP_STATE:'./state'}),/OAuth issuer/);
});
