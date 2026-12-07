'use strict';
const $ = id => document.getElementById(id);
const savedSessionKey = 'cartwatch-browser-session';
const browserStorage = (()=>{try{return window.localStorage;}catch{return null;}})();
let token = sessionStorage.getItem('cartwatch-token') || '';
let usingSession = false;
if(!token){
  token=browserStorage?.getItem(savedSessionKey)||'';
  usingSession=Boolean(token);
}
function consumePairingFragment() {
  const fragment = new URLSearchParams(location.hash.slice(1));
  if (!fragment.has('token')) return null;
  history.replaceState(null,'',location.pathname+location.search);
  return fragment.get('token');
}
let state = null;
const platformNames={all:'全部平台',jd:'京东购物车',taobao:'淘宝购物车'};
const savedPlatform=browserStorage?.getItem('cartwatch-platform');
let platform = Object.hasOwn(platformNames,savedPlatform)?savedPlatform:'all';
let itemView = 'timeline';
let axisSelection = null;
let changeHours = 24;
let longViewPeriod = 24;
let shortPeriod = 24;
let axisOpenVersion=0;
const longWindows=new Map();
const periodNames={24:'24 小时',48:'48 小时',168:'近一周',336:'近两周',720:'近一月',2160:'近一季',4320:'近半年',8760:'近一年'};
const periodMark=()=>changeHours<=48?changeHours+'h':periodNames[changeHours];
const supportsLongPeriod=view=>view!=='focus';
let deskMode = 'ready';
let deskOpened = false;
let deskSearchChanged = false;
let deskSelectedId = null;
let deskOrder = [];
let followDeskItem = null;
let deskEntryFocus = false;
let deskFromAxis = false;
let toastTimer;
let refreshVersion = 0;
let trendVersion = 0;
let trendItem = null;
let lastConnectedAt = null;
let historyRow = null;
let trendData = null;
const thumbnailLoads = new Map();
const expandedItems = new Set();
const visibleThumbnails = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    visibleThumbnails.unobserve(entry.target);
    showThumbnail(entry.target);
  }
}, {rootMargin:'160px'});

async function showThumbnail(frame) {
  const {id, key}=frame.dataset, session=token;
  const cacheId=id+'/'+key;
  let cached=thumbnailLoads.get(cacheId);
  if(!cached || cached.expires<Date.now()){
    cached={expires:Date.now()+300000,request:api('items/'+id+'/thumbnail').then(result=>result.image).catch(()=>null)};
    thumbnailLoads.set(cacheId,cached);
    if(thumbnailLoads.size>200)thumbnailLoads.delete(thumbnailLoads.keys().next().value);
  }
  const source=await cached.request;
  if(!frame.isConnected || session!==token || !source?.startsWith('data:image/png;base64,'))return;
  const img=new Image();
  img.alt='';
  img.onload=()=>{
    img.onload=null;
    if(session!==token)return;
    cached.picture=img;
    if(frame.isConnected)frame.replaceChildren(img);
  };
  img.src=source;
}
function toast(message) {
  $('toast').textContent = message; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => {$('toast').hidden = true;}, 4500);
}
async function api(path, method = 'GET', body, timeout=15000) {
  const requestToken = token;
  const response = await fetch('/api/v1/' + path, {method, signal: AbortSignal.timeout(timeout), headers: {'Authorization':(usingSession?'Session ':'Bearer ') + requestToken, ...(body === undefined ? {} : {'Content-Type':'application/json'})}, body: body === undefined ? undefined : JSON.stringify(body)});
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && token === requestToken) {
      disconnect('连接已失效');
      showPairError('配对码无效或连接已过期，请重新配对。');
    }
    const error=new Error(data.error || (response.status === 409 ? '已有汇报正在运行' : '请求失败'));
    error.status=response.status;throw error;
  }
  return data;
}
const money = value => typeof value === 'number' ? '¥' + (value / 100).toFixed(2) : '—';
const date = value => value ? new Date(value).toLocaleString('zh-CN', {timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}) : '未更新';
const stale = item => typeof item.stale==='boolean' ? item.stale : (!item.last_seen || Date.now()-Date.parse(item.last_seen) > ((state?.config?.scan_interval_minutes||120)*1.5+5)*60000);
const targetMatches = item => item.target_context_matches !== false;
const changeDirection = change => change.price_fen < change.previous_fen ? 'down' : 'up';
function el(tag, className, text) { const node = document.createElement(tag); if(className)node.className=className;if(text!==undefined)node.textContent=text;return node; }
function safeLink(url) { try { const u=new URL(url);return u.protocol==='https:' && ['item.jd.com','item.taobao.com','detail.tmall.com'].includes(u.hostname) ? u.href : null;}catch{return null;} }
function agentLabel(status) {
  return ({not_run:'尚未运行',running:'正在生成汇报',completed:'Agent 汇报已生成',awaiting_agent:'已生成数据摘要，等待配置 Agent',failed:'汇报失败'})[status] || status || '尚未运行';
}
function cartItems(){
  return platform==='all'?state.items:state.items.filter(item=>item.platform===platform);
}
function renderCounts(){
  const items=cartItems();
  $('count').textContent=items.length;
  const focus=items.filter(i=>i.priority);
  $('watched').textContent=focus.length;
  $('targets').textContent=focus.filter(reachedTarget).length;
  $('missing').textContent=focus.filter(item=>item.seen_in_latest_scan===false).length;
  $('stale').textContent=items.filter(stale).length;
  for(const button of document.querySelectorAll('[data-platform]')){
    const p=button.dataset.platform, selected=p===platform;
    button.querySelector('span').textContent=p==='all'?state.items.length:state.items.filter(i=>i.platform===p).length;
    button.title=platformNames[p]+'已记录的商品规格数';
    button.classList.toggle('selected',selected);button.setAttribute('aria-pressed',String(selected));
  }
  const samples=$('products').hidden?state.items:items;
  const latest=samples.reduce((last,i)=>i.last_seen>last?i.last_seen:last,'');
  $('last-refresh').textContent=latest?'最近采样 '+date(latest):'等候首次采样';
  $('freshness-label').textContent='超过 '+(state.health?.freshness_minutes??state.config.scan_interval_minutes*1.5+5)+' 分钟未取得有效样本';
}
async function saveItem(item,changes,message){
  const requestedToken=token;
  const saved=await api('items/'+item.id,'PATCH',changes);
  if(!state || token!==requestedToken)return;
  state.items=state.items.map(value=>value.id===item.id?{...value,...saved}:value);
  if(itemView==='review' && deskSelectedId===item.id)followDeskItem=item.id;
  renderCounts();
  try{await refresh(false,true);}
  catch(error){
    if(state && token===requestedToken)renderItems();
    toast(message+'；页面刷新失败，请稍后重试');return;
  }
  toast(message);
}
async function refresh(loadSettings=false, afterEdit=false) {
  const version = ++refreshVersion;
  try {
    const nextState = await api('state');
    if (!token || version !== refreshVersion) return;
    state = nextState;
    lastConnectedAt=new Date().toISOString();
    if(state.version)$('version-label').textContent=state.version;
    $('pairing').hidden=true; $('workspace').hidden=false;
    $('workspace-nav').hidden=false;$('workspace-settings').hidden=false;
    $('copy-token').hidden=usingSession;$('copy-token-help').hidden=!usingSession;
    $('connection').textContent='本地服务已连接';$('connection').classList.add('online');
    renderCounts();
    const heartbeat=state.extension_last_seen;
    $('extension-status').textContent=heartbeat ? '插件最近连接：'+date(heartbeat)+'（北京时间）' : '尚未收到插件连接。请安装插件并填写配对信息。';
    $('service-url').textContent=location.origin;
    $('agent-config').textContent=state.config.agent_enabled ? '已配置本地 Agent。汇报时使用本机现有账号和模型设置。' : '尚未配置 Agent。目前会生成数据摘要，不会调用模型。';
    const a=state.agent_status||{};
    $('agent-status').textContent=agentLabel(a.status)+((a.finished_at||a.generated_at)?' · '+date(a.finished_at||a.generated_at):'')+(a.error?' · '+a.error:'');
    $('run-report').disabled=a.status==='running';
    if(afterEdit || followDeskItem!=null || (!document.activeElement?.classList.contains('target-input') &&
      !document.querySelector('.desk-target[open]') && !$('history-panel').contains(document.activeElement)))renderItems();
    renderOperations();
    renderRunHistory();
    renderMaintenance();
    if(loadSettings){renderSettings();renderMaintenanceSettings();}
  } catch(error) {
    if(version!==refreshVersion){if(error.status===401)throw error;return;}
    $('connection').textContent='本地服务未连接';$('connection').classList.remove('online');
    if(state){
      $('collection-health').hidden=false;$('collection-health').textContent='本地服务连接中断。下方为 '+date(lastConnectedAt)+' 的缓存，不代表当前仍在运行。请检查服务；服务停止时无法自行发送故障通知。';
      $('runs-updated').textContent='连接中断 · 缓存于 '+date(lastConnectedAt);
      $('runs-updated').classList.add('sample-warning');
    }
    if (!state) {$('pairing').hidden=false;$('workspace').hidden=true;}
    throw error;
  }
}
function reachedTarget(item) {
  return !stale(item) && item.seen_in_latest_scan!==false && targetMatches(item) && item.target_fen!=null && item.price_fen!=null && item.price_fen<=item.target_fen;
}
function selectItemView(view) {
  if(view!==itemView)closeTrend();
  itemView=view;
  if(view!=='review'){deskFromAxis=false;deskEntryFocus=false;}
  const filters=$('item-filter');
  filters.querySelector('[value="changed"]').hidden=view!=='all';
  if(view!=='all' && filters.value==='changed')filters.value='all';
  changeHours=supportsLongPeriod(view)?longViewPeriod:shortPeriod;
  syncRangeControls();
  document.querySelectorAll('[data-view]').forEach(button=>{
    const selected=button.dataset.view===view;
    button.classList.toggle('selected',selected);
    button.setAttribute('aria-pressed',String(selected));
  });
  $('item-sort').querySelector('[value="priority"]').hidden=view!=='focus';
  $('item-sort').querySelector('[value="decision"]').hidden=view!=='review';
  $('item-sort').value=defaultSort[view];
  if(state)renderItems();
}
function icon(name) {
  const ns='http://www.w3.org/2000/svg';
  const glyph=document.createElementNS(ns,'svg'), use=document.createElementNS(ns,'use');
  glyph.setAttribute('class','ui-icon');
  glyph.setAttribute('aria-hidden','true');
  use.setAttribute('href','/ui-icons.svg#'+name);
  glyph.append(use);
  return glyph;
}

const viewNames={timeline:'价格时间轴',review:'买前核价',focus:'重点关注',all:'全部商品'};
const defaultSort={timeline:'changed',review:'decision',focus:'priority',all:'cart'};
const priceKindNames={cart_display:'购物车采样价',product_display:'商品页展示价',app_display:'App 展示价',member_display:'会员展示价',coupon_estimate:'券后预估价',
  jd_plus_estimate:'PLUS 到手预估价',jd_government_estimate:'政府补贴预估价',jd_newcomer_estimate:'新人到手预估价',
  jd_subsidy_estimate:'补贴到手预估价',jd_claimed_subsidy_estimate:'领取补贴后预估价',
  jd_subsidized_display:'补贴展示价',jd_member_estimate:'会员到手预估价',jd_lv1_member_estimate:'Lv1 会员到手预估价',
  jd_flash_sale_display:'秒杀价',jd_bundle_display:'套装展示价',jd_bundle_estimate:'套装到手预估价'};

function productThumbnail(item) {
  const frame=el('span','product-thumbnail');
  frame.setAttribute('aria-hidden','true');
  frame.append(icon('image-square'),el('small',null,'暂无图'));
  if(item.image_key){
    frame.dataset.id=item.id;
    frame.dataset.key=item.image_key;
    const cached=thumbnailLoads.get(item.id+'/'+item.image_key);
    if(cached?.picture && cached.expires>Date.now())frame.replaceChildren(cached.picture.cloneNode());
    else visibleThumbnails.observe(frame);
  }
  return frame;
}

function priorityButton(item, withLabel=false) {
  const star=el('button','priority-button');
  star.dataset.itemId=item.id;
  star.title=item.priority?'移出重点关注':'加入重点关注';
  star.setAttribute('aria-pressed',String(item.priority));
  star.setAttribute('aria-label','重点关注 '+item.title+' '+(item.spec_text||item.sku_id||''));
  star.append(icon(item.priority?'star-fill':'star'));
  if(withLabel){star.classList.add('desk-star');star.append(item.priority?'已加星':'加星关注');}
  star.addEventListener('click',async()=>{
    star.disabled=true;
    try{
      await saveItem(item,{priority:!item.priority},item.priority?'已移出重点关注':'已加入重点关注');
      if(state)(document.querySelector('.priority-button[data-item-id="'+item.id+'"]')
        ||document.querySelector('[data-view="focus"]')).focus({preventScroll:true});
    }catch(error){toast(error.message);}finally{star.disabled=false;}
  });
  return star;
}

function platformBadge(item) {
  return el('span','platform-label '+item.platform,item.platform==='jd'?'京东':'淘宝');
}
function platformSpec(item) {
  const meta=el('small');
  const spec=item.spec_text||item.sku_id;
  meta.append(platformBadge(item));
  if(spec)meta.append(document.createTextNode(' · '+spec));
  return meta;
}
function productIdentity(item) {
  const cell=el('td','identity-cell');
  const identity=el('div','product-identity'), frame=productThumbnail(item);
  const info=el('div','product-info'), title=el('div','product-line');
  const link=el('a','product-title',item.title), href=safeLink(item.url);
  link.title=item.title;
  if(href){link.href=href;link.target='_blank';link.rel='noopener noreferrer';}
  const star=priorityButton(item);
  title.append(link,star);
  const variant=el('div','variant',item.spec_text||(item.sku_id?'SKU '+item.sku_id:'页面未显示规格'));
  variant.title=variant.textContent;
  const shop=el('div','shop');
  shop.append(platformBadge(item));
  if(item.shop && item.shop!=='default')shop.append(el('span',null,item.shop));
  info.append(title,variant,shop);
  identity.append(frame,info);
  cell.append(identity);
  return cell;
}

