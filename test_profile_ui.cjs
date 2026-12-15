// User profiles: avatar placeholders/photos, login vs nickname separation, and profile editor modal.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/static/app.js', 'utf8');

class Node {
  constructor(tag, cls = '', text = '') {
    Object.assign(this, {
      tag, className: cls, textContent: text, children: [], dataset: {},
      value: '', hidden: false, disabled: false, open: false, innerHTML: '',
      attributes: {}, handlers: {}, style: {},
    });
  }
  get childElementCount() { return this.children.length; }
  get classList() { return { toggle: () => {}, remove: () => {}, add: () => {} }; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute(k, v) { this.attributes[k] = v; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(name, fn) { this.handlers[name] = fn; }
  showModal() { this.open = true; }
  close() { this.open = false; this.handlers.close?.(); }
}

(async () => {
  const nodes = new Map();
  const $ = (sel) => {
    if (!nodes.has(sel)) nodes.set(sel, new Node('div'));
    return nodes.get(sel);
  };
  const calls = [];
  const context = {
    $,
    el: (...args) => new Node(...args),
    FormData: class { constructor() { this.parts = []; } append(...x) { this.parts.push(x); } },
    URL: { createObjectURL: (f) => 'blob:' + f.name, revokeObjectURL() {} },
    document: { querySelectorAll: () => [] },
    mobile: { matches: false },
    NAME: { codex: 'ChatGPT' },
    WINDOW: { five_hour: '5 ч', seven_day: 'неделя' },
    current: null,
    card: null,
    cardTab: 'engines',
    cardLimitsEngine: null,
    cardAccessEngine: null,
    ACCESS: {
      claude: [['bash', 'Запуск команд', 'desc']],
      codex: [['bash', 'Запуск команд', 'desc']],
    },
    ACCESS_MORE: {},
    ACCESS_DANGER: {},
    ACCESS_NOTE: {},
    DANGER_NOTE: '',
    me: {
      id: 1, name: 'markin', login: 'markin', nickname: 'markin',
      avatar: '', avatar_url: '', is_admin: true, is_creator: true,
      tg_bot: null, disk: { used: 1024, quota: 0 }, limits: {},
    },
    pauseVoice() {},
    side() {},
    showPush() {},
    engineLabel: (_, t) => t,
    alert: (msg) => assert.fail('Unexpected alert: ' + msg),
    confirm: () => true,
    api: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', json: opts.json, body: opts.body });
      if (url === '/api/users' && !opts.method) {
        return [
          context.me,
          { id: 2, name: 'work', login: 'work', nickname: 'Работа', avatar: 'abc123', avatar_url: '/api/users/2/avatar?v=abc123', is_admin: false, is_creator: false },
        ];
      }
      if (url === '/api/users/1/profile') {
        return { ...context.me, login: opts.json.login, name: opts.json.login, nickname: opts.json.nickname };
      }
      if (url === '/api/users/1/avatar' && opts.method === 'PUT') {
        return { ...context.me, avatar: 'newrev', avatar_url: '/api/users/1/avatar?v=newrev' };
      }
      if (url === '/api/users/1/avatar' && opts.method === 'DELETE') {
        return { ...context.me, avatar: '', avatar_url: '' };
      }
      if (url === '/api/users/1/password' && opts.method === 'POST') {
        if (opts.json.current_password !== 'oldpass') throw new Error('Неверный старый пароль');
        return {};
      }
      if (url === '/api/me/prefs' && !opts.method) {
        return {
          defaults: { claude: { model: '', effort: '' }, codex: { model: 'gpt-6', effort: 'high' } },
          notifications: { enabled: true, reply_ready: true, errors: true, limits: true },
        };
      }
      if (url === '/api/me/prefs' && opts.method === 'PUT') {
        return opts.json;
      }
      if (url === '/api/me/limits') {
        return {
          codex: {
            tokens: { in: 120, out: 80 },
            five_hour: { used: 10, left: 90, limit: 100, share: 10, resets_at: Math.floor(Date.now() / 1000) + 3600, seen: Math.floor(Date.now() / 1000), active: true },
            seven_day: { used: 20, left: 80, limit: 100, share: 20, resets_at: Math.floor(Date.now() / 1000) + 86400, seen: Math.floor(Date.now() / 1000), active: true },
          },
        };
      }
      if (url === '/api/users/2') {
        const future = Math.floor(Date.now() / 1000) + 3600;
        return {
          user: { id: 2, name: 'alice', login: 'alice', nickname: 'Алиса', is_admin: true, is_creator: false, avatar_url: '' },
          settings: {
            quota_mb: 100, compact_mb: 10,
            engines: {
              claude: { on: true, limit_5h: 50, limit_week: 80, models: { sonnet: { on: true, efforts: ['low', 'high'] } } },
              codex: { on: true, limit_5h: 100, limit_week: 100, models: { 'gpt-6': { on: true, efforts: ['medium', 'high'] } } },
            },
            access: {
              claude: { bash: true, write: true, memory: true, network: false, web: true, skills: true, all_chats: false, skills_off: [], allowed_sites: [], denied_sites: [], allowed_commands: [], denied_commands: [], unsandboxed_commands: [] },
              codex: { bash: true, write: true, memory: true, network: false, web: true, skills: true, multi_agent: false, all_chats: false, skills_off: [], allowed_sites: [], denied_sites: [], unsandboxed_commands: [] },
            },
          },
          stats: {
            chats: 4, messages: 19, last: future - 300, running: 0,
            disk: { total: 3500, sessions: 500, files: 3000 },
            storage: {
              used: 3500, quota: 100 * 1024 * 1024, free: 100 * 1024 * 1024 - 3500,
              categories: [{ key: 'sessions', name: 'Сессии ИИ и история', bytes: 500 }, { key: 'documents', name: 'Документы', bytes: 3000 }],
            },
            limits: {
              claude: {
                five_hour: { used: 12, left: 38, limit: 50, share: 24, subscription: 12, resets_at: future },
                seven_day: { used: 20, left: 60, limit: 80, share: 25, subscription: 20, resets_at: future + 86400 },
                tokens: { in: 100, out: 200 },
              },
              codex: {
                five_hour: { used: 0, left: 100, limit: 100, share: 0, subscription: 0, resets_at: 0 },
                seven_day: { used: 0, left: 100, limit: 100, share: 0, subscription: 0, resets_at: 0 },
                tokens: { in: 0, out: 0 },
              },
            },
          },
          catalog: {
            claude: [{ slug: 'sonnet', name: 'Sonnet', about: 'Fast', efforts: ['low', 'high'] }],
            codex: [{ slug: 'gpt-6', name: 'GPT-6', about: 'Code', efforts: ['medium', 'high'] }],
          },
          skills: {},
          subscription: {
            claude: { five_hour: { percent: 12, resets_at: future, seen: future - 60 }, seven_day: { percent: 20, resets_at: future + 86400, seen: future - 60 } },
          },
        };
      }
      if (url === '/api/me/storage') {
        return {
          used: 3500, quota: 10000, free: 6500,
          categories: [
            { key: 'sessions', name: 'Сессии ИИ и история', bytes: 500 },
            { key: 'images', name: 'Изображения', bytes: 1000 },
            { key: 'documents', name: 'Документы', bytes: 2000 },
          ],
        };
      }
      throw new Error('Unhandled URL: ' + url);
    },
    models: {
      claude: [{ slug: 'sonnet', name: 'Sonnet', about: 'Fast', efforts: ['low', 'high'], auto: true }],
      codex: [{ slug: 'gpt-6', name: 'GPT-6', about: 'Code', efforts: ['medium', 'high'], auto: true }],
    },
    showTg(box) { box.textContent = 'tg-rendered'; },
    userColor: () => 'hsl(244 65% 58%)',
    statsChart: (parts, total, free) => new Node('div', 'disk-chart', `${parts.length}:${total}:${free}`),
    loadStats: async (box, path, render) => { box.replaceChildren(render(await context.api(path))); },
    location: { reloaded: false, reload() { this.reloaded = true; } },
  };

  vm.createContext(context);
  vm.runInContext(
    source.slice(source.indexOf('function size('), source.indexOf('let compactOffer =')) +
    source.slice(source.indexOf('function setLevel('), source.indexOf('const ENGINE_STATUS =')) +
    source.slice(source.indexOf('let usersDialogGen ='), source.indexOf('function startupError(')),
    context
  );

  // 1. Migrated user with nickname == login and empty avatar icon
  context.showMe();
  assert.equal($('#me').textContent, 'markin');
  assert.equal($('#me-login').hidden, true, 'hide @login in sidebar when identical to nickname');
  assert.equal($('#me-avatar').dataset.empty, 'true');
  assert.match($('#me-avatar').innerHTML, /#i-user/);

  // 2. Opening settings populates account section; opening participants dialog loads users list
  await $('#settings-open').onclick();
  assert.equal($('#account-name').textContent, 'markin');
  assert.equal($('#account-login').textContent, '@markin');
  assert.equal($('#account-role').textContent, '· Создатель');
  assert.equal($('#account-role').hidden, false);
  assert.equal($('#account-avatar').dataset.empty, 'true');

  // Ordinary participant has no role suffix next to login
  const savedMe = context.me;
  context.me = { ...savedMe, is_admin: false, is_creator: false };
  context.syncAccountSection();
  assert.equal($('#account-role').hidden, true);
  assert.equal($('#account-role').textContent, '');
  context.me = savedMe;
  context.syncAccountSection();

  await $('#people-open').onclick();
  assert.equal($('#users-dialog').open, true);
  const items = $('#users-list').children;
  assert.equal(items.length, 2);
  const secondBtn = items[1].children[0];
  assert.equal(secondBtn.children[0].children[0].src, '/api/users/2/avatar?v=abc123');
  assert.equal(secondBtn.children[1].children[0].textContent, 'Работа');
  assert.equal(secondBtn.children[1].children[1].textContent, '@work');

  // 3. Editing profile: separate nickname from login & upload avatar
  $('#account-avatar-open').onclick();
  assert.equal($('#profile-editor').open, true);
  assert.equal($('#profile-nickname').value, 'markin');
  assert.equal($('#profile-login').value, 'markin');
  assert.equal($('#profile-avatar-clear').hidden, true);

  $('#profile-nickname').value = 'Никита';
  $('#profile-login').value = 'nikita';
  $('#profile-avatar-input').onchange({ target: { files: [{ name: 'ava.png', size: 2048 }], value: 'ava.png' } });
  assert.equal($('#profile-avatar-clear').hidden, false);
  assert.equal($('#profile-avatar-preview').children[0].src, 'blob:ava.png');

  await $('#profile-form').onsubmit({ preventDefault() {} });
  assert.equal($('#profile-editor').open, false);
  assert.equal($('#me').textContent, 'Никита');
  assert.equal($('#me-login').hidden, false);
  assert.equal($('#me-login').textContent, '@nikita');
  assert.equal($('#me-avatar').children[0].src, '/api/users/1/avatar?v=newrev');
  assert.equal($('#account-name').textContent, 'Никита');
  assert.equal($('#account-login').textContent, '@nikita');

  // 4. Resetting avatar back to empty profile icon
  $('#account-avatar-open').onclick();
  assert.equal($('#profile-avatar-clear').hidden, false);
  $('#profile-avatar-clear').onclick();
  assert.equal($('#profile-avatar-preview').dataset.empty, 'true');
  await $('#profile-form').onsubmit({ preventDefault() {} });
  assert.equal($('#me-avatar').dataset.empty, 'true');
  assert.equal(context.me.avatar_url, '');

  // 5. Password change dialog: requires old password and matching new password confirmation
  const alerts = [];
  context.alert = (msg) => alerts.push(msg);
  context.openPasswordEditor(context.me);
  assert.equal($('#password-editor').open, true);
  assert.equal($('#password-current-field').hidden, false);
  $('#password-current').value = 'oldpass';
  $('#password-new').value = 'newpass1';
  $('#password-confirm').value = 'newpass2';
  await $('#password-form').onsubmit({ preventDefault() {} });
  assert.equal($('#password-error').textContent, 'Новые пароли не совпадают');
  assert.equal($('#password-editor').open, true);

  $('#password-current').value = 'wrongpass';
  $('#password-confirm').value = 'newpass1';
  await $('#password-form').onsubmit({ preventDefault() {} });
  assert.equal($('#password-error').textContent, 'Неверный старый пароль');
  assert.equal($('#password-editor').open, true);

  $('#password-current').value = 'oldpass';
  await $('#password-form').onsubmit({ preventDefault() {} });
  assert.equal($('#password-editor').open, false);
  assert.equal(context.location.reloaded, true);
  assert.match(alerts[0], /Пароль изменён/);

  // 6. Personal settings sections: General, Notifications, Limits, Storage, Telegram
  await $('#my-general-open').onclick();
  assert.equal($('#card').children[0].children[0].textContent, 'Общие');

  await $('#my-notifications-open').onclick();
  assert.equal($('#card').children[0].children[0].textContent, 'Уведомления');

  await $('#my-limits-open').onclick();
  assert.equal($('#card').children[0].children[0].textContent, 'Использование и лимиты');

  await $('#my-storage-open').onclick();
  assert.equal($('#card').children[0].children[0].textContent, 'Хранилище');

  $('#my-telegram-open').onclick();
  assert.equal($('#card').children[0].children[0].textContent, 'Телеграмм');
  assert.equal($('#card').children[0].children[1].children[1].textContent, 'tg-rendered');

  // 8. Participant card redesign: centered profile trigger, summary, engines/memory/access tabs
  await context.openCard(2);
  const [userOverview, userPanel] = $('#users-card').children;
  assert.equal(userOverview.className, 'user-overview');
  const profileBtn = userOverview.children[0];
  assert.equal(profileBtn.tag, 'button');
  assert.equal(profileBtn.children[1].textContent, 'Алиса');
  assert.equal(profileBtn.children[2].children[0].textContent, '@alice');
  assert.equal(profileBtn.children[2].children[1].textContent, '· Администратор');
  // Clicking participant profile opens profile editor for that user (which includes password button)
  profileBtn.onclick();
  assert.equal($('#profile-editor').open, true);
  assert.equal($('#profile-editor-title').textContent, 'Профиль участника');
  assert.equal($('#profile-nickname').value, 'Алиса');
  assert.equal($('#profile-login').value, 'alice');
  $('#profile-editor').close();
  // Summary displays chats, messages and last activity
  const summaryItems = userOverview.children[1].children;
  assert.equal(summaryItems[0].children[1].textContent, '4');
  assert.equal(summaryItems[1].children[1].textContent, '19');
  // Section buttons: Использование и лимиты, Хранилище, Доступ
  const sectionButtons = userOverview.children[2].children;
  assert.deepEqual(sectionButtons.map((b) => b.textContent), ['Использование и лимиты', 'Хранилище', 'Доступ']);
  // Engines tab has segmented engine tabs, 5h & 7d limit charts with inputs, and models below
  assert.equal(userPanel.children[0].textContent, 'Использование и лимиты');
  assert.equal(userPanel.children[1].children.length, 2);
  const engineCard = userPanel.children[2].children[0];
  assert.equal(engineCard.dataset.engine, 'claude');
  assert.equal(engineCard.children[1].children[0].textContent, 'Лимит на 5 часов');
  assert.equal(engineCard.children[1].children[1].children[0].children[0].textContent, '2:100:76');
  assert.equal(engineCard.children[2].children[0].textContent, 'Недельный лимит');
  assert.equal(engineCard.children[2].children[1].children[0].children[0].textContent, '2:100:75');
  assert.equal(engineCard.children[3].children[0].textContent, 'Доступные модели и рассуждение');
  // Switch to Хранилище
  sectionButtons[1].onclick();
  const storagePanel = $('#users-card').children[1];
  assert.equal(storagePanel.children[0].textContent, 'Хранилище');
  assert.equal(storagePanel.children[1].children[0].textContent, 'Занятое место по типам данных');
  // Switch to Доступ
  sectionButtons[2].onclick();
  const accessPanel = $('#users-card').children[1];
  assert.equal(accessPanel.children[0].textContent, 'Доступ');
  assert.equal(accessPanel.children[2].className, 'limit-tabs');
  assert.equal(accessPanel.children[2].children.length, 2);
  accessPanel.children[2].children[1].onclick();
  assert.equal(accessPanel.children[3].children[0].dataset.engine, 'codex');

  console.log('PASS: user avatars, login/nickname separation, password confirmation and personal settings UI');
})().catch((err) => { console.error(err); process.exitCode = 1; });
