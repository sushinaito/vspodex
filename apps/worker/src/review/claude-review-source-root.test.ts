import {expect,it} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import {join} from 'node:path';
const implementation:Record<string,any>=await import(/* @vite-ignore */ './'+'claude-review-source-root').catch(()=>({}));
it('resolves shipped source from repository and Render pnpm worker working directories only',()=>{
 const root=fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(),'claude-root-')));
 try{fs.mkdirSync(join(root,'apps/worker'),{recursive:true});fs.writeFileSync(join(root,'pnpm-workspace.yaml'),'packages: [apps/*]');fs.writeFileSync(join(root,'package.json'),'{}');fs.writeFileSync(join(root,'apps/worker/package.json'),'{}');
  expect(implementation.resolveClaudeReviewSourceRoot(root)).toBe(root);expect(implementation.resolveClaudeReviewSourceRoot(join(root,'apps/worker'))).toBe(root);
  fs.mkdirSync(join(root,'unrelated'));expect(()=>implementation.resolveClaudeReviewSourceRoot(join(root,'unrelated'))).toThrow();
 }finally{fs.rmSync(root,{recursive:true});}
});
it('refuses symlink-selected source roots and absent workspace markers',()=>{
 const parent=fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(),'claude-root-')));
 try{const root=join(parent,'actual');fs.mkdirSync(root);fs.writeFileSync(join(root,'pnpm-workspace.yaml'),'packages: []');fs.writeFileSync(join(root,'package.json'),'{}');fs.symlinkSync(root,join(parent,'alias'));expect(()=>implementation.resolveClaudeReviewSourceRoot(join(parent,'alias'))).toThrow();fs.unlinkSync(join(root,'pnpm-workspace.yaml'));expect(()=>implementation.resolveClaudeReviewSourceRoot(root)).toThrow();
 }finally{fs.rmSync(parent,{recursive:true});}
});