function movement(delta, className) {
  const direction=delta<0?'down':delta>0?'up':'flat';
  const label=el('strong',className+' '+direction);
  label.append(icon({down:'arrow-down-right',up:'arrow-up-right',flat:'minus'}[direction]),
    el('span',null,({down:'降 ',up:'涨 ',flat:'持平 '}[direction])+money(Math.abs(delta))));
  return label;
}

function targetInput(item) {
  const input=el('input','target-input');
  Object.assign(input,{type:'number',min:'0.01',max:'100000000',step:'0.01',placeholder:'未设置',inputMode:'decimal'});
  input.setAttribute('aria-label',item.title+'的目标价');
  input.value=item.target_fen==null?'':(item.target_fen/100).toFixed(2);
  return input;
}
function targetValue(input) {
  const raw=input.value.trim();
  if(!input.checkValidity() || input.validity.badInput || (raw && !/^\d+(\.\d{1,2})?$/.test(raw)))
    throw new Error('请输入 0.01—100000000 之间、最多两位小数的目标价');
  return raw?Math.round(Number(raw)*100):null;
}
function targetSettings(item) {
  const wrap=el('div','item-preferences');
  const label=el('label','target-editor','目标价');
  const target=targetInput(item), saved=target.value;
  target.addEventListener('change',async()=>{
    try{
      const value=targetValue(target);
      target.disabled=true;
      await saveItem(item,{target_fen:value},'目标价已保存，按当前数量、地区及价格类型比较');
    }catch(error){target.value=saved;toast(error.message);}finally{target.disabled=false;}
  });
  const watchLabel=el('label','watch-editor');
  const watch=el('input','watch-input');
  watch.type='checkbox';
  watch.checked=Boolean(item.watch);
  watch.dataset.itemId=item.id;
  watch.setAttribute('aria-label','关注 '+item.title);
  watch.addEventListener('change',async()=>{
    watch.disabled=true;
    try{await saveItem(item,{watch:watch.checked},'关注状态已保存');}
    catch(error){watch.checked=Boolean(item.watch);toast(error.message);}
    finally{watch.disabled=false;}
  });
  label.append(target);
  watchLabel.append(watch,document.createTextNode('价格提醒'));
  wrap.append(label,watchLabel);
  if(item.target_fen!=null && !targetMatches(item)){
    wrap.append(el('span','target-note stale','购买条件已变，目标价暂停'));
    if(item.target_context)wrap.append(el('span','target-note','原条件：数量 '+item.target_context.quantity+' · '+item.target_context.region_key));
    const rebind=el('button','quiet','按当前条件使用');
    rebind.addEventListener('click',async()=>{
      rebind.disabled=true;
      try{await saveItem(item,{target_fen:item.target_fen},'目标价已绑定当前购买条件');}
      catch(error){toast(error.message);}finally{rebind.disabled=false;}
    });
    wrap.append(rebind);
  }else if(item.target_fen!=null && !stale(item) && item.seen_in_latest_scan!==false){
    wrap.append(el('span','target-note',reachedTarget(item)?'已达目标价':'还差 '+money(item.price_fen-item.target_fen)));
  }
  return wrap;
}

function renderChangeEvents(timeline, events){
  timeline.replaceChildren();
  const first=events[0];
  const base=el('li','event-reference');
  const baseTime=el('time',null,date(first.previous_at));
  baseTime.dateTime=first.previous_at;
  base.append(baseTime,el('b',null,money(first.previous_fen)),el('small',null,'变价前'));
  timeline.append(base);
  for(const event of events){
    const point=el('li','event-point '+changeDirection(event));
    if(event.after_gap)point.classList.add('after-gap');
    const time=el('time',null,date(event.at));
    time.dateTime=event.at;
    const delta=event.price_fen-event.previous_fen;
    point.append(time,el('b',null,money(event.price_fen)),el('small',null,
      (delta<0?'降价 ':'涨价 ')+signedMoney(delta)+(event.after_gap?' · 采样有缺口':'')));
    timeline.append(point);
  }
}

function detailRow(item, events, itemWindow) {
  const row=el('tr','item-detail'), cell=el('td');
  row.id='detail-'+item.id;
  cell.colSpan=4;
  const strip=el('div','detail-strip');
  if(events.length){
    const timeline=el('ol','change-events');
    timeline.dataset.itemId=item.id;
    timeline.setAttribute('aria-label','按时间排列的变价记录');
    timeline.tabIndex=0;
    renderChangeEvents(timeline,events);
    strip.append(timeline);
    const record=item.timelineRecord;
    if(record && record.count>events.length){
      const more=el('button','secondary','查看全部 '+record.count+' 次变价');
      more.type='button';
      more.addEventListener('click',async()=>{
        more.disabled=true;
        try{
          const full=record.fullEvents||await allAxisEvents(item);
          if(!more.isConnected)return;
          renderChangeEvents(timeline,full);
          timeline.focus({preventScroll:true});
          more.remove();
        }catch(error){if(more.isConnected)toast(error.message);}
        finally{more.disabled=false;}
      });
      strip.append(more);
    }
  }else{
    const range=changeHours<=48?'最近 '+periodNames[changeHours]:periodNames[changeHours];
    strip.append(el('p','detail-empty',range+'未观察到变价。'));
    if(item.last_change){
      const old=item.last_change;
      strip.append(el('span','detail-meta','上次变价 '+date(old.at)+' · '+money(old.previous_fen)+' → '+money(old.price_fen)));
    }
  }
  const historyBtn=el('button','history-button secondary');
  historyBtn.dataset.itemId=item.id;
  historyBtn.setAttribute('aria-controls','history-panel');
  historyBtn.setAttribute('aria-expanded',String(trendItem?.id===item.id));
  const initialHours=itemView==='focus'?168:changeHours;
  historyBtn.append(icon('chart-line'),document.createTextNode(itemView==='focus'?'近 7 天趋势':'趋势 / 记录'));
  historyBtn.addEventListener('click',()=>showHistory(item,row,historyBtn,initialHours).catch(error=>toast(error.message)));
  strip.append(historyBtn);
  const review=el('button','quiet','在核价单查看');
  review.addEventListener('click',()=>openDeskItem(item));
  strip.append(review);
  const meta=el('div','detail-meta');
  const facts=['最近采样 '+date(item.last_seen),'监控最低 '+money(item.monitor_low_fen),item.quantity+' 件'];
  if(item.region_key && item.region_key!=='default')facts.push('地区 '+item.region_key);
  if(item.account_key && item.account_key!=='default')facts.push('账号 '+item.account_key);
  if(item.promotion_text)facts.push(item.promotion_text);
  if(itemWindow?.reference_at)facts.push('区间参考 '+date(itemWindow.reference_at));
  if(itemWindow?.has_sampling_gap)facts.push('区间有采样缺口');
  if(item.seen_in_latest_scan===false)facts.push('最近一轮未取得价格');
  meta.textContent=facts.join(' · ');
  const settings=el('div','detail-settings');
  settings.append(targetSettings(item),meta);
  cell.append(strip,settings);
  row.append(cell);
  return row;
}

function productRow(item, events) {
  const row=el('tr','item-row');
  row.dataset.itemId=item.id;
  const itemWindow=item.price_windows?.[changeHours], latest=events.at(-1);
  const current=el('td','current-cell');
  current.dataset.label='当前价格';
  const position=quotePosition(item);
  const quote=el('div','current-quote '+position.tone);
  const line=el('div','current-quote-line');
  line.append(el('strong','price',money(item.price_fen)));
  if(position.tone==='uncertain')line.append(el('span','sample-warning',position.label));
  else if(position.label)line.append(el('span','quote-status',position.label));
  quote.append(line,rangeLowStrip(item,itemWindow,position));
  if(position.tone==='uncertain' && item.last_seen)quote.append(el('small','axis-compare',date(item.last_seen)));
  current.append(quote);
  const net=el('td','net-cell');
  net.dataset.label=periodNames[changeHours]+'净变化';
  if(itemWindow?.change_fen!=null){
    net.append(movement(itemWindow.change_fen,'net-change'),
      el('span','reference-price',money(itemWindow.reference_fen)+' → '+money(itemWindow.last_fen)));
    if(itemWindow.has_sampling_gap)net.append(el('small','gap-note','采样有缺口'));
  }else net.append(el('span','insufficient','参考不足'));

  const last=el('td','last-cell');
  const toggle=el('button','record-toggle');
  toggle.dataset.itemId=item.id;
  toggle.setAttribute('aria-controls','detail-'+item.id);
  const caption=el('span','record-caption');
  if(latest){
    caption.append(movement(latest.price_fen-latest.previous_fen,'price-change'),
      el('span','record-count',(item.timelineRecord?.count??events.length)+' 次变价'));
    if(latest.new_low)caption.append(el('small','record-low','监控新低'));
  }else caption.append(el('span','record-count','采样详情'));
  toggle.append(caption,icon('caret-down'));
  last.append(toggle);
  row.append(productIdentity(item),current,net,last);
  $('items').append(row);
  function expand(open){
    toggle.setAttribute('aria-expanded',String(open));
    row.classList.toggle('expanded',open);
    if(open){
      const detail=detailRow(item,events,itemWindow);
      row.after(detail);
      if(trendItem?.id===item.id)mountTrend(detail);
    }else{
      if(trendItem?.id===item.id)closeTrend();
      $('detail-'+item.id)?.remove();
    }
  }
  if(expandedItems.has(item.id))expand(true);
  else toggle.setAttribute('aria-expanded','false');
  toggle.addEventListener('click',()=>{
    const open=!expandedItems.has(item.id);
    if(open)expandedItems.add(item.id);else expandedItems.delete(item.id);
    expand(open);
  });
}

function deskSignal(item, events) {
  const range=item.price_windows?.[changeHours];
  if(item.seen_in_latest_scan===false || item.price_fen==null)
    return {mode:'verify',rank:0,label:'本轮缺价',detail:'最近一次采集未取得这件商品的价格。'};
  if(stale(item))return {mode:'verify',rank:1,label:'采样过期',detail:'采样已超过当前采集间隔的有效期。'};
  if(item.target_fen!=null && !targetMatches(item))
    return {mode:'verify',rank:2,label:'目标价待核对',detail:'购买条件已经变化。请核对规格与数量，再使用原目标价。'};
  if(!range?.sample_count)
    return {mode:'verify',rank:3,label:'区间无采样',detail:'所选时间内没有同一购买条件的价格记录。'};
  const latest=events.at(-1), rebound=latest && changeDirection(latest)==='up' &&
    events.some(event=>changeDirection(event)==='down' && (!event.after_gap || event.previous_at>=range.start));
  if(reachedTarget(item)){
    const difference=item.target_fen-item.price_fen;
    return {mode:'ready',rank:0,label:'已达目标价',detail:difference?'比你的目标价低 '+money(difference)+'。':'最近采样价正好达到你的目标价。'};
  }
  const delta=range?.change_fen;
  if(rebound){
    const up=latest.price_fen-latest.previous_fen;
    return {mode:'ready',rank:2,label:'降后回涨',detail:'最近一次从 '+money(latest.previous_fen)+' 回涨 '+money(up)+'。'};
  }
  if(delta<0)return {mode:'ready',rank:1,label:'区间净降',detail:'较 '+date(range.reference_at)+' 的参考价低 '+money(-delta)+'。'};
  if(delta==null)return {mode:'verify',rank:3,label:'参考价待积累',detail:'可比采样还不够，暂时无法判断涨跌。'};
  if(delta>0)return {mode:'observe',rank:0,label:'区间净涨',detail:'较 '+date(range.reference_at)+' 的参考价高 '+money(delta)+'。'};
  if(events.length)return {mode:'observe',rank:1,label:'回到参考价',detail:'期间价格有波动，最近一次采样已回到参考价。'};
  return {mode:'observe',rank:2,label:'采样价持平',detail:'可比采样中没有观察到价格变化。'};
}

function deskTarget(item) {
  const details=el('details','desk-target');
  const summary=el('summary');
  summary.append(icon('bell'),item.target_fen==null?'设目标价':'调整目标价');
  const form=el('form','desk-target-form'), label=el('label',null,'目标价（元）');
  const input=targetInput(item);
  label.append(input);
  const watch=el('input','watch-input');
  watch.type='checkbox';watch.checked=Boolean(item.watch);
  const watchLabel=el('label','desk-watch');watchLabel.append(watch,'启用价格提醒');
  const terms=[item.quantity+' 件',priceKindNames[item.price_kind]||'页面展示价'];
  if(item.region_key && item.region_key!=='default')terms.push(item.region_key);
  const help=el('small',null,'比较条件为 '+terms.join(' · ')+'。留空保存可清除目标价。');
  if(item.target_fen!=null && !targetMatches(item))help.textContent='原目标价 '+money(item.target_fen)+' 的条件已变化。保存后按 '+terms.join(' · ')+' 比较。';
  const save=el('button',null,'保存'), cancel=el('button','quiet','取消');
  save.type='submit';cancel.type='button';
  const focusSummary=()=>document.querySelector('.desk-target>summary')?.focus({preventScroll:true});
  const reset=()=>{input.value=item.target_fen==null?'':(item.target_fen/100).toFixed(2);watch.checked=Boolean(item.watch);};
  details.addEventListener('toggle',()=>{if(details.open){input.focus({preventScroll:true});}else reset();});
  cancel.addEventListener('click',()=>{details.open=false;focusSummary();});
  details.addEventListener('keydown',e=>{if(e.key==='Escape'){details.open=false;focusSummary();}});
  form.addEventListener('submit',async e=>{
    e.preventDefault();
    try{
      const value=targetValue(input), changes={};
      if(value!==item.target_fen || (value!=null && !targetMatches(item)))changes.target_fen=value;
      if(watch.checked!==Boolean(item.watch))changes.watch=watch.checked;
      if(!Object.keys(changes).length){details.open=false;focusSummary();return;}
      save.disabled=true;
      // Keep an unsuccessful edit available for correction. A successful refresh can replace the form.
      await saveItem(item,changes,'核价设置已保存');
      details.open=false;focusSummary();
    }catch(error){toast(error.message);}finally{save.disabled=false;}
  });
  const buttons=el('div','desk-form-buttons');buttons.append(save,cancel);
  form.append(label,watchLabel,help,buttons);details.append(summary,form);
  return details;
}

