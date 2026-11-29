import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';

const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'native-init').catch(()=>({}));

// Round 6 of the #1485 review: index.ts initialized the native runtime once without
// writer authority, and runServe's later request for it got the cached result, so the
// serving process never claimed the corrections writer. One function decides the
// authority, and the entrypoint's single initialization uses it.
it('only serve initializes the native runtime with corrections-writer authority',()=>{
 expect(implementation.nativeInitMode('serve')).toEqual({identityRecovery:false,correctionsWriter:true});
 for(const cmd of['poll','websub-renew','d1-soak','classify-streams','collaborator-delete'])expect(implementation.nativeInitMode(cmd)).toEqual({identityRecovery:false,correctionsWriter:false});
 for(const cmd of['auth-identity-recover','auth-identity-delete'])expect(implementation.nativeInitMode(cmd)).toEqual({identityRecovery:true,correctionsWriter:false});
});
it('the entrypoint initializes native commands with that authority',()=>{
 const source=readFileSync(new URL('../index.ts',import.meta.url),'utf8');
 expect(source).toMatch(/native!\.initialize\(ac\.signal,\s*nativeInitMode\(cmd\)\)/);
});
