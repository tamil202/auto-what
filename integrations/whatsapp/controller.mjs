import { randomUUID } from 'node:crypto';
import { validWhatsappCall } from '../../src/whatsapp-tools.js';

const fail = (code,message) => ({ok:false,error:{code,message}});
const ttl = 10*60*1000;

export function createController({createClient, encodeQr, retainInbox=false, now=Date.now}) {
  const drafts = new Map();
  const inbox = [];
  let client, qr, starting, sending, closing, retiring;
  let status = 'idle', lastSend = -Infinity, generation = 0;
  const read = () => ({status,qr:qr ?? null});
  const prune = () => {
    for (const [key,draft] of drafts) if (draft.expires <= now() && draft.state !== 'sending') drafts.delete(key);
    while (inbox.length && inbox[0].expires <= now()) inbox.shift();
  };
  function retire(candidate, nextStatus) {
    if (client !== candidate) return retiring;
    client = undefined;
    generation++;
    qr = undefined;
    status = nextStatus;
    retiring = Promise.resolve().then(()=>candidate.destroy()).catch(()=>{
      status = 'cleanup_failed';
    }).finally(()=>{ retiring = undefined; });
    return retiring;
  }
  function connect() {
    if (client || starting || retiring || closing || status === 'cleanup_failed') return;
    status = 'starting';
    starting = Promise.resolve().then(async()=>{
      if (closing) { starting = undefined; return; }
      try {
        const active = createClient();
        client = active;
        active.on('qr',async raw=>{
          const sequence = ++generation;
          try {
            const image = await encodeQr(raw);
            if (client === active && generation === sequence && status !== 'ready') { qr = image; status = 'qr'; }
          } catch {
            if (client === active && generation === sequence) await retire(active,'error');
          }
        });
        for (const event of ['authenticated','ready']) active.on(event,()=>{
          if (client === active) { generation++; qr = undefined; status = event; }
        });
        active.on('auth_failure',()=>void retire(active,'error'));
        active.on('disconnected',()=>void retire(active,'disconnected'));
        if (retainInbox) active.on('message',item=>{
          if (client !== active || status !== 'ready' || typeof item.body !== 'string') return;
          prune();
          inbox.push({text:item.body.slice(0,1000),from:String(item.from ?? '').slice(0,80),expires:now()+ttl});
          if (inbox.length > 20) inbox.shift();
        });
        await active.initialize();
      } catch {
        if (client) await retire(client,'error');
        else if (status === 'starting') status = 'error';
      } finally { starting = undefined; }
    });
  }
  async function send(phone,message) {
    if (!validWhatsappCall('whatsapp_draft',{phone,message,requestId:'manual-ui-request'})) return fail('INVALID_ARGUMENTS','Invalid phone or message');
    if (status !== 'ready' || !client || sending || closing) return fail('NOT_READY','Connection is unavailable or busy');
    if (now()-lastSend < 5000) return fail('RATE_LIMITED','Allow five seconds between sends');
    const active = client;
    lastSend = now();
    sending = true;
    try {
      const recipient = await active.getNumberId(phone);
      if (!recipient) return fail('UNKNOWN_RECIPIENT','The number is not registered');
      if (active !== client || status !== 'ready') return fail('NOT_READY','Connection changed');
      await active.sendMessage(recipient._serialized,message);
      return {ok:true,status:'submitted'};
    } catch { return fail('SEND_UNCERTAIN','Check WhatsApp before retrying'); }
    finally { sending = false; }
  }
  async function logout() {
    if (closing || starting || sending || retiring) return fail('BUSY','Connection is busy');
    if (status === 'cleanup_failed') return fail('BUSY','Restart the worker to recover the connection');
    closing = true;
    try {
      const active = client;
      const previous = status;
      if (active) {
        client = undefined;
        qr = undefined;
        generation++;
        try {
          if (['ready','authenticated'].includes(previous)) await active.logout();
          else await active.destroy();
        } catch {
          status = 'cleanup_failed';
          return fail('LOGOUT_UNCERTAIN','Check Linked Devices and restart the worker');
        }
      }
      inbox.length = 0;
      drafts.clear();
      status = 'idle';
      return {ok:true,status};
    } finally { closing = false; }
  }
  return {
    read, connect, send, logout, prune,
    async close() {
      closing = true;
      if (client) await retire(client,'idle');
      await retiring;
    },
    tool(name,args) {
      if (!validWhatsappCall(name,args)) return fail('INVALID_ARGUMENTS','Invalid WhatsApp arguments');
      prune();
      if (name === 'whatsapp_status') return {ok:true,status,inboxEnabled:retainInbox};
      if (name === 'whatsapp_inbox') return {ok:true,enabled:retainInbox,messages:inbox.map(({text,from})=>({text,from}))};
      const previous = drafts.get(args.requestId);
      if (previous) {
        return previous.phone === args.phone && previous.message === args.message
          ? {ok:true,draftId:previous.id,status:previous.state}
          : fail('REQUEST_CONFLICT','Request ID was used for a different draft');
      }
      if (drafts.size >= 24) return fail('DRAFT_LIMIT','Draft queue is full');
      const draft = {id:randomUUID(),phone:args.phone,message:args.message,state:'pending',expires:now()+ttl};
      drafts.set(args.requestId,draft);
      return {ok:true,draftId:draft.id,status:draft.state};
    },
    pending() {
      prune();
      return [...drafts.values()].filter(draft=>draft.state === 'pending');
    },
    async decide(id, approved) {
      prune();
      const draft = [...drafts.values()].find(item=>item.id === id);
      if (!draft || draft.state !== 'pending') return fail('DRAFT_GONE','Draft is unavailable');
      draft.state = approved ? 'sending' : 'rejected';
      if (!approved) return {ok:true,status:draft.state};
      const result = await send(draft.phone,draft.message);
      draft.state = result.ok ? 'submitted' : 'failed';
      return result;
    },
  };
}