function priceRuler(item) {
  const range=item.price_windows?.[changeHours], count=range?.sample_count??0;
  const low=range?.low_fen, high=range?.high_fen, last=range?.last_fen;
  const valid=count>0 && Number.isFinite(low) && Number.isFinite(high) && last!=null;
  const single=low===high, delayed=stale(item)||item.seen_in_latest_scan===false||count===0;
  const panel=el('div','price-ruler');
  const head=el('div','ruler-head');
  head.append(el('span',null,delayed?'上次采样价':priceKindNames[item.price_kind]||'页面采样价'),el('small',null,periodNames[changeHours]+' · '+count+' 次采样'));
  const price=el('div','desk-price'), value=item.price_fen;
  if(value!=null){
    const [integer,decimal]=(value/100).toFixed(2).split('.');
    price.append(el('span','currency','¥'),document.createTextNode(integer),el('span','fraction','.'+decimal));
  }else price.textContent='—';
  const quote=el('div','ruler-quote');quote.append(price);
  if(!delayed && range?.change_fen!=null && range.change_fen!==0){
    const delta=range.change_fen, net=el('span','ruler-net '+(delta<0?'fell':'rose'));
    net.append(icon(delta<0?'arrow-down-right':'arrow-up-right'),'净'+(delta<0?'降 ':'涨 ')+money(Math.abs(delta)));
    net.title='较 '+date(range.reference_at)+' 的参考价';
    quote.append(net);
  }
  panel.append(head,quote);
  if(!valid){
    panel.append(el('div','ruler-empty','这段时间没有可绘制的同条件价格。'));
    return panel;
  }
  const target=targetMatches(item)?item.target_fen:null;
  const hasTarget=target!=null, outside=hasTarget && (target<low || target>high);
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','ruler-scale');svg.setAttribute('aria-hidden','true');
  const mark=(tag,attrs)=>{
    const node=document.createElementNS(svg.namespaceURI,tag);
    for(const [name,val] of Object.entries(attrs))node.setAttribute(name,val);
    svg.append(node);
  };
  const position=number=>single?'50%':(100*(number-low)/(high-low))+'%';
  if(!single){
    mark('line',{x1:'0%',x2:'100%',y1:21,y2:21,class:'ruler-line'});
    for(let i=0;i<=20;i++)mark('line',{x1:i*5+'%',x2:i*5+'%',y1:i%5===0?11:16,y2:21,class:'ruler-tick'});
  }
  if(hasTarget && !outside)mark('line',{x1:position(target),x2:position(target),y1:3,y2:33,class:'ruler-target'});
  mark('circle',{cx:position(last),cy:21,r:8,class:'ruler-point-ring'});
  mark('circle',{cx:position(last),cy:21,r:3.5,class:'ruler-point'});
  const scale=el('div','ruler-axis');scale.append(svg);
  const ends=el('div','ruler-ends');
  if(single){ends.classList.add('single');ends.append(count===1?'仅一次采样 · '+money(last):count+' 次采样同价');}
  else ends.append(el('span',null,'低 '+money(low)),el('span',null,'高 '+money(high)));
  const legend=el('div','ruler-legend'), current=el('span','ruler-key','最近采样');
  if(!single && last===low)current.append(' · 区间最低');
  if(!single && last===high)current.append(' · 区间最高');
  legend.append(current);
  if(hasTarget){
    const qualifier=outside?(target<low?'低于区间':'高于区间'):'';
    legend.append(el('span',outside?'target-outside':'ruler-target-key','目标 '+money(target)+(qualifier?' · '+qualifier:'')));
  }
  panel.append(scale,ends,legend);
  return panel;
}

function deskHero(item, signal) {
  const card=$('desk-card'), range=item.price_windows?.[changeHours];
  card.hidden=false;
  const face=el('div','desk-face'), photo=productThumbnail(item);
  const info=el('div','desk-info'), meta=el('div','desk-seller');
  meta.append(platformBadge(item));
  if(item.shop && item.shop!=='default')meta.append(el('span',null,item.shop));
  const title=el('h2','desk-title',item.title);title.id='desk-title';title.tabIndex=-1;
  const spec=el('div','desk-spec',[item.spec_text||(item.sku_id?'SKU '+item.sku_id:'页面未显示规格'),item.quantity+' 件'].join(' · '));
  const reason=el('div','desk-reason '+signal.mode);
  reason.append(icon(signal.mode==='verify'?'clock-clockwise':signal.rank===0&&signal.mode==='ready'?'star':'chart-line'),el('strong',null,signal.label));
  const nameExpanded=card.dataset.itemId===item.id && card.querySelector('.desk-show-title')?.getAttribute('aria-expanded')==='true';
  info.append(meta,title,spec);
  if(item.title.length>28 || spec.textContent.length>32){
    info.classList.add('has-long-name');
    const toggle=el('button','desk-show-title');
    function expand(open){
      info.classList.toggle('show-full-name',open);toggle.setAttribute('aria-expanded',String(open));
      toggle.textContent=open?'收起品名与规格':'完整品名与规格';
    }
    expand(Boolean(nameExpanded));
    toggle.addEventListener('click',()=>expand(toggle.getAttribute('aria-expanded')!=='true'));
    info.append(toggle);
  }
  info.append(reason,el('p','desk-explanation',signal.detail));
  face.append(photo,info);
  const actions=el('div','desk-actions'), href=safeLink(item.url);
  if(href){
    const go=el('a','desk-shop-link','去'+(item.platform==='jd'?'京东':'淘宝')+'核价');
    go.href=href;go.target='_blank';go.rel='noopener noreferrer';go.append(icon('arrow-right'));actions.append(go);
  }
  actions.append(deskTarget(item),priorityButton(item,true));
  const history=el('button','history-button desk-history');
  history.dataset.itemId=item.id;history.setAttribute('aria-controls','history-panel');
  history.setAttribute('aria-expanded',String(trendItem?.id===item.id));
  history.append(icon('chart-line'),'历史走势');
  history.addEventListener('click',()=>showHistory(item,card,history,168).catch(error=>toast(error.message)));
  actions.append(history);
  const note=el('div','desk-sampled');
  note.append(el('span',null,'最近采样 '+date(item.last_seen)));
  if(range?.has_sampling_gap)note.append(el('span','desk-gap','期间有采样缺口'));
  const foot=el('div','desk-foot');foot.append(actions,note);
  card.dataset.itemId=item.id;
  card.replaceChildren(face,priceRuler(item),foot);
  if(trendItem?.id===item.id)mountTrend(card);
}

let deskLimit=8;
function openDeskItem(item) {
  deskFromAxis=itemView==='timeline';
  deskEntryFocus=true;
  followDeskItem=deskSelectedId=item.id;
  selectItemView('review');
}

function selectDeskItem(id, jump=false) {
  if(id==null)return;
  if(id!==deskSelectedId)closeTrend();
  deskSelectedId=id;renderItems();
  if(jump){
    $('desk-title')?.focus({preventScroll:true});
    $('desk-card').scrollIntoView({block:'nearest'});
  }
}
function renderBuyingDesk(items, events, sort) {
  const desk=$('buying-desk'), active=desk.contains(document.activeElement)?document.activeElement:null;
  const groups={ready:[],observe:[],verify:[]};
  let followMode=null;
  for(const item of items){
    const signal=deskSignal(item,events.get(item.id)||[]);
    groups[signal.mode].push({item,signal});
    if(followDeskItem===item.id)followMode=signal.mode;
  }
  followDeskItem=null;
  if(followMode){
    deskMode=followMode;
    deskOpened=true;
  }else if(items.length && (!deskOpened || (deskSearchChanged && !groups[deskMode].length))){
    deskMode=['ready','observe','verify'].find(mode=>groups[mode].length);
    deskOpened=true;
  }
  deskSearchChanged=false;
  if(sort==='decision'){
    const changeRatio=i=>{
      const w=i.price_windows?.[changeHours];
      return w?.reference_fen?Math.abs(w.change_fen??0)/w.reference_fen:0;
    };
    for(const group of Object.values(groups))group.sort((a,b)=>a.signal.rank-b.signal.rank
      || Number(b.item.priority)-Number(a.item.priority)
      || changeRatio(b.item)-changeRatio(a.item) || b.item.last_seen.localeCompare(a.item.last_seen)
      || String(a.item.id).localeCompare(String(b.item.id)));
  }
  $('change-summary').textContent='监控 '+cartItems().length+' 件商品 · '+periodNames[changeHours]+'有 '+events.size+' 件变价';
  $('desk-back-to-axis').hidden=!deskFromAxis;
  for(const button of desk.querySelectorAll('[data-desk-mode]')){
    button.setAttribute('aria-pressed',String(button.dataset.deskMode===deskMode));
    button.querySelector('span').textContent=groups[button.dataset.deskMode].length;
  }
  const group=groups[deskMode];
  deskOrder=group.map(entry=>entry.item.id);
  let pos=deskOrder.indexOf(deskSelectedId);
  if(pos<0 && group.length)pos=0;
  const current=group[pos];
  deskSelectedId=current?.item.id??null;
  if(trendItem && trendItem.id!==deskSelectedId)closeTrend();
  desk.querySelector('.desk-pager').hidden=!current;
  desk.querySelector('.desk-prev').disabled=pos<=0;
  desk.querySelector('.desk-next').disabled=pos+1>=group.length;
  const position=current?(pos+1)+' / '+group.length:'';
  if($('desk-position').textContent!==position)$('desk-position').textContent=position;
  const empty=$('desk-empty'), card=$('desk-card'), picks=$('desk-picks');
  empty.hidden=Boolean(current)||!state.items.length;card.hidden=!current;$('desk-queue').hidden=group.length<2;
  empty.replaceChildren();picks.replaceChildren();
  if(!current){
    deskEntryFocus=false;
    card.replaceChildren();
    if(!state.items.length)return;
    const filtered=$('search').value.trim() || $('item-filter').value!=='all';
    const heading=!items.length?'没有匹配的商品':({ready:'这段时间没有优先核价的商品',observe:'这段时间没有列入观察的商品',verify:'没有需要核实的商品'})[deskMode];
    const other=['ready','observe','verify'].find(mode=>groups[mode].length);
    const modeLabel={ready:'优先核价',observe:'继续观察',verify:'待核实'};
    const action=el('button','secondary',other?'查看'+modeLabel[other]+'商品':filtered?'清除筛选':'查看全部商品');
    action.addEventListener('click',()=>{
      if(other){desk.querySelector('[data-desk-mode="'+other+'"]').click();return;}
      if(filtered){$('search').value='';$('item-filter').value='all';renderItems();$('search').focus();return;}
      selectItemView('all');
    });
    empty.append(icon('chart-line'),el('h2',null,heading),el('p',null,deskMode==='ready'&&items.length?'出现达标、净降或降后回涨时，商品会列在这里。':'可以调整时间范围或切换商品视图。'),action);
    return;
  }
  deskHero(current.item,current.signal);
  if(group.length>1){
    const title={ready:'优先核价清单',observe:'继续观察清单',verify:'待核实清单'}[deskMode];
    $('queue-title').textContent=title;$('queue-total').textContent='共 '+group.length+' 件';
    deskLimit=Math.max(deskLimit,pos+1);
    for(const {item,signal} of group.slice(0,deskLimit)){
      const button=el('button','desk-pick');
      button.dataset.itemId=item.id;button.setAttribute('aria-pressed',String(item.id===deskSelectedId));
      const identity=el('span','pick-identity');
      identity.append(el('strong',null,item.title),platformSpec(item));
      const price=el('span','pick-price',money(item.price_fen)), delta=item.price_windows?.[changeHours]?.change_fen;
      if(delta!=null && delta!==0 && signal.mode!=='verify')price.append(el('small',delta<0?'down':'up','净'+(delta<0?'降 ':'涨 ')+money(Math.abs(delta))));
      button.append(productThumbnail(item),identity,el('span','pick-reason '+signal.mode,signal.label),price,icon('arrow-right'));
      button.addEventListener('click',()=>selectDeskItem(item.id,true));
      picks.append(button);
    }
    if(group.length>deskLimit){
      const more=el('button','desk-more secondary','再显示 '+Math.min(8,group.length-deskLimit)+' 件');
      more.addEventListener('click',()=>{
        const firstNew=deskOrder[deskLimit];deskLimit+=8;renderItems();
        picks.querySelector('[data-item-id="'+firstNew+'"]')?.focus({preventScroll:true});
      });
      picks.append(more);
    }
  }
  if(deskEntryFocus){
    deskEntryFocus=false;
    $('desk-title')?.focus({preventScroll:true});
    card.scrollIntoView({block:'nearest'});
  }else if(active && !active.isConnected){
    const selector=active.id==='desk-title'?'#desk-title':active.matches('.desk-pick')?'.desk-pick[data-item-id="'+active.dataset.itemId+'"]':
      active.matches('.desk-star,.desk-history,.desk-shop-link,.desk-show-title')?'.'+[...active.classList].find(c=>c.startsWith('desk-')):
      active.tagName==='SUMMARY'?'.desk-target>summary':null;
    if(selector)desk.querySelector(selector)?.focus({preventScroll:true});
  }
}

