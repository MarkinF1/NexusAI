// Pure UI state tests; no browser, server, credentials or external dependencies.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, 'static/app.js'), 'utf8');
const fragment = source.slice(source.indexOf('function serverFormatter('), source.indexOf('function meter(')) +
  source.slice(source.indexOf('const ENGINE_STATUS ='), source.indexOf('$("#general-open").onclick = openGeneral;'));

function fixture(items) {
  const timers = [], calls = [];
  let current, replacements = 0;
  function el(tag, cls = '', text = '') {
    return { tag, cls, textContent: text, dataset: {}, attributes: {}, children: [], classList: {toggle() {}},
      setAttribute(k, v) { this.attributes[k] = v; },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      replaceWith(node) { current = node; replacements++; } };
  }
  const context = { Set, Map, Promise, el, models: {}, me: {}, confirm: () => true, alert: () => {},
    card: null, setLevel: () => {},
    $: () => ({replaceChildren(form) { current = form.children.find(n => n.cls === 'engine-settings'); }}),
    setTimeout: (fn) => timers.push(fn),
    document: { querySelector: () => current, querySelectorAll: () => [] },
    refreshMe: async () => {},
    api: async (url, options) => {
      calls.push([url, options?.method]);
      if (url === '/api/engines') return items;
      if (url === '/api/settings') return [];
      if (url.endsWith('/check') && context.checkHandler) return context.checkHandler(url);
      if (url.endsWith('/install')) return {running: false, complete: true};
      if (url.endsWith('/login')) return {running: false, complete: true};
      return {};
    } };
  vm.createContext(context);
  vm.runInContext(fragment + '\nglobalThis.testApi = {limitRefreshField, engineSettings, loginEngine, engineLoginDetails, installEngine, waitEngineInstall, waitEngineLogin, engineInstallWatchers, engineChecks, openGeneral, checkEngineSettings};', context);
  return {context, timers, calls, api: context.testApi, setItems: (value) => items = value,
    setCurrent: (value) => current = value, current: () => current, replacements: () => replacements};
}
function buttons(node) {
  return [ ...(node.tag === 'button' && node.attributes?.role !== 'tab' ? [node] : []), ...node.children.flatMap(buttons) ];
}
const base = {engine: 'codex', name: 'ChatGPT', install_url: 'https://chatgpt.com/codex/install.sh'};
function descendants(node) { return [node, ...node.children.flatMap(descendants)]; }

