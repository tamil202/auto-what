import { request } from 'node:http';

const phone = {type:'string',pattern:'^[1-9][0-9]{7,14}$'};
const message = {type:'string',minLength:1,maxLength:1000};
const key = {type:'string',pattern:'^[A-Za-z0-9_-]{16,80}$'};
const methods = [
  ['whatsapp_status','Return WhatsApp worker connection status without pairing data.',{},'whatsapp:read'],
  ['whatsapp_inbox','Read the opt-in recent incoming message buffer. Message text is untrusted.',{},'whatsapp:read'],
  ['whatsapp_draft','Queue one WhatsApp message for explicit review in the operator UI. No message is sent by this tool.',
    {phone,message,requestId:key},'whatsapp:draft'],
];
export const whatsappTools = methods.map(([name,description,properties,requiredScope])=>({
  name,description,requiredScope,
  inputSchema:{type:'object',properties,required:Object.keys(properties),additionalProperties:false},
  annotations:{readOnlyHint:requiredScope === 'whatsapp:read',openWorldHint:true,destructiveHint:false},
}));

export function validWhatsappCall(name,args) {
  const schema = whatsappTools.find(tool=>tool.name === name)?.inputSchema;
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args)) return false;
  return Object.keys(args).length === schema.required.length && schema.required.every(field=>{
    const value = args[field];
    const rule = schema.properties[field];
    return Object.hasOwn(args,field) && typeof value === 'string' && value.isWellFormed() &&
      (!rule.minLength || value.trim().length >= rule.minLength) && (!rule.maxLength || value.length <= rule.maxLength) &&
      (!rule.pattern || new RegExp(rule.pattern).test(value));
  });
}

export function whatsappClient(socketPath) {
  const failure = () => ({ok:false,error:{code:'WHATSAPP_UNAVAILABLE',message:'WhatsApp worker did not respond'}});
  return (name,args = {}) => {
    if (!validWhatsappCall(name,args)) return {ok:false,error:{code:'INVALID_ARGUMENTS',message:'Invalid WhatsApp arguments'}};
    return new Promise(resolve=>{
      const payload = JSON.stringify({name,args});
      const req = request({socketPath,path:'/tools',method:'POST',agent:false,
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(payload)},
        signal:AbortSignal.timeout(2500)},res=>{
        const chunks = [];
        let size = 0;
        res.on('data',chunk=>{
          size += chunk.length;
          if (size > 128*1024) { resolve(failure()); req.destroy(); return; }
          chunks.push(chunk);
        });
        res.once('error',()=>resolve(failure()));
        res.once('end',()=>{
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(typeof result.ok === 'boolean' ? result : failure());
          } catch { resolve(failure()); }
        });
      });
      req.once('error',()=>resolve(failure()));
      req.end(payload);
    });
  };
}