const axisChartSelection=new WeakMap();
let axisLowOnly=false;
let axisIncludeWatch=false;
const axisTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const axisDay=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'long',day:'numeric'});
const axisMoney=fen=>money(Math.abs(fen)).replace(/\.00$/,'');
const axisTargetReached=item=>reachedTarget(item) && item.price_windows?.[changeHours]?.sample_count>0;

function showAxisSelection(row,item,events,at) {
  const opening=++axisOpenVersion, record=item.timelineRecord;
  if(record && record.count>events.length){
    if(record.fullEvents)events=record.fullEvents;
    else{
      allAxisEvents(item).then(full=>{
        if(opening===axisOpenVersion && row.isConnected && itemView==='timeline')showAxisSelection(row,item,full,at);
      }).catch(error=>toast(error.message));
      return;
    }
  }
  if(trendItem && trendItem.id!==item.id)closeTrend();
  const previous=$('axis-list').querySelector('.axis-row.is-open');
  if(previous){
    previous.classList.remove('is-open');
    for(const control of previous.querySelectorAll('[aria-controls="axis-detail"]'))control.setAttribute('aria-expanded','false');
  }
  if(trendItem){$('trend-parking').append($('history-panel'));historyRow?.remove();historyRow=null;}
  $('axis-detail')?.remove();
  const event=events.find(point=>point.at===at)||events.at(-1);
  axisSelection={id:item.id,at:event?.at??null};
  row.classList.add('is-open');
  row.querySelector('.axis-name').setAttribute('aria-expanded','true');
  const chart=row.querySelector('.axis-track');
  chart.setAttribute('aria-expanded','true');
  if(previous && previous!==row)axisChartSelection.get(previous.querySelector('.axis-track'))?.();
  axisChartSelection.get(chart)?.();

  const detail=el('section','axis-detail');detail.id='axis-detail';detail.setAttribute('aria-label','商品核价记录');
  const heading=el('div','axis-detail-heading'), info=el('div');
  info.append(el('h2',null,item.title));
  const facts=[item.spec_text||item.sku_id,item.quantity+' 件',priceKindNames[item.price_kind]||'页面采样价'];
  if(item.region_key && item.region_key!=='default')facts.push(item.region_key);
  if(item.account_key && item.account_key!=='default')facts.push('账号 '+item.account_key);
  info.append(el('p','muted',facts.filter(Boolean).join(' · ')));
  const close=el('button','quiet axis-close','收起');
  close.dataset.axisFocus='close';
  close.addEventListener('click',()=>{
    closeTrend();axisSelection=null;detail.remove();row.classList.remove('is-open');
    row.querySelectorAll('[aria-controls="axis-detail"]').forEach(b=>b.setAttribute('aria-expanded','false'));
    axisChartSelection.get(chart)?.();
    row.querySelector('.axis-name').focus({preventScroll:true});
  });
  heading.append(info,close);detail.append(heading);
  const range=item.price_windows?.[changeHours];
  if(range?.sample_count){
    const band=el('div','axis-range-facts'), prices=el('span',null,periodMark()+' 实测 ');
    prices.append(el('b',null,range.low_fen===range.high_fen?money(range.low_fen):money(range.low_fen)+' – '+money(range.high_fen)));
    band.append(prices,el('span',null,range.sample_count+' 次同条件采样'));
    if(item.monitor_low_fen!=null)band.append(el('span',null,'监控最低 '+money(item.monitor_low_fen)));
    if(item.target_fen!=null)band.append(el('span',null,(targetMatches(item)?'目标价 ':'原条件目标价 ')+money(item.target_fen)));
    if(range.has_sampling_gap)band.append(el('span','stale','期间有采样缺口'));
    detail.append(band);
  }
  if(event){
    const index=events.indexOf(event), record=el('div','axis-evidence');
    for(const [label,amount,when] of [['变价前',event.previous_fen,event.previous_at],['变价后',event.price_fen,event.at]]){
      if(label==='变价后')record.append(icon('arrow-right'));
      const point=el('div','axis-sample'),time=el('time',null,date(when));
      time.dateTime=when;point.append(el('small',null,label),el('b',null,money(amount)),time);record.append(point);
    }
    const stepper=el('div','axis-stepper');
    for(const [step,label] of [[-1,'上次变价'],[1,'下次变价']]){
      const btn=el('button','secondary',label);btn.dataset.axisFocus='step'+step;
      btn.disabled=!events[index+step];
      btn.addEventListener('click',()=>{
        showAxisSelection(row,item,events,events[index+step].at);
        const next=$('axis-detail').querySelector('[data-axis-focus="step'+step+'"]');
        (next.disabled?$('axis-detail').querySelector('.axis-stepper button:enabled'):next)?.focus({preventScroll:true});
      });
      if(step===1)stepper.append(el('span',null,(index+1)+' / '+events.length));
      stepper.append(btn);
    }
    const delta=event.price_fen-event.previous_fen;
    record.append(el('span','axis-record-delta '+(delta<0?'down':'up'),(delta<0?'本次降 ':'本次涨 ')+axisMoney(delta)),stepper);
    detail.append(record);
    if(event.after_gap)detail.append(el('p','axis-warning','两次采样之间有缺口，实际变价时刻未知。'));
  }else detail.append(el('p','axis-no-event','所选时段没有可比的变价记录。'));
  const actions=el('div','desk-actions axis-actions'), history=el('button','history-button desk-history');
  history.dataset.axisFocus='history';history.setAttribute('aria-controls','history-panel');
  history.setAttribute('aria-expanded',String(trendItem?.id===item.id));history.append(icon('chart-line'),'历史走势');
  history.addEventListener('click',()=>showHistory(item,detail,history,168).catch(error=>toast(error.message)));
  const review=el('button','desk-shop-link','在核价单查看');
  review.type='button';review.dataset.axisFocus='review';review.append(icon('arrow-right'));
  review.addEventListener('click',()=>openDeskItem(item));
  actions.append(review);
  const star=priorityButton(item,true);star.dataset.axisFocus='star';
  actions.append(deskTarget(item),star,history);
  detail.append(actions,el('small','axis-last-sample','最近采样 '+date(item.last_seen)));row.append(detail);
  if(trendItem?.id===item.id)mountTrend(detail);

}

function quotePosition(item) {
  const range=item.price_windows?.[changeHours];
  if(item.price_fen==null || item.seen_in_latest_scan===false)return {label:'本轮缺价',tone:'uncertain'};
  if(stale(item))return {label:'上次采样',tone:'uncertain'};
  if(!range?.sample_count || range.last_fen!==item.price_fen)return {label:'区间缺少现价采样',tone:'uncertain'};
  if(axisTargetReached(item))return {label:'已达目标价',tone:'favorable'};
  if(range.sample_count===1)return {label:'仅一次采样',tone:'neutral'};
  if(range.low_fen===range.high_fen)return {label:'期间同价',tone:'neutral'};
  if(item.price_fen===range.low_fen)return {label:'区间最低',tone:'favorable'};
  return {label:'',tone:'neutral'};
}

function rangeLowStrip(item, range, position) {
  if(!range?.sample_count || range.low_fen==null)
    return el('span','range-low range-low-empty',periodMark()+' 无采样');
  const strip=el('span','range-low');
  strip.append(el('span','range-low-label',periodMark()+' 最低'),el('strong','range-low-amount',money(range.low_fen)));
  const difference=item.price_fen-range.low_fen;
  if(position.tone!=='uncertain' && difference>0)
    strip.append(el('span','range-low-gap','高 '+money(difference)));
  return strip;
}

function axisQuote(item) {
  const range=item.price_windows?.[changeHours], position=quotePosition(item);
  const quote=el('div','axis-quote '+position.tone), top=el('div','axis-quote-line');
  const value=el('strong','axis-amount');
  if(item.price_fen==null)value.textContent='—';
  else{
    const [integer,decimal]=(item.price_fen/100).toFixed(2).split('.');
    value.append(el('span','axis-currency','¥'),integer,el('span','axis-cents','.'+decimal));
  }
  top.append(value);
  if(position.label)top.append(el('span','axis-assessment',position.label));
  const meta=el('small','axis-compare');
  if(item.price_kind && item.price_kind!=='cart_display'){
    meta.append(priceKindNames[item.price_kind]||'页面展示价');
  }
  let reference='';
  if(position.tone==='uncertain')reference=date(item.last_seen);
  else if(axisTargetReached(item))reference='目标 '+money(item.target_fen);
  if(reference)meta.append((meta.textContent?' · ':'')+reference);
  quote.append(top,rangeLowStrip(item,range,position));
  if(meta.textContent)quote.append(meta);
  return quote;
}

// X uses the common clock. Each SKU's observed prices determine its own Y scale.
function priceCurve(row,item,events,start,end) {
  const button=el('button','axis-track'), plot=el('span','axis-plot');
  button.dataset.axisFocus='chart';button.setAttribute('aria-controls','axis-detail');
  button.setAttribute('aria-expanded','false');
  const range=item.price_windows?.[changeHours];
  const samples=(item.price_trace||[]).filter(([at])=>at>=range?.start && at<=range?.end);
  const extent=range?.high_fen-range?.low_fen, clockSpan=end-start;
  const x=at=>100*(Date.parse(at)-start)/clockSpan;
  const y=fen=>extent>0?85-70*(fen-range.low_fen)/extent:50;
  const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 1000 100');svg.setAttribute('preserveAspectRatio','none');
  svg.setAttribute('aria-hidden','true');svg.setAttribute('class','axis-spark');
  const cadence=(item.stale_after_minutes??((state.config.scan_interval_minutes||120)*1.5+5))*60000;
  const mark=(cls,at,price)=>{
    const dot=el('i',cls);dot.setAttribute('aria-hidden','true');
    dot.style.left=x(at)+'%';dot.style.top=y(price)+'%';plot.append(dot);return dot;
  };
  const drawSegment=segment=>{
    if(segment.length>1){
      const line=document.createElementNS(ns,'polyline');
      line.setAttribute('points',segment.map(([at,fen])=>(10*x(at)).toFixed(3)+','+y(fen).toFixed(3)).join(' '));
      svg.append(line);
    }else if(segment.length)mark('trace-single',...segment[0]);
  };
  plot.append(svg);
  let lastSample;
  if(item.timelineRecord){
    for(const segment of item.timelineRecord.segments)drawSegment(segment);
    lastSample=item.timelineRecord.segments.at(-1)?.at(-1);
  }else{
    let previousTime=null, segment=[];
    for(const sample of samples){
      const time=Date.parse(sample[0]);
      if(previousTime!==null && time-previousTime>cadence){drawSegment(segment);segment=[];}
      segment.push(sample);previousTime=time;
    }
    drawSegment(segment);lastSample=samples.at(-1);
  }
  if(lastSample)mark('trace-end',...lastSample);
  else plot.append(el('small','trace-empty','期间无采样'));
  const key=el('span','axis-trace-key'), latest=events.at(-1);
  if(latest){
    const delta=latest.price_fen-latest.previous_fen;
    key.append(el('span','axis-last-move',(delta<0?'↘ ':'↗ ')+axisMoney(delta)));
  }
  const totalChanges=item.timelineRecord?.count??events.length;
  const count=el('span','axis-trace-count',totalChanges+' 次');count.append(icon('caret-down'));
  key.append(count);button.append(plot,key);
  const tip=el('span','trace-tip');tip.hidden=true;button.append(tip);
  const cursor=el('i','trace-cursor');cursor.hidden=true;plot.append(cursor);
  const describe=event=>date(event.at)+'  '+(event.price_fen<event.previous_fen?'降 ':'涨 ')+axisMoney(event.price_fen-event.previous_fen);
  button.setAttribute('aria-label',item.title+'的价格走势，'+totalChanges+' 次变价'+(latest?'，最近 '+describe(latest):''));
  const allEvents=()=>item.timelineRecord?.fullEvents||events;
  function eventAt(clientX){
    if(!events.length)return null;
    const bounds=plot.getBoundingClientRect();
    const time=start+clockSpan*(clientX-bounds.left)/Math.max(1,bounds.width);
    const candidates=allEvents();
    let lo=0,hi=candidates.length-1;
    while(lo<hi){
      const mid=Math.floor((lo+hi)/2);
      if(Date.parse(candidates[mid].at)<time)lo=mid+1;else hi=mid;
    }
    const next=candidates[lo], prev=candidates[lo-1];
    return prev && Math.abs(Date.parse(prev.at)-time)<Math.abs(Date.parse(next.at)-time)?prev:next;
  }
  function point(event,showTip){
    cursor.hidden=!event;tip.hidden=!showTip||!event;
    if(!event){
      if(showTip && lastSample){
        tip.hidden=false;
        const message=range.sample_count===1?'仅一次采样':'期间无变价记录';
        tip.replaceChildren(el('time',null,date(lastSample[0])),el('b',null,money(lastSample[1])),el('small',null,message));
      }
      return;
    }
    cursor.style.left=x(event.at)+'%';cursor.style.top=y(event.price_fen)+'%';
    if(showTip && tip.dataset.at!==event.at){
      const delta=event.price_fen-event.previous_fen;
      const amount=el('b',delta<0?'down':'up',(delta<0?'↘ 降 ':'↗ 涨 ')+axisMoney(delta));
      tip.replaceChildren(el('time',null,date(event.at)),amount,el('small',null,money(event.previous_fen)+' → '+money(event.price_fen)));
      tip.dataset.at=event.at;
    }
    if(showTip && button.clientWidth>210){
      const center=plot.offsetLeft+plot.clientWidth*x(event.at)/100;
      tip.style.left=Math.max(4,Math.min(button.clientWidth-tip.offsetWidth-4,center-tip.offsetWidth/2))+'px';tip.style.right='auto';
    }else if(showTip){
      tip.style.left='auto';tip.style.right='0';
    }
  }
  const restore=()=>point(axisSelection?.id===item.id?allEvents().find(e=>e.at===axisSelection.at):null,false);
  axisChartSelection.set(button,restore);
  let pointerX=null;
  button.addEventListener('pointerenter',()=>{
    if(item.timelineRecord?.count>allEvents().length)allAxisEvents(item).then(()=>{
      if(pointerX!==null && button.isConnected)point(eventAt(pointerX),true);
    }).catch(()=>{});
  });
  button.addEventListener('pointermove',e=>{if(e.pointerType!=='touch'){pointerX=e.clientX;point(eventAt(pointerX),true);}});
  button.addEventListener('pointerleave',()=>{pointerX=null;restore();});
  button.addEventListener('focus',()=>point(latest,true));button.addEventListener('blur',restore);
  button.addEventListener('click',e=>showAxisSelection(row,item,events,e.detail?eventAt(e.clientX)?.at:latest?.at));
  return button;
}

