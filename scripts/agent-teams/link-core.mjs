/** Link this repository's development peers to an existing read-only Core checkout. */
import {readdir,readFile,mkdir,symlink,lstat,unlink,realpath} from 'node:fs/promises'
import {resolve,join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..')
if(!process.argv[2])throw new Error('Usage: node scripts/link-core.mjs /path/to/tandem-core')
const core=await realpath(process.argv[2]),modules=join(root,'packages/agent-teams/node_modules')
await mkdir(modules,{recursive:true})
if((await lstat(modules)).isSymbolicLink())throw new Error('Plugin node_modules must be a real local directory, not a symlink')
let count=0
for(const category of ['packages','vendor']){
 for(const first of await readdir(join(core,category),{withFileTypes:true})){
  if(!first.isDirectory())continue
  const paths=category==='vendor'?[join(core,category,first.name)]:(await readdir(join(core,category,first.name),{withFileTypes:true})).filter(x=>x.isDirectory()).map(x=>join(core,category,first.name,x.name))
  for(const path of paths){
   let pkg
   try{pkg=JSON.parse(await readFile(join(path,'package.json'),'utf8'))}catch(error){if(error.code==='ENOENT')continue;throw error}
   if(!pkg.name?.startsWith('@deepseek-ai/'))continue
   const target=join(modules,pkg.name)
   await mkdir(dirname(target),{recursive:true})
   let exists
   try{exists=await lstat(target)}catch(error){if(error.code!=='ENOENT')throw error}
   if(exists){if(!exists.isSymbolicLink())throw new Error(`Refusing to overwrite dependency directory ${pkg.name}`);if(!target.startsWith(modules+'/'))throw new Error('Invalid local link target');await unlink(target)}
   await symlink(path,target);count++
  }
 }
}
console.log(`Linked ${count} Core development peers inside packages/agent-teams/node_modules; Core unchanged.`)