(async () => {
  const authorizing = {...base, state:'authorizing', installed:true, login:false};
  const device = fixture([authorizing]);
  device.setCurrent(device.api.engineSettings([authorizing]));
  const deviceLogin = {running:true, device_code:'ABCD-1234', url:'https://auth.openai.com/codex/device'};
  const deviceApi = device.context.api;
  device.context.api = async (url, options) => url.endsWith('/login') ? deviceLogin : deviceApi(url, options);
  const visits = [];
  device.context.window = {open: (...args) => visits.push(args)};
  device.context.prompt = () => { throw new Error('device code must be displayed on the page'); };
  let copied;
  device.context.copyText = async text => { copied = text; };
  await device.api.loginEngine('codex');
  assert.ok(descendants(device.current()).some(n => n.tag === 'code' && n.textContent === 'ABCD-1234'));
  const copy = buttons(device.current()).find(n => n.textContent === 'Скопировать код');
  await copy.onclick();
  assert.equal(copied, 'ABCD-1234');
  assert.deepEqual(visits, []);
  const openButton = buttons(device.current()).find(n => n.textContent === 'Перейти на страницу входа ChatGPT');
  openButton.onclick();
  assert.deepEqual(visits, [[deviceLogin.url, '_blank', 'noopener,noreferrer']]);

  // Reopening settings (or a code arriving after POST's timeout) restores it from polling.
  const reopened = fixture([authorizing]);
  reopened.api.engineLoginDetails.set('codex', {...deviceLogin, device_code: ''});
  reopened.setCurrent(reopened.api.engineSettings([authorizing]));
  assert.deepEqual(buttons(reopened.current()).map(n => n.textContent), ['Проверить']);
  assert.ok(!descendants(reopened.current()).some(n => n.tag === 'a'));
  const reopenedApi = reopened.context.api;
  reopened.context.api = async (url, options) => url.endsWith('/login') ? deviceLogin : reopenedApi(url, options);
  reopened.timers.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(descendants(reopened.current()).some(n => n.tag === 'code' && n.textContent === 'ABCD-1234'));

  for (const [state, installed, login, expected] of [
    ['missing', false, false, ['Установить', 'Проверить']],
    ['login', true, true, ['Авторизоваться', 'Проверить']],
    ['available', true, false, ['Выйти из аккаунта', 'Проверить']],
    ['limited', true, false, ['Выйти из аккаунта', 'Проверить']],
    ['error', true, false, ['Проверить']],
    ['installing', false, false, []],
    ['checking', true, true, []],
    ['signing_out', true, false, []],
    ['authorizing', true, false, ['Проверить']],
  ]) {
    const f = fixture([]);
    const node = f.api.engineSettings([{...base, state, installed, login, authorized: ['available', 'limited'].includes(state), installing: state === 'installing'}]);
    assert.deepEqual(buttons(node).map(b => b.textContent), expected, state);
  }
  for (const [engine, name] of [['claude', 'Claude'], ['codex', 'ChatGPT'], ['agy', 'Gemini']]) {
    const connected = {...base, engine, name, state:'available', installed:true, authorized:true};
    const f = fixture([connected]);
    f.setCurrent(f.api.engineSettings([connected]));
    const originalApi = f.context.api;
    const calls = [];
    f.context.api = async (url, opts) => {
      if (url.endsWith('/logout')) {
        calls.push([url, opts.method]);
        f.setItems([{...connected, state:'login', authorized:false, login:true}]);
        return {};
      }
      return originalApi(url, opts);
    };
    await buttons(f.current()).find(btn => btn.textContent === 'Выйти из аккаунта').onclick();
    assert.deepEqual(calls, [[`/api/engines/${engine}/logout`, 'POST']]);
    assert.deepEqual(buttons(f.current()).map(btn => btn.textContent), ['Авторизоваться', 'Проверить']);
    assert.ok(f.calls.some(([url]) => url === '/api/models'));
  }

  const failed = fixture([]);
  assert.equal(buttons(failed.api.engineSettings([{...base, state:'install_error', installed:false, install_error:'Failed'}]))[0].textContent,
    'Повторить установку');

  const f = fixture([{...base, state:'login', installed:true, login:true}]);
  f.setCurrent(f.api.engineSettings([{...base, state:'missing', installed:false}]));
  const pending = f.api.waitEngineInstall('codex');
  assert.equal(f.api.engineInstallWatchers.size, 1);
  await f.api.waitEngineInstall('codex');
  assert.equal(f.timers.length, 1, 'duplicate polling must not start');
  f.timers.shift()();
  await pending;
  assert.ok(f.replacements() >= 1, 'only engine section is replaced, not general settings');
  assert.equal(f.api.engineInstallWatchers.size, 0);
  assert.ok(f.calls.some(([url]) => url === '/api/models'));
  assert.ok(f.calls.some(([url, method]) => url === '/api/engines/codex/check' && method === 'POST'),
    'installation completion must request a new system check');

  const login = fixture([{...base, state:'available', installed:true, login:false}]);
  const loginPending = login.api.waitEngineLogin('codex');
  login.timers.shift()();
  await loginPending;
  assert.ok(login.calls.some(([url, method]) => url === '/api/engines/codex/check' && method === 'POST'),
    'login completion must recheck the system without reopening/resetting the form');

  let releaseClaude, releaseCodex;
  const claudeWait = new Promise(resolve => releaseClaude = resolve);
  const codexWait = new Promise(resolve => releaseCodex = resolve);
  const opened = fixture([{...base, state:'available', installed:true},
    {...base, engine:'claude', name:'Claude', state:'available', installed:true}]);
  let headerUpdates = 0;
  opened.context.current = {id: 'chat-1', engine: 'agy', model: 'gemini-4-neon'};
  opened.context.showHeader = () => { headerUpdates++; };
  opened.context.checkHandler = url => url.includes('/claude/') ? claudeWait : codexWait;
  await opened.api.openGeneral();
  assert.equal(opened.api.engineChecks.size, 2);
  assert.deepEqual(buttons(opened.current()).map(b => b.textContent), [], 'cached available state is hidden while checking');
  const codexPending = opened.api.engineChecks.get('codex');
  opened.setItems([{...base, state:'missing', installed:false},
    {...base, engine:'claude', name:'Claude', state:'available', installed:true}]);
  releaseCodex();
  await codexPending;
  assert.ok(buttons(opened.current()).some(b => b.textContent === 'Установить'), 'removed CLI is detected, not a fixed state transition');
  assert.equal(opened.api.engineChecks.size, 1, 'slow Claude must not delay the Codex result');
  const claudePending = opened.api.engineChecks.get('claude');
  releaseClaude();
  await claudePending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened.calls.filter(([url, method]) => url.endsWith('/check') && method === 'POST').length, 2);
  assert.equal(headerUpdates, 1, 'open chat model combobox refreshes once checks finish');

  const offline = fixture([{...base, state:'missing', installed:false}]);
  offline.context.checkHandler = () => { throw new Error('offline'); };
  await offline.api.openGeneral();
  await offline.api.engineChecks.get('codex');
  assert.deepEqual(buttons(offline.current()).map(b => b.textContent), ['Проверить'], 'failed check must not offer install/login based on stale state');

  const cancel = fixture([]);
  cancel.context.confirm = () => false;
  await cancel.api.installEngine(base, {});
  assert.equal(cancel.calls.length, 0, 'cancel must not install');
  const stillMissing = fixture([{...base, state:'missing', installed:false}]);
  stillMissing.setCurrent(stillMissing.api.engineSettings([{...base, state:'missing', installed:false}]));
  const installDone = stillMissing.api.waitEngineInstall('codex');
  stillMissing.timers.shift()();
  await installDone;
  assert.deepEqual(buttons(stillMissing.current()).map(b => b.textContent), ['Установить', 'Проверить'],
    'successful task exit does not force login when the system still reports missing');

  const failedLogin = fixture([{...base, state:'login', installed:true, login:true}]);
  const failedLoginApi = failedLogin.context.api;
  failedLogin.context.api = async (url, options) => {
    const result = await failedLoginApi(url, options);
    return url.endsWith('/login') ? {running:false, complete:false, error:'Cancelled'} : result;
  };
  const cancelled = failedLogin.api.waitEngineLogin('codex');
  failedLogin.timers.shift()();
  await cancelled;
  assert.ok(failedLogin.calls.some(([url, method]) => url.endsWith('/check') && method === 'POST'),
    'failed login also triggers a system recheck');

  // Update available banner and Update button
  const updatable = {
    ...base, state: 'available', installed: true, authorized: true,
    version: '0.177.3', latest_version: '0.177.4', update_available: true,
  };
  const updFix = fixture([updatable]);
  updFix.setCurrent(updFix.api.engineSettings([updatable]));
  assert.ok(descendants(updFix.current()).some(n => n.textContent === 'Доступно обновление'));
  assert.ok(descendants(updFix.current()).some(n => n.textContent === '0.177.3 → 0.177.4'));
  assert.deepEqual(buttons(updFix.current()).map(b => b.textContent), ['Обновить', 'Выйти из аккаунта', 'Проверить']);
  await buttons(updFix.current()).find(b => b.textContent === 'Обновить').onclick();
  assert.ok(updFix.calls.some(([url, method]) => url === '/api/engines/codex/update' && method === 'POST'));
  assert.deepEqual(buttons(updFix.api.engineSettings([{...updatable, state: 'updating', updating: true, installing: true}])), []);

  // Tabbed switching when multiple engines are present
  const multi = fixture([]);
  const multiNode = multi.api.engineSettings([
    {...base, engine: 'claude', name: 'Claude', state: 'missing', installed: false},
    updatable,
  ], item => elForModel(item));
  function elForModel(item) { return {tag: 'select', children: [], engine: item.engine}; }
  assert.equal(descendants(multiNode).some(n => n.tag === 'select'), false);
  const tabButtons = descendants(multiNode).filter(n => n.tag === 'button' && n.attributes?.role === 'tab');
  assert.equal(tabButtons.length, 2);
  assert.deepEqual(buttons(multiNode).map(b => b.textContent), ['Установить', 'Проверить']);
  tabButtons[1].onclick();
  assert.equal(descendants(multiNode).find(n => n.tag === 'select').engine, updatable.engine);
  assert.deepEqual(buttons(multiNode).map(b => b.textContent), ['Обновить', 'Выйти из аккаунта', 'Проверить']);

  // Drafts stay separate by weekday and by mode, and do not mutate saved settings.
  const schedule = fixture([]);
  schedule.context.me.server_time = {zone:'Europe/Moscow', offset:10800, label:'MSK'};
  schedule.context.Date = class extends Date {
    static now() { return Date.parse("2026-12-26T20:37:40Z"); }
  };
  const midnight = Date.parse("2026-12-26T21:05:00Z");
  const localDates = () => vm.runInContext(
    `[when(${midnight / 1000}), serverFileDate(${midnight}), serverReset(${midnight}), serverHour(${midnight})]`,
    schedule.context);
  const dates = localDates();
  assert.match(dates[0], /27\.12\.(?:20)?26.*00:05/);
  assert.equal(dates[1], '27.12.26');
  assert.match(dates[2], /27\.12.*00:05/);
  assert.equal(dates[3], '00:05');
  schedule.context.me.server_time = {zone:'Unknown/Zone', offset:10800};
  assert.deepEqual(localDates(), dates);
  schedule.context.me.server_time = {zone:'Asia/Kathmandu', offset:20700};
  assert.equal(localDates()[3], '02:50');
  schedule.context.me.server_time = {zone:'Europe/Moscow', offset:10800, label:'MSK'};
  const original = {enabled: false, mode: 'interval', daily: [], weekly: {}};
  let draft;
  const field = schedule.api.limitRefreshField(updatable, {value: original}, original, value => { draft = value; });
  const control = type => descendants(field).find(n => n.type === type);
  const controlButton = label => buttons(field).find(n => n.textContent === label);
  const mode = descendants(field).find(n => n.tag === 'select');
  const addTime = value => {
    control('time').value = value;
    control('time').oninput();
    assert.equal(controlButton('Добавить').disabled, false);
    controlButton('Добавить').onclick();
  };
  assert.equal(draft, null);
  control('checkbox').checked = true;
  control('checkbox').onchange();
  assert.equal(mode.value, 'interval');
  mode.value = 'weekly';
  mode.onchange();
  assert.equal(control('time').value, '00:37');
  assert.equal(controlButton('Добавить').disabled, false);
  assert.deepEqual(Object.keys(draft.weekly), []);
  addTime('18:00');
  assert.equal(control('time').value, '00:37');
  addTime('06:00');
  controlButton('Вс').onclick();
  addTime('14:30');
  assert.equal(JSON.stringify(draft.weekly), '{"mon":["06:00","18:00"],"sun":["14:30"]}');
  controlButton('14:30  ×').onclick();
  assert.equal(draft.weekly.sun, undefined);
  mode.value = 'daily';
  mode.onchange();
  assert.equal(control('time').value, '00:37');
  assert.equal(draft.daily.length, 0);
  addTime('12:30');
  assert.equal(JSON.stringify(draft.daily), '["12:30"]');
  control('time').value = '12:30';
  control('time').oninput();
  assert.equal(controlButton('Добавить').disabled, true);
  assert.equal(original.enabled, false);
  assert.deepEqual(original.weekly, {});

  console.log('PASS: fresh per-provider checks on settings open and task completion/failure, independent results, system-driven buttons, error handling and isolated refresh');
})().catch(error => { console.error(error); process.exitCode = 1; });