function axisRow(item,events,start,end) {
  const row=el('article','axis-row');row.dataset.itemId=item.id;
  row.setAttribute('aria-label',[item.title,item.spec_text||item.sku_id].filter(Boolean).join(' · '));
  const grid=el('div','axis-grid'), name=el('button','axis-name'), copy=el('span','axis-identity');
  name.dataset.axisFocus='name';name.setAttribute('aria-controls','axis-detail');name.setAttribute('aria-expanded','false');
  const title=el('strong',null,item.title);title.title=item.title;
  if(item.priority)title.prepend(icon('star-fill'));
  copy.append(title,platformSpec(item));
  name.append(productThumbnail(item),copy);
  name.addEventListener('click',()=>{
    if(axisSelection?.id===item.id){row.querySelector('.axis-close')?.click();return;}
    showAxisSelection(row,item,events,events.at(-1)?.at);
  });
  const mobileClock=el('div','axis-mobile-clock');
  mobileClock.append(el('span',null,date(new Date(start).toISOString())),el('span',null,date(new Date(end).toISOString())));
  grid.append(name,axisQuote(item),mobileClock,priceCurve(row,item,events,start,end));row.append(grid);return row;
}

function renderPriceTimeline(items,eventMap,longData,source) {
  const list=$('axis-list'), active=document.activeElement, previousRow=active?.closest('.axis-row');
  const focusKey=active?.dataset.axisFocus || (active?.matches('.desk-target>summary')?'target':null);
  const windowData=longData||source[0]?.price_windows?.[changeHours];
  const end=Date.parse(windowData?.end)||Date.now(),start=Date.parse(windowData?.start)||end-changeHours*3600000;
  const records=longData?source.map(i=>i.timelineRecord).filter(Boolean):[];
  const firstTime=records.reduce((min,r)=>Math.min(min,Date.parse(r.window.first_at)),end);
  const lastTime=records.reduce((max,r)=>Math.max(max,Date.parse(r.window.last_at)),start);
  const left=records.length?Math.max(start,Math.min(firstTime,end-60000)):start;
  const dayFormat=longData?axisLongDay:axisDay;
  $('axis-span').textContent=records.length?periodMark()+' · 实测 '+dayFormat.format(firstTime)+' — '+dayFormat.format(lastTime):
    (longData?periodMark()+' · ':'')+dayFormat.format(left)+' — '+dayFormat.format(end)+' · 采样时刻（北京）';
  const times=Array.from({length:5},(_,i)=>{
    const when=left+(end-left)*i/4, t=el('time',null,longData && end-left>2*86400000?axisDateTick.format(when):axisTime.format(when));
    t.dateTime=new Date(when).toISOString();t.title=date(t.dateTime);return t;
  });
  $('axis-clock').replaceChildren(...times);
  list.replaceChildren(...items.map(item=>axisRow(item,eventMap.get(item.id)||[],left,end)));
  const match=items.find(i=>i.id===axisSelection?.id);
  if(match){
    const row=[...list.children].find(r=>r.dataset.itemId===String(match.id));
    showAxisSelection(row,match,eventMap.get(match.id)||[],axisSelection.at);
  }else axisSelection=null;

  $('axis-empty').hidden=Boolean(items.length)||!state.items.length;
  $('price-timeline').querySelector('.axis-sheet').hidden=!items.length;
  $('price-timeline').querySelector('.axis-caption').hidden=!state.items.length;
  $('axis-low-only').setAttribute('aria-pressed',String(axisLowOnly));
  $('axis-include-watch').setAttribute('aria-pressed',String(axisIncludeWatch));
  const filtered=$('search').value.trim()||$('item-filter').value!=='all';
  $('axis-empty-title').textContent=axisLowOnly&&!filtered?'本时段没有符合达标或区间最低条件的动态':filtered?'没有符合筛选条件的动态':periodNames[changeHours]+(axisIncludeWatch?'暂无商品动态':'未观察到变价');
  $('axis-browse').textContent=axisLowOnly?'取消低价筛选':filtered?'清除筛选':'查看全部商品';
  $('axis-search-all').hidden=!$('search').value.trim();
  if(previousRow && focusKey){
    const row=[...list.children].find(r=>r.dataset.itemId===previousRow.dataset.itemId);
    const replacement=focusKey==='target'?row?.querySelector('.desk-target>summary'):[...(row?.querySelectorAll('[data-axis-focus]')||[])].find(b=>b.dataset.axisFocus===focusKey);
    (replacement||row?.querySelector('.axis-name'))?.focus({preventScroll:true});
  }
}

$('axis-low-only').addEventListener('click',()=>{
  axisLowOnly=!axisLowOnly;
  if(state)renderItems();
});
$('axis-include-watch').addEventListener('click',()=>{
  axisIncludeWatch=!axisIncludeWatch;
  if(state)renderItems();
});
$('desk-back-to-axis').addEventListener('click',()=>{
  selectItemView('timeline');
  const target=document.querySelector('#axis-detail [data-axis-focus="review"]')||document.querySelector('[data-view="timeline"]');
  target.focus();
});
$('axis-search-all').addEventListener('click',()=>{selectItemView('all');$('search').focus();});
$('axis-browse').addEventListener('click',()=>{
  if(axisLowOnly){axisLowOnly=false;renderItems();$('axis-low-only').focus();return;}
  if($('search').value.trim()||$('item-filter').value!=='all'){
    $('search').value='';$('item-filter').value='all';renderItems();
  }else selectItemView('all');
  $('search').focus();
});

const axisLongDay=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'});
const axisDateTick=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit'});

function allAxisEvents(item){
  const record=item.timelineRecord;
  if(!record.pending){
    const hours=changeHours;
    const query=new URLSearchParams({hours,item_id:item.id,end:record.window.end});
    record.pending=api('timeline?'+query,'GET',undefined,60000).then(result=>{
      if(Object.keys(record.context).some(k=>result.context[k]!==record.context[k])){
        longWindows.delete(hours);
        if(state)refresh().catch(()=>{});
        throw new Error('购买条件已变化，请按最新规格重新查看。');
      }
      record.fullEvents=result.events;
      return result.events;
    }).finally(()=>{record.pending=null;});
  }
  return record.pending;
}

function longWindow(hours){
  const signature=JSON.stringify([state.config.scan_interval_minutes,...state.items.map(i=>[i.id,i.last_seen,i.quantity,i.region_key,i.price_kind,i.price_fen])]);
  let entry=longWindows.get(hours);
  if(entry && entry.key===signature && Date.now()-entry.loaded<300000)return entry;
  entry={key:signature,loaded:Date.now()};longWindows.set(hours,entry);
  const session=token;
  api('timeline?hours='+hours,'GET',undefined,60000).then(result=>{
    entry.data=result;
  }).catch(error=>{entry.error=error.message;}).finally(()=>{
    if(token===session && state && supportsLongPeriod(itemView) && changeHours===hours && longWindows.get(hours)===entry)renderItems();
  });
  return entry;
}

function projectedItems(data,items){
  return items.map(item=>{
    const rec=data.items[item.id];
    const matched=rec && Object.keys(rec.context).every(k=>item[k]===rec.context[k]);
    return {...item,price_windows:{[changeHours]:matched?rec.window:{start:data.start,end:data.end,sample_count:0}},
      timelineRecord:matched?rec:null,recent_changes:matched?(rec.fullEvents||rec.recent_changes):[],price_trace:[]};
  });
}

function showRangeLoading(entry){
  closeTrend();visibleThumbnails.disconnect();
  $('price-timeline').hidden=itemView!=='timeline';$('buying-desk').hidden=true;
  for(const selector of ['.table-wrap','.list-foot','.axis-sheet','.axis-caption'])document.querySelector(selector).hidden=true;
  for(const id of ['axis-empty','empty','platform-empty','focus-empty'])$(id).hidden=true;
  $('axis-list').replaceChildren();
  if(!$('products').hidden)$('page-title').textContent=viewNames[itemView];
  $('axis-loading').hidden=false;
  $('change-summary').textContent=periodNames[changeHours]+' · '+changeHours/24+' 天';
  $('axis-loading').querySelector('p').textContent=entry.error?'读取价格记录失败：'+entry.error:'正在读取'+periodNames[changeHours]+'的价格记录…';
  $('axis-loading').querySelector('button').hidden=!entry.error;
}
$('axis-loading').querySelector('button').addEventListener('click',()=>{longWindows.delete(changeHours);renderItems();});

function renderItems() {
  const focus=itemView==='focus', timeline=itemView==='timeline';
  const currentCart=cartItems();
  const long=supportsLongPeriod(itemView) && changeHours>48 && currentCart.length?longWindow(changeHours):null;
  if(long && !long.data){showRangeLoading(long);return;}
  $('axis-loading').hidden=true;
  const source=long?projectedItems(long.data,currentCart):currentCart;
  const recentChanges=new Map();
  for(const item of source){
    const windowStart=item.price_windows?.[changeHours]?.start;
    const cutoff=windowStart || new Date(Date.now()-changeHours*3600000).toISOString();
    const events=(item.recent_changes||[]).filter(change=>change.at>=cutoff);
    if(events.length)recentChanges.set(item.id,events);
  }
  const scope=focus?source.filter(i=>i.priority):
    timeline?source.filter(i=>recentChanges.has(i.id) || ((axisIncludeWatch||axisLowOnly) && (i.priority||axisTargetReached(i)))):source;
  const query=$('search').value.trim().toLowerCase(), filter=$('item-filter').value, sort=$('item-sort').value;
  const items=scope.filter(i=>(!timeline || !axisLowOnly || quotePosition(i).tone==='favorable')
    && [i.title,i.spec_text,i.shop,i.sku_id].join(' ').toLowerCase().includes(query)
    && (filter==='all'||recentChanges.get(i.id)?.some(change=>filter===changeDirection(change))
      ||filter==='changed'&&recentChanges.has(i.id)
      ||filter==='watched'&&i.watch||filter==='stale'&&stale(i)||filter==='target'&&reachedTarget(i)));
  const latestChange=item=>recentChanges.get(item.id)?.at(-1)?.at||'';
  if(sort==='priority')items.sort((a,b)=>Number(reachedTarget(b))-Number(reachedTarget(a))
    ||Number(!stale(b)&&Boolean(b.last_change?.new_low))-Number(!stale(a)&&Boolean(a.last_change?.new_low))
    ||(b.last_change?.at||'').localeCompare(a.last_change?.at||''));
  if(sort==='changed')items.sort((a,b)=>latestChange(b).localeCompare(latestChange(a)) ||
    (timeline ? Number(reachedTarget(b))-Number(reachedTarget(a)) || Number(b.priority)-Number(a.priority) ||
      Math.abs(b.price_windows?.[changeHours]?.change_fen||0)-Math.abs(a.price_windows?.[changeHours]?.change_fen||0) : 0));
  if(sort==='cart')items.sort((a,b)=>a.platform.localeCompare(b.platform)||a.account_key.localeCompare(b.account_key)
    ||(b.cart_order_at||'').localeCompare(a.cart_order_at||'')
    ||(a.cart_position??Number.MAX_SAFE_INTEGER)-(b.cart_position??Number.MAX_SAFE_INTEGER));
  if(sort==='low')items.sort((a,b)=>a.price_fen-b.price_fen);
  if(sort==='recent')items.sort((a,b)=>b.last_seen.localeCompare(a.last_seen));
  if(sort==='high')items.sort((a,b)=>b.price_fen-a.price_fen);
  const orderPending=sort==='cart'&&items.some(item=>item.platform==='taobao') && !items.some(item=>item.platform==='taobao'&&item.cart_order_at);
  $('item-result-count').textContent='显示 '+items.length+' / '+scope.length+' 件'+(orderPending?' · 淘宝顺序待采集':'');
  const eventCount=items.reduce((total,i)=>total+(i.timelineRecord?.count??recentChanges.get(i.id)?.length??0),0);
  $('change-summary').textContent=items.length+' 件商品 · '+eventCount+' 次变价';
  $('net-heading').textContent=periodNames[changeHours]+'净变化';
  if(!$('products').hidden)$('page-title').textContent=viewNames[itemView];
  const filterCount=Number(filter!=='all')+Number(sort!==defaultSort[itemView]);
  $('filter-count').hidden=!filterCount;
  $('filter-count').textContent=filterCount;

  const tbody=$('items'), active=tbody.contains(document.activeElement)?document.activeElement:null;
  const timelineScroll=new Map(Array.from(tbody.querySelectorAll('.change-events'),node=>[node.dataset.itemId,node.scrollLeft]));
  if(trendItem){
    $('trend-parking').append($('history-panel'));
    historyRow?.remove();
    historyRow=null;
    if(!items.some(item=>item.id===trendItem.id))closeTrend();
  }
  visibleThumbnails.disconnect();
  tbody.replaceChildren();
  $('empty').hidden=state.items.length>0;
  $('platform-empty').hidden=!state.items.length||currentCart.length>0;
  $('platform-empty').querySelector('h2').textContent=platformNames[platform]+'暂无商品记录';
  $('focus-empty').hidden=!focus||scope.length>0||currentCart.length===0;
  const review=itemView==='review';
  $('buying-desk').hidden=!review||!currentCart.length;
  $('price-timeline').hidden=!timeline||!currentCart.length;
  document.querySelector('.list-foot').hidden=review||timeline;
  document.querySelector('.table-wrap').hidden=review||timeline||!scope.length;
  if(!timeline)$('axis-list').replaceChildren();
  if(review){renderBuyingDesk(items,recentChanges,sort);return;}
  $('desk-card').replaceChildren();$('desk-picks').replaceChildren();
  if(timeline){renderPriceTimeline(items,recentChanges,long?.data,source);return;}
  for(const item of items)productRow(item,recentChanges.get(item.id)||[]);
  if(scope.length&&!items.length){
    const row=el('tr'), cell=el('td','no-matches',filter==='changed'&&!query?'所选区间内未观察到变价。':'没有符合筛选条件的商品。');
    cell.colSpan=4;row.append(cell);tbody.append(row);
  }
  for(const node of tbody.querySelectorAll('.change-events'))node.scrollLeft=timelineScroll.get(node.dataset.itemId)||0;
  if(active?.dataset.itemId){
    const replacement=tbody.querySelector('.'+active.classList[0]+'[data-item-id="'+active.dataset.itemId+'"]');
    replacement?.focus({preventScroll:true});
  }
}
const runPlatformNames={jd:'京东',taobao:'淘宝'};
const runReasons={check:'采集检查',scheduled:'定时采集',manual:'手动采集'};
const runHistoryViews={
  'problem-log':{label:'采集问题',rows:()=>state.problem_log||[],render:problemRecord,empty:'暂无采集问题记录。'},
  jobs:{label:'采集任务',rows:()=>state.jobs,render:jobRecord,empty:'暂无采集任务。'},
  'incident-list':{label:'故障与恢复',rows:()=>state.notices?.events||[],render:incidentRecord,empty:'暂无故障或恢复记录。'},
};
const runPageSize=8, runPages={};
const runPageContent=new WeakMap();
let runHistoryView='problem-log';

