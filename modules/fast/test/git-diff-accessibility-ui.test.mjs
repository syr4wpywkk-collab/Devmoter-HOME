import test from 'node:test';
import * as fetchTimeout from "../src/fetch-with-timeout.mjs";
import assert from 'node:assert/strict';
import * as i18nCore from '../src/i18n-core.mjs';
import {readFile} from 'node:fs/promises';
import {JSDOM} from 'jsdom';
import ts from 'typescript-legacy';
const compiled=ts.transpileModule(await readFile(new URL('../src/workspace-tools.ts',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
const settle=()=>new Promise(r=>setImmediate(r));
test('Unified and split diffs expose addition/deletion text while Copy keeps the original API diff',async t=>{
 const dom=new JSDOM('<body></body>',{url:'http://localhost',runScripts:'outside-only'});t.after(()=>dom.window.close());const w=dom.window;
 w.exports={};w.require=name=>name==='./i18n'?i18nCore:name==='./fetch-with-timeout.mjs'?fetchTimeout:{};w.matchMedia=()=>({matches:false});let copied='';Object.defineProperty(w.navigator,'clipboard',{value:{writeText:async s=>{copied=s}}});
 const diff='diff --git a/file.md b/file.md\n--- a/file.md\n+++ b/file.md\n@@ -1 +1 @@\n-old\n+new\n';
 w.fetch=async url=>new Response(JSON.stringify(url==='/api/projects'?{projects:[{id:'p1',name:'A',path:'/a'}]}:url.includes('/git/status')?{isGit:true,branch:'main',modified:1}:url.includes('/git/files')?{files:[{path:'file.md',status:['modified']}],total:1,hasMore:false}:{isGit:true,path:'file.md',diff,scope:'working'}));
 w.eval(compiled);w.exports.mountWorkspaceTools();w.document.querySelector('.pocket-git-trigger').click();await settle();await settle();
 w.document.querySelector('.pocket-git-file').click();await settle();await settle();
 for(const mode of ['Unified','Split']){
  [...w.document.querySelectorAll('.pocket-diff-mode button')].find(b=>b.textContent===mode).click();
  assert.ok(w.document.querySelector('[aria-label="Added line: new"]'));assert.ok(w.document.querySelector('[aria-label="Deleted line: old"]'));
  assert.ok([...w.document.querySelectorAll('.pocket-diff-marker')].some(n=>n.textContent==='+ '));
 }
 [...w.document.querySelectorAll('.pocket-diff-toolbar button')].find(b=>b.textContent==='Copy').click();assert.equal(copied,diff);
});

test('Git failures offer an actual read-only retry and closing restores focus and scroll',async t=>{
 const dom=new JSDOM('<body><button id="entry">Git</button></body>',{url:'http://localhost',runScripts:'outside-only'});t.after(()=>dom.window.close());const w=dom.window;
 w.exports={};w.require=name=>name==='./i18n'?i18nCore:name==='./fetch-with-timeout.mjs'?fetchTimeout:{};w.matchMedia=()=>({matches:false});let attempts=0;
 w.fetch=async()=>{attempts++;return new Response(JSON.stringify({error:'Temporary failure'}),{status:503})};
 w.eval(compiled);w.exports.mountWorkspaceTools();w.document.querySelector('#entry').focus();w.document.querySelector('.pocket-git-trigger').click();await settle();
 assert.equal(w.document.body.style.overflow,'hidden');
 const retry=w.document.querySelector('.pocket-git-empty button');assert.ok(retry);retry.click();await settle();assert.equal(attempts,2);
 w.document.querySelector('#pocketGitClose').click();assert.equal(w.document.body.style.overflow,'');assert.equal(w.document.activeElement.id,'entry');
});

test('Rename-only entries keep the old and new path consistent and explain the empty patch', async t => {
  const dom = new JSDOM('<body></body>', { url: 'http://localhost', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window;
  w.exports = {};
  w.require = name => name === './i18n' ? i18nCore : name === './fetch-with-timeout.mjs' ? fetchTimeout : {};
  w.matchMedia = () => ({ matches: false });
  const diff = 'diff --git a/old name.txt b/new name.txt\nsimilarity index 100%\nrename from old name.txt\nrename to new name.txt\n';
  const file = { path: 'new name.txt', originalPath: 'old name.txt', status: ['renamed'], additions: 0, deletions: 0, binary: false };
  w.fetch = async url => new Response(JSON.stringify(
    url === '/api/projects' ? { projects: [{ id: 'p1', name: 'A', path: '/a' }] }
      : url.includes('/git/status') ? { isGit: true, branch: 'main', modified: 1 }
        : url.includes('/git/files') ? { files: [file], total: 1, hasMore: false }
          : { isGit: true, path: file.path, originalPath: file.originalPath, diff, scope: 'all', binary: false, status: file.status }
  ));
  w.eval(compiled);
  w.exports.mountWorkspaceTools();
  w.document.querySelector('.pocket-git-trigger').click();
  await settle(); await settle();
  assert.equal(w.document.querySelector('.pocket-git-file strong')?.textContent, 'old name.txt → new name.txt');
  w.document.querySelector('.pocket-git-file').click();
  await settle(); await settle();
  assert.equal(w.document.querySelector('.pocket-diff-toolbar strong')?.textContent, 'old name.txt → new name.txt');
  assert.ok([...w.document.querySelectorAll('.pocket-git-empty')].some(node => node.textContent === 'File renamed without content changes.'));
  assert.ok([...w.document.querySelectorAll('.pocket-diff-line.meta')].some(node => node.textContent.includes('rename from old name.txt')));
});

test('Git metadata distinguishes untracked and modified files without line counts',async t=>{
 const dom=new JSDOM('<body></body>',{url:'http://localhost',runScripts:'outside-only'});
 t.after(()=>dom.window.close());
 const w=dom.window;
 w.exports={};
 w.require=name=>name==='./i18n'?i18nCore:name==='./fetch-with-timeout.mjs'?fetchTimeout:{};
 w.matchMedia=()=>({matches:false});
 w.fetch=async url=>new Response(JSON.stringify(url==='/api/projects'
  ?{projects:[{id:'p1',name:'A',path:'/a'}]}
  :url.includes('/git/status')?{isGit:true,branch:'main',modified:1,untracked:1}
  :{files:[
   {path:'new.md',status:['untracked'],additions:null,deletions:null},
   {path:'old.md',status:['modified'],additions:null,deletions:null}
  ],total:2,hasMore:false}));
 w.eval(compiled);
 w.exports.mountWorkspaceTools();
 w.document.querySelector('.pocket-git-trigger').click();
 await settle();await settle();
 assert.deepEqual([...w.document.querySelectorAll('.pocket-git-file-copy small')].map(e=>e.textContent),['new file','modified']);
});
