import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
function fixture(reply, configured = true) {
  const elements = new Map(), messages = [];
  const document = {createElement() {return {};}, getElementById(id) {
    if (!elements.has(id)) elements.set(id,{textContent:'', disabled:false, listeners:{},
      addEventListener(type,fn){this.listeners[type]=fn;}, replaceChildren(){}});
    return elements.get(id);
  }};
  const chrome={runtime:{sendMessage:async message=>{
    messages.push(message.type);
    return message.type === 'CW_STATUS' ? {ok:true,configured,baseUrl:'http://127.0.0.1:9876',accountKey:'home'} : reply;
  },openOptionsPage:async()=>{}}};
  const code=readFileSync(new URL('../../extension/popup.mjs',import.meta.url),'utf8');
  vm.runInNewContext(code,{document,chrome,setInterval(){},Date});
  return {elements,messages,ready:() => new Promise(resolve => setImmediate(resolve))};
}

test('popup delegates dashboard opening to the worker',async()=>{
  const f=fixture({ok:true,configured:true,baseUrl:'http://127.0.0.1:9876',accountKey:'home',approvals:{}});
  await f.ready();
  await f.elements.get('dashboard').listeners.click();
  assert.deepEqual(f.messages,['CW_STATUS','CW_OPEN_DASHBOARD']);
});
test('popup displays dashboard connection errors',async()=>{
  const f=fixture({ok:false,error:'配对码无效'});
  await f.ready();
  await f.elements.get('dashboard').listeners.click();
  assert.match(f.elements.get('status').textContent,/配对码无效/);
});
test('popup opens its local connection instructions after automatic pairing fails',async()=>{
  const f=fixture({ok:false,error:'未找到有效凭证'},false);
  await f.ready();
  await f.elements.get('dashboard').listeners.click();
  assert.deepEqual(f.messages,['CW_STATUS','CW_RECONNECT']);
  assert.equal(f.elements.get('connection-help').hidden,false);
  assert.equal(f.elements.get('connection-help').open,true);
});
