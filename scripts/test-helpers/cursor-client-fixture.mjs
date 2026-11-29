// Local TLS/subprocess fixture. Generates disposable test-only trust material;
// child environments deliberately contain no inherited provider credentials.
import https from 'node:https';
import {execFileSync,spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
export const CLIENT=fileURLToPath(new URL('../automation-cursor-client.mjs',import.meta.url));
export const CLIENT_PROTOCOL='tsukimi-cursor-review/v1';
export const CLIENT_TOKEN='cursor-disposable-fixture-'.repeat(3);
export const requestBytes=(operation,args={})=>Buffer.from(JSON.stringify({protocol:CLIENT_PROTOCOL,operation,...args}));
export async function cursorClientFixture(handle,{names='IP:127.0.0.1,DNS:localhost'}={}){
  const directory=mkdtempSync(join(tmpdir(),'cursor-client-tls-'));
  const config=join(directory,'openssl.cnf'),certPath=join(directory,'cert.pem'),keyPath=join(directory,'key.pem');
  writeFileSync(config,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=localhost\n[ext]\nsubjectAltName='+names+'\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,digitalSignature,keyEncipherment\n');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',certPath,'-config',config,'-days','1'],{stdio:'ignore'});
  const server=https.createServer({key:readFileSync(keyPath),cert:readFileSync(certPath)},handle);
  const sockets=new Set();server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const url=`https://127.0.0.1:${server.address().port}/internal/cursor-review`;
  return {url,server,directory,async run(input,options={}){
    const env={PATH:process.env.PATH,CURSOR_REVIEW_URL:url,CURSOR_REVIEW_TOKEN:CLIENT_TOKEN,NODE_EXTRA_CA_CERTS:certPath,...options.env};
    for(const [name,value]of Object.entries(env))if(value===undefined)delete env[name];
    const child=spawn(process.execPath,options.nodeArgs??[CLIENT,...(options.args??[])],{env,stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='',outputBytes=0;
    const read=key=>chunk=>{outputBytes+=chunk.length;if(outputBytes>262144){child.kill('SIGKILL');return;}if(key==='out')stdout+=chunk.toString();else stderr+=chunk.toString();};
    child.stdout.on('data',read('out'));child.stderr.on('data',read('err'));child.stdin.on('error',()=>{});
    if(input!==null)child.stdin.end(input);
    const timer=setTimeout(()=>child.kill('SIGKILL'),30000);
    try{return await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal,stdout,stderr}));});}
    finally{clearTimeout(timer);child.stdin.destroy();}
  },async close(){for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));rmSync(directory,{recursive:true,force:true});}};
}
