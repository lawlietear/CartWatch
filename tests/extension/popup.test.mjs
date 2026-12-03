import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
function fixture(reply) {
  const elements = new Map(), messages = [];
  const document = {getElementById(id) { if(!elements.has(id)) elements.set(id,{textContent:'',disabled:false,listeners:{},addEventListener(type,fn){this.listeners[type]=fn;}}); return elements.get(id); }};
  const chrome={runtime:{sendMessage:async message=>{messages.push(message.type);return reply;},openOptionsPage:async()=>{}}};
  const code=readFileSync(new URL('../../extension/popup.mjs',import.meta.url),'utf8');
  vm.runInNewContext(code,{document,chrome,setInterval(){},Date});
  return {elements,messages};
}

test('popup delegates dashboard opening to the worker',async()=>{
  const f=fixture({ok:true,configured:true,baseUrl:'http://127.0.0.1:9876',accountKey:'home',approvals:{}});
  await f.elements.get('dashboard').listeners.click();
  assert.deepEqual(f.messages,['CW_STATUS','CW_OPEN_DASHBOARD']);
});
test('popup displays dashboard connection errors',async()=>{
  const f=fixture({ok:false,error:'配对码无效'});
  await f.elements.get('dashboard').listeners.click();
  assert.equal(f.elements.get('status').textContent,'配对码无效');
});
