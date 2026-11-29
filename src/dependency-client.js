import { request } from 'node:http';

export function provisionClient(socketPath, artifacts) {
  const body=JSON.stringify(artifacts);
  return new Promise(resolve=>{
    const req=request({ socketPath,path:'/provision',method:'POST',agent:false,
      headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)} },res=>{
      let bytes=0;
      const chunks=[];
      res.on('data',chunk=>{
        bytes+=chunk.length;
        if(bytes>4096) req.destroy(new Error('Unexpected response'));
        else chunks.push(chunk);
      });
      res.on('error',()=>resolve({ok:false,code:'PROVISION_UNAVAILABLE'}));
      res.on('end',()=>{
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { resolve({ok:false,code:'PROVISION_UNAVAILABLE'}); }
      });
    });
    const deadline=setTimeout(()=>req.destroy(new Error('Provision deadline')),20000);
    req.once('close',()=>clearTimeout(deadline));
    req.once('error',()=>resolve({ok:false,code:'PROVISION_UNAVAILABLE'}));
    req.end(body);
  });
}
