// Local full-MV3 load probe. No logged-in profile and no shopping navigation.
// A missing worker is an incomplete probe, not a passed test or proof of a code defect.
import {createRequire} from 'node:module';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const require=createRequire(import.meta.url);let p;
try{p=require('playwright');}catch{p=require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||'','playwright'));}
const root=fileURLToPath(new URL('../../extension/',import.meta.url));
const profile=mkdtempSync(path.join(tmpdir(),'cw-mv3-'));let context;
try{
 context=await p.chromium.launchPersistentContext(profile,{headless:true,executablePath:process.env.CARTWATCH_CHROMIUM||p.chromium.executablePath(),args:[`--disable-extensions-except=${root}`,`--load-extension=${root}`]});
 let worker=context.serviceWorkers()[0];
 if(!worker){try{worker=await context.waitForEvent('serviceworker',{timeout:10000});}catch{}}
 if(!worker){console.log('INCOMPLETE: no extension service worker observed in the managed Chromium test window; full MV3 load and lifetime are not accepted. No browser policies were changed.');process.exitCode=2;}
 else{
  const status=await worker.evaluate(async()=>({id:chrome.runtime.id,version:chrome.runtime.getManifest().version,alarms:(await chrome.alarms.getAll()).map(a=>a.name)}));
  console.log('OBSERVED: '+JSON.stringify(status));
  console.log('Loading observation only; permissions, real webRequest events, browser restarts and shopping accounts still require local acceptance.');
 }
}finally{await context?.close();rmSync(profile,{recursive:true,force:true});}
