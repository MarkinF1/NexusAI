// PWA network stalls, response bodies, immediate dialogs and safe retry behavior.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/static/app.js', 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function network(fetch) {
  const timers = new Map(); let timerID = 0;
  const c = {AbortController, TypeError, fetch, showLogin() { c.loggedOut = true; },
    setTimeout(fn) { const id=++timerID; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  vm.createContext(c);
  vm.runInContext(source.slice(source.indexOf('async function apiResponse('), source.indexOf('function el(')), c);
  return {c, timers, timeout() { const [id, fn]=timers.entries().next().value; timers.delete(id); fn(); }};
}

class Node {
  constructor(tag, cls='', text='') { Object.assign(this,{tag,className:cls,textContent:text,children:[],dataset:{},value:'',open:false,attributes:{},handlers:{}}); }
  get childElementCount() { return this.children.length; }
  get firstChild() { return this.children[0]; }
  get options() { return this.children; }
  get classList() { return {toggle() {}}; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children=items; }
  setAttribute(k,v) { this.attributes[k]=v; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(name,fn) { this.handlers[name]=fn; }
  showModal() { this.open=true; }
  close(value) { if (value !== undefined) this.returnValue=value; this.open=false; this.handlers.close?.(); }
}

function browser() {
  const nodes = new Map();
  const c = {$: id => { if(!nodes.has(id))nodes.set(id,new Node('div')); return nodes.get(id); },
    el: (...args)=>new Node(...args), KINDS:[],kindOf:()=> 'other',baseName:p=>p.split('/').pop(),filesWord:n=>`${n} files`,size:n=>`${n}`,
    console:{error() {}}, Set, confirm:()=>false,
  };
  vm.createContext(c);
  vm.runInContext(source.slice(source.indexOf('function fileBrowser('),source.indexOf('// --- Настройки отдельной беседы ---')),c);
  const b=c.fileBrowser('library',{empty:'empty',card:f=>new Node('li','',f.path)});
  return {b,c,nodes,dialog:c.$('#library')};
}

(async()=>{
  let requests=0;
  const read=network(async()=>{requests++;return requests===1 ? new Promise(()=>{}) : new Response('{"ok":true}');});
  const reading=read.c.api('/api/library');
  read.timeout(); await tick();
  assert.equal((await reading).ok,true,'a stalled GET is retried once even if fetch ignores abort');
  assert.equal(requests,2);assert.equal(read.timers.size,0);

  const body=network(async()=>({status:200,ok:true,json:()=>new Promise(()=>{})}));
  const stalledBody=body.c.api('/api/users').catch(e=>e);
  body.timeout();await tick();body.timeout();
  assert.equal((await stalledBody).name,'TimeoutError','response-body reads also have a deadline');

  let writes=0;
  const write=network(async()=>{writes++;return new Promise(()=>{});});
  const writing=write.c.api('/api/chats/chat/messages',{method:'POST',json:{text:'hello'}}).catch(e=>e);
  write.timeout();assert.equal((await writing).name,'TimeoutError');assert.equal(writes,1,'never replay a possibly committed mutation');

  const abort=new AbortController();let cancelled=0;
  const external=network(async()=>{cancelled++;return new Promise(()=>{});});
  const cancelling=external.c.api('/api/chats/chat',{signal:abort.signal}).catch(e=>e);
  abort.abort();assert.equal((await cancelling).name,'AbortError');assert.equal(cancelled,1);assert.equal(external.timers.size,0);

  const auth=network(async()=>new Response('{"detail":"login"}',{status:401}));
  await assert.rejects(auth.c.api('/api/me'),/Нужно войти/);assert.equal(auth.c.loggedOut,true);

  const files=browser();let finish;
  const loading=files.b.load(()=>new Promise(resolve=>{finish=resolve;}));
  assert.equal(files.dialog.open,true,'the dialog opens synchronously before the server responds');
  assert.equal(files.dialog.attributes['aria-busy'],'true');
  finish([{path:'memory.md',size:12}]);await loading;
  assert.equal(files.c.$('#library-list').children[0].textContent,'memory.md');
  assert.equal(files.dialog.attributes['aria-busy'],undefined);

  const samples = [
    {path:'z/А.txt',mtime:3,size:2}, {path:'a/Б2.txt',mtime:1,size:3}, {path:'a/Б10.txt',mtime:2,size:1},
  ];
  const sort=files.c.$('#library-sort');
  const order=()=>files.c.$('#library-list').children.map(n=>n.textContent);
  files.b.open(samples);
  for(const [mode,indices] of Object.entries({
    newest:[0,2,1],oldest:[1,2,0],az:[0,1,2],za:[2,1,0],largest:[1,0,2],smallest:[2,0,1],
  })) {
    sort.value=mode;
    sort.onchange();
    assert.deepEqual(order(),indices.map(i=>samples[i].path),mode);
  }
  files.b.select(true);
  files.b.picked.add(samples[1].path);
  files.c.$('#library-search').value='б';
  sort.value='az';
  sort.onchange();
  assert.deepEqual(order(),['a/Б2.txt','a/Б10.txt']);
  assert.ok(files.b.picked.has(samples[1].path));
  files.dialog.close();
  files.b.open(samples);
  assert.equal(sort.value,'newest');
  assert.deepEqual(order(),['z/А.txt','a/Б10.txt','a/Б2.txt']);

  let late;
  const old=files.b.load(()=>new Promise(resolve=>{late=resolve;}));
  files.dialog.close();late([{path:'late.md'}]);await old;
  assert.equal(files.dialog.open,false,'late responses must not reopen a closed window');

  let attempts=0;
  await files.b.load(async()=>{attempts++;throw new Error('offline');});
  assert.equal(files.dialog.open,true);
  const retry=files.c.$('#library-list').children[0].children[0];
  assert.equal(retry.textContent,'Повторить');await retry.onclick();assert.equal(attempts,2);

  const settings=browser();let usersDone;
  Object.assign(settings.c,{me:{name:'owner',is_admin:true},pauseVoice(){},side(){},setLevel(){},setUsersLevel(){},showPush(){},
    loadUsers:()=>new Promise(resolve=>{usersDone=resolve;})});
  vm.runInContext(source.slice(source.indexOf('let usersDialogGen ='),source.indexOf('function startupError(')),settings.c);
  await settings.c.$('#settings-open').onclick();
  assert.equal(settings.c.$('#settings').open,true,'settings opens synchronously');
  const opening=settings.c.$('#people-open').onclick();
  assert.equal(settings.c.$('#users-dialog').open,true,'participants dialog must open before loading the participants');
  usersDone();await opening;
  Object.assign(settings.c,{showLogin(){settings.c.loginShown=true;},start:async()=>{throw new Error('network unavailable');}});
  vm.runInContext(source.slice(source.indexOf('function startupError('),source.indexOf('start().catch(startupError)')),settings.c);
  settings.c.startupError(new Error('network unavailable'));
  assert.equal(settings.c.loginShown,true);
  assert.equal(settings.c.$('#startup-retry').hidden,false);
  assert.equal(settings.c.$('#login-error').textContent,'network unavailable','startup errors must not leave a blank page');
  await settings.c.$('#startup-retry').onclick();
  assert.equal(settings.c.$('#startup-retry').disabled,false);
  settings.c.startupError(new Error('Нужно войти'));
  assert.equal(settings.c.$('#startup-retry').hidden,true);
  const oldHTML=browser();
  const oldQuery=oldHTML.c.$;
  Object.assign(oldHTML.c,{$:id=>id==='#startup-retry'?null:oldQuery(id),showLogin(){},start:async()=>{}});
  vm.runInContext(source.slice(source.indexOf('function startupError('),source.indexOf('start().catch(startupError)')),oldHTML.c);
  oldHTML.c.startupError(new Error('offline'));
  assert.equal(oldQuery('#login-error').textContent,'offline','cached HTML without the new button must remain usable');
  const voice = browser();
  const photo = new File(['image'], 'photo.jpg', {type:'image/jpeg'});
  const document = new File(['notes'], 'notes.txt', {type:'text/plain'});
  const next = new File(['draft'], 'draft.txt');
  const sent = [];
  let reject = true;
  let finishSend;
  Object.assign(voice.c, {
    FormData, attachments:new Map([['chat', [photo, document]]]), current:{id:'chat'}, sendingMessages:new Map(),
    api:async (url, opts) => {
      sent.push([url, opts.body]);
      if (reject) return new Promise((_, fail) => { finishSend = fail; });
      voice.c.attachments.get('chat').push(next);
    },
    alert:message=>assert.match(message,/Подтверждение отправки не пришло/), showAttachments(){}, updateSend(){},
    setRunning(){}, follow(){}, scrollDown(){},
  });
  vm.runInContext(
    source.slice(source.indexOf('async function sendMessage('),source.indexOf('// --- Голосовые: запись ---')) +
    source.slice(source.indexOf('function transcriptNode('),source.indexOf('// --- Файлы беседы ---')),
    voice.c
  );
  const transcript = voice.c.transcriptNode({voice:'recording', text:'Готовая расшифровка'});
  const yes = transcript.children[2].children[1];
  const pendingSend = yes.onclick();
  assert.match(voice.c.sendingMessages.get('chat'),/вложениями/);
  assert.equal(await voice.c.sendMessage('Duplicate'),false);
  assert.equal(sent.length,1);
  finishSend(Object.assign(new Error('timeout'), {name:'TimeoutError'}));
  await pendingSend;
  assert.equal(voice.c.sendingMessages.size,0);
  assert.equal(yes.disabled,false,'failed submit enables retry');
  assert.deepEqual(voice.c.attachments.get('chat'),[photo, document],'failed submit keeps selected files');
  reject = false;
  await yes.onclick();
  for (const [url, body] of sent) {
    assert.equal(url,'/api/chats/chat/messages');
    assert.equal(body.get('text'),'Готовая расшифровка');
    assert.equal(body.get('voice'),'recording');
    assert.deepEqual(body.getAll('files').map(file=>file.name),['photo.jpg','notes.txt']);
  }
  assert.deepEqual(Array.from(voice.c.attachments.get('chat')),[next],'successful submit clears only sent files');
  const composer = browser();
  const send = composer.c.$('#send');
  send.querySelector = () => new Node('use');
  composer.c.$('#text').style = {};
  const submitted = [];
  Object.assign(composer.c, {
    current:{id:'chat'}, running:false, waiting:false, transcribing:new Set(),
    editing:false, fixing:null, rec:null, attachments:new Map(), stopEdit(){},
    follow(){}, scrollDown(){}, setRunning(on){ composer.c.running = on; composer.c.updateSend(); },
    FormData, api:async (url, opts) => submitted.push([url, opts.body]),
    alert:message=>assert.fail(message),
  });
  vm.runInContext(
    source.slice(source.indexOf('const SEND ='),source.indexOf('function setRunning(')) +
    source.slice(source.indexOf('function showAttachments('),source.indexOf('function pickAttachments(')) +
    source.slice(source.indexOf('$("#composer").onsubmit'),source.indexOf('// --- Голосовые: запись ---')),
    composer.c
  );
  const submit = () => composer.c.$('#composer').onsubmit({preventDefault(){}});
  composer.c.updateSend();
  assert.equal(send.dataset.mode,'mic');
  await submit();
  assert.equal(submitted.length,0);
  composer.c.addAttachments([photo]);
  assert.equal(send.dataset.mode,'send');
  assert.equal(composer.c.$('#attachment-mic').hidden,false);
  composer.c.$('#attached').children[0].onclick();
  assert.equal(send.dataset.mode,'mic');
  composer.c.addAttachments([photo]);
  composer.c.$('#text').value = '  ';
  await submit();
  assert.equal(submitted.length,1);
  assert.equal(submitted[0][0],'/api/chats/chat/messages');
  assert.equal(submitted[0][1].get('text'),'');
  assert.equal(submitted[0][1].get('files').name,'photo.jpg');
  assert.equal(send.dataset.mode,'stop');
  assert.equal(composer.c.$('#attached').childElementCount,0);
  const limits = browser();
  const windows = {
    five_hour:{share:33.33, used:0, limit:60, subscription:60},
    seven_day:{share:100, used:10, limit:100, subscription:100},
    tokens:{in:0, out:0},
  };
  Object.assign(limits.c, {
    el:(...args)=>Object.assign(new Node(...args),{style:{}}),
    current:{engine:'codex'}, NAME:{codex:'ChatGPT'}, WINDOW:{five_hour:'5 ч',seven_day:'неделя'},
    me:{id:1, disk:{used:2**20, quota:4*2**20}, limits:{codex:windows}},
    engineLabel:(_,name)=>name || 'ChatGPT',
    userColor:()=>'hsl(244 65% 58%)',
    statsChart:(parts,total,free)=>new Node('div','disk-chart',`${parts.length}:${total}:${free}`),
    myStorageChart:(data)=>new Node('div','disk-chart',`storage:${data.used}:${data.free}`),
    checkbox:(label, checked)=>{
      const option = new Node('label','check',typeof label === 'string' ? label : 'net');
      option.append(Object.assign(new Node('input'), {checked}));
      return option;
    },
    numberField:(label,val)=>Object.assign(new Node('label','num',label),{value:val}),
    cardTab:'engines', cardLimitsEngine:null, cardAccessEngine:null, card:{
      user:{id:1,name:'Владелец',login:'owner',nickname:'Владелец'},
      settings:{quota_mb:4,compact_mb:0,access:{},engines:{codex:{on:true,limit_5h:60,limit_week:100,models:{}}}},
      stats:{chats:2,messages:5,last:0,limits:{codex:windows},disk:{total:2**20,sessions:2**20,files:0}},
      catalog:{codex:[]}, subscription:{codex:{five_hour:{percent:60},seven_day:{percent:100}}},
    },
  });
  vm.runInContext(
    source.slice(source.indexOf('function size('),source.indexOf('let compactOffer =')) +
    source.slice(source.indexOf('function changed('),source.indexOf('$("#user-new").onclick')),
    limits.c
  );
  limits.c.showMe();
  const [fiveHours, week] = limits.c.$('#limits').children;
  assert.equal(fiveHours.children[1].textContent,'Осталось 66.67%');
  assert.equal(fiveHours.children[2].children[0].style.width,'66.67%');
  assert.match(fiveHours.title,/Во всей подписке осталось 40%/);
  assert.equal(week.children[1].textContent,'Осталось 0%');
  assert.equal(week.children[2].children[0].style.width,'0%');
  assert.equal(limits.c.$('#banner').hidden,false);
  limits.c.me.show_chat_limits = false;
  limits.c.showMe();
  assert.equal(limits.c.$('#limits').children.length, 0);
  assert.equal(limits.c.$('#banner').hidden, false, 'the exhausted-limit warning remains visible');
  limits.c.me.show_chat_limits = true;
  limits.c.showMe();
  assert.equal(limits.c.$('#limits').children.length, 2);
  const diskMeter = limits.c.$('#quota').children[0].children[0];
  assert.equal(diskMeter.children[1].textContent,'Свободно 3.0 МБ из 4.0 МБ');
  assert.equal(diskMeter.children[2].children[0].style.width,'75%');
  limits.c.showCard();
  const [overview, enginesPanel] = limits.c.$('#users-card').children;
  assert.equal(overview.className,'user-overview');
  assert.deepEqual(overview.children[2].children.map(tab=>tab.textContent),['Использование и лимиты','Хранилище','Доступ']);
  assert.equal(enginesPanel.children[0].textContent,'Использование и лимиты');
  const [limitOption, limitTabs] = enginesPanel.children.slice(1);
  assert.equal(limitOption.children[0].children[0].checked, true);
  assert.equal(limitTabs.className, 'limit-tabs');
  const savedCard = limits.c.card;
  Object.assign(limits.c, {
    meRefreshGen: 0, setSideNavActive() {}, setLevel() {}, loadStats() {}, myLimitTabs() {},
    api: async (path, request) => {
      assert.equal(path, '/api/me/chat-limit-display');
      assert.equal(request.method, 'PUT');
      return request.json;
    },
  });
  vm.runInContext(
    source.slice(source.indexOf('function checkbox('), source.indexOf('function numberField(')) +
    source.slice(source.indexOf('function openMyLimits('), source.indexOf('function openMyStorage(')),
    limits.c
  );
  limits.c.openMyLimits();
  const personalOption = limits.c.$('#card').children[0].children[1];
  const toggle = personalOption.firstChild.firstChild;
  assert.equal(toggle.checked, true);
  toggle.checked = false;
  toggle.onchange();
  await tick();
  assert.equal(limits.c.me.show_chat_limits, false);
  assert.equal(limits.c.$('#limits').children.length, 0);
  limits.c.api = async () => { throw Error('Ошибка сохранения'); };
  toggle.checked = true;
  toggle.onchange();
  await tick();
  assert.equal(toggle.checked, false);
  assert.equal(personalOption.children[1].textContent, 'Ошибка сохранения');
  limits.c.card = savedCard;
  limits.c.cardTab = 'memory';
  limits.c.showCard();
  const memoryPanel = limits.c.$('#users-card').children[1];
  assert.equal(memoryPanel.children[0].textContent,'Хранилище');
  assert.equal(memoryPanel.children[1].children[1].textContent,`storage:${2**20}:${3*2**20}`);
  limits.c.card.user = {id:2,name:'Владелец',login:'owner',nickname:'Владелец',is_creator:true,is_admin:true};
  limits.c.showCard();
  assert.equal(limits.c.$('#users-card').children.length,1);
  const [creatorOverview] = limits.c.$('#users-card').children;
  assert.equal(creatorOverview.children[0].tag,'div');
  assert.equal(creatorOverview.children[0].children[1].textContent,'Владелец');
  assert.ok(creatorOverview.children.some(node=>node.textContent === 'Аккаунтом управляет создатель.'));
  assert.ok(!creatorOverview.children.some(node=>node.className === 'user-overview-actions'));
  const styles = browser();
  const created = [];
  const sections = ['trending', 'templates', 'styles'];
  const tabs = sections.map((section, index) => {
    const tab = new Node('button');
    tab.setAttribute('aria-controls', 'image-panel-' + section);
    tab.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
    tab.getAttribute = name => String(tab.attributes[name]);
    return tab;
  });
  const panels = new Map(sections.map(section => {
    const panel = new Node('div');
    const grid = styles.c.$('#image-' + section + '-grid');
    panel.querySelector = selector => selector === '.image-styles-grid' ? grid :
      styles.c.$('#image-' + section + '-descriptions');
    return ['image-panel-' + section, panel];
  }));
  styles.c.$('#image-styles').querySelectorAll = () => tabs;
  Object.assign(styles.c, {
    document: {getElementById: id => panels.get(id)},
    File, side(){}, updateSend(){}, me:{engines:['codex','agy']}, engineLabel:engine=>engine,
    attachments:new Map([['previous',[photo]]]), current:{id:'previous'},
    async api(url, opts) {
      assert.equal(url,'/api/chats');
      assert.equal(opts.method,'POST');
      created.push(opts.json.engine);
      return {id:'new'};
    },
    async openChat(id) { styles.c.current={id}; styles.c.showAttachments(); },
    alert:message=>assert.fail(message),
  });
  vm.runInContext(
    source.slice(source.indexOf('async function newChat('),source.indexOf('let chatOpenGen =')) +
    source.slice(source.indexOf('function showAttachments('),source.indexOf('function pickAttachments(')) +
    fs.readFileSync(__dirname + '/static/image-styles.js', 'utf8'),
    styles.c
  );
  styles.c.$('#images-open').onclick();
  assert.equal(styles.c.$('#image-trending-grid').childElementCount,39);
  tabs[1].onclick();
  assert.equal(styles.c.$('#image-templates-grid').childElementCount,16);
  assert.equal(panels.get('image-panel-trending').hidden,true);
  tabs[2].onclick();
  assert.equal(styles.c.$('#image-styles-grid').childElementCount,20);
  for (const section of sections) {
    const grid = styles.c.$('#image-' + section + '-grid');
    const descriptions = styles.c.$('#image-' + section + '-descriptions');
    assert.equal(descriptions.childElementCount, grid.childElementCount * 2);
    grid.children.forEach((card, index) => {
      assert.equal(card.childElementCount, 2, 'card contains only a preview and title');
      assert.equal(descriptions.children[index * 2].textContent, card.children[1].textContent);
      const description = descriptions.children[index * 2 + 1];
      assert.ok(description.textContent);
      assert.equal(description.childElementCount, 0, 'description contains only text');
    });
  }
  const card = styles.c.$('#image-styles-grid').children[0];
  const picker = styles.c.$('#image-style-engine');
  card.onclick();
  assert.equal(picker.open,true);
  assert.equal(styles.c.$('#image-styles').open,true,'gallery stays open behind the engine picker');
  assert.deepEqual(Array.from(styles.c.$('#image-style-engines').children, b=>b.children[0]),['codex','agy']);
  picker.close();
  assert.equal(styles.c.$('#image-styles').open,true);
  assert.deepEqual(created,[],'cancelling the engine picker leaves the chat alone');
  card.onclick();
  const engine = styles.c.$('#image-style-engines').children[1];
  await engine.onclick();
  await engine.onclick();
  assert.deepEqual(created,['agy'],'one selection creates one ordinary chat');
  assert.equal(styles.c.current.id,'new');
  assert.equal(styles.c.$('#image-styles').open,false);
  const [styleFile] = styles.c.attachments.get('new');
  assert.equal(styleFile.name,'Аниме.txt');
  const [styleName, styleDetails] = styles.c.$('#image-styles-descriptions').children;
  assert.equal(await styleFile.text(),styleName.textContent + '\n\n' + styleDetails.textContent + '\n');
  assert.deepEqual(styles.c.attachments.get('previous'),[photo]);
  const [chip] = styles.c.$('#attached').children;
  assert.equal(chip.textContent,'Аниме.txt ✕');
  chip.onclick();
  assert.equal(styles.c.attachments.has('new'),false);
  assert.equal(styles.c.$('#attached').children.length,0);
  console.log('PASS: PWA recovery, dialogs, style chat and message attachments');
})().catch(e=>{console.error(e);process.exitCode=1;});
