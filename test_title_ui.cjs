// Live auto-title updates the header/list without waiting for the main answer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/static/app.js', 'utf8');
const header = {textContent: 'Первый запрос'};
let reloads = 0;
const limitRefreshes = [];
const context = {
  current: {id: 'first', engine: 'codex', title: 'Первый запрос'}, count: 1,
  $: () => header, loadChats() { reloads++; },
  render() {}, scrollDown() {}, setRunning() {}, showSize() {},
  async refreshMe(catalog, chat) { limitRefreshes.push([catalog, chat]); },
  EventSource: class {
    constructor() { this.handlers = {}; }
    addEventListener(kind, fn) { this.handlers[kind] = fn; }
    close() {}
  },
};
vm.createContext(context);
vm.runInContext(source.slice(source.indexOf('function follow()'), source.indexOf('// --- Отправка ---')), context);
context.follow();
context.stream.onmessage({data: JSON.stringify({kind: 'title', title: 'Настройка сервера'})});
assert.equal(context.current.title, 'Настройка сервера');
assert.equal(header.textContent, 'Настройка сервера');
assert.equal(reloads, 1);
assert.equal(context.count, 2, 'title events must advance the raw SSE cursor');
const first = context.stream;
context.current = {id: 'second', engine: 'claude', title: 'Другая беседа'};
context.follow();
first.onmessage({data: JSON.stringify({kind: 'title', title: 'Устаревшее название'})});
first.handlers.end();
assert.equal(context.current.title, 'Другая беседа');
assert.equal(reloads, 1, 'stale stream must not update another chat');
assert.deepEqual(limitRefreshes, []);
context.stream.handlers.end();
context.current = {id: 'first', engine: 'codex'};
context.follow();
context.stream.handlers.end();
assert.deepEqual(limitRefreshes, [[true, null], [true, 'first']], 'completion refreshes the account and refetches ChatGPT quota');
console.log('PASS: auto-title header/list refresh, raw SSE cursor and stale chat protection');