function runRecord(title, source, timestamp){
  const row=el('article','run-record'),body=el('div','run-record-main');
  body.append(el('strong',null,title));
  if(source)body.append(el('span','run-record-source',source));
  const when=el('time',null,timestamp?date(timestamp):'未记录时间');
  if(timestamp)when.dateTime=timestamp;
  row.append(body,when);
  return {row,body};
}

function jobRecord(job){
  const labels={pending:'等待插件',running:'正在采集',completed:'采集结束',done:'采集结束',failed:'采集失败',expired:'任务过期',needs_login:'需要登录',verification_required:'需要人工验证',rate_limited:'网站提示过频',access_denied:'网站拒绝访问'};
  let data=job.result;
  if(typeof data==='string'){try{data=JSON.parse(data);}catch{data=null;}}
  const label=data?.local_cancellation==='tab_closed'?'采集标签已关闭':data?.cancelled?'计划已取消':labels[data?.status]||labels[job.status]||job.status;
  const {row,body}=runRecord(runPlatformNames[job.platform]+' · '+label,runReasons[job.reason],job.created_at);
  if(data?.check)body.append(el('p',null,'检查 '+(data.checked||0)+' 件 · 未写入价格历史'));
  else if(typeof data?.accepted==='number'){
    const coverage={complete:'完整覆盖',partial:'部分覆盖',unknown:'覆盖范围未知'}[data.coverage]||'完整度未确认';
    body.append(el('p',null,coverage+' · '+data.accepted+' 条价格入库'));
  }
  const message=data?.message||data?.errors?.[0]||job.error;
  if(message)body.append(el('p',data?.cancelled?'muted':'error',message));
  return row;
}

function problemRecord(problem,expanded){
  const outcomes={partial:'覆盖不足',lease_expired:'领取后回传超时',unclaimed:'等待领取超时',failed:'采集失败',
    needs_login:'需要登录',verification_required:'需要人工验证',adapter_unmatched:'页面适配失败',
    rate_limited:'平台限频',access_denied:'平台拒绝访问'};
  const phases={first_sample:'首次观察',first_advance:'首次实际滚动',batch_arrived:'首次发现新增商品行',
    waiting_more:'等待后续商品',deadline:'提前收尾',complete:'全车双帧核验完成'};
  const roots={document:'页面',list:'购物车列表',ancestor:'商品行外层',unknown:'未知'};
  const positions={top:'顶部',middle:'中间',bottom:'底部',unknown:'未知'};
  const visibility={visible:'可见',hidden:'隐藏',prerender:'预渲染'};
  const {row,body}=runRecord(runPlatformNames[problem.platform]+' · '+(outcomes[problem.outcome]||'采集异常'),runReasons[problem.reason],problem.at);
  if(problem.verified!=null)body.append(el('span','run-record-source','已核验 '+problem.verified+' 行'));
  if(problem.samples?.length){
    const details=el('details','problem-details'),samples=el('ul');
    details.dataset.job=problem.job_id;details.open=expanded.has(problem.job_id);
    for(const sample of problem.samples){
      const line=el('li');
      line.append(el('strong',null,phases[sample.phase]+' · '+(sample.elapsed_ms/1000).toFixed(1)+' 秒'),
        el('span',null,['匹配 '+sample.rows+(sample.expected==null?'':' / '+sample.expected)+' 行',
          '已核验 '+sample.verified+' 行','不可用 '+sample.unavailable+' 行'].join(' · ')),
        el('small',null,['页面'+visibility[sample.visibility],roots[sample.scroller]+' · '+positions[sample.position],
          sample.loading?'检测到加载中':'未检测到加载提示',sample.scroll_top==null?'':'已滚动 '+sample.scroll_top+' / '+sample.scroll_max+' px',
          sample.async_requests==null?'':'观察到异步请求 '+sample.async_requests+' 次'].filter(Boolean).join(' · ')));
      samples.append(line);
    }
    details.append(el('summary',null,'查看采集诊断'),samples,el('small',null,'任务 '+problem.job_id));body.append(details);
  }
  return row;
}

function incidentRecord(event){
  const {row,body}=runRecord(event.title,event.kind==='resolved'?'条件已解除':'需处理',event.created_at);
  const status={requested:'已请求系统通知，送达未确认',unsupported:'仅控制台记录',failed:'系统通知请求失败',disabled:'系统通知关闭',not_requested:'通知结果未确认'}[event.notification?.status]||'状态已记录';
  body.append(el('p',null,event.detail),el('small',null,status));
  return row;
}

