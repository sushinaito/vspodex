import fs from 'node:fs';
import {resolve,dirname,basename,join,isAbsolute} from 'node:path';
/** Render starts pnpm's worker package in apps/worker. Resolve only the two
 * shipped working-directory shapes, never an environment-selected source. The
 * profile loader independently checks every ancestor, file and immutable pin. */
export function resolveClaudeReviewSourceRoot(cwd:string=process.cwd()):string{
 if(typeof cwd!=='string'||!isAbsolute(cwd)||resolve(cwd)!==cwd||fs.realpathSync(cwd)!==cwd)throw Error('Claude source working directory unavailable');
 const root=basename(cwd)==='worker'&&basename(dirname(cwd))==='apps'?resolve(cwd,'../..'):cwd;
 for(const name of ['package.json','pnpm-workspace.yaml']){const stat=fs.lstatSync(join(root,name));if(!stat.isFile()||stat.isSymbolicLink())throw Error('Claude source workspace unavailable');}
 if(fs.realpathSync(root)!==root)throw Error('Claude source root unavailable');return root;
}
