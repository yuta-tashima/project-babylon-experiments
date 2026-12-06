// Local research only. Explicitly run trusted fixtures, not arbitrary documents.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, lstatSync, mkdtempSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';


const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const LIMIT = 2 * 1024 * 1024;
const exact = (obj, fields) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
      Object.keys(obj).sort().join(',') !== [...fields].sort().join(',')) throw Error('Unexpected document fields');
};
function validateData(data) {
  if (!Array.isArray(data) || data.length < 1 || data.length > 1000 ||
      data.some(n => !Number.isSafeInteger(n) || n < 0 || n > 1000000)) throw Error('Invalid amounts');
}
function readBounded(file, limit) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) throw Error('Invalid file or size');
  const b = readFileSync(file);
  if (b.length > limit) throw Error('Size limit');
  return b;
}
function decodeDocument(file, trustedHash) {
  const doc = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(readBounded(file, LIMIT)));
  exact(doc, ['version','kind','data','module','sha256']);
  if (doc.version !== 1 || doc.kind !== 'babylon.amount-total') throw Error('Unsupported document format');
  validateData(doc.data);
  if (typeof doc.module !== 'string' || typeof doc.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(doc.sha256)) throw Error('Invalid module metadata');
  const bytes = Buffer.from(doc.module, 'base64');
  if (bytes.toString('base64') !== doc.module || bytes.length === 0 || bytes.length > 1024*1024) throw Error('Invalid module encoding');
  if (digest(bytes) !== doc.sha256) throw Error('Module SHA256 mismatch');
  if (trustedHash !== undefined && (!/^[0-9a-f]{64}$/.test(trustedHash) || doc.sha256 !== trustedHash)) throw Error('Module does not match independently trusted SHA256');
  const wasm = new WebAssembly.Module(bytes);
  // wasi-libc also imports the clock; this is not a deterministic-execution guarantee.
  const allowed = new Set(['fd_read','fd_write','fd_close','fd_seek','fd_fdstat_get','proc_exit','clock_time_get']);
  if (WebAssembly.Module.imports(wasm).some(x => x.module !== 'wasi_snapshot_preview1' || x.kind !== 'function' || !allowed.has(x.name))) throw Error('Unexpected module import');
  if (!WebAssembly.Module.exports(wasm).some(x => x.name === '_start' && x.kind === 'function')) throw Error('Missing WASI command');
  return {doc,bytes};
}
function run(exe,args,options={}) {
  const r = spawnSync(exe,args,{encoding:'utf8',shell:false,timeout:15000,maxBuffer:128*1024,...options});
  if (r.error || r.status !== 0) throw Error('Child failed: ' + (r.error?.message ?? r.status) + '\n' + (r.stderr ?? ''));
  return r.stdout;
}
function pack(modulePath,dataPath,out) {

  const data = JSON.parse(readBounded(dataPath,65536).toString('utf8').replace(/^\uFEFF/,''));
  validateData(data);
  const bytes = readBounded(modulePath,1024*1024);
  const doc = {version:1,kind:'babylon.amount-total',data,module:bytes.toString('base64'),sha256:digest(bytes)};
  writeFileSync(out,JSON.stringify(doc)+'\n',{flag:'wx'});
  decodeDocument(out);
  console.log(JSON.stringify({document:out,moduleBytes:bytes.length,documentBytes:lstatSync(out).size,sha256:doc.sha256}));
}
function open(runtime,file,trustedHash) {
  const {doc,bytes} = decodeDocument(file,trustedHash);
  if (!/^[0-9a-f]{64}$/.test(trustedHash) || doc.sha256 !== trustedHash) throw Error('Module does not match independently trusted SHA256');
  const workspace = join(root,'.sandbox','workspace');
  mkdirSync(workspace,{recursive:true,mode:0o700});
  const dir = mkdtempSync(join(workspace,'babylon-doc-'));
  const wasm = join(dir,'document.wasm');
  writeFileSync(wasm,bytes,{flag:'wx'});
  const input = [doc.data.length,...doc.data].join('\n')+'\n';
  const stdout = run(runtime,['run','-C','cache=n','-W','fuel=10000000,max-memory-size=16777216,timeout=2s','-S','inherit-network=n,tcp=n,udp=n,http=n',wasm],{cwd:dir,input});
  const output=JSON.parse(stdout);
  exact(output,['count','total']);
  if (output.count !== doc.data.length || !Number.isSafeInteger(output.total)) throw Error('Invalid result');
  console.log(JSON.stringify(output));
}
try {
  const [action,receipt,...args] = process.argv.slice(2);
  if (action==='pack' && args.length===2) pack(receipt,...args.map(x=>resolve(x)));
  else if(action==='open-trusted' && args.length===2) open(receipt,resolve(args[0]),args[1]);
  else throw Error('Usage: probe.mjs pack <module.wasm> <data.json> <document.json> | open-trusted <wasmtime> <document.json> <trusted-sha256>');
} catch(e) { console.error(e.message); process.exitCode=1; }