function renderRunHistory(){
  for(const button of document.querySelectorAll('[data-run-view]')){
    const id=button.dataset.runView,view=runHistoryViews[id],list=$(id),all=view.rows();
    const pages=Math.max(1,Math.ceil(all.length/runPageSize));
    const page=runPages[id]=Math.min(runPages[id]||1,pages);
    const start=(page-1)*runPageSize, rows=all.slice(start,start+runPageSize);
    const selected=id===runHistoryView;
    const title=view.label+' '+all.length;
    if(button.textContent!==title)button.textContent=title;
    button.setAttribute('aria-pressed',String(selected));list.hidden=!selected;
    const content=JSON.stringify(rows);
    if(runPageContent.get(list)!==content){
      const expanded=new Set([...list.querySelectorAll('details[open]')].map(node=>node.dataset.job));
      const focused=list.contains(document.activeElement)?document.activeElement.closest('details')?.dataset.job:null;
      list.replaceChildren(...(rows.length?rows.map(row=>view.render(row,expanded)):[el('p','runs-empty',view.empty)]));
      runPageContent.set(list,content);
      if(focused)[...list.querySelectorAll('details')].find(node=>node.dataset.job===focused)?.querySelector('summary').focus({preventScroll:true});
    }
    if(selected){
      const range=all.length?(start+1)+'–'+(start+rows.length)+' / '+all.length+' 条':'0 条记录';
      if($('runs-page-label').textContent!==range)$('runs-page-label').textContent=range;
      $('runs-page-controls').hidden=pages===1;
      $('runs-prev').disabled=page===1;$('runs-next').disabled=page===pages;
    }
  }
}
function renderSettings(){const c=state.config;$('scan-enabled').checked=c.scan_enabled;$('interval').value=c.scan_interval_minutes;$('jd-enabled').checked=c.platforms.jd;$('taobao-enabled').checked=c.platforms.taobao;$('reports-enabled').checked=c.reports.enabled;$('report-times').value=c.reports.times.join(',');$('report-timezone').value=c.reports.timezone;$('report-mode').value=c.reports.mode;$('report-interval').value=c.reports.interval_minutes;$('report-hours').value=c.reports.since_hours;}
function reportText(text){
  return text.replace(/\\([\\|\[\]`*_])/g,'$1').replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');
}
function reportInline(node,text){
  for(const part of text.split(/(\*\*[^*]+\*\*|¥[\d,.]+|\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/g)){
    if(part.startsWith('**') && part.endsWith('**'))node.append(el('strong',null,reportText(part.slice(2,-2))));
    else if(part.startsWith('¥'))node.append(el('b','brief-price',part));
    else if(/^\d{4}-\d\d-\d\d /.test(part))node.append(el('time','brief-time',part));
    else node.append(document.createTextNode(reportText(part)));
  }
}
function renderReport(text){
  const doc=document.createDocumentFragment();
  let table=null;
  for(const line of text.split('\n')){
    if(!line.trim()){table=null;continue;}
    if(line.startsWith('|') && line.endsWith('|')){
      if(/^\|[\s:|-]+\|$/.test(line))continue;
      const first=!table;
      if(first){
        table=el('table');
        const wrap=el('div','brief-table');wrap.append(table);doc.append(wrap);
      }
      const row=el('tr');
      for(const value of line.slice(1,-1).split(/(?<!\\)\|/)){
        const cell=el(first?'th':'td');reportInline(cell,value.trim());row.append(cell);
      }
      table.append(row);continue;
    }
    table=null;
    const heading=/^(#{1,3})\s+(.*)$/.exec(line);
    const node=heading?el(heading[1]==='#'?'h2':'h3'):el('p',line.startsWith('- ')?'brief-entry':'');
    reportInline(node,heading?heading[2]:line.replace(/^- /,''));
    doc.append(node);
  }
  $('report-content').replaceChildren(doc);
}
async function loadReport(){const requestedToken=token;const r=await api('reports/latest');if(token && token===requestedToken)renderReport(r.text);}
function disconnect(message='已断开本页面连接'){
  closeTrend();
  axisSelection=null;axisLowOnly=false;axisIncludeWatch=false;longWindows.clear();$('axis-list').replaceChildren();
  token='';usingSession=false;state=null;++refreshVersion;sessionStorage.removeItem('cartwatch-token');
  browserStorage?.removeItem(savedSessionKey);
  thumbnailLoads.clear();visibleThumbnails.disconnect();expandedItems.clear();
  deskOrder=[];deskSelectedId=null;followDeskItem=null;deskMode='ready';deskLimit=8;deskOpened=false;
  deskFromAxis=false;deskEntryFocus=false;
  $('desk-card').replaceChildren();$('desk-picks').replaceChildren();$('desk-empty').replaceChildren();
  $('workspace').hidden=true;$('pairing').hidden=false;$('connection').textContent=message;$('connection').classList.remove('online');
  $('workspace-nav').hidden=true;$('workspace-settings').hidden=true;
  showPairError('');
  $('items').replaceChildren();$('report-content').textContent='尚未生成汇报。';
}
const signedMoney = value => value==null?'无法比较':(value>0?'+':value<0?'−':'')+money(Math.abs(value));
function mountTrend(anchor){
  if(anchor.id==='desk-card'||anchor.classList.contains('axis-detail')){
    historyRow=el('div','desk-trend');
    historyRow.append($('history-panel'));
    anchor.after(historyRow);
    return;
  }
  const cell=el('td','trend-cell');
  cell.colSpan=4;
  cell.append($('history-panel'));
  historyRow=el('tr','trend-row');
  historyRow.append(cell);
  anchor.after(historyRow);
}
function closeTrend(restoreFocus=false){
  ++trendVersion;
  const button=historyRow?.previousElementSibling?.querySelector('.history-button');
  $('trend-parking').append($('history-panel'));
  historyRow?.remove();
  historyRow=null;
  trendItem=null;
  trendData=null;
  button?.setAttribute('aria-expanded','false');
  if(restoreFocus)button?.focus({preventScroll:true});
}
async function showHistory(item, row, button, hours){
  if(trendItem?.id===item.id){closeTrend(true);return;}
  closeTrend();
  trendItem=item;$('history-title').textContent=[item.title,item.spec_text||item.sku_id].filter(Boolean).join(' · ');
  const range=$('trend-range');
  range.value=String(hours);
  $('trend-bucket').value=range.selectedOptions[0].dataset.bucket;
  $('trend-custom').hidden=true;
  $('history-panel').querySelectorAll('details').forEach(details=>{details.open=false;});
  mountTrend(row);
  button.setAttribute('aria-expanded','true');
  if($('history-title').getBoundingClientRect().bottom>window.innerHeight){
    $('history-panel').scrollIntoView({block:'nearest'});
  }
  await loadTrend();
}
function plotTrend(data){
  const chart=$('chart');
  const restoreFocus=chart.contains(document.activeElement);
  const selectedAt=restoreFocus?chart.querySelector('.chart-tip:not([hidden]) time')?.dateTime:null;
  chart.replaceChildren();
  const points=data.buckets.filter(b=>b.sample_count);
  if(!points.length){chart.append(el('p','chart-empty','所选区间没有有效采样。'));return;}
  const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg');
  const width=Math.max(260,chart.clientWidth||720),x0=62,x1=width-16;
  svg.setAttribute('viewBox',`0 0 ${width} 230`);svg.setAttribute('role','img');svg.setAttribute('tabindex','0');
  svg.setAttribute('aria-label','当前规格及购买条件的价格变化，按左右方向键查看采样');
  const prices=points.map(b=>b.close_fen),lo=Math.min(...prices),hi=Math.max(...prices),span=hi-lo||100;
  const start=Date.parse(data.start),duration=Math.max(1,Date.parse(data.end)-start);
  const position=b=>[x0+(Date.parse(b.last_at)-start)/duration*(x1-x0),hi===lo?105:165-(b.close_fen-lo)/span*120];
  for(const y of [45,105,165]){const grid=document.createElementNS(ns,'path');grid.setAttribute('d',`M${x0} ${y} H${x1}`);grid.setAttribute('class','chart-grid');grid.setAttribute('stroke-dasharray','3 5');svg.append(grid);}
  const markers=[];
  let previous=null;
  for(const b of data.buckets){
    if(!b.sample_count){previous=null;continue;}
    const [x,y]=position(b);
    if(previous && b.change_fen!=null){
      const [px,py]=position(previous),line=document.createElementNS(ns,'line');
      for(const [key,value]of Object.entries({x1:px,y1:py,x2:x,y2:y,'class':'chart-line','stroke-width':2.5}))line.setAttribute(key,value);
      svg.append(line);
    }
    const circle=document.createElementNS(ns,'circle');circle.setAttribute('cx',x);circle.setAttribute('cy',y);circle.setAttribute('r',4);circle.setAttribute('class','chart-point');
    svg.append(circle);
    markers.push({bucket:b,circle,x,y});
    previous=b;
  }
  const labelDate=duration>=90*86400000
    ? value=>new Date(value).toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'})
    : date;
  for(const [text,x,y,anchor]of [[money(hi),3,26,'start'],[hi===lo?'':money(lo),3,185,'start'],[labelDate(data.start),x0,215,'start'],[labelDate(data.end),x1,215,'end']]){
    const label=document.createElementNS(ns,'text');label.setAttribute('x',x);label.setAttribute('y',y);label.setAttribute('font-size',12);label.setAttribute('text-anchor',anchor);label.textContent=text;svg.append(label);
  }
  const tip=el('div','trace-tip chart-tip');
  tip.setAttribute('role','status');tip.hidden=true;
  chart.append(svg,tip);
  let active=-1;
  function showPoint(index){
    if(index===active)return;
    markers[active]?.circle.classList.remove('is-active');
    active=index;
    tip.hidden=index<0;
    if(tip.hidden)return;
    const {bucket,circle,x,y}=markers[index];
    circle.classList.add('is-active');
    const time=el('time',null,date(bucket.last_at));time.dateTime=bucket.last_at;
    tip.replaceChildren(time,el('b',null,money(bucket.close_fen)));
    const change=bucket.change_fen?' · 较上一相邻段 '+signedMoney(bucket.change_fen):'';
    tip.append(el('small',null,'本段 '+bucket.sample_count+' 次采样'+change));
    const chartWidth=chart.getBoundingClientRect().width,scale=svg.getBoundingClientRect().width/width;
    const tipBox=tip.getBoundingClientRect();
    tip.style.left=Math.max(4,Math.min(chartWidth-tipBox.width-4,x*scale-tipBox.width/2))+'px';
    tip.style.top=Math.max(0,y*scale-tipBox.height-10)+'px';
  }
  function showNearest(event){
    const bounds=svg.getBoundingClientRect(),scale=bounds.width/width;
    let nearest=-1, distanceLimit=18**2;
    for(const [index,{x,y}] of markers.entries()){
      const distance=(x*scale+bounds.left-event.clientX)**2+(y*scale+bounds.top-event.clientY)**2;
      if(distance>distanceLimit)continue;
      distanceLimit=distance;nearest=index;
    }
    showPoint(nearest);
  }
  svg.addEventListener('pointermove',event=>{if(event.pointerType!=='touch')showNearest(event);});
  svg.addEventListener('pointerleave',event=>{if(event.pointerType!=='touch')showPoint(-1);});
  svg.addEventListener('click',showNearest);
  svg.addEventListener('focus',()=>{if(active<0)showPoint(markers.length-1);});
  svg.addEventListener('blur',()=>showPoint(-1));
  svg.addEventListener('keydown',event=>{
    if(!['ArrowLeft','ArrowRight','Escape'].includes(event.key))return;
    event.preventDefault();
    if(event.key==='Escape'){showPoint(-1);return;}
    const next=active<0?markers.length-1:active+(event.key==='ArrowRight'?1:-1);
    showPoint(Math.max(0,Math.min(markers.length-1,next)));
  });
  if(restoreFocus){
    svg.focus({preventScroll:true});
    showPoint(markers.findIndex(({bucket})=>bucket.last_at===selectedAt));
  }
}
async function loadTrend(){
  if(!trendItem||!token)return;
  const version=++trendVersion,requestedToken=token,item=trendItem;
  const query=new URLSearchParams({bucket_minutes:$('trend-bucket').value});
  if($('trend-range').value==='custom'){
    for(const key of ['start','end']){const value=$('trend-'+key).value;if(!value)throw new Error('请填写自定义区间起止时间');query.set(key,(value.length===16?value+':00':value)+'+08:00');}
  }else query.set('hours',$('trend-range').value);
  trendData=null;
  $('trend-summary').textContent='正在读取本机历史数据…';$('chart').replaceChildren();$('trend-table').replaceChildren();$('history-table').replaceChildren();
  try{
    const [data,historyData]=await Promise.all([api('items/'+item.id+'/trend?'+query),api('items/'+item.id+'/history')]);
    if(!token||token!==requestedToken||version!==trendVersion||!historyRow)return;
    const pct=data.change_percent==null?'':`（${data.change_percent>0?'+':''}${data.change_percent.toFixed(2)}%）`;
    const flags=[];
    if(data.reference_before_start)flags.push('参考价来自区间前邻近采样，不能确定区间开始瞬间的价格');
    if(data.has_sampling_gap)flags.push('存在较长采样缺口');
    if(data.end_sample_stale)flags.push('区间末端缺少近期样本');
    $('trend-summary').textContent=`观察净变化 ${signedMoney(data.change_fen)}${pct}；参考 ${money(data.reference_fen)}（${date(data.reference_at)}）→ ${money(data.last_fen)}（${date(data.last_at)}）。区间最低 ${money(data.low_fen)}，最高 ${money(data.high_fen)}，采样均价 ${money(data.sample_mean_fen)}。${data.sample_count}次有效采样，${data.empty_buckets}个空分段；邻近样本观察到上涨${data.increases}次、下跌${data.decreases}次。`+(flags.length?flags.join('；')+'。':'只代表采样时点，不代表期间一直同价。');
    trendData=data;
    plotTrend(data);
    const table=el('table'),head=el('tr');for(const label of ['时段（北京时间）','采样','首价 → 末价','最低 / 最高','较上一有样本相邻段'])head.append(el('th',null,label));table.append(head);
    for(const bucket of data.buckets){const row=el('tr');for(const value of [date(bucket.start)+' → '+date(bucket.end),String(bucket.sample_count),bucket.sample_count?money(bucket.open_fen)+' → '+money(bucket.close_fen):'未采集',bucket.sample_count?money(bucket.low_fen)+' / '+money(bucket.high_fen):'—',signedMoney(bucket.change_fen)])row.append(el('td',null,value));table.append(row);}$('trend-table').append(table);
    const raw=el('table'),rawHead=el('tr');for(const h of ['采集时间（北京时间）','价格','数量','地区标识','价格类型'])rawHead.append(el('th',null,h));raw.append(rawHead);
    for(const o of historyData.observations){const row=el('tr');for(const text of [date(o.captured_at),money(o.price_fen),String(o.quantity),o.region_key,o.price_kind])row.append(el('td',null,text));raw.append(row);}$('history-table').append(raw);
  }catch(error){if(version===trendVersion&&token===requestedToken)$('trend-summary').textContent='读取失败：'+error.message;throw error;}
}
$('trend-form').addEventListener('submit',e=>{e.preventDefault();loadTrend().catch(e=>toast(e.message));});
$('trend-range').addEventListener('change',()=>{
  const range=$('trend-range');
  $('trend-custom').hidden=range.value!=='custom';
  const bucket=range.selectedOptions[0].dataset.bucket;
  if(bucket)$('trend-bucket').value=bucket;
});
function showPairError(message){
  $('pair-error').textContent=message;$('pair-error').hidden=!message;
  if(message)$('token').setAttribute('aria-invalid','true');else $('token').removeAttribute('aria-invalid');
}
async function connectPairing(code, remember){
  if(!code){showPairError('请填写本机连接码。');return;}
  showPairError('');$('pair-submit').disabled=true;
  try{
    if(code.startsWith('cw_link_')){
      const match=/^cw_link_(\d{1,5})_[\w-]{43}$/.exec(code);
      if(!match||Number(match[1])!==Number(location.port||80)){
        showPairError('连接码与当前服务地址不匹配，请从扩展连接或重新获取。');return;
      }
      const response=await fetch('/api/v1/pairing/redeem',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({code}),credentials:'same-origin',cache:'no-store',redirect:'error'});
      if(!response.ok){showPairError('临时连接码已失效，请重新获取。');return;}
      ({token:code}=await response.json());
    }
    token=code;usingSession=false;
    await refresh(true);
    if(token!==code||!state)return;
    sessionStorage.setItem('cartwatch-token',code);
    $('token').value='';
    if(remember&&browserStorage){
      try{
        const {session}=await api('session','POST',{});
        if(token===code&&session)browserStorage.setItem(savedSessionKey,session);
      }catch(error){if(state)toast('当前页面已连接，未能保存此浏览器的连接。');}
    }else browserStorage?.removeItem(savedSessionKey);
  }catch(error){
    if(error.status!==401)showPairError('无法连接本机服务，请确认 CartWatch 正在运行。');
  }finally{$('pair-submit').disabled=false;}
}
$('pair-form').addEventListener('submit',e=>{
  e.preventDefault();
  connectPairing($('token').value.trim(),$('remember-browser').checked);
});
document.querySelectorAll('[data-scan]').forEach(button=>button.addEventListener('click',async()=>{
  button.disabled=true;
  const platform=button.dataset.scan;
  try{
    await api('scan','POST',{platform});
    $('sync-menu').open=false;
    await refresh();
    const gate=state?.health?.platforms?.[platform]?.accepted;
    toast(gate===false?'任务已排队。请打开插件启用这个平台，按提示登录或核对样本。'
      :gate===null?'任务已排队。请打开已配对的浏览器插件。':'已安排采集，请保持浏览器和插件运行');
  }catch(e){toast(e.message);}
  finally{button.disabled=false;}
}));
const sectionNames={reports:'价格汇报',runs:'运行与告警',settings:'计划与备份'};
document.querySelectorAll('[data-tab]').forEach(button=>button.addEventListener('click',()=>{
  const tab=button.dataset.tab;
  document.querySelectorAll('[data-tab]').forEach(link=>{
    link.classList.toggle('selected',link===button);
    if(link===button)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');
  });
  document.querySelectorAll('.tab-content').forEach(panel=>panel.hidden=panel.id!==tab);
  if(state)renderCounts();
  $('page-title').textContent=tab==='products'?viewNames[itemView]:sectionNames[tab];
  for(const id of ['change-period','change-summary','sync-menu'])$(id).hidden=tab!=='products';
  $('sync-menu').open=false;$('item-filters').open=false;
  if(tab==='settings' && state){renderSettings();renderMaintenanceSettings();}
  if(tab==='products' && trendData)plotTrend(trendData);
  if(tab==='reports')loadReport().catch(error=>toast(error.message));
}));
document.querySelectorAll('[data-platform]').forEach(button=>button.addEventListener('click',()=>{
  if(platform===button.dataset.platform)return;
  platform=button.dataset.platform;
  try{browserStorage?.setItem('cartwatch-platform',platform);}catch{}
  closeTrend();axisSelection=null;++axisOpenVersion;
  deskSelectedId=null;followDeskItem=null;deskOpened=false;deskLimit=8;deskEntryFocus=false;
  if(state){renderCounts();renderItems();}
}));
document.querySelectorAll('[data-view]').forEach(button=>button.addEventListener('click',()=>selectItemView(button.dataset.view)));
document.querySelectorAll('[data-desk-mode]').forEach(button=>button.addEventListener('click',()=>{
  if(deskMode===button.dataset.deskMode)return;
  closeTrend();deskSelectedId=null;deskLimit=8;deskMode=button.dataset.deskMode;
  if(state)renderItems();
}));
for(const [selector,step] of [['.desk-prev',-1],['.desk-next',1]]){
  document.querySelector(selector).addEventListener('click',()=>{
    selectDeskItem(deskOrder[deskOrder.indexOf(deskSelectedId)+step]);
    if(document.querySelector(selector).disabled)document.querySelector(step===1?'.desk-prev':'.desk-next').focus({preventScroll:true});
  });
}
const changePeriods=document.querySelectorAll('[data-change-hours]');
function syncRangeControls(){
  for(const period of changePeriods){
    const selected=Number(period.dataset.changeHours)===changeHours;
    period.classList.toggle('selected',selected);period.setAttribute('aria-pressed',String(selected));
  }
  const picker=$('axis-long-range');
  picker.hidden=!supportsLongPeriod(itemView);picker.value=changeHours>48?String(changeHours):'';
  picker.classList.toggle('selected',changeHours>48);
}
function choosePeriod(hours){
  if(!periodNames[hours])return;
  const followWindow=trendItem && itemView!=='focus' && $('trend-range').value===String(changeHours);
  if(itemView==='review')followDeskItem=deskSelectedId;
  changeHours=hours;
  if(hours<=48)shortPeriod=hours;
  if(supportsLongPeriod(itemView))longViewPeriod=hours;
  syncRangeControls();
  if(state)renderItems();
  if(followWindow && trendItem && $('trend-range').value!==String(changeHours)){
    $('trend-range').value=String(changeHours);
    $('trend-bucket').value=$('trend-range').selectedOptions[0].dataset.bucket;
    loadTrend().catch(error=>toast(error.message));
  }
}
changePeriods.forEach(button=>button.addEventListener('click',()=>choosePeriod(Number(button.dataset.changeHours))));
$('axis-long-range').addEventListener('change',e=>choosePeriod(Number(e.target.value)||shortPeriod));
$('browse-items').addEventListener('click',()=>{
  selectItemView('all');
  $('search').focus();
});
document.addEventListener('click',event=>{
  for(const menu of document.querySelectorAll('.menu-wrap[open]'))if(!menu.contains(event.target))menu.open=false;
});
document.addEventListener('keydown',event=>{
  const menu=event.target.closest('.menu-wrap[open]');
  if(event.key==='Escape'&&menu){menu.open=false;menu.querySelector('summary').focus();}
});
$('search').addEventListener('input',()=>{deskSearchChanged=itemView==='review';if(state)renderItems();});
$('settings-form').addEventListener('submit',async e=>{e.preventDefault();try{await api('config','PATCH',{scan_enabled:$('scan-enabled').checked,scan_interval_minutes:Number($('interval').value),platforms:{jd:$('jd-enabled').checked,taobao:$('taobao-enabled').checked},reports:{enabled:$('reports-enabled').checked,times:$('report-times').value.split(/[,，]/).map(x=>x.trim()).filter(Boolean),timezone:$('report-timezone').value.trim(),mode:$('report-mode').value,interval_minutes:Number($('report-interval').value),since_hours:Number($('report-hours').value)}});await refresh(true);toast('计划已保存');}catch(error){toast(error.message);}});
$('run-report').addEventListener('click',async()=>{$('run-report').disabled=true;try{await api('reports/run','POST',{});toast('已开始生成汇报');await refresh();setTimeout(()=>{if(token)refresh().then(loadReport).catch(e=>toast(e.message));},1200);}catch(e){toast(e.message);$('run-report').disabled=false;}});
$('refresh').addEventListener('click',()=>refresh().catch(e=>toast(e.message)));
for(const button of document.querySelectorAll('[data-run-view]'))button.addEventListener('click',()=>{
  if(!state||runHistoryView===button.dataset.runView)return;
  runHistoryView=button.dataset.runView;renderRunHistory();
});
for(const [id,other,delta] of [['runs-prev','runs-next',-1],['runs-next','runs-prev',1]])$(id).addEventListener('click',()=>{
  if(!state)return;
  runPages[runHistoryView]+=delta;renderRunHistory();
  if($(id).disabled)$(other).focus({preventScroll:true});
});
$('copy-token').addEventListener('click',async()=>{
  try{
    const {code}=await api('pairing/issue','POST',{});
    await navigator.clipboard.writeText(code);
    toast('临时连接码已复制，请到插件设置粘贴');
  }catch{toast('未能复制，请用安装目录中的取码脚本');}
});
$('disconnect').addEventListener('click',()=>disconnect());
$('close-history').addEventListener('click',()=>closeTrend(true));
window.addEventListener('resize',()=>{if(trendData && !$('products').hidden)plotTrend(trendData);});
const linkCode=consumePairingFragment();
if(linkCode!==null)connectPairing(linkCode,true);
else if(token)refresh(true).catch(error=>{
  if(error.status!==401)showPairError('无法连接本机服务，请确认 CartWatch 正在运行。');
});
window.addEventListener('hashchange',()=>{
  const code=consumePairingFragment();
  if(code!==null)connectPairing(code,true);
});
setInterval(()=>{if(token&&!$('pair-submit').disabled)refresh().then(()=>{if(!$('reports').hidden)return loadReport();}).catch(()=>{});},20000);

const runOverviewContent=new WeakMap();
function updateRunOverview(id, data, build){
  const node=$(id),content=JSON.stringify(data);
  if(runOverviewContent.get(node)===content)return;
  const focused=node.contains(document.activeElement)?document.activeElement.dataset.resumePlatform:null;
  node.replaceChildren(...build());
  runOverviewContent.set(node,content);
  if(focused)node.querySelector('[data-resume-platform="'+focused+'"]')?.focus({preventScroll:true});
}

function platformStatus(platform, info, guard, freshnessMinutes, extensionId){
  const card=el('article','platform-card '+platform),heading=el('div','platform-top');
  const name=el('h3','platform-name',platformNames[platform]);
  heading.append(name,el('span','state-pill '+info.tone,info.label));card.append(heading);
  const metrics=el('dl','runs-metrics');
  const next=info.next_scan_at?date(info.next_scan_at*1000):'等待调度';
  for(const [label,value] of [['最近有效采集',date(info.last_success)],['下次计划',info.enabled?next:'已关闭']]){
    const metric=el('div');metric.append(el('dt',null,label),el('dd',null,value));metrics.append(metric);
  }
  card.append(metrics);
  const scan=info.latest_scan;
  if(scan?.covered_rows!=null)card.append(el('p','runs-coverage','完整覆盖 '+scan.covered_rows+' 行 · '+scan.accepted+' 条价格入库'
    +(scan.confirmed_unavailable==null?'':' · '+scan.confirmed_unavailable+' 行确认不可用')));
  else if(scan && ['partial','ok'].includes(scan.status))card.append(el('p','runs-coverage',
    (scan.coverage==='partial'?'部分覆盖':'覆盖范围待确认')+' · '+scan.accepted+' 条价格入库'));
  if(!guard?.manual_hold && info.tone!=='good' && info.detail && info.detail!==guard?.reason)card.append(el('p','muted',info.detail));
  if(info.stale_watched)card.append(el('p','runs-coverage',
    info.stale_watched+' 条监控记录超过 '+freshnessMinutes+' 分钟未取得新价格。'));
  const setupActions={login:'去确认登录',check:'去检查采集规则',review:'去核对采集样本'};
  if(!guard?.manual_hold && setupActions[info.setup]){
    if(/^[a-p]{32}$/.test(extensionId||'')){
      const link=el('a','platform-setup-link',setupActions[info.setup]);
      link.href='chrome-extension://'+extensionId+'/options.html#'+platform;
      link.target='_blank';link.rel='noopener';
      card.append(link);
    }else card.append(el('p','muted','请打开 CartWatch 扩展的「插件设置」。'));
  }
  if(guard?.manual_hold){
    const button=el('button','secondary','已人工处理，恢复此平台');button.type='button';button.dataset.resumePlatform=platform;
    button.addEventListener('click',async()=>{button.disabled=true;try{
      await api('safety/'+platform+'/resume','POST',{});await refresh();
      const current=state.health?.platforms?.[platform];
      toast(current?.setup ? '暂停已解除。'+current.label+'，请按状态卡提示操作。'
        : current?.accepted && current.enabled ? '暂停已解除，将按原排期自动采集。' : '暂停已解除。');
    }catch(e){toast(e.message);}finally{button.disabled=false;}});
    card.append(button);
  }
  if(guard){
    const details=el('details','runs-guard');
    details.append(el('summary',null,'采集保护'),el('p','muted','24 小时内已采集 '+guard.scans_last_24h+' / '+guard.daily_limit+' 轮'
      +(guard.next_allowed_at?' · 最早可自动采集 '+date(guard.next_allowed_at):'')));
    if(guard.reason && !guard.manual_hold)details.append(el('p','muted',guard.reason));
    card.append(details);
  }
  return card;
}

function renderOperations(){
  const health=state.health;
  if(!health)return;
  const updated=$('runs-updated');updated.dateTime=lastConnectedAt;updated.textContent='更新于 '+date(lastConnectedAt)+' · 北京时间';
  updated.classList.remove('sample-warning');
  const issues=health.issues||[];$('issue-count').textContent=issues.length;$('issue-count').hidden=!issues.length;
  $('runs-alerts').classList.toggle('has-issues',Boolean(issues.length));
  $('runs-alert-heading').textContent=issues.length?issues.length+' 项告警需要关注':'当前没有活动告警';
  $('active-issues').hidden=!issues.length;
  updateRunOverview('active-issues',issues,()=>issues.map(issue=>{
    const row=el('li');row.append(el('strong',null,issue.title),el('p',null,issue.detail));return row;
  }));
  const guards=state.safety||{},platforms=health.platforms,freshnessMinutes=health.freshness_minutes;
  const extensionId=health.extension?.extension_id;
  const platformData=Object.keys(runPlatformNames).filter(p=>platforms[p]).map(p=>[p,platforms[p],guards[p]]);
  updateRunOverview('platform-cards',platformData.map(([p,info,guard])=>
    [p,info.tone,info.label,info.detail,info.setup,extensionId,info.enabled,info.next_scan_at,info.last_success,info.latest_scan,guard,info.stale_watched,freshnessMinutes]),()=>{
    const open=new Set([...$('platform-cards').querySelectorAll('.platform-card')].filter(card=>card.querySelector('details[open]')).map(card=>card.dataset.platformCard));
    return platformData.map(([p,info,guard])=>{
      const card=platformStatus(p,info,guard,freshnessMinutes,extensionId);card.dataset.platformCard=p;
      if(guard)card.querySelector('details').open=open.has(p);
      return card;
    });
  });
  const extension=health.checks.find(check=>check.id==='extension');
  $('system-summary').textContent=extension?'插件'+extension.state:'';
  updateRunOverview('health-checks',health.checks,()=>health.checks.map(check=>{
    const card=el('div','health-card');
    card.append(el('h3',null,check.title),el('span','state-pill '+check.tone,check.state),el('p','muted',
      check.detail.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g,value=>date(value))));
    return card;
  }));
  const collectionIssues=issues.filter(i=>!['report_failed','backup_failed'].includes(i.key));
  const notice=$('collection-health');
  notice.textContent=state.extension_last_seen?'':'插件尚未连接，请先完成浏览器配对。';
  notice.hidden=Boolean(state.extension_last_seen);
  if(collectionIssues.length){
    const link=el('button','quiet alert-link','查看运行与告警');
    link.addEventListener('click',()=>document.querySelector('[data-tab="runs"]').click());
    notice.hidden=false;
    notice.replaceChildren(document.createTextNode(collectionIssues.map(i=>i.title).join('；')+'。'),link);
  }
}
function renderMaintenanceSettings(){
  const c=state.config;
  $('backup-enabled').checked=c.maintenance?.enabled!==false;$('backup-keep').value=c.maintenance?.backup_keep||7;$('report-keep-days').value=c.maintenance?.report_keep_days||30;$('report-max-count').value=c.maintenance?.report_max_count||800;
  $('notice-enabled').checked=c.notifications?.enabled!==false&&c.notifications?.notify_macos!==false;
}
function renderMaintenance(){
  const m=state.maintenance||{},b=m.last_backup;
  $('create-backup').disabled=Boolean(state.maintenance_running);
  $('create-backup').textContent=state.maintenance_running?'正在备份与校验…':'立即备份';
  $('backup-status').textContent=(m.error?'最近维护失败：'+m.error+'。':'')+(b?'最近备份：'+date(b.created_at)+'；'+b.counts.items+'件商品 / '+b.counts.observations+'条价格记录，完整性已校验。':'尚无已校验的备份。')+(m.directory?' 目录：'+m.directory:'');
  const list=$('backup-list');list.replaceChildren();for(const row of m.backups||[]){const entry=el('div','backup-entry',row.name);entry.append(el('span',null,(row.bytes/1024).toFixed(1)+' KiB · 本机文件'));list.append(entry);}
  const test=state.notices?.last_test;if(test)$('notification-result').textContent='上次测试 '+date(test.at)+'：'+test.detail;
}
for(const id of ['item-filter','item-sort'])$(id).addEventListener('change',()=>{if(state)renderItems();});
$('maintenance-form').addEventListener('submit',async e=>{e.preventDefault();const button=e.currentTarget.querySelector('button');button.disabled=true;try{
 await api('config','PATCH',{maintenance:{enabled:$('backup-enabled').checked,backup_keep:Number($('backup-keep').value),report_keep_days:Number($('report-keep-days').value),report_max_count:Number($('report-max-count').value)},notifications:{enabled:$('notice-enabled').checked,notify_macos:$('notice-enabled').checked}});
 await refresh(true);toast('维护与通知设置已保存');
}catch(error){toast(error.message);}finally{button.disabled=false;}});
$('create-backup').addEventListener('click',async()=>{$('create-backup').disabled=true;try{await api('backups/run','POST',{});toast('已开始本地备份与校验；完成状态会显示在这里');await refresh();setTimeout(()=>{if(token)refresh().catch(()=>{});},1200);}catch(e){toast(e.message);$('create-backup').disabled=false;}});
$('test-notification').addEventListener('click',async()=>{$('test-notification').disabled=true;try{const r=await api('notifications/test','POST',{});$('notification-result').textContent=r.detail;toast(r.detail);}catch(e){toast(e.message);}finally{$('test-notification').disabled=false;}});
