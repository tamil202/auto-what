import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createController } from '../integrations/whatsapp/controller.mjs';
import { whatsappClient } from '../src/whatsapp-tools.js';

test('one browser, isolated QR, opt-in inbound buffer, and idempotent approval',async()=>{
  let clock = 10000;
  const client = new EventEmitter();
  const sends = [];
  let launches = 0, closes = 0;
  client.initialize = async()=>client.emit('qr','opaque');
  client.getNumberId = async phone=>({_serialized:phone});
  client.sendMessage = async(...data)=>{sends.push(data);};
  client.destroy = async()=>{closes++;};
  const controller = createController({createClient:()=>{launches++;return client;},
    encodeQr:async()=> 'private-qr',retainInbox:true,now:()=>clock});
  controller.connect();
  controller.connect();
  await tick();
  assert.equal(launches,1);
  assert.equal(controller.read().qr,'private-qr');
  assert.equal('qr' in controller.tool('whatsapp_status',{}),false);
  client.emit('ready');
  client.emit('message',{from:'test-account',body:'reply'});
  assert.deepEqual(controller.tool('whatsapp_inbox',{}).messages,[{text:'reply',from:'test-account'}]);
  const args = {phone:'15551234567',message:'test',requestId:'test-request-1234'};
  const draft = controller.tool('whatsapp_draft',args);
  assert.deepEqual(controller.tool('whatsapp_draft',args),draft);
  assert.equal(controller.tool('whatsapp_draft',{...args,message:'other'}).error.code,'REQUEST_CONFLICT');
  assert.deepEqual(sends,[]);
  const [approved,duplicate] = await Promise.all([controller.decide(draft.draftId,true),controller.decide(draft.draftId,true)]);
  assert.equal(approved.ok,true);
  assert.equal(duplicate.error.code,'DRAFT_GONE');
  assert.deepEqual(sends,[['15551234567','test']]);
  clock += 600001;
  assert.deepEqual(controller.tool('whatsapp_inbox',{}).messages,[]);
  assert.equal(controller.pending().length,0);
  await controller.close();
  assert.equal(closes,1);
});

test('WhatsApp socket adapter validates arguments before transport',async()=>{
  const root = mkdtempSync(join(tmpdir(),'aw-wa-'));
  const server = createServer(async(req,res)=>{
    let body = '';
    for await (const chunk of req) body += chunk;
    assert.deepEqual(JSON.parse(body),{name:'whatsapp_status',args:{}});
    assert.equal(req.headers.authorization,undefined);
    res.end(JSON.stringify({ok:true,status:'ready'}));
  });
  // This test still validates the adapter in sandboxes without Unix listeners.
  const path = join(root,'worker.sock');
  const call = whatsappClient(path);
  try {
    assert.equal((await call('whatsapp_draft',{phone:'wrong'})).error.code,'INVALID_ARGUMENTS');
    server.listen(path);
    try { await once(server,'listening'); } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
      assert.equal((await call('whatsapp_status',{})).error.code,'WHATSAPP_UNAVAILABLE');
      return;
    }
    assert.deepEqual(await call('whatsapp_status',{}),{ok:true,status:'ready'});
  } finally {
    server.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test('A stale QR encoding error does not retire a ready session', async () => {
  const client = new EventEmitter();
  const qr = Promise.withResolvers();
  client.initialize = async()=>client.emit('qr','fixture');
  client.destroy = async()=>{};
  const controller = createController({createClient:()=>client,encodeQr:()=>qr.promise});
  try {
    controller.connect();
    await tick();
    client.emit('ready');
    qr.reject(new Error('QR encoder failed'));
    await tick();
    assert.deepEqual(controller.read(),{status:'ready',qr:null});
  } finally { await controller.close(); }
});
