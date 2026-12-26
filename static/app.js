"use strict";
const $ = (s) => document.querySelector(s);

// Чем пользуются сейчас: пальцем или мышью — без обводки фокуса, клавиатурой — с ней (см. style.css).
document.documentElement.dataset.input = "pointer";
document.addEventListener("pointerdown", () => { document.documentElement.dataset.input = "pointer"; }, true);
document.addEventListener("keydown", (e) => {
  if (e.key === "Tab" || e.key.startsWith("Arrow")) document.documentElement.dataset.input = "keyboard";
}, true);
const NAME = { claude: "Claude", codex: "ChatGPT", agy: "Gemini" };
const WINDOW = { five_hour: "5 ч", seven_day: "неделя" };
let me = null, models = null, current = null, stream = null, count = 0, running = false;
// Тексты текущего ответа ИИ: кнопка «Копировать» под ответом берёт их все разом.
let turn = [];
const attachments = new Map();

// A suspended iPhone web app can leave a fetch pending after returning online.
// Bound both the connection and response body, even if abort itself stalls.
async function apiResponse(path, opts, timeout) {
  const controller = new AbortController();
  const parent = opts.signal;
  let timer, rejectRequest;
  const pending = new Promise((_, reject) => { rejectRequest = reject; });
  const cancel = () => {
    controller.abort();
    rejectRequest(Object.assign(new Error("Запрос отменён"), { name: "AbortError" }));
  };
  parent?.addEventListener("abort", cancel, { once: true });
  if (parent?.aborted) cancel();
  timer = setTimeout(() => {
    controller.abort();
    rejectRequest(Object.assign(new Error("Сервер не ответил вовремя. Проверьте соединение и повторите."), { name: "TimeoutError" }));
  }, timeout);
  try {
    return await Promise.race([pending, (async () => {
      const response = await fetch(path, { ...opts, cache: "no-store", signal: controller.signal });
      const data = await response.json().catch(() => null);
      if (controller.signal.aborted) throw Object.assign(new Error("Запрос отменён"), { name: "AbortError" });
      return { response, data };
    })()]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", cancel);
  }
}

async function api(path, opts = {}) {
  opts = { ...opts };
  if (opts.json !== undefined) {
    opts.body = JSON.stringify(opts.json);
    opts.headers = { "Content-Type": "application/json" };
    delete opts.json;
  }
  const read = (opts.method || "GET").toUpperCase() === "GET";
  const diskScan = path === "/api/me/disk" || path === "/api/stats/disk";
  const timeout = read && !diskScan ? 12000 : 120000;
  for (let attempt = 0; ; attempt++) {
    let result;
    try {
      result = await apiResponse(path, opts, timeout);
    } catch (err) {
      // Mutations are never retried: a timed-out POST may already be committed.
      if (read && !attempt && !opts.signal?.aborted && (err.name === "TimeoutError" || err.name === "AbortError" || err instanceof TypeError)) continue;
      if (err instanceof TypeError) throw new Error("Не удалось связаться с сервером. Проверьте соединение и повторите.");
      throw err;
    }
    const { response: r, data } = result;
    if (r.status === 401 && path !== "/api/login") { showLogin(); throw new Error("Нужно войти"); }
    if (!r.ok) throw new Error(typeof data?.detail === "string" ? data.detail : r.statusText);
    if (data === null) throw new Error("Не удалось прочитать ответ сервера. Повторите загрузку.");
    return data;
  }
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// Официальный логотип сети; рядом всегда стоит её имя, поэтому alt пустой.
function logo(engine) {
  const img = el("img", "logo");
  const filename = { codex: "chatgpt.svg", agy: "gemini.png" }[engine] || `${engine}.svg`;
  img.src = `icons/${filename}`;
  img.alt = "";
  img.width = img.height = 16;  // размер и без CSS: на случай старого style.css в кэше
  return img;
}

function engineLabel(engine, text = NAME[engine]) {
  const span = el("span", "engine-label");
  span.append(logo(engine), text);
  return span;
}

// Веб-приложение с экрана «Домой» на iOS открывает <a download> прямо в своём окне,
// где нет кнопки «Назад», и выйти из просмотра можно только перезапуском.
// Поэтому там файл отдаётся через системное меню «Поделиться».
// Правило: любое скачивание — ссылка с onclick → shareFile при iosApp, или saveFile(url, name).
const iosApp = navigator.standalone === true;

// Скачать по кнопке (не по ссылке): на iOS-приложении — «Поделиться», иначе обычная загрузка.
function saveFile(url, name) {
  if (iosApp) return shareFile(url, name);
  const a = el("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
}

// Файл беседы открывается в окне просмотра; Ctrl/⌘-щелчок — как обычная ссылка.
function fileLink(path, f) {
  const name = path.split("/").pop();
  const a = el("a", "chip file", name);
  a.href = `/api/chats/${current.id}/file?path=${encodeURIComponent(path)}`;
  a.download = "";
  a.onclick = (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
    e.preventDefault();
    viewChatFile(path, f);
  };
  return a;
}

function viewChatFile(path, f) {
  const base = `/api/chats/${current.id}`, q = `?path=${encodeURIComponent(path)}`;
  const v = `&v=${f?.mtime ? Math.round(f.mtime * 1000) : Date.now()}`;  // копии на сервере — по версии файла
  viewFile({ name: baseName(path), url: `${base}/file${q}`, large: `${base}/thumb${q}&size=1600${v}`,
    preview: `${base}/preview${q}&view=1${v}`, size: f?.size });
}

async function shareFile(url, name, { markdown = false } = {}) {
  let file;
  try {
    const r = await fetch(url);
    if (r.status === 401) { showLogin(); return; }
    if (!r.ok) throw new Error(`Не удалось получить файл: ${r.status} ${r.statusText}`);
    const blob = await r.blob();
    file = new File([blob], name, { type: blob.type || "application/octet-stream" });
    // Некоторые мобильные системы принимают текст только с расширением .txt.
    if (markdown && !navigator.canShare?.({ files: [file] })) {
      file = new File([blob], name.replace(/\.md$/, ".txt"), { type: "text/plain" });
    }
    if (!navigator.canShare?.({ files: [file] })) throw new Error("Это устройство не умеет передавать файлы из веб-приложения. Откройте сайт в Safari.");
  } catch (err) { alert(err.message); return; }
  try {
    await navigator.share({ files: [file] });
  } catch (err) {
    // Пока файл скачивался, iOS могла «забыть» нажатие: тогда нужен ещё один тап.
    if (err.name === "NotAllowedError") askShare(file);
    else if (err.name !== "AbortError") alert(err.message);
  }
}

// --- Окно просмотра файла ---
// Во весь экран: сверху «Назад» и имя, снизу «Поделиться» (и «Скачать» на компьютере).
// Картинки, PDF, документы Office (PDF с сервера), Markdown, JSON, таблицы CSV, текст и
// код, аудио и видео; остальное — значок файла.

const VIEW_IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|heic|heif|tiff?)$/i;
const VIEW_OFFICE = /\.(docx?|odt|rtf|xlsx?|ods|pptx?|odp)$/i;
const VIEW_AUDIO = /\.(mp3|m4a|ogg|oga|opus|wav|flac|aac)$/i;
const VIEW_VIDEO = /\.(mp4|m4v|mov|webm|mkv)$/i;
const VIEW_TEXT = /\.(txt|text|log|md|markdown|json|jsonl|ndjson|csv|tsv|py|pyw|js|mjs|cjs|ts|jsx|tsx|html?|css|scss|less|xml|svg|ya?ml|toml|ini|cfg|conf|env|sh|bash|zsh|fish|ps1|bat|cmd|sql|c|cc|cpp|cxx|h|hh|hpp|cs|java|kt|kts|go|rs|rb|php|pl|lua|r|swift|dart|scala|vue|svelte|pro|pri|ui|qml|cmake|mk|gradle|properties|srt|vtt|tex|bib|diff|patch|gitignore|dockerfile|makefile)$/i;
const VIEW_TEXT_MAX = 5 * 2 ** 20;  // больше — тяжело для телефона, только «Поделиться»
const canShareFiles = !!navigator.canShare?.({ files: [new File([""], "a.txt", { type: "text/plain" })] });

let viewing = null;  // { token, cleanup } открытого файла

function viewKind(name) {
  if (/\.svg$/i.test(name)) return "image";  // SVG — картинкой, текстом его не смотрят
  if (VIEW_IMAGE.test(name)) return "image";
  if (/\.pdf$/i.test(name)) return "pdf";
  if (VIEW_OFFICE.test(name)) return "office";
  if (/\.(md|markdown)$/i.test(name)) return "markdown";
  if (/\.json$/i.test(name)) return "json";
  if (/\.(csv|tsv)$/i.test(name)) return "table";
  if (VIEW_AUDIO.test(name)) return "audio";
  if (VIEW_VIDEO.test(name)) return "video";
  if (VIEW_TEXT.test(name) || /^(dockerfile|makefile|readme|license)$/i.test(name)) return "text";
  return "other";
}

// file: { name, url — содержимое, download — для «Поделиться»/«Скачать»,
//         large — крупная копия фото (HEIC, TIFF), preview — PDF документа Office, size }
function viewFile(file) {
  closeViewer();
  const dialog = $("#viewer");
  const token = {};
  viewing = { token, cleanup: [] };
  $("#viewer-name").textContent = file.name;
  $("#viewer-name").title = file.name;
  const share = $("#viewer-share"), download = $("#viewer-download");
  share.hidden = !iosApp && !canShareFiles;
  download.hidden = iosApp;
  share.onclick = () => shareFile(file.download || file.url, file.name);
  download.onclick = () => saveFile(file.download || file.url, file.name);
  const body = $("#viewer-body");
  body.className = "";
  body.replaceChildren(el("div", "viewer-wait muted", "Загрузка…"));
  dialog.showModal();
  dialog.scrollTop = 0;
  const kind = viewKind(file.name);
  body.dataset.kind = kind;
  const live = () => viewing?.token === token;
  const fail = (note) => { if (live()) viewIcon(body, file, note); };
  const shows = {
    image: () => viewImage(body, file, fail),
    pdf: () => viewPdf(body, file.url, live, fail),
    office: () => file.preview ? viewPdf(body, file.preview, live, () => fail("Предпросмотр этого документа недоступен"))
      : fail(),
    audio: () => viewMedia(body, "audio", file.url, fail),
    video: () => viewMedia(body, "video", file.url, fail),
    markdown: () => viewText(body, file, live, fail, (text) => {
      const div = el("div", "viewer-doc msg-text");
      div.innerHTML = DOMPurify.sanitize(marked.parse(text));
      div.querySelectorAll("a[href]").forEach((a) => { a.target = "_blank"; a.rel = "noopener"; });
      return div;
    }),
    json: () => viewText(body, file, live, fail, (text) => {
      try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* битый JSON — как есть */ }
      return el("pre", "viewer-code", text);
    }),
    table: () => viewText(body, file, live, fail, (text) => csvTable(text, /\.tsv$/i.test(file.name) ? "\t" : null)),
    text: () => viewText(body, file, live, fail, (text) => el("pre", "viewer-code", text)),
    other: () => fail(),
  };
  shows[kind]();
}

function closeViewer() {
  if (!viewing) return;
  for (const done of viewing.cleanup) { try { done(); } catch { /* уже закрыто */ } }
  viewing = null;
  const body = $("#viewer-body");
  body.querySelectorAll("video, audio").forEach((m) => { m.pause(); m.removeAttribute("src"); m.load(); });
  body.replaceChildren();
}

function viewIcon(body, file, note) {
  const box = el("div", "viewer-icon");
  const ext = file.name.includes(".") ? file.name.split(".").pop().slice(0, 5).toUpperCase() : "";
  const icon = el("span", "file-thumb");
  icon.innerHTML = '<svg width="72" height="72"><use href="#i-file"/></svg>';
  if (ext) icon.append(el("span", "file-ext", ext));
  box.append(icon, el("div", "viewer-icon-name", file.name));
  if (file.size !== undefined) box.append(el("div", "muted", size(file.size)));
  const how = $("#viewer-share").hidden ? "Скачайте его и откройте в другом приложении." : "Откройте его через «Поделиться» в другом приложении.";
  box.append(el("p", "muted", note || "Этот формат здесь не показать. " + how));
  body.className = "";
  body.replaceChildren(box);
}

function viewImage(body, file, fail) {
  const img = el("img", "viewer-image");
  img.alt = file.name;
  img.decoding = "async";
  let tried = false;
  img.onerror = () => {
    // HEIC и TIFF браузер не показывает — берём крупную копию с сервера.
    if (!tried && file.large) { tried = true; img.src = file.large; } else fail();
  };
  img.onload = () => body.replaceChildren(img);
  // Нажатие — в натуральную величину и обратно; крупное фото тогда прокручивается.
  img.onclick = () => body.classList.toggle("zoomed");
  img.src = file.url;
}

function viewMedia(body, tag, url, fail) {
  const media = el(tag, "viewer-" + tag);
  media.controls = true;
  media.playsInline = true;
  media.preload = "metadata";
  media.onerror = () => fail("Браузер не умеет проигрывать этот формат");
  media.src = url;
  body.replaceChildren(media);
}

async function viewText(body, file, live, fail, render) {
  let text;
  try {
    const r = await fetch(file.url);
    if (r.status === 401) { closeViewer(); $("#viewer").close(); showLogin(); return; }
    if (!r.ok) throw new Error(r.status);
    const length = +r.headers.get("content-length");
    if (length > VIEW_TEXT_MAX) return fail(`Файл большой (${size(length)}) для просмотра здесь.`);
    const bytes = await r.arrayBuffer();
    if (bytes.byteLength > VIEW_TEXT_MAX) return fail(`Файл большой (${size(bytes.byteLength)}) для просмотра здесь.`);
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      text = new TextDecoder("windows-1251").decode(bytes);  // старые файлы из Windows
    }
  } catch { return fail("Не удалось загрузить файл"); }
  if (!live()) return;
  body.replaceChildren(render(text));
}

// CSV/TSV: разделитель — то, чего в первой строке больше; кавычки по RFC 4180.
function csvTable(text, sep) {
  const first = text.slice(0, text.indexOf("\n") + 1 || undefined);
  sep ||= [",", ";", "\t"].map((s) => [s, first.split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length && rows.length <= 2000; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const wrap = el("div", "viewer-doc msg-text");
  const table = el("table");
  rows.slice(0, 2000).forEach((cells, i) => {
    const tr = el("tr");
    cells.forEach((v) => tr.append(el(i ? "td" : "th", "", v)));
    table.append(tr);
  });
  wrap.append(table);
  if (rows.length > 2000) wrap.append(el("p", "muted", "Показаны первые 2000 строк"));
  return wrap;
}

// PDF — через pdf.js: встроенный просмотрщик в окне сайта есть не везде (iPhone).
// Страницы рисуются, когда доходят до экрана.
let pdfjs = null;
async function viewPdf(body, url, live, fail) {
  let doc;
  try {
    if (!pdfjs) {
      pdfjs = await import("/vendor/pdfjs/pdf.min.mjs");
      pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
    }
    const task = pdfjs.getDocument({ url, isEvalSupported: false, cMapUrl: "/vendor/pdfjs/cmaps/",
      cMapPacked: true, standardFontDataUrl: "/vendor/pdfjs/standard_fonts/" });
    viewing?.cleanup.push(() => task.destroy());
    doc = await task.promise;
  } catch (err) {
    if (err?.name === "PasswordException") return fail("PDF защищён паролем — здесь его не открыть.");
    return fail("Не удалось открыть PDF");
  }
  if (!live()) return;
  const pages = el("div", "viewer-pages");
  body.replaceChildren(pages);
  const first = (await doc.getPage(1)).getViewport({ scale: 1 });
  const observer = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { observer.unobserve(e.target); drawPage(doc, e.target, live); }
  }, { root: body, rootMargin: "100% 0px" });
  viewing.cleanup.push(() => observer.disconnect());
  for (let n = 1; n <= doc.numPages; n++) {
    const page = el("div", "viewer-page");
    page.dataset.page = n;
    page.style.aspectRatio = `${first.width} / ${first.height}`;  // до отрисовки — по первой странице
    pages.append(page);
    observer.observe(page);
  }
}

async function drawPage(doc, holder, live) {
  const page = await doc.getPage(+holder.dataset.page);
  if (!live()) return;
  const base = page.getViewport({ scale: 1 });
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale: (holder.clientWidth / base.width) * ratio });
  const canvas = el("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  holder.style.aspectRatio = `${base.width} / ${base.height}`;
  holder.replaceChildren(canvas);
  await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise.catch(() => {});
}

// Событие close приходит позже: если окно уже открыли снова с другим файлом, его не трогаем.
$("#viewer").addEventListener("close", () => { if (!$("#viewer").open) closeViewer(); });
$("#viewer-back").onclick = () => $("#viewer").close();

function askShare(file) {
  const box = $("#file-share");
  $("#file-share-name").textContent = file.name;
  $("#file-share-go").onclick = () => {
    navigator.share({ files: [file] }).catch((err) => { if (err.name !== "AbortError") alert(err.message); });
  };
  box.showModal();
}

// --- Уведомления Web Push: «Ответ готов» на этом устройстве ---
// На iPhone — только у сайта на экране «Домой» (iOS 16.4+) и только по https.

const pushReady = "serviceWorker" in navigator && "PushManager" in window && window.isSecureContext;
const swReady = pushReady ? navigator.serviceWorker.register("/sw.js").catch(() => null) : Promise.resolve(null);

// Нажали на уведомление, а приложение уже открыто — переходим к беседе.
if (pushReady) navigator.serviceWorker.addEventListener("message", (e) => {
  const id = e.data?.open;
  if (id && me) openChat(id);
});

function urlKey(b64) {
  const raw = atob(b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - b64.length % 4) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function deviceName() {
  const ua = navigator.userAgent;
  return /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android"
    : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Браузер";
}

// Галочка под именем в «Настройках». Включение просит разрешение, подписывает устройство и
// присылает пробное уведомление; выключение отписывает. Не поддерживается — галочка серая и почему.
async function showPush(box = $("#push-account")) {
  if (!box) return;
  const l = el("label", "check");
  const input = el("input");
  input.type = "checkbox";
  l.append(input, "Push-уведомления на этом устройстве");
  const hint = (text) => { input.disabled = true; box.replaceChildren(l, el("div", "muted", text)); };
  box.replaceChildren(l);
  if (!pushReady) {
    return hint(!window.isSecureContext ? "Нужен вход на сайт по https."
      : /iPhone|iPad/.test(navigator.userAgent) && !iosApp
        ? "На iPhone — только из приложения: «Поделиться» → «На экран Домой» (iOS 16.4+)."
        : "Этот браузер не поддерживает уведомления.");
  }
  if (Notification.permission === "denied") return hint("Запрещены в настройках браузера или телефона.");
  const reg = await swReady;
  let sub = await reg?.pushManager.getSubscription();
  input.checked = !!sub;
  input.onchange = async () => {
    input.disabled = true;
    try {
      if (input.checked) {
        // Разрешение — сразу по нажатию: после await iOS сочтёт запрос не пользовательским.
        if (await Notification.requestPermission() !== "granted") return showPush(box);
        const { key } = await api("/api/push/key");
        sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlKey(key) });
        await api("/api/push", { method: "POST", json: { subscription: sub.toJSON(), label: deviceName() } });
        api("/api/push/test", { method: "POST" }).catch(() => {});  // пробное — видно, что работает
      } else if (sub) {
        await api("/api/push/remove", { method: "POST", json: { endpoint: sub.endpoint } });
        await sub.unsubscribe();
        sub = null;
      }
    } catch (err) {
      alert(err.message);
      input.checked = !!sub;
    }
    input.disabled = false;
  };
}

// Свёрнутая вкладка или приложение — не «смотрит» беседу: закрываем поток событий, чтобы
// сервер прислал уведомление. Вернулись — перечитываем беседу и снова подключаемся.
let resumeChat = null;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (stream && current) {
      stream.close();
      stream = null;
      resumeChat = current.id;
    }
  } else {
    if (me) {
      refreshArchiveButton();
      api("/api/models").then((fresh) => {
        models = fresh;
        if (current) showHeader();
      }).catch(() => {});
    }
    if (resumeChat) {
      const id = resumeChat;
      resumeChat = null;
      if (current?.id === id) openChat(id);
    } else if (current && !$("#main").hidden) {
      refreshMe(false, current.id, true).catch(() => {});
    }
  }
});

// --- Вход ---

function showLogin() {
  chatSearch.close();
  attachments.clear();
  const camera = $("#attach-camera");
  if (camera?.open) camera.close();
  $("#main").hidden = true;
  $("#login").hidden = false;
}

$("#login").onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    me = await api("/api/login", { method: "POST", json: { name: f.get("name"), password: f.get("password") } });
    e.target.reset();
    await start();
  } catch (err) {
    $("#login-error").textContent = err.message;
  }
};

$("#logout").onclick = async () => {
  pauseVoice(); await api("/api/logout", { method: "POST" }); location.reload(); };

$("#passwd").onclick = () => openPasswordEditor(profileEditorState?.user || me);

// Ярлык iPhone запускает корневой адрес; последнюю беседу храним отдельно для каждого аккаунта.
function lastChat(id) {
  const key = `nexus:last-chat:${me.id}`;
  try {
    if (!arguments.length) return localStorage.getItem(key) || "";
    if (id) {
      localStorage.setItem(key, id);
      localStorage.setItem("nexus:last-opened-chat", id);
    } else {
      const previous = localStorage.getItem(key);
      localStorage.removeItem(key);
      if (localStorage.getItem("nexus:last-opened-chat") === previous) {
        localStorage.removeItem("nexus:last-opened-chat");
      }
    }
  } catch {
    // Запрет хранилища в браузере не должен мешать открывать беседы.
  }
  return "";
}

async function start() {
  const linkedChat = location.hash.slice(1);
  let candidate = linkedChat;
  if (!candidate) {
    try { candidate = localStorage.getItem("nexus:last-opened-chat"); } catch {}
  }
  // Start history alongside the account and list requests. Only use it once
  // the normal startup selection has confirmed the chat for this account.
  const prefetch = new AbortController();
  const pendingChat = /^[a-f0-9]{32}$/.test(candidate || "")
    ? api(`/api/chats/${candidate}`, { signal: prefetch.signal })
      .then(data => ({ data }), error => ({ error }))
    : null;
  let user, availableModels, chats;
  try {
    [user, availableModels, chats] = await Promise.all([
      api("/api/me"),
      api("/api/models"),
      loadChats(),
    ]);
  } catch (error) {
    prefetch.abort();
    throw error;
  }
  me = user;
  models = availableModels;
  $("#login").hidden = true;
  $("#main").hidden = false;
  $("#settings").classList.toggle("admin", me.is_admin);
  showMe();
  showTg();
  refreshDisk();
  const saved = lastChat();
  const remembered = chats.some((chat) => chat.id === saved) ? saved : "";
  if (saved && !remembered) lastChat("");
  const id = linkedChat || remembered;
  if (id !== candidate) prefetch.abort();
  if (id && await openChat(id, undefined, {
    refreshChats: false,
    prefetched: id === candidate ? pendingChat : null,
    request: id === candidate ? prefetch : null,
  })) return;
  showEmpty();
}

// Пустой экран сразу предлагает начать беседу с одной из доступных сетей.
function showEmpty() {
  $("#title").textContent = "";
  const box = el("div", "empty");
  box.append(el("h2", "", "С кем поговорим?"),
    el("p", "empty-intro", "Выберите помощника для новой беседы."));
  const list = el("div", "empty-engines");
  const descriptions = {
    claude: "Обсудить идею, разобраться в сложном или поработать с текстом.",
    codex: "Написать код, найти решение или поработать над проектом.",
    agy: "Исследовать тему, написать код или поработать с файлами.",
  };
  for (const engine of me.engines) {
    const b = el("button", "welcome-card");
    b.type = "button";
    b.dataset.engine = engine;
    const mark = el("span", "welcome-mark");
    mark.append(logo(engine));
    const body = el("span", "welcome-body");
    body.append(el("span", "welcome-name", NAME[engine] || engine),
      el("span", "welcome-about", descriptions[engine] || "Помощник для ваших задач."));
    const action = el("span", "welcome-action", "Начать беседу");
    const arrow = el("span", "welcome-arrow", "→");
    arrow.setAttribute("aria-hidden", "true");
    action.append(arrow);
    b.append(mark, body, action);
    b.onclick = async () => {
      b.disabled = true;
      try { await newChat(engine); } finally { b.disabled = false; }
    };
    list.append(b);
  }
  box.append(me.engines.length ? list : el("p", "empty-unavailable", "Пока нет подключённых помощников. Попросите администратора проверить подключение."));
  if (me.engines.length) box.append(el("p", "empty-hint", "Модель можно выбрать внутри беседы."));
  $("#feed").replaceChildren(box);
}

function size(n) {
  const units = ["Б", "КБ", "МБ", "ГБ"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i ? n.toFixed(1) : n) + " " + units[i];
}

// Один форматтер на список файлов/чатов. При обновлении профиля учитываем смену пояса.
function serverFormatter(locale, options) {
  let clock, formatter, shift;
  return ms => {
    if (!formatter || clock !== me?.server_time) {
      clock = me?.server_time;
      formatter = null;
      shift = 0;
      if (clock?.zone) {
        try {
          formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone: clock.zone });
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
        }
      }
      if (!formatter) {
        // Если у сервера только файл /etc/localtime или браузер не знает зону,
        // применяем смещение сервера ровно один раз, независимо от зоны устройства.
        shift = (clock?.offset ?? 0) * 1000;
        formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone: clock ? "UTC" : undefined });
      }
    }
    return formatter.format(ms + shift);
  };
}

const serverDateTime = serverFormatter("ru", { dateStyle: "short", timeStyle: "short" });
const serverFileDate = serverFormatter("ru", { day: "2-digit", month: "2-digit", year: "2-digit" });
const serverReset = serverFormatter("ru", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const serverHour = serverFormatter("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function when(ts) {
  return ts ? serverDateTime(ts * 1000) : "—";
}

function meter(name, remaining, text) {
  const row = el("div", "meter" + (remaining === 0 ? " over" : ""));
  row.append(el("span", "", name), el("span", "value", text));
  if (remaining != null) {
    const bar = el("div", "bar");
    const fill = el("i");
    fill.style.width = percent(remaining);
    bar.append(fill);
    row.append(bar);
  }
  return row;
}

function freeDisk(used, quota) {
  return Math.max(0, quota - used);
}

function diskQuotaText(used, quota) {
  return quota ? `Свободно ${size(freeDisk(used, quota))} из ${size(quota)}` : size(used);
}

// Диск внизу панели, лимиты сети — в шапке беседы, плашка над полем ввода.
let diskFull = false;

function showMe() {
  if (me.nickname || me.name) {
    const nick = me.nickname || me.name;
    const login = me.login || me.name || "";
    $("#me").textContent = nick;
    const sub = $("#me-login");
    sub.textContent = "@" + login;
    sub.hidden = !login || nick === login;
    const av = $("#me-avatar");
    const setEmpty = () => {
      av.dataset.empty = "true";
      av.replaceChildren();
      av.innerHTML = '<svg aria-hidden="true"><use href="#i-user"/></svg>';
    };
    if (me.avatar_url) {
      delete av.dataset.empty;
      const img = el("img");
      img.src = me.avatar_url;
      img.alt = "";
      img.onerror = setEmpty;
      av.replaceChildren(img);
    } else {
      setEmpty();
    }
  }
  $("#telegram-open").hidden = !me.tg_bot;
  const disk = me.disk;
  diskFull = disk.used != null && !!disk.quota && disk.used >= disk.quota;
  const diskBlock = el("div", "budget");
  diskBlock.append(disk.used == null
    ? el("span", "muted", "Диск: подсчёт…")
    : meter("Диск", disk.quota ? freeDisk(disk.used, disk.quota) / disk.quota * 100 : null,
      diskQuotaText(disk.used, disk.quota)));
  $("#quota").replaceChildren(diskBlock);
  showLimits();
}

// Лимиты сети открытой беседы: сначала 5-часовое окно, под ним недельное.
const percent = (n) => `${Math.round(n * 100) / 100}%`;
const remainingPercent = (used) => Math.max(0, Math.min(100, 100 - used));

function limitText(x) {
  const remaining = percent(remainingPercent(x.share));
  return x.limit < 100
    ? `Осталось ${remaining} личной квоты (лимит — ${x.limit}% подписки)`
    : `Осталось ${remaining} подписки`;
}

// Плашка «лимит исчерпан» — только про сеть открытой беседы и в её цвете.
function showLimits() {
  const engine = current?.engine;
  const windows = engine && me.limits[engine];
  const warnings = windows ? Object.keys(WINDOW).filter((w) => windows[w].share >= 100)
    .map((w) => `Лимит ${NAME[engine]} (${WINDOW[w]}) исчерпан, сброс ${when(windows[w].resets_at)}.`) : [];
  const limited = warnings.length > 0;
  if (diskFull) warnings.push("Память закончилась: новые файлы загрузить не получится.");
  $("#limits").replaceChildren(...(windows && me.show_chat_limits !== false ? Object.keys(WINDOW).map((w) => {
    const x = windows[w];
    const reset = x.resets_at ? serverReset(x.resets_at * 1000) : "неизвестен";
    const remaining = remainingPercent(x.share);
    const row = meter(`${WINDOW[w]} · сброс ${reset}`, remaining, `Осталось ${percent(remaining)}`);
    row.title = `${limitText(x)}.`;
    if (x.limit < 100) row.title += ` Во всей подписке осталось ${percent(remainingPercent(x.subscription))}.`;
    row.title += ` Сброс ${when(x.resets_at)}`;
    return row;
  }) : []));
  const banner = $("#banner");
  banner.hidden = !warnings.length;
  banner.textContent = warnings.join(" ");
  banner.classList.toggle("limit", limited);
}

let compactOffer = false;  // сессия открытой беседы больше порога сжатия

const compactRequests = new Set();

function updateCompactButtons() {
  const locked = !current || running || compactRequests.has(current.id) || (!!current.tg && !current.tg.moved);
  $("#compact").disabled = $("#chat-compact").disabled = locked;
}

async function compactChat() {
  const chat = current;
  if (!chat || $("#chat-compact").disabled) return;
  if (!confirm(`Сжать беседу? ${NAME[chat.engine]} заменит старую часть контекста кратким содержанием. Переписка на сайте сохранится.`)) return;
  const generation = feedGen;
  compactRequests.add(chat.id);
  updateCompactButtons();
  try {
    await api(`/api/chats/${chat.id}/compact`, { method: "POST" });
    if (current?.id !== chat.id || feedGen !== generation) return;
    setRunning(true);
    follow();
    scrollDown(true);
  } catch (error) {
    alert(error.message);
  } finally {
    compactRequests.delete(chat.id);
    updateCompactButtons();
  }
}

$("#compact").onclick = $("#chat-compact").onclick = compactChat;

// Размер беседы в шапке: главное — сессия модели, остальное в подсказке.
async function showSize() {
  const id = current?.id;
  if (!id) return;
  let s;
  try { s = await api(`/api/chats/${id}/size`); } catch { return; }
  if (current?.id !== id) return;
  const box = $("#chat-size");
  box.textContent = "Сессия " + size(s.context);
  box.title = `Сессия модели: ${size(s.context)} — модель перечитывает её на каждом ответе`
    + (s.session > s.context ? ` (после последнего сжатия; файл целиком ${size(s.session)})` : "")
    + `\nЖурнал сайта: ${size(s.history)}\nФайлы беседы: ${size(s.files)}\nГолосовые: ${size(s.voice)}`;
  box.hidden = false;
  // Плашку предлагаем после достижения порога пользователя.
  compactOffer = s.compactable && s.limit > 0 && s.context > s.limit;
  $("#compact-text").textContent = `Беседа выросла до ${size(s.context)}`;
  $("#compact-bar").title = `Порог — ${size(s.limit)}. Модель перечитывает сессию на каждом ответе: `
    + "после сжатия лимиты будут уходить медленнее.";
  $("#compact-bar").hidden = !compactOffer || running;
}

let meRefreshGen = 0;

async function refreshMe(refreshCatalog = true, chat = null, opened = false) {
  const generation = ++meRefreshGen;
  const [user, availableModels] = await Promise.all([
    chat ? api(`/api/chats/${chat}/limits${opened ? "?opened=true" : ""}`, { method: "POST" }) : api("/api/me"),
    refreshCatalog ? api("/api/models").catch(() => null) : Promise.resolve(null),
  ]);
  if (generation !== meRefreshGen || user.id !== me?.id) return;
  user.disk.used = me.disk.used;
  me = user;
  if (availableModels) models = availableModels;
  showMe();
  if (current && availableModels) showHeader();
  if (refreshCatalog || !chat) refreshDisk();
}

async function refreshDisk() {
  const uid = me.id;
  try {
    const disk = await api("/api/me/disk");
    if (me?.id !== uid) return;
    me.disk = disk;
    showMe();
  } catch {
    if (me?.id === uid && me.disk.used == null) {
      $("#quota").textContent = "Не удалось подсчитать место на диске";
    }
  }
}

// --- Беседы ---

// Поиск по беседам: вместо списка — найденные беседы с кусочком текста.
let searchTimer = 0, searchGen = 0;

$("#search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadChats, 250);
});
$("#search").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.target.value = ""; loadChats(); }
});

function marked_(text, q) {
  const span = el("span", "snippet");
  const low = text.toLowerCase(), needle = q.toLowerCase();
  let at = 0;
  for (let i = low.indexOf(needle); i >= 0; i = low.indexOf(needle, at)) {
    span.append(text.slice(at, i), el("mark", "", text.slice(i, i + needle.length)));
    at = i + needle.length;
  }
  span.append(text.slice(at));
  return span;
}

async function showSearch(q) {
  const gen = ++searchGen;
  let list;
  try { list = await api(`/api/search?q=${encodeURIComponent(q)}`); } catch { return; }
  if (gen !== searchGen) return;
  const nav = $("#chats");
  if (!list.length) return nav.replaceChildren(el("div", "muted", "Ничего не нашлось"));
  nav.replaceChildren(...list.map((c) => {
    const a = el("a", "found" + (c.id === current?.id ? " active" : ""));
    a.append(logo(c.engine), marked_(c.title, q));
    a.lastChild.className = "";
    if (c.important) a.append(importantFlag());
    if (c.snippet) a.append(marked_(c.snippet, q));
    a.title = c.hits ? `Совпадений в сообщениях: ${c.hits}` : "Совпадение в названии";
    a.dataset.engine = c.engine;
    a.href = "#" + c.id;
    a.onclick = (e) => { e.preventDefault(); openChat(c.id, c.hits ? q : undefined); };
    return a;
  }));
}

// Поиск внутри открытой беседы. Смещения считаем по видимому тексту после разбора Markdown.
const chatSearch = (() => {
  const chat = $("#chat"), viewport = window.visualViewport;
  const bar = $("#chat-search"), input = $("#chat-query"), feed = $("#feed");
  const counter = $("#chat-match-count"), retry = $("#chat-search-retry");
  const older = $("#chat-older"), newer = $("#chat-newer");
  let generation = 0, timer = null, query = "", hits = [], index = 0;
  let bottomGap = 0;
  const marks = [];

  function clearMarks() {
    for (const mark of marks) {
      const parent = mark.parentNode;
      mark.replaceWith(mark.textContent);
      parent?.normalize();
    }
    marks.length = 0;
  }

  // Прокручиваем только ленту, чтобы браузер не сдвигал страницу вместе с полем поиска.
  function centerMatch() {
    const mark = marks[0];
    if (!mark) return;
    const rect = mark.getBoundingClientRect(), area = feed.getBoundingClientRect();
    feed.scrollTop += rect.top - area.top + (rect.height - area.height) / 2;
    const wide = mark.closest("pre, table");
    if (wide) {
      const box = wide.getBoundingClientRect();
      if (rect.left < box.left || rect.right > box.right) wide.scrollLeft += rect.left - box.left - 12;
    }
  }

  function select(next, scroll = true) {
    clearMarks();
    older.disabled = newer.disabled = hits.length < 2;
    if (!hits.length) {
      counter.textContent = historyBefore == null ? "0 из 0" : "Поиск…";
      return;
    }
    index = (next + hits.length) % hits.length;
    counter.textContent = `${index + 1} из ${historyBefore == null ? hits.length : "…"}`;
    const { block, offset, length } = hits[index];
    // Одно совпадение может захватывать обычный текст, выделение и ссылку.
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let position = 0;
    while (position < offset + length && walker.nextNode()) {
      const node = walker.currentNode;
      const start = Math.max(0, offset - position);
      const end = Math.min(node.length, offset + length - position);
      position += node.length;
      if (end <= start) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      const mark = el("mark", "chat-match");
      range.surroundContents(mark);
      marks.push(mark);
      walker.currentNode = mark.lastChild;
    }
    if (scroll) centerMatch();
  }

  function scan() {
    timer = null;
    const selected = hits[index];
    clearMarks();
    hits = [];
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(literal, "giu");
    const blocks = feed.querySelectorAll(
      ":scope > .msg-user:not(.msg-voice), :scope > .msg-text, :scope > .msg-transcript > .transcript-text");
    for (const block of blocks) {
      // В .msg-user после текста могут идти подписи вложений.
      const text = block.classList.contains("msg-user") ? block.firstChild?.nodeValue : block.textContent;
      if (!text) continue;
      for (const match of text.matchAll(pattern)) {
        hits.push({ block, offset: match.index, length: match[0].length });
      }
    }
    hits.reverse();
    const saved = selected ? hits.findIndex(hit => hit.block === selected.block && hit.offset === selected.offset) : -1;
    select(saved < 0 ? 0 : saved, saved < 0);
  }

  function reset() {
    generation++;
    clearTimeout(timer);
    timer = null;
    query = "";
    hits = [];
    clearMarks();
    retry.hidden = true;
    counter.textContent = "";
    older.disabled = newer.disabled = true;
  }

  async function search() {
    const request = generation;
    retry.hidden = true;
    query = input.value.trim();
    if (!query) return;
    // Сразу показываем последнее совпадение в открытой части, пока загружается начало.
    scan();
    if (historyBefore == null) return;
    while (historyBefore != null) {
      const loaded = await (historyLoading || loadOlderHistory(100));
      if (request !== generation) return;
      if (!loaded) {
        counter.textContent = "Ошибка";
        retry.hidden = false;
        return;
      }
    }
    scan();
  }

  function refresh() {
    // Обновление потока сохраняет выбранную реплику и не прокручивает чат в конец.
    if (query && historyBefore == null && timer === null) timer = setTimeout(scan, 300);
  }

  function fitKeyboard(event) {
    // На iOS клавиатура и уменьшает видимую область, и сдвигает её вдоль страницы.
    // Сдвиг может прийти отдельным событием уже после изменения высоты.
    if (viewport && viewport.scale !== 1) return;
    if (viewport) chat.style.setProperty("--search-top", viewport.pageTop + "px");
    if (event?.type === "scroll") return;
    const gap = event ? feed.scrollHeight - feed.clientHeight - feed.scrollTop : bottomGap;
    if (viewport) chat.style.setProperty("--search-height", viewport.height + "px");
    if (marks.length) centerMatch();
    else feed.scrollTop = feed.scrollHeight - feed.clientHeight - gap;
  }

  function close() {
    if (bar.hidden) return;
    bar.hidden = true;
    viewport?.removeEventListener("resize", fitKeyboard);
    viewport?.removeEventListener("scroll", fitKeyboard);
    window.removeEventListener("scroll", fitKeyboard);
    chat.style.removeProperty("--search-height");
    chat.style.removeProperty("--search-top");
    chat.classList.remove("searching");
    if (marks.length) centerMatch();
    else feed.scrollTop = feed.scrollHeight - feed.clientHeight - bottomGap;
    input.value = "";
    reset();
  }

  $("#chat-search-open").onclick = () => {
    if (!current) return;
    bottomGap = feed.scrollHeight - feed.clientHeight - feed.scrollTop;
    chat.classList.add("searching");
    bar.hidden = false;
    viewport?.addEventListener("resize", fitKeyboard);
    viewport?.addEventListener("scroll", fitKeyboard);
    window.addEventListener("scroll", fitKeyboard);
    fitKeyboard();
    input.focus({ preventScroll: true });
  };
  input.oninput = () => {
    reset();
    if (input.value.trim()) timer = setTimeout(search, 1000);
  };
  retry.onclick = search;
  older.onclick = () => select(index + 1);
  newer.onclick = () => select(index - 1);
  for (const button of [older, newer]) button.onmousedown = e => e.preventDefault();
  $("#chat-search-close").onclick = () => {
    close();
    $("#chat-more").focus({ preventScroll: true });
  };
  bar.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") $("#chat-search-close").click();
    if (e.target !== input || !["Enter", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    if (hits.length) select(index + (e.key === "ArrowDown" || e.shiftKey ? -1 : 1));
  };
  return { close, refresh };
})();

// Открытая из поиска беседа: прокрутка к первому совпадению и подсветка.
function showFound(q) {
  const needle = q.toLowerCase();
  const hit = [...$("#feed").querySelectorAll(":scope > .msg-user, :scope > .msg-text, :scope > .msg-transcript")]
    .find((n) => n.textContent.toLowerCase().includes(needle));
  if (!hit) return false;
  hit.scrollIntoView({ block: "center" });
  hit.classList.add("flash");
  setTimeout(() => hit.classList.remove("flash"), 2000);
  return true;
}

function importantFlag() {
  const flag = el("span", "important-flag");
  flag.title = "Важная беседа";
  flag.innerHTML = '<svg class="chat-flag" role="img" aria-label="Важная беседа"><use href="#i-flag"/></svg>';
  return flag;
}

async function loadChats() {
  const q = $("#search").value.trim();
  if (q.length >= 2) return showSearch(q);
  searchGen++;
  const list = await api("/api/chats");
  refreshArchiveButton();
  const nav = $("#chats");
  nav.replaceChildren(...list.map((c) => {
    const a = el("a", (c.id === current?.id ? "active" : "") + (c.running ? " running" : ""));
    a.append(logo(c.engine), el("span", "", c.title || "Новая беседа"));
    if (c.important) a.append(importantFlag());
    if (c.tg && !c.tg.moved) a.append(tgIcon());
    a.title = c.running ? "Отвечает" : "";
    a.dataset.engine = c.engine;
    a.href = "#" + c.id;
    a.onclick = (e) => { e.preventDefault(); openChat(c.id); };
    return a;
  }));
  return list;
}

// Один выбор сети для боковой панели и кнопки в открытой беседе.
async function refreshArchiveButton() {
  const button = $("#archived-chats-open");
  if (!button) return;
  try {
    const { available } = await api("/api/chat-archives/available");
    button.hidden = !available;
  } catch {}
}

const archiveDialog = $("#archived-chats");
if (archiveDialog) {
  const search = $("#archives-search");
  const sort = $("#archives-sort");
  const select = $("#archives-select");
  const list = $("#archives-list");
  const status = $("#archives-status");
  const all = $("#archives-all");
  const clear = $("#archives-clear");
  const restore = $("#archives-restore");
  const close = $("#archives-close");
  const picked = new Set();
  const names = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });
  const orders = [
    ["Дата создания — сначала новые", (a, b) => b.created - a.created],
    ["Дата создания — сначала старые", (a, b) => a.created - b.created],
    ["Название — от А до Я", (a, b) => names.compare(a.title, b.title)],
    ["Название — от Я до А", (a, b) => names.compare(b.title, a.title)],
    ["Размер — сначала большие", (a, b) => b.size - a.size],
    ["Размер — сначала маленькие", (a, b) => a.size - b.size],
  ];
  for (const [index, [label]] of orders.entries()) {
    const option = el("option", "", label);
    option.value = index;
    sort.append(option);
  }
  let items = [], selecting = false, busy = false;

  function message(text, error = false) {
    status.hidden = !text;
    status.textContent = text;
    status.classList.toggle("error", error);
    status.classList.toggle("disk-loading", busy && !error);
  }

  function shown() {
    const query = search.value.trim().toLocaleLowerCase("ru");
    return items.filter(item => item.title.toLocaleLowerCase("ru").includes(query))
      .sort(orders[Number(sort.value) || 0][1]);
  }

  function renderArchives() {
    const visible = shown();
    sort.title = orders[Number(sort.value) || 0][0];
    select.textContent = selecting ? "Готово" : "Выбрать";
    select.setAttribute("aria-pressed", String(selecting));
    $("#archives-selection").hidden = !selecting;
    all.disabled = busy || !visible.some(item => !picked.has(item.id));
    clear.disabled = busy || !picked.size;
    restore.disabled = busy || !picked.size;
    close.disabled = search.disabled = sort.disabled = busy;
    select.disabled = busy || !items.length;
    list.replaceChildren(...visible.map(item => {
      const row = el("li");
      const button = el("button", "archive-row");
      button.type = "button";
      button.disabled = busy;
      button.append(el("span", "archive-name", item.title),
        el("span", "muted", when(item.created)), el("span", "archive-size", size(item.size)));
      if (selecting) button.setAttribute("aria-pressed", String(picked.has(item.id)));
      button.onclick = () => {
        if (!selecting) return restoreArchives([item]);
        if (picked.has(item.id)) picked.delete(item.id);
        else picked.add(item.id);
        renderArchives();
      };
      row.append(button);
      return row;
    }));
    if (!busy && !visible.length) {
      list.append(el("li", "archive-empty muted", items.length ? "По этому названию ничего не найдено." : "Архивных чатов пока нет."));
    }
  }

  async function restoreArchives(requested) {
    if (busy || !requested.length) return;
    busy = true;
    renderArchives();
    let last = null, failed = false;
    try {
      for (const item of requested) {
        message(`Распаковываем «${item.title}»…`);
        const path = `/api/chat-archives/${item.id}/restore`;
        await api(path, { method: "POST" });
        for (;;) {
          await new Promise(resolve => setTimeout(resolve, 750));
          const result = await api(path);
          if (result.state === "error") throw new Error(result.message);
          if (result.state === "done") break;
        }
        items = items.filter(archive => archive.id !== item.id);
        picked.delete(item.id);
        last = item.id;
      }
    } catch (error) {
      failed = true;
      message(error.message, true);
    } finally {
      busy = false;
      renderArchives();
      refreshArchiveButton();
    }
    if (!failed && last) {
      archiveDialog.close();
      await openChat(last);
    } else if (last) {
      loadChats().catch(() => {});
    }
  }

  $("#archived-chats-open").onclick = async () => {
    search.value = "";
    sort.value = "0";
    selecting = false;
    picked.clear();
    items = [];
    busy = true;
    archiveDialog.showModal();
    message("Загружаем архивные чаты…");
    renderArchives();
    try {
      items = await api("/api/chat-archives");
      message("");
    } catch (error) {
      message(error.message, true);
    } finally {
      busy = false;
      renderArchives();
    }
  };
  archiveDialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  search.oninput = sort.onchange = renderArchives;
  select.onclick = () => { selecting = !selecting; picked.clear(); renderArchives(); };
  all.onclick = () => { for (const item of shown()) picked.add(item.id); renderArchives(); };
  clear.onclick = () => { picked.clear(); renderArchives(); };
  restore.onclick = () => restoreArchives(items.filter(item => picked.has(item.id)));
}

function fillEngineMenu(menu) {
  menu.replaceChildren(...(me.engines.length ? me.engines.map((engine) => {
    const b = el("button");
    b.append(engineLabel(engine));
    b.setAttribute("role", "menuitem");
    b.onclick = () => newChat(engine);
    return b;
  }) : [el("div", "muted", "Нет доступных сетей")]));
}

let activeMenu = null;
function closeMenu(restoreFocus = false) {
  if (!activeMenu) return;
  const { button, menu } = activeMenu;
  activeMenu = null;
  menu.hidden = true;
  button.setAttribute("aria-expanded", "false");
  if (restoreFocus) button.focus({ preventScroll: true });
}

function bindMenu(button, fill) {
  const menu = document.getElementById(button.getAttribute("aria-controls"));
  button.onclick = () => {
    const opening = menu.hidden;
    closeMenu();
    if (!opening) return;
    fill?.(menu);
    activeMenu = { button, menu };
    button.setAttribute("aria-expanded", "true");
    menu.hidden = false;
    menu.querySelector("button:enabled")?.focus({ preventScroll: true });
  };
  menu.addEventListener("click", (e) => {
    if (e.target.closest("button:enabled")) closeMenu(true);
  }, true);
  menu.onkeydown = (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...menu.querySelectorAll("button:enabled")];
    const next = items.indexOf(document.activeElement) + (e.key === "ArrowDown" ? 1 : -1);
    items[(next + items.length) % items.length]?.focus();
  };
}
bindMenu($("#side-new-chat"), fillEngineMenu);
bindMenu($("#new-chat"), fillEngineMenu);
bindMenu($("#chat-more"));

function dismissMenu(e) {
  if (activeMenu && !activeMenu.button.contains(e.target) && !activeMenu.menu.contains(e.target)) closeMenu();
}
document.addEventListener("click", dismissMenu, true);
document.addEventListener("focusin", dismissMenu);
document.addEventListener("keydown", (e) => {
  if (activeMenu && e.key === "Escape") {
    e.preventDefault();
    closeMenu(true);
  }
});

async function newChat(engine, file) {
  try {
    const chat = await api("/api/chats", { method: "POST", json: { engine } });
    if (file) attachments.set(chat.id, [file]);
    await openChat(chat.id);
  } catch (err) { alert(err.message); }
}

let chatOpenGen = 0;
let chatRequest = null;
let historyBefore = null, historyLoading = null;

async function openChat(id, found, { refreshChats = true, prefetched = null, request = null, background = false } = {}) {
  const opening = ++chatOpenGen;
  chatRequest?.abort();
  request = chatRequest = request || new AbortController();
  pauseVoice();
  stream?.close();
  stream = null;
  let data;
  try {
    if (prefetched) {
      const result = await prefetched;
      if (result.error) throw result.error;
      data = result.data;
    } else {
      data = await api(`/api/chats/${id}`, { signal: request.signal });
    }
  } catch (err) {
    if (!request.signal.aborted && opening === chatOpenGen) alert(err.message);
    return false;
  } finally {
    if (chatRequest === request) chatRequest = null;
  }
  if (opening !== chatOpenGen) return false;
  const camera = $("#attach-camera");
  chatSearch.close();
  if (current?.id !== id) closeMenu();
  if (current?.id !== id && camera?.open) camera.close();
  current = data.chat;
  showAttachments();
  // WebKit can reject history updates in a restored standalone document.
  // The address bar is optional; opening the actual conversation is not.
  try { history.replaceState(null, "", "#" + id); } catch (err) { console.warn("Could not update chat URL", err); }
  lastChat(id);
  side(false);
  $("#feed").replaceChildren();
  agyTextRows.delete($("#feed"));
  feedGen++;
  count = 0;
  turn = [];
  renderEngine = current.initial_engine || current.engine;
  turnEngine = renderEngine;
  lastAsk = null;
  stopEdit(true);
  data.history.forEach((event) => render(event));
  count = data.total;
  historyBefore = data.before;
  historyLoading = null;
  showHistoryMore();
  renderVoiceDraft();
  // Голосовое расшифровывается, а запрос ушёл из другой вкладки или до перезагрузки:
  // показываем ожидание и перечитываем беседу, пока расшифровка не появится.
  waiting = data.transcribing && !transcribing.has(id);
  if (waiting) {
    $("#feed").append(transcribingNode());
    const gen = feedGen;
    setTimeout(() => { if (current?.id === id && feedGen === gen) openChat(id, undefined, { background: true }); }, 2500);
  }
  showHeader();
  refreshMe(false, id, !background && !document.hidden).catch(() => {});
  const inTg = !!current.tg && !current.tg.moved;
  $("#composer").hidden = inTg;
  $("#tg-bar").hidden = !inTg;
  setRunning(data.running);
  if (data.running) follow();
  $("#chat-size").hidden = true;
  compactOffer = false;
  $("#compact-bar").hidden = true;
  showSize();
  if (refreshChats) loadChats();
  else document.querySelectorAll("#chats a").forEach((a) => {
    a.classList.toggle("active", a.hash === "#" + id);
  });
  scrollDown(true);
  if (found) {
    while (current?.id === id && opening === chatOpenGen && !showFound(found) && historyBefore != null) {
      if (!await loadOlderHistory()) break;
    }
  }
  return true;
}

function showHistoryMore() {
  $("#history-more")?.remove();
  if (historyBefore == null) return;
  const button = el("button", "history-more", historyLoading ? "Загрузка…" : "Предыдущие сообщения");
  button.id = "history-more";
  button.type = "button";
  button.disabled = !!historyLoading;
  button.onclick = () => loadOlderHistory();
  $("#feed").prepend(button);
}

function loadOlderHistory(limit = 20) {
  if (!current || historyBefore == null || historyLoading) return false;
  historyLoading = prependHistory(limit);
  showHistoryMore();
  return historyLoading;
}

async function prependHistory(limit) {
  const id = current.id, gen = feedGen, opening = chatOpenGen;
  try {
    const data = await api(`/api/chats/${id}?before=${historyBefore}&limit=${limit}`);
    if (gen !== feedGen || opening !== chatOpenGen || current?.id !== id) return false;
    const feed = $("#feed");
    const anchor = [...feed.children].find((node) => node.id !== "history-more"
      && node.getBoundingClientRect().bottom > feed.getBoundingClientRect().top);
    const top = anchor?.getBoundingClientRect().top;
    // Старые сообщения рисуем отдельно, сохраняя состояние текущего ответа.
    const saved = { turn, lastAsk, renderEngine, turnEngine };
    const older = el("div");
    try {
      turn = [];
      lastAsk = null;
      renderEngine = current.initial_engine || current.engine;
      turnEngine = renderEngine;
      data.history.forEach((event) => render(event, older));
      endTurn(older);
    } finally {
      ({ turn, lastAsk, renderEngine, turnEngine } = saved);
    }
    historyBefore = data.before;
    $("#history-more")?.remove();
    feed.prepend(...older.childNodes);
    historyLoading = null;
    showHistoryMore();
    if (anchor) feed.scrollTop += anchor.getBoundingClientRect().top - top;
    return true;
  } catch {
    if (gen === feedGen && opening === chatOpenGen) {
      const button = $("#history-more");
      if (button) button.textContent = "Не удалось загрузить. Повторить";
    }
    return false;
  } finally {
    if (gen === feedGen && opening === chatOpenGen) {
      historyLoading = null;
      const button = $("#history-more");
      if (button) button.disabled = false;
    }
  }
}

// Rotation reflows the text above the viewport. Keep a visible block in place,
// or follow the last message if the reader was already at the bottom.
{
  const feed = $("#feed");
  let width = feed.clientWidth;
  let height = feed.clientHeight;
  let position = null;
  let restoredTop = null;

  function rememberPosition() {
    if (!current || !feed.clientHeight || !$("#chat-search").hidden) return;
    if (feed.scrollHeight - feed.clientHeight - feed.scrollTop <= 24) {
      position = { generation: feedGen, bottom: true };
      return;
    }
    const top = feed.getBoundingClientRect().top;
    const visible = node => {
      const rect = node.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > top;
    };
    const message = Array.prototype.find.call(feed.children, visible);
    if (!message) return;
    const block = message.matches(".msg-text")
      ? Array.prototype.find.call(message.children, visible) || message
      : message;
    const rect = block.getBoundingClientRect();
    position = { generation: feedGen, block, offset: rect.top - top, height: rect.height };
  }

  feed.addEventListener("scroll", () => {
    // A resize can emit scroll before ResizeObserver restores the reading position.
    if (feed.clientWidth !== width || feed.clientHeight !== height) return;
    rememberPosition();
    if (restoredTop === feed.scrollTop) {
      restoredTop = null;
      return;
    }
    restoredTop = null;
    if ($("#chat-search").hidden && feed.scrollTop < 160) loadOlderHistory();
  }, { passive: true });

  new ResizeObserver(() => {
    const widthChanged = width !== feed.clientWidth;
    const heightChanged = height !== feed.clientHeight;
    width = feed.clientWidth;
    height = feed.clientHeight;
    if (!height || !$("#chat-search").hidden || (!widthChanged && !heightChanged)) return;
    if (position?.generation === feedGen) {
      const previousTop = feed.scrollTop;
      if (position.bottom) {
        feed.scrollTop = feed.scrollHeight;
      } else if (widthChanged && feed.contains(position.block)) {
        const rect = position.block.getBoundingClientRect();
        // Keep the relative point within a block that spans the viewport.
        const offset = position.offset < 0
          ? position.offset * rect.height / position.height
          : position.offset;
        feed.scrollTop += rect.top - feed.getBoundingClientRect().top - offset;
      }
      if (previousTop !== feed.scrollTop) restoredTop = feed.scrollTop;
    }
    rememberPosition();
  }).observe(feed);
}

function showHeader() {
  $("#title").textContent = current.title || "Новая беседа";
  $("#chat").dataset.engine = current.engine;
  const list = models[current.engine] || [];
  const model = $("#model");
  model.replaceChildren(...list.map((m) => {
    const o = el("option", "", m.name);
    o.value = m.slug;
    o.title = m.about;
    return o;
  }));
  model.value = current.model;
  const effort = $("#effort");
  const levels = list.find((m) => m.slug === current.model)?.efforts || [];
  effort.replaceChildren(el("option", "", "Авто"), ...levels.map((l) => el("option", "", l)));
  effort.options[0].value = "";
  effort.value = current.effort;
  $("#pick").hidden = false;
  $("#chat-actions").hidden = false;
  $("#chat-important").setAttribute("aria-checked", String(Boolean(current.important)));
  effort.hidden = !levels.length;
  showLimits();
  // Модель беседы из Telegram меняют в боте, пока её не перенесли.
  model.disabled = effort.disabled = !!current.tg && !current.tg.moved;
}

async function change(fields) {
  try {
    current = await api(`/api/chats/${current.id}`, { method: "PATCH", json: fields });
    loadChats();
  } catch (err) { alert(err.message); }
  showHeader();
}

let archiveNotice = null;
const archiveCancel = $("#archive-cancel");

function leaveArchivedChat() {
  chatRequest?.abort();
  chatOpenGen++;
  feedGen++;
  chatSearch.close();
  pauseVoice();
  stream?.close();
  stream = null;
  resumeChat = null;
  stopEdit(true);
  lastChat("");
  try { history.replaceState(null, "", location.pathname + location.search); } catch {}
  current = null;
  compactOffer = false;
  setRunning(false);
  for (const id of ["chat-actions", "pick", "chat-size", "composer", "tg-bar"]) {
    $("#" + id).hidden = true;
  }
  delete $("#chat").dataset.engine;
  showLimits();
  showEmpty();
}

function drawArchiveNotice(item, now) {
  if (archiveNotice !== item) return;
  const seconds = Math.max(0, (item.deadline - now) / 1000);
  $("#archive-timer-number").textContent = Math.ceil(seconds);
  $("#archive-timer-ring").style.strokeDashoffset = String(100 * (1 - seconds / item.duration));
  if (seconds > 0) requestAnimationFrame(next => drawArchiveNotice(item, next));
  else {
    archiveCancel.disabled = true;
    archiveCancel.hidden = true;
  }
}

function dismissArchiveNotice(item) {
  if (archiveNotice !== item) return;
  archiveNotice = null;
  $("#archive-notice").hidden = true;
}

async function watchManualArchive(item) {
  try {
    await new Promise(resolve => setTimeout(resolve, Math.max(0, item.deadline - performance.now())));
    while (!item.cancelled) {
      const { state } = await api(item.path);
      if (item.cancelled) return;
      if (state !== "pending") {
        if (state !== "archived") alert("Не удалось перенести чат в архив.");
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 750));
    }
  } catch (error) {
    if (!item.cancelled) alert(error.message);
  } finally {
    dismissArchiveNotice(item);
    loadChats().catch(() => {});
    refreshArchiveButton();
    refreshDisk();
  }
}

$("#chat-archive").onclick = async () => {
  const button = $("#chat-archive");
  const chat = current;
  if (!chat) return;
  button.disabled = true;
  try {
    const path = `/api/chat-archives/${chat.id}/archive`;
    const { remaining, duration } = await api(path, { method: "POST" });
    if (current?.id === chat.id) leaveArchivedChat();
    for (const link of $("#chats").querySelectorAll("a")) {
      if (link.hash === "#" + chat.id) link.remove();
    }
    loadChats().catch(() => {});
    const now = performance.now();
    const item = { chatId: chat.id, path, duration, deadline: now + remaining * 1000, cancelled: false };
    archiveNotice = item;
    $("#archive-notice").hidden = false;
    archiveCancel.hidden = false;
    archiveCancel.disabled = false;
    drawArchiveNotice(item, now);
    watchManualArchive(item);
  } catch (error) {
    alert(error.message);
  } finally {
    button.disabled = false;
  }
};

archiveCancel.onclick = async () => {
  const item = archiveNotice;
  if (!item) return;
  archiveCancel.disabled = true;
  try {
    await api(item.path, { method: "DELETE" });
    item.cancelled = true;
    dismissArchiveNotice(item);
    if (!await openChat(item.chatId)) await loadChats();
  } catch (error) {
    if (archiveNotice === item) {
      archiveCancel.disabled = performance.now() >= item.deadline;
      alert(error.message);
    }
  }
};

$("#chat-important").onclick = async () => {
  const chat = current;
  if (!chat) return;
  const button = $("#chat-important");
  button.disabled = true;
  try {
    const { important } = await api(`/api/chats/${chat.id}/important`, {
      method: "PUT", json: { important: !chat.important },
    });
    if (current?.id === chat.id) {
      current.important = important;
      button.setAttribute("aria-checked", String(important));
    }
    await loadChats();
  } catch (error) {
    alert(error.message);
  } finally {
    button.disabled = false;
  }
};

$("#model").onchange = (e) => change({ model: e.target.value });
$("#effort").onchange = (e) => change({ effort: e.target.value });
$("#title").onclick = () => {
  if (!current) return;
  const title = prompt("Название беседы", current.title);
  if (title !== null) change({ title });
};

$("#move").onclick = async () => {
  if (running) return alert("Дождитесь ответа");
  try {
    await api(`/api/chats/${current.id}/move`, { method: "POST" });
    openChat(current.id);
  } catch (err) { alert(err.message); }
};

// Подтверждение удаления: файлы беседы удаляются только по галочке — из беседы и из библиотеки.
function deleteHint() {
  $("#delete-hint").textContent = $("#delete-files").checked
    ? "Файлы удалятся и из беседы, и из библиотеки."
    : "Файлы останутся в библиотеке.";
}
$("#delete-files").onchange = deleteHint;

$("#delete").onclick = () => {
  if (!current) return;
  $("#delete-chat").dataset.chatId = current.id;
  $("#delete-files").checked = false;
  deleteHint();
  $("#delete-chat").returnValue = "";
  $("#delete-chat").showModal();
};

$("#delete-chat").onclose = async () => {
  if ($("#delete-chat").returnValue !== "ok" || $("#delete-chat").dataset.chatId !== current?.id) return;
  try {
    await api(`/api/chats/${current.id}?files=${$("#delete-files").checked}`, { method: "DELETE" });
    lastChat("");
    location.hash = "";
    location.reload();
  } catch (err) { alert(err.message); }
};

// На телефоне панель бесед выезжает поверх беседы; тап по затемнению её закрывает.
function side(open) {
  $("#side").classList.toggle("open", open);
  $("#scrim").hidden = !open;
  if (open) refreshArchiveButton();
}
$("#menu").onclick = () => side(true);
$("#scrim").onclick = () => side(false);

for (const id of ["services", "tasks"]) {
  $("#" + id + "-open").onclick = () => {
    side(false);
    $("#" + id).showModal();
  };
}

// --- Telegram ---

function tgIcon() {
  const img = logo("telegram");
  img.classList.add("tg");
  img.title = "Беседа из Telegram";
  return img;
}

// Открываем окно до await, чтобы переход работал и на мобильных браузерах.
async function openTelegram() {
  if (!me.tg_bot) throw new Error("Бот Telegram не запущен");
  const tab = window.open("about:blank", "_blank");
  if (tab) tab.opener = null;
  try {
    const url = me.tg
      ? `https://t.me/${encodeURIComponent(me.tg_bot)}`
      : (await api("/api/me/telegram", { method: "POST" })).url;
    if (tab) tab.location.href = url; else location.href = url;
  } catch (err) { tab?.close(); throw err; }
}

$("#telegram-open").onclick = async () => {
  const button = $("#telegram-open");
  button.disabled = true;
  try { await openTelegram(); }
  catch (err) { alert(err.message); }
  finally { button.disabled = false; }
};

// Блок в «Настройках»: привязка аккаунта и две галочки. Без бота блока нет.
function showTg(box = $("#tg-account")) {
  if (!box) return;
  if (!me.tg_bot && !me.tg) {
    box.replaceChildren(el("p", "muted", "Бот Telegram не подключён администратором."));
    return;
  }
  const head = el("div", "tg-head");
  head.append(tgIcon(), el("span", "", me.tg ? `Привязан аккаунт: ${me.tg.name}` : "Telegram не привязан к аккаунту"));
  const actions = el("div", "actions");
  const button = el("button", me.tg ? "danger" : "primary", me.tg ? "Отвязать Telegram" : "Привязать Telegram");
  button.type = "button";
  button.onclick = async () => {
    try {
      if (me.tg) {
        if (!confirm("Отвязать Telegram? Бот перестанет вам отвечать, группы отключатся.")) return;
        await api("/api/me/telegram", { method: "DELETE" });
      } else {
        await openTelegram();
        alert("В Telegram нажмите «Запустить» у бота, затем закройте это окно.");
      }
      await refreshMe();
      showTg(box);
      loadChats();
    } catch (err) { alert(err.message); }
  };
  actions.append(button);
  box.replaceChildren(head);
  if (me.tg) {
    const option = (label, key) => {
      const l = el("label", "check");
      const input = el("input");
      input.type = "checkbox";
      input.checked = me.tg[key];
      input.onchange = async () => {
        try {
          await api("/api/me/telegram", { method: "PATCH", json: { [key]: input.checked } });
          me.tg[key] = input.checked;
          loadChats();
        } catch (err) { input.checked = !input.checked; alert(err.message); }
      };
      l.append(input, label);
      return l;
    };
    box.append(option("Отправлять уведомления в Telegram", "notify"), option("Показывать беседы из Telegram", "show"));
  }
  box.append(actions);
}

// --- Лента ---

function scrollDown(force) {
  if (!$("#chat-search").hidden) {
    chatSearch.refresh();
    return;
  }
  const feed = $("#feed");
  if (force || feed.scrollHeight - feed.scrollTop - feed.clientHeight < 200) feed.scrollTop = feed.scrollHeight;
}

// Сайт часто открыт по http из домашней сети, а там navigator.clipboard нет.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = el("textarea");
    area.value = text;
    area.style.cssText = "position:fixed;opacity:0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) throw new Error("Браузер не дал скопировать текст");
  }
}

function copyBar(text) {
  const bar = el("div", "msg-actions");
  const button = el("button", "icon");
  button.title = "Копировать";
  button.setAttribute("aria-label", button.title);
  button.innerHTML = '<svg width="16" height="16"><use href="#i-copy"/></svg>';
  button.onclick = async () => {
    try { await copyText(text); } catch (err) { alert(err.message); return; }
    button.querySelector("use").setAttribute("href", "#i-check");
    button.title = "Скопировано";
    setTimeout(() => { button.querySelector("use").setAttribute("href", "#i-copy"); button.title = "Копировать"; }, 1500);
  };
  bar.append(button);
  return bar;
}

function endTurn(feed = $("#feed")) {
  if (!turn.length) return;
  const text = turn.join("\n\n");
  turn = [];
  const bar = copyBar(text);
  bar.dataset.engine = turnEngine;
  feed.insertBefore(bar, feed.querySelector(":scope > .thinking"));
}

// Подряд идущие команды модели — одна группа: видна последняя строкой, «Ещё N»
// раскрывает весь список, и в раскрытом виде каждая команда показана целиком.
function toolLine(ev, engine, feed = $("#feed")) {
  const thinking = feed.querySelector(":scope > .thinking");
  let group = thinking ? thinking.previousElementSibling : feed.lastElementChild;
  if (!group?.classList.contains("msg-tools") || group.dataset.engine !== engine) {
    group = el("div", "msg-tools");
    group.dataset.engine = engine;
    const more = el("button", "tools-more");
    more.type = "button";
    more.onclick = () => toggleTools(group);
    group.append(more);
    feed.insertBefore(group, thinking);
  }
  const line = el("div", "msg-tool");
  line.append(el("b", "", ev.name), " " + ev.input);
  // Одну команду раскрывает щелчок по ней; выделение текста для копирования — не щелчок.
  line.onclick = () => { if (getSelection().isCollapsed) toggleTools(group); };
  group.append(line);
  toolsLabel(group);
}

function toggleTools(group) {
  group.classList.toggle("open");
  toolsLabel(group);
}

function toolsLabel(group) {
  const count = group.querySelectorAll(".msg-tool").length;
  const more = group.querySelector(".tools-more");
  const open = group.classList.contains("open");
  more.hidden = count < 2;
  more.textContent = open ? "Свернуть" : `Ещё ${count - 1} ${plural(count - 1, "команда", "команды", "команд")}`;
  more.setAttribute("aria-expanded", open);
}

// Последний запрос беседы: его можно повторить или изменить, пока после него не было сжатия.
let lastAsk = null;
let renderEngine = null, turnEngine = null;
const agyTextRows = new WeakMap();

function render(ev, feed = $("#feed")) {
  const engine = ev.engine || renderEngine || current.engine;
  const agyText = engine === "agy" && ev.kind === "text";
  if (!agyText) agyTextRows.delete(feed);
  let node, after;
  if (ev.kind === "retry") {
    // Повтор: последний запрос и всё после него уходят из ленты, следом придёт новый.
    const asked = [...feed.querySelectorAll(":scope > .msg-user")].pop();
    for (let n = asked; n;) {
      const next = n.nextElementSibling;
      if (!n.classList.contains("thinking")) n.remove();
      n = next;
    }
    turn = [];
    lastAsk = null;
    return;
  }
  if (ev.kind === "engine_changed") {
    endTurn(feed);
    lastAsk = null;
    renderEngine = engine;
    turnEngine = engine;
    node = el("div", "msg-note msg-engine-change", `Сеть изменена: ${NAME[ev.from_engine] || ev.from_engine} → ${NAME[engine] || engine} · ${ev.model}`);
  } else if (ev.kind === "user") {
    endTurn(feed);
    turnEngine = engine;
    node = el("div", "msg-user", ev.text);
    if (ev.files?.length) {
      const chips = el("div", "chips");
      ev.files.forEach((name) => chips.append(el("span", "chip file", name)));
      node.append(chips);
    }
    if (ev.text) after = copyBar(ev.text);
    else if (ev.files?.length) after = el("div", "msg-actions");
    lastAsk = { text: ev.text, bar: after, hasFiles: !!ev.files?.length };
  } else if (ev.kind === "text") {
    turnEngine = engine;
    const previous = agyText && agyTextRows.get(feed);
    if (previous) {
      turn[turn.length - 1] += ev.text;
      previous.innerHTML = DOMPurify.sanitize(marked.parse(turn[turn.length - 1]));
      return;
    }
    turn.push(ev.text);
    node = el("div", "msg-text");
    node.innerHTML = DOMPurify.sanitize(marked.parse(ev.text));
    if (agyText) agyTextRows.set(feed, node);
  } else if (ev.kind === "tool") {
    toolLine(ev, engine, feed);
  } else if (ev.kind === "warning") {
    node = el("div", "msg-error", ev.text);
  } else if (ev.kind === "error") {
    // Лимит — не сбой: в цвете сети беседы; в старых записях флага нет, узнаём по тексту.
    const limit = ev.limit || /^Лимит .* исчерпан/.test(ev.text || "");
    node = el("div", "msg-error" + (limit ? " msg-limit" : ""), limit ? ev.text : "Ошибка: " + ev.text);
  } else if (ev.kind === "compact") {
    endTurn(feed);
    lastAsk = null;
    node = el("div", "msg-note", "Сжатие беседы…");
  } else if (ev.kind === "compacted") {
    const was = ev.tokens ? `: было ≈${Math.round(ev.tokens / 1000).toLocaleString("ru")} тыс. токенов` : "";
    node = el("div", "msg-note", (ev.auto ? `${NAME[engine]} сам сжал беседу` : "Беседа сжата") + was);
  } else if (ev.kind === "stopped") {
    node = el("div", "msg-note", "Остановлено");
  } else if (ev.kind === "voice") {
    endTurn(feed);
    node = voiceNode(ev, `/api/chats/${current.id}/voice/${ev.id}`);
  } else if (ev.kind === "transcript") {
    node = transcriptNode(ev);
  } else if (ev.kind === "voice_answer") {
    if (feed === $("#feed") && ev.voice === fixing) stopEdit(true);  // на вопрос уже ответили — править нечего
    // «Да» — текст ушёл репликой пользователя; «нет» — убираем только вопрос и кнопки.
    const asked = feed.querySelector(`.msg-transcript[data-voice="${ev.voice}"]`);
    if (ev.ok) asked?.remove();
    else asked?.querySelector(".transcript-ask")?.remove();
  } else if (ev.kind === "done" && ev.files?.length) {
    node = el("div", "chips");
    ev.files.forEach((p) => node.append(fileLink(p)));
  }
  if (node) { node.dataset.engine = engine; feed.insertBefore(node, feed.querySelector(":scope > .thinking")); }
  if (after) { after.dataset.engine = engine; feed.insertBefore(after, feed.querySelector(":scope > .thinking")); }
  if (ev.kind === "done") endTurn(feed);
}

function actionButton(icon, title, onclick) {
  const b = el("button", "icon " + icon);
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.innerHTML = `<svg width="16" height="16"><use href="#${icon}"/></svg>`;
  b.onclick = onclick;
  return b;
}

// «Изменить» — у последнего запроса, «Ответить заново» — под последним ответом.
function markLast() {
  $("#feed").querySelectorAll(".msg-actions .i-edit, .msg-actions .i-retry, .msg-actions.retry-only")
    .forEach((b) => b.remove());
  const locked = !current || (!!current.tg && !current.tg.moved);
  if (running || locked || !lastAsk?.bar?.isConnected) return;
  lastAsk.bar.append(actionButton("i-edit", "Изменить запрос", startEdit));
  let answer = [...$("#feed").querySelectorAll(":scope > .msg-actions")].pop();
  if (!answer || answer === lastAsk.bar) {
    // Ответа с текстом нет (ошибка, остановка) — своя строка с кнопкой в конце хода.
    answer = el("div", "msg-actions retry-only");
    $("#feed").insertBefore(answer, $("#feed > .thinking"));
  }
  answer.append(actionButton("i-retry", "Ответить заново", () => retry()));
}

async function retry(text) {
  const what = text === undefined ? "Ответить заново? Прежний ответ заменится новым, модель его забудет."
    : null;
  if (what && !confirm(what)) return false;
  try {
    await api(`/api/chats/${current.id}/retry`, { method: "POST", json: text === undefined ? {} : { text } });
  } catch (err) { alert(err.message); return false; }
  setRunning(true);
  follow();
  scrollDown(true);
  return true;
}

// Текст в поле ввода на правку. «Изменить запрос» — отправка заменит последний запрос
// и ответ; «Исправить» расшифровку — уйдёт обычной репликой вместо голосового.
let editing = false;
let fixing = null;  // голосовое, расшифровку которого правят

function editText(value, note) {
  $("#edit-text").textContent = note;
  $("#edit-bar").hidden = false;
  const text = $("#text");
  text.value = value;
  text.dispatchEvent(new Event("input"));
  text.focus();
  text.setSelectionRange(value.length, value.length);
}

function startEdit() {
  stopEdit(false);
  editing = true;
  $("#composer").classList.add("editing");
  editText(lastAsk.text, "Изменение последнего запроса: прежний ответ заменится новым");
}

function startFix(ev) {
  stopEdit(false);
  fixing = ev.voice;
  editText(ev.text, "Исправление расшифровки: поправьте текст и отправьте");
}

function stopEdit(clear) {
  if (!editing && !fixing) return;
  editing = false;
  fixing = null;
  $("#composer").classList.remove("editing");
  $("#edit-bar").hidden = true;
  if (clear) {
    $("#text").value = "";
    $("#text").style.height = "auto";
  }
  updateSend();
}

$("#edit-cancel").onclick = () => stopEdit(true);

// Кнопка справа: «стоп» во время ответа, самолётик при готовом сообщении, иначе микрофон.
const SEND = {
  stop: ["#i-stop", "Остановить"],
  send: ["#i-send", "Отправить"],
  mic: ["#i-mic", "Удерживайте, чтобы записать голосовое"],
};
const sendingMessages = new Map();

function canSendFiles() {
  return editing ? lastAsk?.hasFiles : !!attachments.get(current?.id)?.length;
}

function updateSend() {
  const send = $("#send");
  const sending = sendingMessages.get(current?.id);
  const hasText = !!$("#text").value.trim();
  const hasFiles = canSendFiles();
  const mode = running ? "stop" : hasText || hasFiles ? "send" : "mic";
  send.dataset.mode = mode;
  send.querySelector("use").setAttribute("href", SEND[mode][0]);
  send.title = SEND[mode][1];
  send.setAttribute("aria-label", send.title);
  send.classList.toggle("stop", mode === "stop");
  // Пока расшифровывается голосовое, беседа занята: ни текста, ни новой записи.
  send.disabled = !!sending || (mode !== "stop" && !!current && (transcribing.has(current.id) || waiting));
  const mic = $("#attachment-mic");
  if (mic) {
    mic.hidden = mode !== "send" || hasText || !hasFiles || editing || !!fixing;
    mic.disabled = send.disabled;
  }
  const status = $("#send-status");
  status.hidden = !sending;
  status.textContent = sending || "";
}

function setRunning(on) {
  running = on;
  updateSend();
  updateCompactButtons();
  $("#compact-bar").hidden = on || !compactOffer;
  $("#feed > .thinking")?.remove();
  if (on) $("#feed").append(el("div", "thinking"));
  markLast();
}

function follow() {
  const chat = current.id;
  const events = stream = new EventSource(`/api/chats/${chat}/events?start=${count}`);
  events.onmessage = (e) => {
    if (stream !== events) return;
    const ev = JSON.parse(e.data);
    if (ev.kind === "title" && current?.id === chat) {
      current.title = ev.title;
      $("#title").textContent = ev.title;
      loadChats();
    }
    if (ev.kind === "engine_changed") { events.close(); stream = null; openChat(chat, undefined, { background: true }); return; }
    render(ev);
    count++;
    scrollDown();
  };
  events.addEventListener("end", () => {
    if (stream !== events) return;
    events.close();
    stream = null;
    setRunning(false);
    loadChats();
    // У Claude снимок приходит с ответом, Gemini опрашивается перед закрытием ответа.
    refreshMe(true, current.engine === "codex" ? chat : null).catch(() => {});
    showSize();
  });
  events.onerror = () => {
    // Сеть моргнула или вкладка спала: перечитываем беседу, ответ на сервере идёт дальше.
    if (stream !== events) return;
    events.close();
    stream = null;
    setTimeout(() => { if (current?.id === chat) openChat(chat, undefined, { background: true }); }, 3000);
  };
}

// --- Отправка ---

function showAttachments() {
  const chat = current?.id;
  const files = attachments.get(chat) || [];
  $("#attached").replaceChildren(...files.map((f, i) => {
    const chip = el("span", "chip file", f.name + " ✕");
    chip.title = "Убрать";
    chip.onclick = () => {
      files.splice(i, 1);
      if (!files.length) attachments.delete(chat);
      showAttachments();
    };
    return chip;
  }));
  updateSend();
}

function addAttachments(files) {
  if (!current) return;
  const draft = attachments.get(current.id) || [];
  draft.push(...files);
  if (draft.length) attachments.set(current.id, draft);
  showAttachments();
}

function pickAttachments(e) {
  addAttachments(e.target.files);
  e.target.value = "";
}

$("#file").onchange = pickAttachments;

const attachToggle = $("#attach-toggle");
if (attachToggle && (navigator.userAgentData?.platform === "Android" || /Android/i.test(navigator.userAgent))) {
  const sources = $("#attach-sources");
  const setOpen = (open) => {
    sources.hidden = !open;
    attachToggle.setAttribute("aria-expanded", String(open));
  };
  $("#attach-native").hidden = true;
  attachToggle.hidden = false;
  attachToggle.onclick = () => {
    const open = sources.hidden;
    setOpen(open);
    if (open) sources.querySelector("button").focus({ preventScroll: true });
  };
  for (const option of sources.querySelectorAll("[data-file-picker]")) {
    const input = $(`#${option.dataset.filePicker}`);
    input.onchange = pickAttachments;
    option.onclick = () => {
      setOpen(false);
      attachToggle.focus({ preventScroll: true });
      input.click();  // Открываем системный диалог прямо в обработчике жеста.
    };
  }
  for (const option of sources.querySelectorAll("[data-camera]")) {
    option.onclick = () => {
      setOpen(false);
      openAttachmentCamera(option.dataset.camera);
    };
  }
  document.addEventListener("click", (e) => {
    if (!sources.hidden && !attachToggle.contains(e.target) && !sources.contains(e.target)) setOpen(false);
  });
  document.addEventListener("keydown", (e) => {
    if (sources.hidden || e.key !== "Escape") return;
    e.preventDefault();
    setOpen(false);
    attachToggle.focus({ preventScroll: true });
  });
}

function openAttachmentCamera(mode) {
  const dialog = $("#attach-camera");
  if (!current || !dialog || dialog.open) return;
  const chat = current.id;
  const videoMode = mode === "video";
  const maxBytes = 50 * 1024 * 1024;
  const preview = $("#attach-preview");
  const action = $("#attach-camera-action");
  const status = $("#attach-camera-status");
  const help = $("#attach-camera-help");
  const recovery = $("#attach-camera-recovery");
  const fallback = $("#attach-camera-files");
  const video = { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } };
  let stream, recorder;
  const active = () => dialog.open && dialog.onclose === closeCamera && current?.id === chat;

  function stopCamera() {
    if (recorder?.state === "recording") recorder.stop();
    stream?.getTracks().forEach((track) => track.stop());
    if (preview.srcObject === stream) preview.srcObject = null;
  }

  function closeCamera() {
    stopCamera();
    window.removeEventListener("pagehide", leavePage);
  }

  function leavePage() {
    if (dialog.open) dialog.close();
    stopCamera();
  }

  function fail(message) {
    if (!active()) return;
    if (recorder) recorder.onstop = null;
    stopCamera();
    preview.hidden = true;
    action.hidden = true;
    help.hidden = true;
    recovery.hidden = true;
    fallback.hidden = false;
    status.textContent = message;
  }

  function showPermissionRecovery() {
    if (!active()) return;
    const permission = videoMode ? "камеру и микрофон" : "камеру";
    fail(videoMode ? "Браузер не дал доступ к камере или микрофону." : "Браузер не дал доступ к камере.");
    help.textContent = `Если запроса нет, откройте сайт в браузере, из которого установили веб-приложение, и разрешите ${permission} в настройках сайта. Проверьте также разрешения браузера в Android.`;
    help.hidden = false;
    recovery.hidden = false;
    if (recovery.firstChild) return;

    const control = document.createElement(videoMode ? "usermedia" : "camera");
    if (typeof control.setConstraints === "function") {
      control.setConstraints(videoMode ? { video, audio: {} } : video);
      control.addEventListener(videoMode ? "stream" : "track", () => {
        openPreview(videoMode ? control.stream : new MediaStream([control.track]));
      });
      control.addEventListener("cancel", showPermissionRecovery);
      control.addEventListener("error", () => {
        showPermissionRecovery();
        if (active() && control.error?.name === "NotReadableError") status.textContent = "Не удалось открыть камеру. Возможно, она занята.";
      });
      recovery.append(control);
    } else {
      const retry = el("button", "", "Запросить доступ снова");
      retry.type = "button";
      retry.onclick = requestCamera;
      recovery.append(retry);
    }
  }

  async function openPreview(media) {
    stream = media;
    if (!active()) return stopCamera();
    preview.srcObject = stream;
    preview.hidden = false;
    help.hidden = recovery.hidden = fallback.hidden = true;
    try {
      await preview.play();
    } catch {
      return fail("Не удалось включить предпросмотр камеры.");
    }
    if (!active()) return stopCamera();
    stream.getVideoTracks()[0]?.addEventListener("ended", () => fail("Камера отключилась."), { once: true });
    status.textContent = "";
    action.hidden = action.disabled = false;
  }

  async function requestCamera() {
    status.textContent = "Открываем камеру…";
    help.hidden = recovery.hidden = true;
    try {
      await openPreview(await navigator.mediaDevices.getUserMedia({ video, audio: videoMode }));
    } catch (err) {
      if (err.name === "NotAllowedError" || err.name === "SecurityError") showPermissionRecovery();
      else fail("Камера недоступна. Возможно, её использует другое приложение.");
    }
  }

  function attach(blob) {
    if (!active()) return;
    if (!blob?.size) return fail("Не удалось сохранить снимок или запись.");
    if (blob.size > maxBytes) return fail("Видео больше 50 МБ. Сделайте более короткую запись.");
    const extension = videoMode ? (blob.type.startsWith("video/mp4") ? "mp4" : "webm") : "jpg";
    const name = `${videoMode ? "Видео" : "Фото"}-${Date.now()}.${extension}`;
    addAttachments([new File([blob], name, { type: blob.type })]);
    dialog.close();
  }

  dialog.onclose = closeCamera;
  window.addEventListener("pagehide", leavePage);
  $("#attach-camera-title").textContent = videoMode ? "Снять видео" : "Сделать фото";
  preview.hidden = true;
  action.hidden = false;
  action.disabled = true;
  action.textContent = videoMode ? "Начать запись" : "Сделать фото";
  recovery.replaceChildren();
  help.hidden = recovery.hidden = fallback.hidden = true;
  fallback.onclick = () => { dialog.close(); $("#file-media").click(); };
  status.textContent = "Открываем камеру…";
  dialog.showModal();
  if (!navigator.mediaDevices?.getUserMedia || (videoMode && !window.MediaRecorder)) {
    return fail(window.isSecureContext ? "Камера недоступна в этом браузере." : "Для камеры откройте сайт по HTTPS.");
  }

  action.onclick = () => {
    if (!videoMode) {
      action.disabled = true;
      const frame = document.createElement("canvas");
      frame.width = preview.videoWidth;
      frame.height = preview.videoHeight;
      if (!frame.width || !frame.height) return fail("Камера ещё не передала изображение.");
      frame.getContext("2d").drawImage(preview, 0, 0);
      frame.toBlob(attach, "image/jpeg", 0.9);
      return;
    }

    if (recorder?.state === "recording") {
      action.disabled = true;
      recorder.stop();
      return;
    }
    const chunks = [];
    let bytes = 0;
    try {
      recorder = new MediaRecorder(stream, { videoBitsPerSecond: 2_000_000 });
      recorder.ondataavailable = ({ data }) => {
        if (!data.size) return;
        bytes += data.size;
        if (bytes > maxBytes) return fail("Видео больше 50 МБ. Сделайте более короткую запись.");
        chunks.push(data);
        if (bytes >= maxBytes - 2 * 1024 * 1024 && recorder.state === "recording") {
          action.disabled = true;
          recorder.stop();
        }
      };
      recorder.onstop = () => attach(new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type }));
      recorder.onerror = () => fail("Не удалось записать видео.");
      recorder.start(1000);
      status.textContent = "Идёт запись";
      action.textContent = "Остановить и прикрепить";
    } catch {
      fail("Не удалось начать запись видео.");
    }
  };
  requestCamera();
}

// Перетаскивание файлов в беседу на компьютере: подсветка поля ввода и вложения как у 📎.
let dragDepth = 0;
const dragging = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
const canDrop = () => current && $("#chat-search").hidden && !$("#composer").hidden && !editing;

$("#chat").addEventListener("dragenter", (e) => {
  if (!dragging(e) || !canDrop()) return;
  e.preventDefault();
  dragDepth++;
  $("#composer").classList.add("dropping");
});
$("#chat").addEventListener("dragover", (e) => {
  if (!dragging(e) || !canDrop()) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
});
$("#chat").addEventListener("dragleave", (e) => {
  if (!dragging(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $("#composer").classList.remove("dropping");
});
$("#chat").addEventListener("drop", (e) => {
  if (!dragging(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $("#composer").classList.remove("dropping");
  if (!canDrop()) return;
  addAttachments(e.dataTransfer.files);
  $("#text").focus();
});
// Мимо беседы браузер открыл бы файл вместо сайта.
window.addEventListener("dragover", (e) => { if (dragging(e)) e.preventDefault(); });
window.addEventListener("drop", (e) => { if (dragging(e)) e.preventDefault(); });

$("#text").addEventListener("paste", (e) => {
  const files = [...e.clipboardData.files];
  if (!files.length) return;
  e.preventDefault();
  addAttachments(files);
});

$("#text").addEventListener("input", (e) => {
  e.target.style.height = "auto";
  e.target.style.height = e.target.scrollHeight + 2 + "px";
  updateSend();
});

$("#text").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("#composer").requestSubmit();
  }
});

$("#composer").onsubmit = async (e) => {
  e.preventDefault();
  if (!current || sendingMessages.has(current.id) || rec) return;
  if (running) {
    await api(`/api/chats/${current.id}/stop`, { method: "POST" }).catch((err) => alert(err.message));
    return;
  }
  const value = $("#text").value;
  const text = value.trim() ? value : "";
  if (!text && !canSendFiles()) return;
  if (editing) {
    $("#send").disabled = true;
    if (await retry(text)) stopEdit(true);
    updateSend();
    return;
  }
  $("#send").disabled = true;
  try {
    if (!await sendMessage(text, fixing)) return;  // исправленная расшифровка закрывает вопрос
    stopEdit(false);
    $("#text").value = "";
    $("#text").style.height = "auto";
  } catch (err) {
    alert(err.message);
  } finally {
    updateSend();
  }
};

// voice — голосовое, расшифровку которого подтвердили: сервер отметит ответ «да».
async function sendMessage(text, voice) {
  const chat = current.id;
  if (sendingMessages.has(chat)) return false;
  const files = [...(attachments.get(chat) || [])];
  const body = new FormData();
  body.append("text", text);
  for (const file of files) body.append("files", file, file.name);
  if (voice) body.append("voice", voice);
  sendingMessages.set(chat, files.length ? "Отправляем сообщение с вложениями…" : "Отправляем сообщение…");
  updateSend();
  try {
    await api(`/api/chats/${chat}/messages`, { method: "POST", body });
  } catch (err) {
    if (err.name === "TimeoutError") {
      throw new Error("Подтверждение отправки не пришло. Черновик сохранён. Проверьте беседу перед повторной отправкой.");
    }
    throw err;
  } finally {
    sendingMessages.delete(chat);
    updateSend();
  }
  const remaining = (attachments.get(chat) || []).filter((file) => !files.includes(file));
  if (remaining.length) attachments.set(chat, remaining);
  else attachments.delete(chat);
  showAttachments();
  if (current?.id !== chat) return false;
  setRunning(true);
  follow();
  scrollDown(true);
  return true;
}

// --- Голосовые: запись ---

const VOICE_LIMIT = 5 * 60;  // секунд; дальше запись отправляется сама
const transcribing = new Set();  // беседы, где эта вкладка ждёт расшифровку
const voiceDrafts = new Map();  // записи с ошибкой остаются доступными при смене чата
let waiting = false;  // в открытой беседе расшифровка идёт по чужому запросу
let rec = null;  // идущая запись
let feedGen = 0;  // растёт при каждой перерисовке ленты

function clock(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function micHint() {
  const text = $("#text");
  text.placeholder = "Удерживайте микрофон, чтобы записать голосовое";
  clearTimeout(micHint.timer);
  micHint.timer = setTimeout(() => { text.placeholder = "Сообщение"; }, 2500);
}

const sendButton = $("#send");
// Нажатие на микрофон не отправляет форму: запись — удержанием.
sendButton.addEventListener("click", (e) => { if (sendButton.dataset.mode === "mic") e.preventDefault(); });
for (const button of [sendButton, $("#attachment-mic")].filter(Boolean)) {
  button.addEventListener("contextmenu", (e) => { if (button.dataset.mode === "mic") e.preventDefault(); });
  button.addEventListener("pointerdown", (e) => {
    if (button.dataset.mode !== "mic" || button.disabled || rec || e.button > 0) return;
    e.preventDefault();
    startRecording(e, button);
  });
  button.addEventListener("pointermove", (e) => {
    const r = rec;
    if (!r || r.button !== button || e.pointerId !== r.pointer || !r.recorder) return;
    // Палец уходит влево — кнопка едет за ним, подсказка гаснет; дальше порога — отмена.
    const dx = Math.min(0, e.clientX - r.x);
    const limit = Math.min(120, $("#composer .row").clientWidth / 3);
    button.style.setProperty("--drag", dx + "px");
    $("#rec").style.setProperty("--fade", String(1 - Math.min(1, -dx / limit)));
    if (-dx > limit) finishRecording(false);
  });
  button.addEventListener("pointerup", (e) => { if (rec?.button === button && e.pointerId === rec.pointer) finishRecording(true); });
  button.addEventListener("pointercancel", (e) => { if (rec?.button === button && e.pointerId === rec.pointer) finishRecording(false); });
}

async function startRecording(e, button) {
  if (currentVoiceDraft()) {
    alert("Повторите отправку или удалите предыдущую запись.");
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    alert(window.isSecureContext ? "Этот браузер не умеет записывать звук"
      : "Запись голоса браузер разрешает только по https или на localhost");
    return;
  }
  const r = rec = { button, pointer: e.pointerId, x: e.clientX, held: true, chunks: [], levels: [],
    chat: current?.id, user: me?.id };
  try { button.setPointerCapture(e.pointerId); } catch {}
  // AudioContext — сразу в жесте: созданный после await iOS держит на паузе.
  const Context = window.AudioContext || window.webkitAudioContext;
  r.ctx = Context ? new Context() : null;
  try {
    r.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (err) {
    r.ctx?.close().catch(() => {});
    if (rec === r) rec = null;
    alert(err.name === "NotAllowedError" ? "Нет доступа к микрофону: разрешите его в настройках браузера"
      : "Микрофон недоступен: " + err.message);
    return;
  }
  if (!r.held) {  // отпустили, пока браузер спрашивал разрешение: в следующий раз запишется сразу
    stopTracks(r);
    return;
  }
  const type = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]
    .find((t) => MediaRecorder.isTypeSupported(t));
  r.recorder = new MediaRecorder(r.stream, type ? { mimeType: type } : undefined);
  r.recorder.ondataavailable = (ev) => { if (ev.data.size) r.chunks.push(ev.data); };
  r.recorder.start(250);
  if (r.ctx) {
    r.ctx.resume?.();
    r.analyser = r.ctx.createAnalyser();
    r.analyser.fftSize = 1024;
    r.ctx.createMediaStreamSource(r.stream).connect(r.analyser);
    r.samples = new Float32Array(r.analyser.fftSize);
  }
  r.started = performance.now();
  $("#composer").classList.add("recording");
  button.classList.add("recording-mic");
  $("#rec").hidden = false;
  $("#rec-time").textContent = "0:00";
  navigator.vibrate?.(15);
  tick(r);
}

function tick(r) {
  if (rec !== r) return;
  const t = (performance.now() - r.started) / 1000;
  $("#rec-time").textContent = clock(t);
  if (r.analyser) {  // громкость для дорожки голосового
    r.analyser.getFloatTimeDomainData(r.samples);
    let sum = 0;
    for (const v of r.samples) sum += v * v;
    r.levels.push(Math.sqrt(sum / r.samples.length));
  }
  if (t >= VOICE_LIMIT) return finishRecording(true);
  r.frame = requestAnimationFrame(() => tick(r));
}

function stopTracks(r) {
  r.stream?.getTracks().forEach((t) => t.stop());
  r.ctx?.close().catch(() => {});
}

// ok — отпустили кнопку: отправить; иначе отмена.
function finishRecording(ok) {
  const r = rec;
  if (!r) return;
  rec = null;
  r.held = false;
  cancelAnimationFrame(r.frame);
  $("#composer").classList.remove("recording");
  $("#rec").hidden = true;
  r.button.classList.remove("recording-mic");
  r.button.style.removeProperty("--drag");
  $("#rec").style.removeProperty("--fade");
  if (!r.recorder) {  // разрешение ещё не дали: дорогу освободит startRecording
    if (ok) micHint();
    return;
  }
  const duration = (performance.now() - r.started) / 1000;
  if (ok && duration < 0.6) micHint();
  r.recorder.onstop = () => {
    stopTracks(r);
    if (!ok || duration < 0.6 || r.user !== me?.id) return;
    if (r.chunks.length) {
      uploadVoice(new Blob(r.chunks, { type: r.recorder.mimeType || "audio/webm" }), duration, peaksOf(r.levels), r.chat);
    } else alert("Браузер не записал звук. Проверьте микрофон.");
  };
  r.recorder.stop();
}

// Громкость по кадрам — в 48 столбиков дорожки, самый громкий = 1.
function peaksOf(levels, n = 48) {
  if (!levels.length) return [];
  const out = [];
  for (let i = 0; i < n; i++) {
    const from = Math.floor(i * levels.length / n);
    const to = Math.max(Math.floor((i + 1) * levels.length / n), from + 1);
    out.push(Math.max(...levels.slice(from, to)));
  }
  const top = Math.max(...out) || 1;
  return out.map((v) => Math.round(v / top * 1000) / 1000);
}

function transcribingNode(message = "Расшифровываю…") {
  const node = el("div", "msg-transcribing");
  const eq = el("span", "eq");
  for (let i = 0; i < 5; i++) eq.append(el("span"));
  node.append(eq, el("span", "shimmer", message));
  return node;
}

function currentVoiceDraft() {
  return current && me ? voiceDrafts.get(`${me.id}:${current.id}`) : null;
}

function renderVoiceDraft() {
  const draft = currentVoiceDraft();
  if (!draft) return;
  const feed = $("#feed"), before = $("#feed > .thinking");
  if (draft.local?.parentNode !== feed) {
    draft.local = voiceNode(draft, draft.url);
    feed.insertBefore(draft.local, before);
  }
  draft.status?.remove();
  if (draft.error) {
    draft.status = el("div", "msg-error");
    const actions = el("div", "actions");
    const retry = el("button", "", "Повторить");
    const remove = el("button", "", "Удалить");
    retry.type = remove.type = "button";
    retry.onclick = () => sendVoiceDraft(draft);
    remove.onclick = () => clearVoiceDraft(draft);
    actions.append(retry, remove);
    draft.status.append(el("div", "", draft.error), actions);
  } else {
    draft.status = transcribingNode(draft.phase === "upload" ? "Отправляю…" : "Расшифровываю…");
    draft.status.setAttribute("role", "status");
  }
  feed.insertBefore(draft.status, before);
}

function clearVoiceDraft(draft) {
  if (playing?.node === draft.local) pauseVoice();
  draft.local?.remove();
  draft.status?.remove();
  URL.revokeObjectURL(draft.url);
  voiceDrafts.delete(draft.key);
  updateSend();
}

function uploadVoice(blob, duration, peaks, chat = current?.id) {
  if (!chat || !me) return;
  const key = `${me.id}:${chat}`;
  if (voiceDrafts.has(key)) return;
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const draft = { id, key, chat, blob, duration, peaks, url: URL.createObjectURL(blob) };
  voiceDrafts.set(key, draft);
  return sendVoiceDraft(draft);
}

function requestVoice(draft, onUploaded) {
  const { blob, duration, peaks, id, chat } = draft;
  const ext = blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm";
  const body = new FormData();
  body.append("audio", blob, "voice." + ext);
  body.append("duration", duration.toFixed(2));
  body.append("peaks", JSON.stringify(peaks));
  body.append("recording_id", id);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/chats/${chat}/voice`);
    xhr.responseType = "json";
    xhr.timeout = 120000;
    xhr.upload.onload = onUploaded;
    xhr.onerror = () => reject(new Error("Связь с сервером прервалась"));
    xhr.ontimeout = () => reject(new Error("Сервер не ответил вовремя"));
    xhr.onabort = () => reject(new Error("Запрос прерван"));
    xhr.onload = () => {
      const { status, response } = xhr;
      if (status >= 200 && status < 300 && Array.isArray(response?.events)) return resolve(response);
      if (status === 401) showLogin();
      const detail = typeof response?.detail === "string" ? response.detail : "Не удалось обработать голосовое";
      reject(new Error(`${detail} (HTTP ${status})`));
    };
    xhr.send(body);
  });
}

async function sendVoiceDraft(draft) {
  const { chat } = draft, gen = feedGen;
  if (transcribing.has(chat)) return;
  draft.phase = "upload";
  draft.error = "";
  transcribing.add(chat);
  const visible = () => currentVoiceDraft() === draft;
  if (visible()) {
    renderVoiceDraft();
    scrollDown(true);
    updateSend();
  }
  let result;
  try {
    result = await requestVoice(draft, () => {
      draft.phase = "recognition";
      if (visible()) renderVoiceDraft();
    });
  } catch (err) {
    const stage = draft.phase === "upload" ? "при отправке записи" : "после загрузки записи";
    draft.error = `Сбой ${stage}. ${err.message}`;
    console.warn("Ошибка голосового", { id: draft.id, stage, error: err.message });
  } finally {
    transcribing.delete(chat);
  }
  if (!result) {
    if (visible()) { renderVoiceDraft(); updateSend(); }
    return;
  }
  const show = visible();
  clearVoiceDraft(draft);
  if (!show) return;
  if (result.replayed || feedGen !== gen) return openChat(chat, undefined, { background: true });
  result.events.forEach((event) => render(event));
  count += result.events.length;
  scrollDown();
  showSize();
}

// --- Голосовые: плеер ---

const positions = new Map();  // голосовое -> секунда, где остановились
let playing = null;  // { node } — что играет сейчас

function voiceNode(ev, src) {
  const node = el("div", "msg-user msg-voice");
  const play = el("button", "voice-play");
  play.type = "button";
  const wave = el("div", "voice-wave");
  const peaks = ev.peaks?.length ? ev.peaks : Array(48).fill(0.35);
  const bars = (cls) => {
    const row = el("div", cls);
    peaks.forEach((p) => {
      const bar = el("span");
      bar.style.height = Math.max(12, p * 100) + "%";
      row.append(bar);
    });
    return row;
  };
  wave.append(bars("voice-bars"), bars("voice-bars played"));
  const time = el("span", "voice-time");
  node.append(play, wave, time);
  node.voice = { src, key: ev.id || src, duration: ev.duration || 0, play, wave, time, audio: null };
  voiceIcon(node, false);
  showProgress(node, positions.get(node.voice.key) || 0);
  play.onclick = () => (playing?.node === node ? pauseVoice() : playVoice(node));
  return node;
}

function voiceIcon(node, on) {
  const { play } = node.voice;
  play.innerHTML = `<svg width="16" height="16"><use href="#i-${on ? "pause" : "play"}"/></svg>`;
  play.title = on ? "Пауза" : "Воспроизвести";
  play.setAttribute("aria-label", play.title);
}

// Проигранная часть дорожки — цветом, остальное серым; время — где сейчас, а до старта — длина.
function showProgress(node, t) {
  const v = node.voice;
  const part = v.duration ? Math.min(1, t / v.duration) : 0;
  v.wave.style.setProperty("--played", (part * 100).toFixed(2) + "%");
  v.time.textContent = clock(t > 0 ? t : v.duration);
}

function playVoice(node) {
  pauseVoice();
  const v = node.voice;
  if (!v.audio) {
    // Новый элемент после перерисовки ленты: продолжаем с запомненного места.
    const from = positions.get(v.key) || 0;
    v.audio = new Audio(v.src + (from ? `#t=${from.toFixed(2)}` : ""));
    v.audio.onended = () => {
      positions.delete(v.key);
      if (playing?.node === node) playing = null;
      voiceIcon(node, false);
      showProgress(node, 0);
    };
  }
  playing = { node };
  voiceIcon(node, true);
  v.audio.play().catch((err) => {
    if (playing?.node === node) playing = null;
    voiceIcon(node, false);
    if (err.name !== "AbortError") alert("Не удалось воспроизвести: " + err.message);
  });
  const step = () => {
    if (playing?.node !== node) return;
    showProgress(node, v.audio.currentTime);
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// Пауза на том же месте: при следующем «воспроизвести» звук пойдёт отсюда.
function pauseVoice() {
  if (!playing) return;
  const { node } = playing;
  const v = node.voice;
  playing = null;
  if (v.audio) {
    v.audio.pause();
    positions.set(v.key, v.audio.currentTime);
    showProgress(node, v.audio.currentTime);
  }
  voiceIcon(node, false);
}

// Ушли с сайта или свернули приложение — звук на паузу.
document.addEventListener("visibilitychange", () => { if (document.hidden) pauseVoice(); });
window.addEventListener("pagehide", pauseVoice);

function transcriptNode(ev) {
  const node = el("div", "msg-transcript");
  node.dataset.voice = ev.voice;
  const label = el("div", "transcript-label");
  label.innerHTML = '<svg width="14" height="14"><use href="#i-mic"/></svg>';
  label.append("Расшифровка голосового");
  const ask = el("div", "transcript-ask");
  const yes = el("button", "primary", "Да");
  const fix = el("button", "", "Исправить");
  yes.type = fix.type = "button";
  fix.title = "Перенести текст в поле ввода, поправить и отправить";
  yes.onclick = async () => {
    yes.disabled = true;
    try { if (!await sendMessage(ev.text, ev.voice)) yes.disabled = false; }
    catch (err) { yes.disabled = false; alert(err.message); }
  };
  fix.onclick = () => startFix(ev);
  ask.append(el("span", "", "Отправить?"), yes, fix);
  node.append(label, el("div", "transcript-text", ev.text), ask);
  return node;
}

// --- Файлы беседы ---

const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|heic|heif|tiff?|svg)$/i;

// Миниатюру фото сервер делает сам (WebP ~360 точек): окно с сотней фото не тянет
// мегабайты оригиналов. SVG и так лёгкий — он показывается как есть. v= — время
// изменения: пока файл тот же, миниатюра берётся из кэша браузера.
function thumbUrl(base, path, mtime, original) {
  if (/\.svg$/i.test(path)) return original + "&thumbnail=true";
  return `${base}/thumb?path=${encodeURIComponent(path)}&v=${Math.round((mtime || 0) * 1000)}`;
}

// Плитка: превью фото или значок файла с расширением, под ним только имя.
function fillTile(a, name, src) {
  a.classList.add("file-tile");
  const thumb = el("span", "file-thumb");
  const ext = name.includes(".") ? name.split(".").pop().slice(0, 5).toUpperCase() : "";
  const icon = () => {
    thumb.innerHTML = '<svg width="40" height="40"><use href="#i-file"/></svg>';
    if (ext) thumb.append(el("span", "file-ext", ext));
  };
  if (IMAGE.test(name)) {
    const img = el("img");
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.onerror = icon;  // формат, который браузер не показывает, — обычный значок
    img.src = src;
    thumb.append(img);
  } else icon();
  a.replaceChildren(thumb, el("span", "file-name", name));
  return a;
}

// Папка (general, for_user…) — во всплывающей подсказке.
function fileTile(f) {
  const a = fileLink(f.path, f);
  a.className = "";
  a.title = f.path.replace(/^files\//, "");
  return fillTile(a, a.textContent, thumbUrl(`/api/chats/${current.id}`, f.path, f.mtime, a.href));
}

const baseName = (path) => path.split("/").pop();

// Красный кружок с белым крестиком в углу плитки.
function deleteButton(label, onclick) {
  const button = el("button", "file-del");
  button.type = "button";
  button.title = "Удалить";
  button.setAttribute("aria-label", label);
  button.innerHTML = '<svg width="12" height="12"><use href="#i-close"/></svg>';
  button.onclick = onclick;
  return button;
}

// Типы для фильтра; что не подошло ни под один — «Другое».
const KINDS = [
  ["image", "Фото и картинки", IMAGE],
  ["doc", "Документы", /\.(pdf|docx?|odt|rtf|txt|md|pages|epub)$/i],
  ["sheet", "Таблицы", /\.(xlsx?|xlsm|ods|csv|tsv|numbers)$/i],
  ["slides", "Презентации", /\.(pptx?|odp|key)$/i],
  ["media", "Аудио и видео", /\.(mp3|m4a|ogg|oga|opus|wav|flac|aac|mp4|m4v|mov|webm|mkv|avi)$/i],
  ["archive", "Архивы", /\.(zip|rar|7z|tar|gz|tgz|bz2|xz)$/i],
  ["code", "Код и данные", /\.(py|js|mjs|ts|jsx|tsx|html?|css|json|ya?ml|xml|sh|sql|c|cc|cpp|h|hpp|java|kt|go|rs|rb|php|pro|pri|ui|qml|ini|toml|conf|log)$/i],
];
const kindOf = (path) => (KINDS.find(([, , re]) => re.test(path)) || ["other"])[0];

function plural(n, one, few, many) {
  const d = n % 10, h = n % 100;
  return d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many;
}
const filesWord = (n) => `${n} ${plural(n, "файл", "файла", "файлов")}`;

// Окно с плитками файлов: поиск по имени, сортировка, фильтр по типу и режим «Выбрать» с
// удалением пачкой. Одно и то же для «Файлов беседы» и библиотеки; id элементов —
// `${id}-search`, `${id}-kind`, `${id}-select`, `${id}-list`, `${id}-bar`…
// spec: card(f) — плитка, empty — текст пустого окна, remove(files) — удалить на
// сервере (вернуть удалённые пути или null при отказе), changed() — после удаления.
function fileBrowser(id, spec) {
  const $$ = (part) => $(`#${id}-${part}`);
  const dialog = $(`#${id}`);
  const b = { items: [], picked: new Set(), selecting: false };
  let loadingGeneration = 0;

  const sort = $$("sort");
  const names = new Intl.Collator("ru", { numeric: true, sensitivity: "accent" });
  const orders = {
    newest: ["Дата — сначала новые", (a, b) => b.mtime - a.mtime],
    oldest: ["Дата — сначала старые", (a, b) => a.mtime - b.mtime],
    az: ["Название — от А до Я", (a, b) => names.compare(baseName(a.path), baseName(b.path))],
    za: ["Название — от Я до А", (a, b) => names.compare(baseName(b.path), baseName(a.path))],
    largest: ["Размер — сначала большие", (a, b) => b.size - a.size],
    smallest: ["Размер — сначала маленькие", (a, b) => a.size - b.size],
  };
  for (const [value, [label]] of Object.entries(orders)) {
    const option = el("option", "", label);
    option.value = value;
    sort.append(option);
  }

  function sortFiles() {
    const [label, compare] = orders[sort.value];
    sort.title = "Сортировка: " + label;
    b.items.sort((a, b) => compare(a, b) || b.mtime - a.mtime || names.compare(a.path, b.path));
    $$("list").scrollTop = 0;
  }

  // Типы — только те, что есть, с числом файлов; выбранный сохраняется, пока такие есть.
  function fillKinds() {
    const select = $$("kind"), was = select.value;
    const kinds = {};
    for (const f of b.items) { const k = kindOf(f.path); kinds[k] = (kinds[k] || 0) + 1; }
    const option = (value, label) => { const o = el("option", "", label); o.value = value; return o; };
    select.replaceChildren(option("", "Все типы"),
      ...[...KINDS, ["other", "Другое"]].filter(([k]) => kinds[k]).map(([k, label]) => option(k, `${label} (${kinds[k]})`)));
    select.value = [...select.options].some((o) => o.value === was) ? was : "";
  }

  b.shown = () => {
    const query = $$("search").value.trim().toLowerCase(), kind = $$("kind").value;
    return b.items.filter((f) => baseName(f.path).toLowerCase().includes(query) && (!kind || kindOf(f.path) === kind));
  };

  // Внизу: сколько выбрано и сколько это места; «Выбрать все» — по текущему фильтру.
  function showPicked() {
    const files = b.items.filter((f) => b.picked.has(f.path));
    const total = files.reduce((sum, f) => sum + f.size, 0);
    $$("picked").textContent = files.length ? `${filesWord(files.length)} · ${size(total)}` : "Нажмите на файлы";
    $$("delete").disabled = !files.length;
    const shown = b.shown();
    $$("all").textContent = shown.length && shown.every((f) => b.picked.has(f.path)) ? "Снять все" : "Выбрать все";
    $$("all").disabled = !shown.length;
  }

  function card(f) {
    const li = spec.card(f);
    li.classList.toggle("picked", b.picked.has(f.path));
    // В режиме выбора нажатие по плитке (и по ссылкам в ней) только отмечает файл.
    li.addEventListener("click", (e) => {
      if (!b.selecting) return;
      e.preventDefault();
      e.stopPropagation();
      if (b.picked.has(f.path)) b.picked.delete(f.path); else b.picked.add(f.path);
      li.classList.toggle("picked", b.picked.has(f.path));
      showPicked();
    }, true);
    const mark = el("span", "file-pick");
    mark.innerHTML = '<svg width="14" height="14"><use href="#i-check"/></svg>';
    li.append(mark);
    return li;
  }

  b.show = () => {
    const items = b.shown();
    const total = b.items.reduce((sum, f) => sum + f.size, 0);
    $$("total").textContent = `${b.items.length} · ${size(total)}`;
    $$("select").disabled = !b.items.length;
    $$("list").replaceChildren(...(items.length ? items.map(card)
      : [el("li", "muted", b.items.length ? "Ничего не найдено" : spec.empty)]));
    if (b.selecting) showPicked();
  };

  b.select = (on) => {
    b.selecting = on;
    b.picked = new Set();
    dialog.classList.toggle("selecting", on);
    $$("select").textContent = on ? "Готово" : "Выбрать";
    $$("bar").hidden = !on;
    b.show();
  };

  // Файл ушёл (крестик на плитке или удаление пачкой).
  b.drop = (paths) => {
    const gone = new Set(paths);
    b.items = b.items.filter((f) => !gone.has(f.path));
    fillKinds();
    b.show();
    spec.changed?.();
  };

  b.open = (items) => {
    loadingGeneration++;
    b.items = items.slice();
    sort.value = "newest";
    sortFiles();
    $$("search").disabled = $$("kind").disabled = sort.disabled = false;
    $$("search").value = "";
    $$("kind").value = "";
    fillKinds();
    b.select(false);
    if (!dialog.open) dialog.showModal();
  };

  // Open in the tap handler, before any network wait. Closing or reopening the
  // dialog invalidates old requests so late responses cannot reopen it.
  b.load = async (load) => {
    b.open([]);
    const generation = loadingGeneration;
    const live = () => generation === loadingGeneration && dialog.open;
    dialog.setAttribute("aria-busy", "true");
    $$("search").disabled = $$("kind").disabled = sort.disabled = true;
    $$("list").replaceChildren(el("li", "muted", "Загрузка файлов…"));
    $$("total").textContent = "Загрузка…";
    try {
      const items = await load();
      if (live()) {
        dialog.removeAttribute("aria-busy");
        b.open(items);
      }
    } catch (err) {
      if (!live()) return;
      const message = el("li", "error", "Не удалось загрузить файлы. ");
      const retry = el("button", "link", "Повторить");
      retry.type = "button";
      retry.onclick = () => b.load(load);
      message.append(retry);
      $$("list").replaceChildren(message);
      $$("total").textContent = "Ошибка загрузки";
      console.error("File list failed", err);
    } finally {
      if (generation === loadingGeneration) dialog.removeAttribute("aria-busy");
    }
  };

  $$("search").oninput = b.show;
  $$("kind").onchange = b.show;
  sort.onchange = () => {
    sortFiles();
    b.show();
  };
  $$("select").onclick = () => b.select(!b.selecting);
  dialog.addEventListener("close", () => {
    loadingGeneration++;
    dialog.removeAttribute("aria-busy");
    if (b.selecting) b.select(false);
  });
  $$("all").onclick = () => {
    const shown = b.shown();
    const all = shown.every((f) => b.picked.has(f.path));
    for (const f of shown) all ? b.picked.delete(f.path) : b.picked.add(f.path);
    b.show();
  };
  $$("delete").onclick = async () => {
    const files = b.items.filter((f) => b.picked.has(f.path));
    if (!files.length) return;
    let deleted;
    try {
      deleted = await spec.remove(files);
    } catch (err) { return alert(err.message); }
    if (!deleted) return;  // передумали в подтверждении
    // Файлы, которых уже не было (удалили в другом окне), тоже убираем из списка.
    b.select(false);
    b.drop([...files.map((f) => f.path), ...deleted]);
  };
  return b;
}

const chatFiles = fileBrowser("files", {
  empty: "Пока пусто",
  card(f) {
    const li = el("li");
    const name = baseName(f.path);
    li.append(fileTile(f), deleteButton("Удалить " + name, async () => {
      // Файлы из general уже в библиотеке: там они остаются.
      const kept = f.path.startsWith("files/general/");
      if (!confirm(kept ? `Убрать «${name}» из беседы? В библиотеке файл останется.` : `Удалить «${name}»?`)) return;
      try {
        await api(`/api/chats/${current.id}/file?path=${encodeURIComponent(f.path)}`, { method: "DELETE" });
      } catch (err) { return alert(err.message); }
      chatFiles.drop([f.path]);
    }));
    return li;
  },
  async remove(files) {
    const kept = files.filter((f) => f.path.startsWith("files/general/")).length;
    const note = kept === files.length ? " В библиотеке они останутся."
      : kept ? ` ${filesWord(kept)} из них останутся в библиотеке.` : "";
    if (!confirm(`Убрать из беседы ${filesWord(files.length)} (${size(files.reduce((s, f) => s + f.size, 0))})?${note}`)) return null;
    const { deleted } = await api(`/api/chats/${current.id}/files/delete`, { method: "POST", json: { paths: files.map((f) => f.path) } });
    return deleted;
  },
  changed: () => showSize(),
});

// --- Настройки отдельной беседы ---
let transferLoad = 0, transferChoice = null;
async function loadTransferOptions(chatId) {
  const generation = ++transferLoad;
  const dialog = $("#chat-settings"), select = $("#chat-transfer-target"), status = $("#chat-transfer-status");
  select.replaceChildren(el("option", "", "Проверяем доступные сети…"));
  select.disabled = true;
  status.textContent = "";
  try {
    const data = await api(`/api/chats/${chatId}/transfer`);
    if (generation !== transferLoad || dialog.dataset.chatId !== chatId) return;
    dialog.dataset.fromEngine = data.engine;
    dialog.dataset.revision = data.updated;
    const placeholder = el("option", "", "Выберите нейросеть");
    placeholder.value = "";
    select.replaceChildren(placeholder);
    for (const target of data.targets) {
      const option = el("option", "", `${target.name} · ${target.model}`);
      option.value = target.engine;
      select.append(option);
    }
    select.value = "";
    select.disabled = !!data.blocked || !data.targets.length;
    status.textContent = data.blocked || (data.targets.length
      ? "Перенос сохранит историю и файлы. После выбора потребуется подтверждение."
      : "Перенос на другую модель невозможен: нет доступных моделей других нейросетей.");
  } catch (err) {
    if (generation === transferLoad && dialog.dataset.chatId === chatId) status.textContent = err.message;
  }
}

$("#chat-settings-open").onclick = () => {
  if (!current) return;
  const dialog = $("#chat-settings");
  dialog.dataset.chatId = current.id;
  dialog.dataset.chatTitle = current.title || "Беседа";
  $("#chat-settings-name").textContent = current.title || "Новая беседа";
  dialog.showModal();
  return loadTransferOptions(current.id);
};

$("#chat-transfer-target").onchange = () => {
  const select = $("#chat-transfer-target"), dialog = $("#chat-settings");
  if (!select.value || select.disabled) return;
  transferChoice = { chatId: dialog.dataset.chatId, engine: select.value,
    from_engine: dialog.dataset.fromEngine, revision: Number(dialog.dataset.revision) };
  $("#chat-transfer-description").textContent = `«${dialog.dataset.chatTitle}»: ${NAME[transferChoice.from_engine]} → ${NAME[transferChoice.engine]}. Продолжить?`;
  const confirmation = $("#chat-transfer-confirm");
  confirmation.returnValue = "";
  confirmation.showModal();
};

$("#chat-transfer-confirm").onclose = async () => {
  const choice = transferChoice;
  transferChoice = null;
  $("#chat-transfer-target").value = "";
  if (!choice || $("#chat-transfer-confirm").returnValue !== "ok") return;
  const dialog = $("#chat-settings"), status = $("#chat-transfer-status");
  $("#chat-transfer-target").disabled = true;
  status.textContent = "Переносим беседу…";
  try {
    const {chatId, ...body} = choice;
    await api(`/api/chats/${chatId}/transfer`, {method: "POST", json: body});
    if (dialog.dataset.chatId === chatId) dialog.close();
    // The operation succeeded even if a later UI refresh fails.
    models = await api("/api/models");
    if (current?.id === chatId) await openChat(chatId, undefined, { background: true });
    await loadChats();
    await refreshMe();
  } catch (err) {
    if (dialog.dataset.chatId === choice.chatId && dialog.open) {
      await loadTransferOptions(choice.chatId);
      status.textContent = err.message;
    } else alert(err.message);
  }
};

$("#export").onclick = () => {
  if (!current) return;
  const url = `/api/chats/${current.id}/export`;
  // Имя — как у сервера: название беседы без недопустимых в именах файлов знаков.
  const name = (current.title || "").replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Беседа";
  if (canShareFiles || iosApp) return shareFile(url, name + ".md", { markdown: true });
  return saveFile(url, name + ".md");
};

$("#files-open").onclick = () => {
  if (!current) return;
  const id = current.id;
  return chatFiles.load(() => api(`/api/chats/${id}/files`));
};

// --- Библиотека ---

function libraryUrl(path, download) {
  return `/api/library/file?path=${encodeURIComponent(path)}` + (download ? "&download=true" : "");
}

const library = fileBrowser("library", {
  empty: "Пока пусто: сюда попадают вложения и файлы от модели",
  // Плитка как в «Файлах беседы», под именем — беседы с этим файлом, размер и дата.
  card(f) {
    const li = el("li", "file-card");
    const name = baseName(f.path);
    const open = el("a");
    open.href = libraryUrl(f.path);
    open.target = "_blank";
    open.rel = "noopener";
    open.title = f.path;
    open.onclick = (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
      e.preventDefault();
      const q = `?path=${encodeURIComponent(f.path)}`, v = `&v=${Math.round(f.mtime * 1000)}`;
      viewFile({ name, url: libraryUrl(f.path), download: libraryUrl(f.path, true),
        large: `/api/library/thumb${q}&size=1600${v}`, preview: `/api/library/preview${q}&view=1${v}`, size: f.size });
    };
    fillTile(open, name, thumbUrl("/api/library", f.path, f.mtime, libraryUrl(f.path)));
    const chats = el("div", "file-chats");
    if (!f.chats.length) chats.append(el("span", "muted", "без беседы"));
    f.chats.forEach((c, i) => {
      const chat = el("a", "", c.title || "Новая беседа");
      chat.href = "#" + c.id;
      chat.title = "Открыть беседу";
      chat.onclick = (e) => {
        e.preventDefault();
        $("#library").close();
        side(false);
        openChat(c.id);
      };
      if (i) chats.append(", ");
      chats.append(chat);
    });
    const sub = el("div", "file-sub muted");
    const get = el("a", "icon");
    get.href = libraryUrl(f.path, true);
    get.download = "";
    get.title = "Скачать";
    get.setAttribute("aria-label", "Скачать " + name);
    get.innerHTML = '<svg width="16" height="16"><use href="#i-download"/></svg>';
    if (iosApp) {
      get.onclick = (e) => { e.preventDefault(); shareFile(libraryUrl(f.path, true), name); };
    }
    const day = serverFileDate(f.mtime * 1000);
    const info = el("span", "", `${size(f.size)} · ${day}`);
    info.title = when(f.mtime);
    sub.append(info, get);
    li.append(open, chats, sub, deleteButton("Удалить " + name, async () => {
      const where = f.chats.map((c) => `«${c.title || "Новая беседа"}»`).join(", ");
      if (!confirm(`Удалить «${name}» насовсем?` + (where ? ` Он пропадёт и из бесед: ${where}.` : ""))) return;
      try {
        await api(`/api/library/file?path=${encodeURIComponent(f.path)}`, { method: "DELETE" });
      } catch (err) { return alert(err.message); }
      library.drop([f.path]);
    }));
    return li;
  },
  async remove(files) {
    const chats = [...new Set(files.flatMap((f) => f.chats.map((c) => `«${c.title || "Новая беседа"}»`)))];
    const where = chats.length ? ` Они пропадут и из бесед: ${chats.slice(0, 5).join(", ")}${chats.length > 5 ? ` и ещё ${chats.length - 5}` : ""}.` : "";
    if (!confirm(`Удалить ${filesWord(files.length)} (${size(files.reduce((s, f) => s + f.size, 0))}) насовсем?${where}`)) return null;
    const { deleted } = await api("/api/library/delete", { method: "POST", json: { paths: files.map((f) => f.path) } });
    return deleted;
  },
});

$("#library-open").onclick = () => {
  side(false);
  return library.load(() => api("/api/library"));
};

// --- Пользователи ---

// Галочки «Доступ» у каждой сети свои (ключи — как users.ACCESS на сервере).
const ACCESS = {
  claude: [
    ["bash", "Запуск команд", "Bash в песочнице: распаковка архивов, скрипты, конвертация файлов."],
    ["write", "Изменение файлов", "Write и Edit: создавать и править файлы в files/. Без этого модель их только читает; черновики в корне рабочей папки остаются доступны."],
    ["memory", "Изменение памяти", "Вести MEMORY.md: общую память пользователя и заметки беседы. Без этого модель память только читает."],
    ["network", "Интернет для команд", "Команды Bash (curl, pip, git) могут выходить в сеть."],
    ["web", "Веб-поиск и сайты", "WebSearch и WebFetch: поиск и чтение страниц. Сеть для команд они не открывают."],
    ["skills", "Скиллы", "Готовые инструкции и скрипты для задач: документы, таблицы, PDF. Работают в песочнице с теми же правами; скриптам обычно нужен «Запуск команд»."],
    ["all_chats", "Файлы других бесед", "Модель видит рабочие папки всех бесед пользователя. Без этого — только текущую беседу и общую память."],
  ],
  codex: [
    ["bash", "Запуск команд", "Команды в песочнице: скрипты, архивы, конвертация файлов. Без этого отключены инструменты запуска команд; чтение документов и работа с файлами могут быть ограничены."],
    ["write", "Изменение файлов", "Создавать и менять файлы в рабочих папках. Без этого все файлы, включая память, доступны только для чтения."],
    ["memory", "Изменение памяти", "Менять общую MEMORY.md и заметки доступных бесед. Можно запретить изменение памяти, оставив запись остальных файлов. Требует «Изменение файлов»."],
    ["network", "Интернет для команд", "Команды ChatGPT (curl, pip, git) могут выходить в сеть."],
    ["web", "Веб-поиск", "Встроенный поиск ChatGPT (web_search)."],
    ["skills", "Скиллы", "Опубликованные скиллы сайта: инструкции, скрипты и шаблоны. Системные скиллы ChatGPT остаются доступными отдельно."],
    ["multi_agent", "Вспомогательные агенты", "Разрешить ChatGPT делить задачу между дополнительными агентами. Они расходуют ту же подписку и наследуют ограничения доступа."],
    ["all_chats", "Файлы других бесед", "Модель видит рабочие папки всех бесед пользователя. Без этого — только текущую беседу и общую память."],
  ],
  agy: [
    ["bash", "Запуск команд", "Команды в песочнице Gemini: скрипты, сборка, распаковка архивов и конвертация файлов."],
    ["write", "Изменение файлов", "Создавать и править файлы в files/. Без этого модель их только читает; черновики в корне рабочей папки остаются доступны."],
    ["memory", "Изменение памяти", "Вести MEMORY.md: общую память пользователя и заметки беседы. Без этого модель память только читает."],
    ["network", "Доступ к сайтам", "Сетевые разрешения Gemini общие для команд в песочнице и чтения страниц."],
    ["web", "Веб-поиск и браузер", "Встроенный поиск и инструменты браузера. Для чтения страниц нужен доступ к сайтам."],
    ["skills", "Скиллы", "Опубликованные скиллы сайта: инструкции, скрипты и шаблоны. Встроенные скиллы Gemini остаются доступными отдельно."],
    ["multi_agent", "Вспомогательные агенты и рой", "Разрешить Gemini запускать субагентов (subagents) и рой агентов (swarm) для параллельной работы."],
    ["all_chats", "Файлы других бесед", "Модель видит рабочие папки всех бесед пользователя. Без этого — только текущую беседу и общую память."],
  ],
};
const ACCESS_NOTE = {
  codex: "Списки доменов ограничивают интернет для команд. Они не ограничивают встроенный веб-поиск, приложения и MCP. Команды выполняются в песочнице без запроса дополнительных прав; наружу выходят только команды из опасной зоны.",
  agy: "Терминал Gemini работает в песочнице. Разрешения на чтение сайтов определяют сетевой доступ песочницы.",
};
// Опасная зона: действия вне песочницы. Галочки нужны с Bash, без него неактивны.
const ACCESS_DANGER = {
  claude: [
    ["full_access", "Полный доступ",
      "Все команды без песочницы и запросов подтверждения. Разрешены чтение и изменение файлов сервера и доступ к сети в пределах прав системного пользователя сервиса. Ограничения файлов, памяти, сети и списки команд ниже не действуют. Применяется со следующего запроса.", []],
    ["unsandboxed", "Команды вне песочницы",
      "Перечисленные команды выполняются на сервере напрямую, с правами его хозяина. Наружу выходит только одиночный вызов: «docker ps» — да, «docker ps && cat …» или «… | docker …» целиком остаются в песочнице. Команда без аргументов совпадает с любыми аргументами: «docker» — это и «docker run …».",
      [["unsandboxed_commands", "Команды вне песочницы", "docker ps\nsystemctl --user status"]]],
  ],
  codex: [
    ["full_access", "Полный доступ",
      "Все команды без песочницы и запросов подтверждения. Разрешены чтение и изменение файлов сервера и доступ к сети в пределах прав системного пользователя сервиса. Ограничения файлов, памяти, сети и списки команд ниже не действуют. Применяется со следующего запроса.", []],
    ["unsandboxed", "Команды вне песочницы",
      "Перечисленные команды выполняются на сервере напрямую, с правами его хозяина. Наружу выходит вызов, у которого разрешена каждая часть: «docker ps && docker images» — да, если разрешены обе, «docker ps && cat …» или «… | grep …» целиком остаются в песочнице. Команда совпадает и с дополнительными аргументами: «docker» — это и «docker run …». Звёздочки не поддерживаются.",
      [["unsandboxed_commands", "Команды вне песочницы", "docker ps\nsystemctl --user status"]]],
  ],
  agy: [
    ["full_access", "Полный доступ",
      "Все команды без песочницы и запросов подтверждения. Разрешены чтение и изменение файлов сервера и доступ к сети в пределах прав системного пользователя сервиса. Ограничения файлов, памяти, сети и списки команд ниже не действуют. Применяется со следующего запроса.", []],
    ["unsandboxed", "Команды вне песочницы",
      "Перечисленные команды разрешается запускать вне песочницы Gemini (правила unsandboxed) с правами пользователя сервиса. Команда совпадает по префиксу с любыми аргументами.",
      [["unsandboxed_commands", "Команды вне песочницы", "docker ps\nsystemctl --user status"]]],
  ],
};
const DANGER_NOTE = "Модель сможет выйти из песочницы: прочитать токены подписок, базу сайта и данные других пользователей, менять любые файлы хозяина сервера. Давайте только себе и только точные команды: «python», «bash», «sh» или «docker» без аргументов — это полный доступ к серверу.";

// Уточнения под галочкой сети: видны, только пока она стоит. Ключи — как users.LISTS.
const ACCESS_MORE = {
  codex: {
    network: (a) => [
      subOption(a, "site_allow", "Белый список доменов для команд",
        "Команды подключаются только к перечисленным доменам. Пустой список запрещает все внешние подключения. Используется экспериментальный сетевой прокси ChatGPT.",
        [["allowed_sites", "Разрешённые домены", "pypi.org\nfiles.pythonhosted.org"]]),
      subOption(a, "site_deny", "Чёрный список доменов для команд",
        "Запрет подключения к этим доменам. Если домен есть в обоих списках, действует запрет.",
        [["denied_sites", "Запрещённые домены", "example.com\n*.example.com"]]),
      el("p", "muted", "Адрес по одному на строку. example.com — сам домен; *.example.com — поддомены. На веб-поиск эти списки не действуют."),
    ],
    web: (a) => [subOption(a, "web_cached", "Только кэш поиска",
      "Использовать сохранённые страницы вместо живого доступа веб-поиска. Данные могут быть устаревшими. Интернет для команд настраивается отдельно.", [])],
    skills: (a) => {
      const names = Object.keys(card.skills);
      if (!names.length) return [el("p", "muted", "Скиллов на сайте нет: отметьте их в «Скиллы сайта».")];
      const list = el("div", "skills");
      for (const name of names) {
        const option = el("div", "option");
        option.append(checkbox(name, !a.skills_off.includes(name), (v) => {
          a.skills_off = v ? a.skills_off.filter((x) => x !== name) : [...a.skills_off, name];
        }), el("div", "muted", card.skills[name]));
        list.append(option);
      }
      return [list, el("p", "muted", "Снятый скилл сайта ChatGPT не получает; системные скиллы ChatGPT этой настройкой не отключаются.")];
    },
  },
  claude: {
    web: (a) => [
      subOption(a, "site_allow", "Белый список сайтов",
        "Модель открывает только перечисленные сайты. Поиск находит любые, но прочитать страницу вне списка нельзя. Пустой список — сайты не открываются вовсе.",
        [["allowed_sites", "Разрешённые сайты", "docs.python.org\n*.wikipedia.org"]]),
      subOption(a, "site_deny", "Чёрный список сайтов",
        "Перечисленные сайты закрыты, остальные открыты. Запрет действует и на команды с интернетом (curl, pip).",
        [["denied_sites", "Запрещённые сайты", "vk.com\n*.vk.com"]]),
      el("p", "muted", "Адрес по одному на строку. example.com — только этот адрес, без www; *.example.com — все поддомены, но не сам example.com."),
    ],
    skills: (a) => {
      const names = Object.keys(card.skills);
      if (!names.length) return [el("p", "muted", "Скиллов на сайте нет: отметьте их в «Скиллы сайта».")];
      const list = el("div", "skills");
      for (const name of names) {
        const option = el("div", "option");
        option.append(checkbox(name, !a.skills_off.includes(name), (v) => {
          a.skills_off = v ? a.skills_off.filter((x) => x !== name) : [...a.skills_off, name];
        }), el("div", "muted", card.skills[name]));
        list.append(option);
      }
      return [list, el("p", "muted", "Снятый скилл модель видит в списке, но запустить не может.")];
    },
    bash: (a) => [
      subOption(a, "commands", "Разрешение и запрет отдельных команд",
        "«git push» совпадает и с самой командой, и с любыми аргументами. Если список разрешённых не пуст, запускать можно только их; команды, которые лишь читают (ls, cat, grep), CLI разрешает всегда. Запрещённые нельзя никогда, в том числе внутри «a && b». Запрет — защита от случайности: ту же команду можно вызвать через python или sh, если они разрешены.",
        [["allowed_commands", "Разрешённые команды (пусто — все, кроме запрещённых)", "git status\npython"],
         ["denied_commands", "Запрещённые команды", "rm\ngit push"]]),
    ],
  },
  agy: {
    network: (a) => [
      subOption(a, "site_allow", "Белый список сайтов",
        "Песочница получает доступ только к указанным доменам и их поддоменам. Пустой список закрывает доступ к сайтам.",
        [["allowed_sites", "Разрешённые сайты", "docs.python.org\n*.wikipedia.org"]]),
      subOption(a, "site_deny", "Чёрный список сайтов",
        "Доступ к указанным доменам и их поддоменам закрыт.",
        [["denied_sites", "Запрещённые сайты", "vk.com\n*.vk.com"]]),
      el("p", "muted", "Адрес по одному на строку. В Gemini правило example.com покрывает сам домен и его поддомены."),
    ],
    skills: (a) => {
      const names = Object.keys(card.skills);
      if (!names.length) return [el("p", "muted", "Скиллов на сайте нет: отметьте их в «Скиллы сайта».")];
      const list = el("div", "skills");
      for (const name of names) {
        const option = el("div", "option");
        option.append(checkbox(name, !a.skills_off.includes(name), (v) => {
          a.skills_off = v ? a.skills_off.filter((x) => x !== name) : [...a.skills_off, name];
        }), el("div", "muted", card.skills[name]));
        list.append(option);
      }
      return [list, el("p", "muted", "Снятый скилл сайта Gemini не получает; встроенные скиллы Gemini этой настройкой не отключаются.")];
    },
    bash: (a) => [
      subOption(a, "commands", "Разрешение и запрет отдельных команд",
        "Правила command(...) в настройках Gemini: совпадение по префиксу команды. Запрещённые команды блокируются всегда.",
        [["allowed_commands", "Разрешённые команды (пусто — все, кроме запрещённых)", "git status\npython3"],
         ["denied_commands", "Запрещённые команды", "rm\ngit push"]]),
    ],
  },
};
let card = null, cardTab = "engines", cardLimitsEngine = null, cardAccessEngine = null;
const mobile = matchMedia("(max-width: 760px)");

// Шаг окна настроек. На компьютере видно всё сразу, на телефоне — один шаг:
// list (аккаунт и участники) → user (разделы участника) → section (раздел).
function setLevel(level) {
  $("#settings").dataset.level = level;
  const title = level === "section" ? ($("#card h3")?.textContent || "Настройки") : "Настройки";
  $("#settings-title").textContent = mobile.matches ? title : "Настройки";
}

$("#settings-back").onclick = () => setLevel("list");

function setUsersLevel(level) {
  const dialog = $("#users-dialog");
  if (!dialog) return;
  dialog.dataset.level = level;
  const title = level === "user" ? displayName(card?.user)
    : level === "section" ? (card ? TABS[cardTab] : $("#users-card h3")?.textContent || "Участники") : "Участники";
  $("#users-dialog-title").textContent = mobile.matches ? title : "Участники";
}

if ($("#users-back")) $("#users-back").onclick = () => setUsersLevel($("#users-dialog").dataset.level === "section" && card ? "user" : "list");

async function loadUsers(select, live = () => true) {
  const list = await api("/api/users");
  if (!live()) return;
  $("#users-list").replaceChildren(...list.map((u) => {
    const li = el("li");
    const b = el("button", "user-item" + (card?.user.id === u.id ? " active" : ""));
    b.type = "button";
    b.dataset.id = u.id;
    const meta = el("span", "user-item-meta");
    const role = u.is_creator ? " · Создатель" : u.is_admin ? " ★" : "";
    meta.append(el("span", "user-item-name", displayName(u) + role));
    if (displayName(u) !== loginOf(u)) meta.append(el("span", "user-item-login muted", "@" + loginOf(u)));
    b.append(avatarNode(u, "avatar-xs"), meta);
    b.onclick = () => openCard(u.id);
    li.append(b);
    return li;
  }));
  if (select) openCard(select);
}

async function openCard(uid, stay) {
  try { card = await api(`/api/users/${uid}`); } catch (err) { alert(err.message); return; }
  // Разворачиваем права полностью по каталогу: так галочки однозначны, а модели,
  // появившиеся в каталоге позже, останутся разрешёнными (их нет в настройках).
  for (const [engine, list] of Object.entries(card.catalog)) {
    const conf = card.settings.engines[engine] ||= { on: true, limit_5h: 100, limit_week: 100, models: {} };
    for (const m of list) conf.models[m.slug] ||= { on: true, efforts: [...m.efforts] };
  }
  // Снимок для кнопки «Сохранить»: она видна, только пока настройки отличаются от сохранённых.
  card.saved = JSON.stringify(card.settings);
  document.querySelectorAll("#users-list button").forEach((b) => b.classList.toggle("active", b.dataset.id == card.user.id));
  showCard();
  if (!stay) setUsersLevel("user");
}

function checkbox(label, checked, onchange, disabled) {
  const l = el("label", "check");
  const input = el("input");
  input.type = "checkbox";
  input.checked = checked;
  input.disabled = !!disabled;
  input.onchange = () => { onchange(input.checked); changed(); };
  l.append(input, label);
  return l;
}

function numberField(label, value, onchange, disabled, max) {
  const l = el("label", "num", label + " ");
  const input = el("input");
  input.type = "number";
  input.min = 0;
  if (max) input.max = max;
  input.value = value;
  input.disabled = !!disabled;
  input.oninput = () => { onchange(Math.max(0, Math.min(max || Infinity, parseInt(input.value) || 0))); changed(); };
  l.append(input);
  return l;
}

// Галочка с описанием; пока она стоит, под ней поля списков [ключ, подпись, пример].
function subOption(access, key, name, about, lists, disabled) {
  const option = el("div", "option");
  option.append(checkbox(name, access[key], (v) => { access[key] = v; showCard(); }, disabled), el("div", "muted", about));
  if (access[key] && !disabled) {
    for (const [list, label, example] of lists) {
      option.append(listField(label, access[list], (v) => { access[list] = v; }, example));
    }
  }
  return option;
}

function listField(label, list, onchange, placeholder) {
  const l = el("label", "list", label);
  const area = el("textarea");
  area.rows = 3;
  area.placeholder = placeholder;
  area.value = list.join("\n");
  area.oninput = () => { onchange(area.value.split("\n").map((x) => x.trim()).filter(Boolean)); changed(); };
  l.append(area);
  return l;
}

function changed() {
  const save = $("#users-card .actions.save");
  if (save && card) save.hidden = JSON.stringify(card.settings) === card.saved;
}

function displayName(u) {
  return u?.nickname || u?.name || "";
}

function loginOf(u) {
  return u?.login || u?.name || "";
}

function fillAvatar(box, u) {
  const setEmpty = () => {
    box.dataset.empty = "true";
    box.replaceChildren();
    box.innerHTML = '<svg aria-hidden="true"><use href="#i-user"/></svg>';
  };
  if (u?.avatar_url) {
    delete box.dataset.empty;
    const img = el("img");
    img.src = u.avatar_url;
    img.alt = "";
    img.onerror = setEmpty;
    box.replaceChildren(img);
  } else {
    setEmpty();
  }
  return box;
}

function avatarNode(u, cls = "") {
  return fillAvatar(el("span", ("avatar " + cls).trim()), u);
}

function row(name, value) {
  const tr = el("tr");
  const th = el("th");
  th.append(name);
  tr.append(th, el("td", "", value));
  return tr;
}

const TABS = { engines: "Использование и лимиты", memory: "Хранилище", access: "Доступ" };
const CHAT_LIMIT_DISPLAY = "Показывать остатки лимитов в чатах";

function engineTabBar(engines, activeEngine, idPrefix, panelId, onSelect) {
  const tabs = el("div", "limit-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Нейросети");
  const select = (engine) => {
    for (const tab of tabs.children) {
      const active = tab.dataset.engine === engine;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    onSelect(engine);
  };
  engines.forEach((engine, i) => {
    const button = el("button");
    button.type = "button";
    button.id = idPrefix + engine;
    button.dataset.engine = engine;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", panelId);
    button.append(engineLabel(engine));
    button.onclick = () => select(engine);
    button.onkeydown = (event) => {
      const n = engines.length;
      const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(engines[next]);
      tabs.children[next].focus();
    };
    tabs.append(button);
  });
  select(engines.includes(activeEngine) ? activeEngine : engines[0]);
  return tabs;
}

function showCard() {
  const { user, settings, stats } = card;
  const quota = settings.quota_mb * 2 ** 20;
  const protectedAccount = user.is_creator && user.id !== me.id;
  if (!TABS[cardTab]) cardTab = "engines";
  const hasHostAccess = Object.values(settings.access || {}).some((access) => access.full_access || access.unsandboxed);
  const canEditProfile = !protectedAccount && (user.id === me.id || me.is_creator || !hasHostAccess);

  const overview = el("div", "user-overview");
  const profile = el(canEditProfile ? "button" : "div",
    "account-profile user-profile" + (canEditProfile ? " user-profile-btn" : ""));
  if (canEditProfile) {
    profile.type = "button";
    profile.id = "user-profile-open";
    profile.title = "Редактировать профиль и пароль";
    profile.onclick = () => openProfileEditor(user);
  }
  const sub = el("div", "account-sub");
  const login = loginOf(user);
  if (login) sub.append(el("span", "muted", "@" + login));
  const role = user.is_creator ? "Создатель" : user.is_admin ? "Администратор" : "";
  if (role) sub.append(el("span", "muted", "· " + role));
  profile.append(avatarNode(user, "avatar-xl"), el("span", "user-profile-name", displayName(user)), sub);
  overview.append(profile);

  const summary = el("dl", "user-summary");
  for (const [label, value] of [
    ["Бесед", String(stats.chats ?? 0)],
    ["Сообщений", String(stats.messages ?? 0)],
    ["Последняя активность", when(stats.last)],
  ]) {
    const item = el("div", "user-summary-item");
    item.append(el("dt", "", label), el("dd", "", value));
    summary.append(item);
  }
  overview.append(summary);

  if (!protectedAccount) {
    const nav = el("nav", "tabs user-nav");
    for (const [id, name] of Object.entries(TABS)) {
      const b = el("button", id === cardTab ? "active" : "", name);
      b.type = "button";
      b.onclick = () => { cardTab = id; showCard(); setUsersLevel("section"); };
      nav.append(b);
    }
    overview.append(nav);
  } else {
    overview.append(el("p", "muted user-protected-note", "Аккаунтом управляет создатель."));
  }

  if (!protectedAccount && user.id !== me.id) {
    const delWrap = el("div", "user-overview-actions");
    const del = el("button", "danger", "Удалить участника");
    del.type = "button";
    del.onclick = async () => {
      const label = displayName(user) === loginOf(user) ? displayName(user) : `${displayName(user)} (@${loginOf(user)})`;
      if (!confirm(`Удалить ${label} со всеми беседами и файлами?`)) return;
      try {
        await api(`/api/users/${user.id}`, { method: "DELETE" });
        card = null;
        $("#users-card").replaceChildren(el("p", "muted", "Выберите участника слева."));
        setUsersLevel("list");
        loadUsers();
      } catch (e) { alert(e.message); }
    };
    delWrap.append(del);
    overview.append(delWrap);
  }

  if (protectedAccount) {
    $("#users-card").replaceChildren(overview);
    changed();
    return;
  }

  const panel = el("div", "panel");
  // Перерисовка той же вкладки (например, по галочке сети) не сбрасывает прокрутку.
  panel.dataset.key = `${user.id}:${cardTab}`;
  const old = $("#users-card .panel");
  const top = old?.dataset.key === panel.dataset.key ? old.scrollTop : 0;
  panel.append(el("h3", "", TABS[cardTab]));

  if (cardTab === "engines") {
    const option = el("div", "option");
    option.append(checkbox(CHAT_LIMIT_DISPLAY, settings.show_chat_limits !== false, (checked) => {
      settings.show_chat_limits = checked;
    }));
    panel.append(option);
    const engines = Object.keys(card.catalog);
    if (!engines.length) {
      panel.append(el("p", "muted", "На сервере нет подключённых нейросетей."));
    } else {
      const content = el("div", "user-engine-panel");
      content.id = "user-limits-panel";
      content.setAttribute("role", "tabpanel");
      const renderEngine = (engine) => {
        cardLimitsEngine = engine;
        content.setAttribute("aria-labelledby", "user-limits-tab-" + engine);
        const list = card.catalog[engine] || [];
        const conf = settings.engines[engine];
        const box = el("section", "disk-stats user-engine-card");
        box.dataset.engine = engine;
        const toggle = el("div", "user-engine-toggle");
        toggle.append(checkbox(engineLabel(engine), conf.on, (v) => { conf.on = v; showCard(); }));
        box.append(toggle);

        for (const [w, title, fieldLabel, limitKey] of [
          ["five_hour", "Лимит на 5 часов", "Лимит 5 часов, %:", "limit_5h"],
          ["seven_day", "Недельный лимит", "Неделя, %:", "limit_week"],
        ]) {
          const win = el("section", "limit-window");
          win.append(el("h5", "", title));
          const rowBox = el("div", "user-limit-row");
          const chartWrap = el("div", "user-limit-chart");
          const period = stats.limits?.[engine]?.[w];
          const subWin = card.subscription?.[engine]?.[w];
          const active = !!(subWin && (!subWin.resets_at || subWin.resets_at * 1000 > Date.now()))
            || !!(period?.resets_at && period.resets_at * 1000 > Date.now());
          const details = [];
          if (active && period) {
            const limit = period.limit ?? 100;
            const rawLeft = period.left ?? Math.max(0, Math.min(limit - (period.used ?? 0), 100 - (period.subscription ?? 0)));
            const available = limit > 0 ? Math.max(0, Math.min(100, Math.round((rawLeft / limit) * 10000) / 100)) : 0;
            const used = limit > 0 ? Math.max(0, Math.min(100, Math.round((100 - available) * 100) / 100)) : 0;
            const parts = [
              { name: "Использовано", value: used, sector: used, color: userColor(user.id) },
              { name: "Доступно", value: available, sector: limit > 0 ? available : 100, color: "var(--disk-free)" },
            ];
            chartWrap.append(statsChart(parts, 100, available, percent));
            if (period.resets_at) details.push(`Сброс ${when(period.resets_at)}`);
            if (subWin?.seen) details.push(`Данные на ${when(subWin.seen)}`);
          } else {
            chartWrap.append(el("p", "muted", "Нет данных за текущий период."));
          }
          const limitWrap = el("div", "user-limit-input");
          limitWrap.append(numberField(fieldLabel, conf[limitKey], (v) => { conf[limitKey] = v; }, !conf.on, 100));
          rowBox.append(chartWrap, limitWrap);
          win.append(rowBox);
          if (details.length) win.append(el("p", "muted", details.join(" · ")));
          box.append(win);
        }

        const modelsBox = el("div", "user-models-box");
        modelsBox.append(el("h5", "", "Доступные модели и рассуждение"));
        for (const m of list) {
          const rule = conf.models[m.slug];
          const model = el("div", "model");
          const head = checkbox(m.name, rule.on, (v) => { rule.on = v; showCard(); }, !conf.on);
          head.title = m.about;
          model.append(head);
          const efforts = el("div", "efforts");
          for (const level of m.efforts) {
            efforts.append(checkbox(level, rule.efforts.includes(level), (v) => {
              rule.efforts = v ? [...rule.efforts, level] : rule.efforts.filter((x) => x !== level);
            }, !conf.on || !rule.on));
          }
          model.append(efforts);
          modelsBox.append(model);
        }
        modelsBox.append(el("p", "muted", "Лимит — доля общего окна подписки на этого пользователя: 100% — без лимита. Уровень «авто» доступен, только если отмечены все уровни модели."));
        box.append(modelsBox);
        content.replaceChildren(box);
      };
      const tabs = engineTabBar(engines, cardLimitsEngine, "user-limits-tab-", content.id, renderEngine);
      panel.append(tabs, content);
    }
  }

  if (cardTab === "memory") {
    const d = stats.disk;
    const storageData = stats.storage || {
      quota,
      used: d.total,
      free: freeDisk(d.total, quota),
      categories: [
        { key: "sessions", name: "Сессии и история", bytes: d.sessions },
        { key: "other", name: "Файлы и память модели", bytes: d.files },
      ].filter((c) => c.bytes > 0),
    };
    const box = el("section", "disk-stats");
    const note = storageData.quota
      ? `Выделено ${size(storageData.quota)} · Занято ${size(storageData.used)} · Свободно ${size(storageData.free)}.`
      : `Всего занято ${size(storageData.used)}. Лимит хранилища не ограничен.`;
    box.append(el("h4", "", "Занятое место по типам данных"), myStorageChart(storageData), el("p", "muted", note));
    panel.append(box);
    panel.append(numberField("Лимит, МБ (0 — без лимита):", settings.quota_mb, (v) => { settings.quota_mb = v; }),
      el("p", "muted", "При превышении пользователь не сможет загружать новые файлы и увидит предупреждение. Писать сообщения он сможет."),
      numberField("Предлагать сжать беседу, когда сессия больше, МБ (0 — не предлагать):", settings.compact_mb, (v) => { settings.compact_mb = v; }),
      el("p", "muted", "Сессию модель перечитывает на каждом ответе: чем она больше, тем быстрее уходят лимиты. "
        + "Над полем ввода появится кнопка «Сжать беседу». У Claude сжатие запускается кнопкой. ChatGPT сжимает беседы автоматически."));
  }

  if (cardTab === "access") {
    panel.append(el("p", "muted", "По умолчанию модель работает в песочнице. Полный доступ можно включить отдельно для каждой сети в опасной зоне."));
    const engines = Object.keys(card.catalog);
    if (!engines.length) {
      panel.append(el("p", "muted", "На сервере нет подключённых нейросетей."));
    } else {
      const content = el("div", "user-access-panel");
      content.id = "user-access-panel";
      content.setAttribute("role", "tabpanel");
      const renderAccess = (engine) => {
        cardAccessEngine = engine;
        content.setAttribute("aria-labelledby", "user-access-tab-" + engine);
        const access = settings.access[engine];
        const box = el("fieldset", "engine");
        box.dataset.engine = engine;
        const legend = el("legend");
        legend.append(engineLabel(engine));
        box.append(legend);
        for (const [key, name, about] of ACCESS[engine]) {
          const option = el("div", "option");
          const overridden = access.full_access && ["bash", "write", "memory", "network", "all_chats"].includes(key);
          const disabled = overridden || (engine === "codex" && key === "memory" && !access.write);
          option.append(checkbox(name, overridden || (!disabled && access[key]), (v) => { access[key] = v; showCard(); }, disabled), el("div", "muted", about));
          const more = ACCESS_MORE[engine]?.[key];
          if (more && access[key] && !overridden) {
            const subBox = el("div", "sub");
            subBox.append(...more(access));
            option.append(subBox);
          }
          box.append(option);
        }
        if (ACCESS_DANGER[engine]) {
          const danger = el("div", "danger-zone");
          danger.append(el("h4", "", "Опасная зона"), el("p", "", DANGER_NOTE));
          if (!me.is_creator) danger.append(el("p", "muted", "Доступом вне песочницы управляет создатель."));
          for (const [key, name, about, lists] of ACCESS_DANGER[engine]) {
            danger.append(subOption(access, key, name, about, lists,
              !me.is_creator || (key !== "full_access" && (!access.bash || access.full_access))));
          }
          if (!access.bash && !access.full_access) danger.append(el("p", "muted", "Для списка команд вне песочницы нужен «Запуск команд»."));
          box.append(danger);
        }
        if (access.full_access) box.append(el("p", "muted", "Полный доступ включён. Ограничения отключены; сохранённые настройки снова применятся после его выключения."));
        else if (ACCESS_NOTE[engine]) box.append(el("p", "muted", ACCESS_NOTE[engine]));
        content.replaceChildren(box);
      };
      const tabs = engineTabBar(engines, cardAccessEngine, "user-access-tab-", content.id, renderAccess);
      panel.append(tabs, content);
    }
  }

  const save = el("button", "primary", "Сохранить");
  save.type = "button";
  save.onclick = async () => {
    try {
      const payload = { ...settings };
      // Не перезаписываем выбор, который участник мог изменить после открытия карточки.
      if (settings.show_chat_limits === JSON.parse(card.saved).show_chat_limits) delete payload.show_chat_limits;
      card.settings = await api(`/api/users/${user.id}/settings`, { method: "PUT", json: payload });
      await openCard(user.id, true);
      if (user.id === me.id) { models = await api("/api/models"); if (current) showHeader(); refreshMe(false); }
    } catch (e) { alert(e.message); }
  };
  const actions = el("div", "actions save");
  actions.append(save);
  panel.append(actions);

  $("#users-card").replaceChildren(overview, panel);
  panel.scrollTop = top;
  changed();
}

$("#user-new").onclick = () => {
  card = null;
  document.querySelectorAll("#users-list button").forEach((b) => b.classList.remove("active"));
  const form = el("form", "new-user");
  form.innerHTML = `<h3>Новый участник</h3>
    <input name="name" placeholder="Логин (для входа)" maxlength="64" autocomplete="off" required>
    <input name="nickname" placeholder="Никнейм (по умолчанию — как логин)" maxlength="80" autocomplete="off">
    <input name="password" type="password" placeholder="Пароль" autocomplete="new-password" required>
    <label class="check"><input name="admin" type="checkbox"> администратор</label>
    <button class="primary">Создать</button>`;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const nick = String(f.get("nickname") || "").trim();
    try {
      const { id } = await api("/api/users", {
        method: "POST",
        json: { name: f.get("name"), nickname: nick || null, password: f.get("password"), admin: f.get("admin") === "on" },
      });
      loadUsers(id);
    } catch (err) { alert(err.message); }
  };
  $("#users-card").replaceChildren(form);
  setUsersLevel("section");
};

const MAX_AVATAR_BYTES = 10 * 1024 * 1024;
let profileEditorState = null;

function revokeProfilePreview() {
  if (profileEditorState?.previewUrl) {
    URL.revokeObjectURL(profileEditorState.previewUrl);
    profileEditorState.previewUrl = "";
  }
}

function showProfileError(text) {
  const err = $("#profile-error");
  if (!err) return;
  err.textContent = text || "";
  err.hidden = !text;
}

function syncUpdatedProfile(updated) {
  if (me && updated.id === me.id) {
    me = { ...me, ...updated };
    showMe();
    syncAccountSection();
  }
  if (card?.user?.id === updated.id) {
    card.user = { ...card.user, ...updated };
    showCard();
  }
  if (me?.is_admin && $("#users-dialog")?.open) {
    loadUsers().catch(() => {});
  }
}

function openProfileEditor(target = me) {
  const dialog = $("#profile-editor");
  if (!dialog || !target) return;
  revokeProfilePreview();
  profileEditorState = { user: { ...target }, file: null, clearAvatar: false, previewUrl: "" };
  $("#profile-editor-title").textContent = target.id === me?.id ? "Ваш профиль" : "Профиль участника";
  $("#profile-nickname").value = displayName(target);
  $("#profile-login").value = loginOf(target);
  $("#profile-avatar-input").value = "";
  fillAvatar($("#profile-avatar-preview"), target);
  $("#profile-avatar-clear").hidden = !target.avatar_url;
  $("#profile-save").disabled = false;
  showProfileError("");
  if (!dialog.open) dialog.showModal();
}

$("#profile-editor")?.addEventListener("close", () => {
  revokeProfilePreview();
  profileEditorState = null;
});

if ($("#profile-cancel")) $("#profile-cancel").onclick = () => $("#profile-editor").close();
if ($("#profile-avatar-pick")) $("#profile-avatar-pick").onclick = () => $("#profile-avatar-input").click();

if ($("#profile-avatar-input")) $("#profile-avatar-input").onchange = (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file || !profileEditorState) return;
  if (file.size > MAX_AVATAR_BYTES) {
    showProfileError("Изображение должно быть не больше 10 МБ");
    return;
  }
  showProfileError("");
  revokeProfilePreview();
  const previewUrl = URL.createObjectURL(file);
  profileEditorState.file = file;
  profileEditorState.clearAvatar = false;
  profileEditorState.previewUrl = previewUrl;
  fillAvatar($("#profile-avatar-preview"), { avatar_url: previewUrl });
  $("#profile-avatar-clear").hidden = false;
};

if ($("#profile-avatar-clear")) $("#profile-avatar-clear").onclick = () => {
  if (!profileEditorState) return;
  revokeProfilePreview();
  profileEditorState.file = null;
  profileEditorState.clearAvatar = !!profileEditorState.user.avatar_url;
  fillAvatar($("#profile-avatar-preview"), { avatar_url: "" });
  $("#profile-avatar-clear").hidden = true;
  showProfileError("");
};

if ($("#profile-form")) $("#profile-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!profileEditorState) return;
  const state = profileEditorState;
  const uid = state.user.id;
  const nickname = $("#profile-nickname").value.trim();
  const login = $("#profile-login").value.trim();
  if (!nickname) return showProfileError("Никнейм не может быть пустым");
  if (!login) return showProfileError("Логин не может быть пустым");
  const saveBtn = $("#profile-save");
  saveBtn.disabled = true;
  showProfileError("");
  try {
    let updated = state.user;
    if (nickname !== displayName(state.user) || login !== loginOf(state.user)) {
      updated = await api(`/api/users/${uid}/profile`, { method: "PATCH", json: { login, nickname } });
      state.user = updated;
      syncUpdatedProfile(updated);
    }
    if (state.file) {
      const body = new FormData();
      body.append("file", state.file, state.file.name);
      updated = await api(`/api/users/${uid}/avatar`, { method: "PUT", body });
      state.user = updated;
      state.file = null;
      syncUpdatedProfile(updated);
    } else if (state.clearAvatar) {
      updated = await api(`/api/users/${uid}/avatar`, { method: "DELETE" });
      state.user = updated;
      state.clearAvatar = false;
      syncUpdatedProfile(updated);
    }
    $("#profile-editor").close();
  } catch (err) {
    showProfileError(err.message);
  } finally {
    saveBtn.disabled = false;
  }
};

if ($("#account-avatar-open")) $("#account-avatar-open").onclick = () => openProfileEditor(me);

let passwordEditorTarget = null;

function showPasswordError(text) {
  const err = $("#password-error");
  if (!err) return;
  err.textContent = text || "";
  err.hidden = !text;
}

function openPasswordEditor(target = me) {
  const dialog = $("#password-editor");
  if (!dialog || !target) return;
  passwordEditorTarget = target;
  const self = target.id === me?.id;
  const label = displayName(target) === loginOf(target) ? displayName(target) : `${displayName(target)} (@${loginOf(target)})`;
  $("#password-editor-title").textContent = self ? "Смена пароля" : `Смена пароля · ${label}`;
  $("#password-current-field").hidden = !self;
  const currentInput = $("#password-current");
  currentInput.required = self;
  currentInput.value = "";
  $("#password-new").value = "";
  $("#password-confirm").value = "";
  $("#password-save").disabled = false;
  showPasswordError("");
  if (!dialog.open) dialog.showModal();
}

$("#password-editor")?.addEventListener("close", () => {
  passwordEditorTarget = null;
  if ($("#password-current")) $("#password-current").value = "";
  if ($("#password-new")) $("#password-new").value = "";
  if ($("#password-confirm")) $("#password-confirm").value = "";
});

if ($("#password-cancel")) $("#password-cancel").onclick = () => $("#password-editor").close();

if ($("#password-form")) $("#password-form").onsubmit = async (e) => {
  e.preventDefault();
  if (!passwordEditorTarget) return;
  const target = passwordEditorTarget;
  const self = target.id === me?.id;
  const currentPassword = $("#password-current").value;
  const nextPassword = $("#password-new").value;
  const confirmPassword = $("#password-confirm").value;
  if (self && !currentPassword) return showPasswordError("Введите старый пароль");
  if (!nextPassword) return showPasswordError("Введите новый пароль");
  if (nextPassword !== confirmPassword) return showPasswordError("Новые пароли не совпадают");
  const saveBtn = $("#password-save");
  saveBtn.disabled = true;
  showPasswordError("");
  try {
    const payload = self ? { current_password: currentPassword, password: nextPassword } : { password: nextPassword };
    await api(`/api/users/${target.id}/password`, { method: "POST", json: payload });
    $("#password-editor").close();
    if (self) {
      alert("Пароль изменён, войдите заново");
      location.reload();
    } else {
      alert("Пароль изменён");
    }
  } catch (err) {
    showPasswordError(err.message);
  } finally {
    saveBtn.disabled = false;
  }
};

function setSideNavActive(activeId) {
  document.querySelectorAll(".account-nav button, .admin-nav button, #users-list button")
    .forEach((b) => b.classList.toggle("active", b.id === activeId));
}

async function ensureMyPrefs() {
  if (!me.prefs) me.prefs = await api("/api/me/prefs");
  return me.prefs;
}

const STORAGE_COLORS = {
  sessions: "hsl(244 65% 58%)",
  images: "hsl(168 62% 42%)",
  documents: "hsl(204 72% 50%)",
  media: "hsl(288 55% 56%)",
  voice: "hsl(28 80% 54%)",
  other: "hsl(342 64% 56%)",
  cache: "var(--disk-other)",
};

function myLimitChart(title, period) {
  const section = el("section", "limit-window");
  section.append(el("h5", "", title));
  if (!period || !period.active || (period.resets_at && period.resets_at * 1000 <= Date.now())) {
    section.append(el("p", "muted", "Нет данных за текущий период."));
    return section;
  }
  const limit = period.limit ?? 100;
  const rawLeft = period.left ?? Math.max(0, Math.min(limit - (period.used ?? 0), 100 - (period.subscription ?? 0)));
  const available = limit > 0 ? Math.max(0, Math.min(100, Math.round((rawLeft / limit) * 10000) / 100)) : 0;
  const used = limit > 0 ? Math.max(0, Math.min(100, Math.round((100 - available) * 100) / 100)) : 0;
  const parts = [
    { name: "Использовано", value: used, sector: used, color: userColor(me.id) },
    { name: "Доступно", value: available, sector: limit > 0 ? available : 100, color: "var(--disk-free)" },
  ];
  section.append(statsChart(parts, 100, available, percent));
  const details = [];
  if (period.resets_at) details.push(`Сброс ${when(period.resets_at)}`);
  if (period.seen) details.push(`Данные на ${when(period.seen)}`);
  if (details.length) section.append(el("p", "muted", details.join(" · ")));
  return section;
}

function myLimitTabs(data) {
  const engines = Object.keys(data);
  if (!engines.length) return el("p", "muted", "Нет доступных нейросетей.");
  const tabs = el("div", "limit-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Лимиты сетей");
  const panel = el("div");
  panel.id = "my-limit-panel";
  panel.setAttribute("role", "tabpanel");
  panel.tabIndex = 0;
  function select(engine) {
    for (const tab of tabs.children) {
      const active = tab.dataset.engine === engine;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    panel.setAttribute("aria-labelledby", "my-limit-tab-" + engine);
    const info = data[engine];
    panel.replaceChildren(
      myLimitChart("Лимит на 5 часов", info.five_hour),
      myLimitChart("Недельный лимит", info.seven_day),
    );
  }
  engines.forEach((engine, i) => {
    const button = el("button");
    button.type = "button";
    button.id = "my-limit-tab-" + engine;
    button.dataset.engine = engine;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", panel.id);
    button.append(engineLabel(engine));
    button.onclick = () => select(engine);
    button.onkeydown = (event) => {
      const n = engines.length;
      const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(engines[next]);
      tabs.children[next].focus();
    };
    tabs.append(button);
  });
  select(engines[0]);
  const group = el("div");
  group.append(tabs, panel);
  return group;
}

function myStorageChart(data) {
  const parts = data.categories.map((c) => ({
    name: c.name,
    value: c.bytes,
    color: STORAGE_COLORS[c.key] || "var(--disk-other)",
  })).sort((a, b) => b.value - a.value);
  const total = data.quota ? Math.max(data.quota, data.used) : Math.max(data.used, 1);
  if (data.quota) {
    parts.push({ name: "Свободно", value: data.free, color: "var(--disk-free)" });
  }
  const chart = statsChart(parts, total, data.quota ? data.free : data.used, size);
  if (!data.quota) {
    const label = chart.children[0]?.children[0]?.children[1];
    if (label) label.textContent = "занято";
  }
  return chart;
}

async function openMyGeneral() {
  card = null;
  setSideNavActive("my-general-open");
  const panel = el("section", "panel");
  const box = el("section", "disk-stats prefs-section");
  const status = el("p", "muted prefs-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  panel.append(el("h3", "", "Общие"), box);
  $("#card").replaceChildren(panel);
  setLevel("section");
  box.replaceChildren(el("div", "disk-loading", "Загружаем настройки…"));
  let prefs, catalog;
  try {
    [prefs, catalog] = await Promise.all([
      api("/api/me/prefs"),
      models ? Promise.resolve(models) : api("/api/models"),
    ]);
    me.prefs = prefs;
    models = catalog;
  } catch (err) {
    box.replaceChildren(el("p", "error", err.message || "Не удалось загрузить настройки."));
    return;
  }
  const engines = Object.keys(catalog);
  if (!engines.length) {
    box.replaceChildren(el("p", "muted", "Нет доступных нейросетей."));
    return;
  }
  const tabs = el("div", "limit-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Нейросети");
  const content = el("div", "prefs-section");
  content.id = "my-general-panel";
  content.setAttribute("role", "tabpanel");

  async function persist() {
    status.className = "muted prefs-status";
    status.textContent = "Сохраняем…";
    try {
      me.prefs = await api("/api/me/prefs", { method: "PUT", json: me.prefs });
      status.textContent = "Сохранено";
    } catch (err) {
      status.className = "error prefs-status";
      status.textContent = err.message;
    }
  }

  function renderEngine(engine) {
    for (const tab of tabs.children) {
      const active = tab.dataset.engine === engine;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    content.setAttribute("aria-labelledby", "my-general-tab-" + engine);
    const list = catalog[engine] || [];
    const pref = me.prefs.defaults[engine] ||= { model: "", effort: "" };
    if (pref.model && !list.some((m) => m.slug === pref.model)) pref.model = "";

    const modelWrap = el("label", "prefs-field");
    modelWrap.append(el("span", "", "Модель по умолчанию"));
    const modelSelect = el("select");
    const defOpt = el("option", "", "По умолчанию сервиса");
    defOpt.value = "";
    modelSelect.append(defOpt, ...list.map((m) => {
      const o = el("option", "", m.name);
      o.value = m.slug;
      return o;
    }));
    modelSelect.value = pref.model;
    const about = el("small", "muted", "");
    modelWrap.append(modelSelect, about);

    const effortWrap = el("label", "prefs-field");
    effortWrap.append(el("span", "", "Уровень рассуждения по умолчанию"));
    const effortSelect = el("select");
    effortWrap.append(effortSelect);

    function syncEffort() {
      const chosen = list.find((m) => m.slug === pref.model) || list[0];
      about.textContent = pref.model && chosen?.about
        ? chosen.about
        : "Используется модель по умолчанию, заданная администратором.";
      const levels = chosen?.efforts || [];
      effortWrap.hidden = !levels.length;
      if (!levels.length) {
        pref.effort = "";
        return;
      }
      const autoOpt = el("option", "", "Авто");
      autoOpt.value = "";
      effortSelect.replaceChildren(...(chosen.auto ? [autoOpt] : []), ...levels.map((l) => {
        const o = el("option", "", l);
        o.value = l;
        return o;
      }));
      if (pref.effort && !levels.includes(pref.effort)) pref.effort = "";
      if (!chosen.auto && !pref.effort) pref.effort = levels[0];
      effortSelect.value = pref.effort;
    }

    modelSelect.onchange = () => {
      pref.model = modelSelect.value;
      syncEffort();
      persist();
    };
    effortSelect.onchange = () => {
      pref.effort = effortSelect.value;
      persist();
    };
    syncEffort();
    content.replaceChildren(modelWrap, effortWrap, status);
  }

  engines.forEach((engine, i) => {
    const button = el("button");
    button.type = "button";
    button.id = "my-general-tab-" + engine;
    button.dataset.engine = engine;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", content.id);
    button.append(engineLabel(engine));
    button.onclick = () => renderEngine(engine);
    button.onkeydown = (event) => {
      const n = engines.length;
      const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      renderEngine(engines[next]);
      tabs.children[next].focus();
    };
    tabs.append(button);
  });
  renderEngine(engines[0]);
  box.replaceChildren(
    el("h4", "", "Модели для новых чатов"),
    el("p", "muted", "Выберите модель и уровень рассуждения, с которыми будут создаваться ваши новые беседы."),
    tabs,
    content,
  );
}

async function openMyNotifications() {
  card = null;
  setSideNavActive("my-notifications-open");
  const panel = el("section", "panel");
  const mainBox = el("section", "disk-stats prefs-section");
  const deviceBox = el("section", "disk-stats prefs-section");
  const status = el("p", "muted prefs-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  panel.append(el("h3", "", "Уведомления"), mainBox, deviceBox);
  $("#card").replaceChildren(panel);
  setLevel("section");
  mainBox.replaceChildren(el("div", "disk-loading", "Загружаем настройки…"));
  const pushHolder = el("div");
  deviceBox.append(el("h4", "", "Уведомления в браузере"), pushHolder);
  showPush(pushHolder);

  try {
    me.prefs = await api("/api/me/prefs");
  } catch (err) {
    mainBox.replaceChildren(el("p", "error", err.message || "Не удалось загрузить настройки."));
    return;
  }

  async function persist() {
    status.className = "muted prefs-status";
    status.textContent = "Сохраняем…";
    try {
      me.prefs = await api("/api/me/prefs", { method: "PUT", json: me.prefs });
      status.textContent = "Сохранено";
    } catch (err) {
      status.className = "error prefs-status";
      status.textContent = err.message;
    }
  }

  const notif = me.prefs.notifications;
  const kinds = el("div", "notif-kinds");
  const makeCheck = (title, about, key) => {
    const option = el("div", "option");
    const label = el("label", "check");
    const input = el("input");
    input.type = "checkbox";
    input.checked = !!notif[key];
    input.onchange = () => {
      notif[key] = input.checked;
      if (key === "enabled") kinds.hidden = !notif.enabled;
      persist();
    };
    label.append(input, title);
    option.append(label);
    if (about) option.append(el("div", "muted", about));
    return option;
  };

  kinds.append(
    el("p", "muted", "Какие уведомления отправлять (в браузер и Telegram):"),
    makeCheck("Готовые ответы ИИ", "Когда модель закончила ответ, а вкладка закрыта или свёрнута.", "reply_ready"),
    makeCheck("Ошибки и исчерпание лимита", "Если ответ прервался из-за ошибки или закончился лимит сети.", "errors"),
    makeCheck("Предупреждения о хранилище", "Когда закончилось выделенное место в хранилище.", "limits"),
  );
  kinds.hidden = !notif.enabled;

  mainBox.replaceChildren(
    el("h4", "", "Настройки уведомлений"),
    makeCheck("Включить уведомления", "Общий переключатель уведомлений для вашего аккаунта.", "enabled"),
    kinds,
    status,
  );
}

function openMyLimits() {
  card = null;
  setSideNavActive("my-limits-open");
  const panel = el("section", "panel");
  const section = el("section", "disk-stats");
  const content = el("div");
  const option = el("div", "option");
  const uid = me.id;
  const label = checkbox(CHAT_LIMIT_DISPLAY, me.show_chat_limits !== false, async (checked) => {
    input.disabled = true;
    error.hidden = true;
    try {
      const saved = await api("/api/me/chat-limit-display", {
        method: "PUT", json: { show_chat_limits: checked },
      });
      if (me?.id === uid) {
        meRefreshGen++;
        me.show_chat_limits = saved.show_chat_limits;
        input.checked = saved.show_chat_limits;
        showLimits();
      }
    } catch (err) {
      input.checked = me?.show_chat_limits !== false;
      error.textContent = err.message;
      error.hidden = false;
    } finally {
      input.disabled = false;
    }
  });
  const input = label.firstChild;
  const error = el("div", "error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  option.append(label, error);
  section.append(el("h4", "", "Ваши лимиты ИИ"), content);
  panel.append(el("h3", "", "Использование и лимиты"), option, section);
  $("#card").replaceChildren(panel);
  setLevel("section");
  return loadStats(content, "/api/me/limits", myLimitTabs, "Загружаем лимиты…", "Не удалось получить лимиты.");
}

function openMyStorage() {
  card = null;
  setSideNavActive("my-storage-open");
  const panel = el("section", "panel");
  const section = el("section", "disk-stats");
  const content = el("div");
  section.append(el("h4", "", "Занятое место по типам данных"), content);
  panel.append(el("h3", "", "Хранилище"), section);
  $("#card").replaceChildren(panel);
  setLevel("section");
  return loadStats(content, "/api/me/storage", (data) => {
    const group = el("div");
    const note = data.quota
      ? `Выделено ${size(data.quota)} · Занято ${size(data.used)} · Свободно ${size(data.free)}.`
      : `Всего занято ${size(data.used)}. Лимит хранилища не ограничен.`;
    group.append(myStorageChart(data), el("p", "muted", note));
    return group;
  }, "Считаем занятое место…", "Не удалось получить данные о хранилище.");
}

function openMyTelegram() {
  card = null;
  setSideNavActive("my-telegram-open");
  const panel = el("section", "panel");
  const section = el("section", "disk-stats");
  const body = el("div", "tg-panel");
  section.append(el("h4", "", "Подключение Telegram"), body);
  panel.append(el("h3", "", "Телеграмм"), section);
  $("#card").replaceChildren(panel);
  setLevel("section");
  showTg(body);
}

if ($("#my-general-open")) $("#my-general-open").onclick = openMyGeneral;
if ($("#my-notifications-open")) $("#my-notifications-open").onclick = openMyNotifications;
if ($("#my-limits-open")) $("#my-limits-open").onclick = openMyLimits;
if ($("#my-storage-open")) $("#my-storage-open").onclick = openMyStorage;
if ($("#my-telegram-open")) $("#my-telegram-open").onclick = openMyTelegram;

const ENGINE_STATUS = {
  available: "Доступна",
  limited: "Доступна, лимит исчерпан",
  login: "Нужен вход",
  missing: "Не установлена",
  error: "Недоступна",
  checking: "Проверяется",
  installing: "Устанавливается",
  updating: "Обновляется",
  install_error: "Ошибка установки",
  authorizing: "Выполняется вход",
  signing_out: "Выполняется выход",
};

const engineInstallWatchers = new Set();
const engineLoginWatchers = new Set();
const engineLoginDetails = new Map();
const engineLogouts = new Set();
const engineChecks = new Map();
const engineCheckErrors = new Map();
let engineRefreshSequence = 0;

async function refreshEngineSettings() {
  const sequence = ++engineRefreshSequence;
  const items = await api("/api/engines");
  if (sequence !== engineRefreshSequence) return;
  const section = document.querySelector(".general-settings .engine-settings");
  // Update only this block: never discard unsaved general settings while polling.
  if (section) section.replaceWith(engineSettings(items, section.modelField));
}

function checkEngineSettings(engine) {
  if (engineChecks.has(engine)) return engineChecks.get(engine);
  engineCheckErrors.delete(engine);
  const task = Promise.resolve().then(async () => {
    try {
      // This runs discovery, CLI auth status and a probe; GET alone is only a snapshot.
      await api(`/api/engines/${engine}/check`, { method: "POST" });
    } catch (err) {
      engineCheckErrors.set(engine, err.message || "Не удалось проверить сеть");
    } finally {
      engineChecks.delete(engine);
      try { await refreshEngineSettings(); } catch { /* Settings may have been closed/offline. */ }
    }
  });
  engineChecks.set(engine, task);
  return task;
}

async function syncModelsAfterEngineChange() {
  models = await api("/api/models");
  if (typeof current !== "undefined" && current && typeof showHeader === "function") showHeader();
  await refreshMe(false);
}

function startEngineChecks(items) {
  // Independent requests: a slow provider must not delay the other provider's result.
  const tasks = [];
  for (const item of items) {
    if (!item.installing) tasks.push(checkEngineSettings(item.engine));
  }
  Promise.all(tasks).then(syncModelsAfterEngineChange).catch(() => {});
}

async function waitEngineInstall(engine) {
  if (engineInstallWatchers.has(engine)) return;
  engineInstallWatchers.add(engine);
  try {
    for (let attempt = 0; attempt < 600; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      let install;
      try {
        install = await api(`/api/engines/${engine}/install`);
        if (install.running) await refreshEngineSettings();
      } catch { continue; }
      if (!install.running) {
        const checked = checkEngineSettings(engine);
        await refreshEngineSettings();
        await checked;
        await syncModelsAfterEngineChange();
        return;
      }
    }
  } catch { /* A lost connection must not leave a rejected background task. */ }
  finally { engineInstallWatchers.delete(engine); }
}

async function installEngine(item, button) {
  if (!confirm(`Установить ${item.name}? Будет выполнен официальный установщик ${item.install_url} от пользователя сервиса, без sudo.`)) return;
  button.disabled = true;
  button.textContent = "Запускаем установку…";
  try {
    await api(`/api/engines/${item.engine}/install`, { method: "POST" });
    await refreshEngineSettings();
    waitEngineInstall(item.engine);
  } catch (err) {
    alert(err.message);
    button.disabled = false;
    button.textContent = "Повторить установку";
  }
}

async function updateEngine(item, button) {
  const fromTo = item.version && item.latest_version ? ` (${item.version} → ${item.latest_version})` : "";
  if (!confirm(`Обновить ${item.name}${fromTo}? Будет запущен официальный установщик от пользователя сервиса.`)) return;
  button.disabled = true;
  button.textContent = "Обновляем…";
  try {
    await api(`/api/engines/${item.engine}/update`, { method: "POST" });
    await refreshEngineSettings();
    waitEngineInstall(item.engine);
  } catch (err) {
    alert(err.message);
    button.disabled = false;
    button.textContent = "Обновить";
  }
}

async function waitEngineLogin(engine) {
  if (engineLoginWatchers.has(engine)) return;
  engineLoginWatchers.add(engine);
  try {
    for (let attempt = 0; attempt < 450; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      let login;
      try { login = await api(`/api/engines/${engine}/login`); } catch { continue; }
      if (login.running) {
        const previous = engineLoginDetails.get(engine);
        engineLoginDetails.set(engine, login);
        if (previous?.device_code !== login.device_code || previous?.url !== login.url) {
          await refreshEngineSettings();
        }
        continue;
      }
      engineLoginDetails.delete(engine);
      const checked = checkEngineSettings(engine);
      await refreshEngineSettings();
      await checked;
      if (login.complete) {
        alert("Вход завершён");
        await syncModelsAfterEngineChange();
      } else if (login.error) {
        alert(login.error);
      }
      return;
    }
  } catch { /* Recover via a fresh check when settings are opened again. */ }
  finally { engineLoginWatchers.delete(engine); }
}

async function loginEngine(engine) {
  // Окно надо создать прямо в обработчике клика, иначе браузер заблокирует его после await.
  const authTab = engine === "codex" ? null : window.open("about:blank", "_blank");
  let login;
  try { login = await api(`/api/engines/${engine}/login`, { method: "POST" }); }
  catch (err) { authTab?.close(); alert(err.message); return; }
  engineLoginDetails.set(engine, login);
  await refreshEngineSettings();
  if (login.url) {
    if (authTab) authTab.location = login.url;
  } else authTab?.close();
  if (login.needs_code) {
    const code = prompt(`После входа ${NAME[engine] || engine} покажет код. Вставьте его сюда:`);
    if (code) {
      try { await api(`/api/engines/${engine}/login/code`, { method: "POST", json: { code } }); }
      catch (err) { alert(err.message); return; }
    }
  }
  waitEngineLogin(engine);
  await refreshEngineSettings();
}

async function logoutEngine(engine, button) {
  if (engineLogouts.has(engine)) return;
  engineLogouts.add(engine);
  button.disabled = true;
  button.textContent = "Выходим…";
  try {
    await api(`/api/engines/${engine}/logout`, { method: "POST" });
    engineLoginDetails.delete(engine);
    engineCheckErrors.delete(engine);
  } catch (err) {
    alert(err.message);
    return;
  } finally {
    engineLogouts.delete(engine);
    button.disabled = false;
    button.textContent = "Выйти из аккаунта";
    await refreshEngineSettings().catch(() => {});
  }
  await syncModelsAfterEngineChange().catch((err) => alert(err.message));
}

let settingsEngineTab = null;

function engineStateCard(item) {
  const row = el("div", `engine-state ${item.state}`);
  row.dataset.engine = item.engine;
  const busy = item.installing || item.updating || ["authorizing", "checking", "signing_out", "updating"].includes(item.state);

  const head = el("div", "engine-head");
  const title = el("strong", "", item.name);
  const badge = el("span", "state", ENGINE_STATUS[item.state] || item.state);
  head.append(title, badge);
  row.append(head);

  if (item.message) row.append(el("p", "muted engine-msg", item.message));

  if (item.installed && item.update_available && !busy && !item.verification_failed) {
    const banner = el("div", "engine-update-banner");
    const info = el("div", "engine-update-text");
    info.append(el("strong", "", "Доступно обновление"),
      el("span", "engine-ver", `${item.version} → ${item.latest_version}`));
    const upd = el("button", "primary", "Обновить");
    upd.type = "button";
    upd.onclick = () => updateEngine(item, upd);
    banner.append(info, upd);
    row.append(banner);
  } else if (item.installed && item.version) {
    const verText = !busy && item.latest_version ? `Версия CLI: v${item.version} · актуальная` : `Версия CLI: v${item.version}`;
    row.append(el("div", "engine-ver-line muted", verText));
  }
  if (item.update_error && !busy) {
    row.append(el("small", "error", item.update_error));
  }

  const actions = el("div", "actions engine-actions");
  if (!item.installed && !busy && !item.verification_failed) {
    const install = el("button", "primary", item.install_error ? "Повторить установку" : "Установить");
    install.type = "button";
    install.onclick = () => installEngine(item, install);
    actions.append(install);
  }
  if (item.login && item.installed && !busy && !item.verification_failed) {
    const login = el("button", "primary", "Авторизоваться");
    login.type = "button";
    login.onclick = async () => {
      if (item.engine === "codex") {
        login.disabled = true;
        login.textContent = "Получаем код…";
      }
      try { await loginEngine(item.engine); }
      finally { login.disabled = false; login.textContent = "Авторизоваться"; }
    };
    actions.append(login);
  } else if (item.authorized && item.installed && !busy && !item.verification_failed) {
    const logout = el("button", "", "Выйти из аккаунта");
    logout.type = "button";
    logout.onclick = () => logoutEngine(item.engine, logout);
    actions.append(logout);
  }
  if (!busy || item.state === "authorizing") {
    const check = el("button", "", "Проверить");
    check.type = "button";
    check.onclick = async () => {
      check.disabled = true;
      try {
        const checked = checkEngineSettings(item.engine);
        await refreshEngineSettings();
        await checked;
        await syncModelsAfterEngineChange();
      }
      catch (err) { alert(err.message); check.disabled = false; }
    };
    actions.append(check);
  }
  if (item.installing || item.updating) waitEngineInstall(item.engine);
  if (item.state === "authorizing") {
    const details = engineLoginDetails.get(item.engine);
    if (item.engine === "codex") {
      const device = el("div", "engine-device-auth");
      device.append(el("small", "muted", details?.device_code
        ? "Скопируйте одноразовый код и введите его на странице входа ChatGPT:"
        : "Получаем одноразовый код входа…"));
      if (details?.device_code) {
        device.append(el("code", "engine-device-code", details.device_code));
        const copy = el("button", "", "Скопировать код");
        copy.type = "button";
        copy.onclick = async () => {
          try { await copyText(details.device_code); copy.textContent = "Скопировано"; }
          catch (err) { alert(err.message); }
        };
        device.append(copy);
        if (details.url) {
          const open = el("button", "primary", "Перейти на страницу входа ChatGPT");
          open.type = "button";
          open.onclick = () => window.open(details.url, "_blank", "noopener,noreferrer");
          device.append(open);
        }
      }
      row.append(device);
    } else if (details?.url) {
      const device = el("div", "engine-device-auth");
      const link = el("a", "", `Перейти на страницу входа ${NAME[item.engine] || item.name}`);
      link.href = details.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      device.append(link);
      row.append(device);
    }
    if (item.engine !== "codex") {
      const resume = el("button", "", "Открыть вход");
      resume.type = "button";
      resume.onclick = () => loginEngine(item.engine);
      actions.append(resume);
    }
    waitEngineLogin(item.engine);
  }
  if (actions.children.length) row.append(actions);
  return row;
}

function engineSettings(items, modelField) {
  const section = el("section", "engine-settings");
  section.modelField = modelField;
  function showEngine(panel, item) {
    panel.replaceChildren(engineStateCard(item));
    if (item.authorized && !item.verification_failed && !["checking", "signing_out", "authorizing",
        "installing", "updating"].includes(item.state) && modelField) {
      panel.append(modelField(item));
    }
  }
  section.append(el("h4", "", "Нейросети"),
    el("p", "muted", "Подключённые аккаунты общие для всех участников. При открытии проверяются статус и обновления CLI."));
  const prepared = items.map((raw) => {
    let item = raw;
    if (engineLogouts.has(item.engine)) {
      item = {...item, state: "signing_out", message: "Выполняется выход из аккаунта на сервере"};
    } else if (!item.installing && !item.updating && !["authorizing", "signing_out", "updating"].includes(item.state)) {
      if (engineChecks.has(item.engine)) item = {...item, state: "checking", login: false, message: "Проверяем состояние и обновления…"};
      else if (engineCheckErrors.has(item.engine)) item = {...item, state: "error", login: false,
        verification_failed: true, message: engineCheckErrors.get(item.engine)};
    }
    return item;
  });
  if (!prepared.length) return section;
  // Запускаем фоновый поллинг для любых сетей, где идёт установка/обновление/вход, даже на неактивной вкладке.
  for (const item of prepared) {
    if (item.installing || item.updating) waitEngineInstall(item.engine);
    if (item.state === "authorizing") waitEngineLogin(item.engine);
  }
  if (prepared.length === 1) {
    showEngine(section, prepared[0]);
    return section;
  }
  if (!settingsEngineTab || !prepared.some((x) => x.engine === settingsEngineTab)) {
    settingsEngineTab = prepared[0].engine;
  }
  const tabs = el("div", "limit-tabs engine-tabs");
  tabs.setAttribute?.("role", "tablist");
  tabs.setAttribute?.("aria-label", "Нейросети");
  const panel = el("div", "engine-tab-panel");
  panel.id = "engine-settings-panel";
  panel.setAttribute?.("role", "tabpanel");

  const select = (engine) => {
    settingsEngineTab = engine;
    for (const tab of tabs.children) {
      const active = tab.dataset?.engine === engine;
      tab.setAttribute?.("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    panel.setAttribute?.("aria-labelledby", "engine-settings-tab-" + engine);
    const chosen = prepared.find((x) => x.engine === engine) || prepared[0];
    showEngine(panel, chosen);
  };

  prepared.forEach((item, i) => {
    const b = el("button", "engine-tab");
    b.type = "button";
    b.id = "engine-settings-tab-" + item.engine;
    if (b.dataset) b.dataset.engine = item.engine;
    else b.dataset = { engine: item.engine };
    b.setAttribute?.("role", "tab");
    b.setAttribute?.("aria-controls", panel.id);
    b.append(typeof engineLabel === "function" ? engineLabel(item.engine) : el("span", "", item.name));
    const dotKind = item.update_available ? "update"
      : item.state === "available" ? "ok"
      : ["login", "error", "install_error"].includes(item.state) ? "err"
      : "";
    if (dotKind) b.append(el("span", `engine-tab-dot ${dotKind}`));
    b.onclick = () => select(item.engine);
    b.onkeydown = (event) => {
      const n = prepared.length;
      const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(prepared[next].engine);
      tabs.children[next].focus?.();
    };
    tabs.append(b);
  });
  select(settingsEngineTab);
  section.append(tabs, panel);
  return section;
}

const AUTOUPDATE_DAYS = [
  ["mon", "Пн"],
  ["tue", "Вт"],
  ["wed", "Ср"],
  ["thu", "Чт"],
  ["fri", "Пт"],
  ["sat", "Сб"],
  ["sun", "Вс"],
];

function limitRefreshField(item, param, value, onChange) {
  const conf = JSON.parse(JSON.stringify(value));
  const card = el("div", "setting engine-default limit-refresh");
  const label = el("label", "check");
  const toggle = el("input");
  toggle.type = "checkbox";
  toggle.checked = conf.enabled;
  label.append(toggle, el("span", "setting-name", "Автообновление лимитов"));
  const body = el("div", "refresh-body");
  const mode = el("select");
  mode.setAttribute("aria-label", "Как обновлять лимиты");
  for (const [key, name] of [["interval", "Каждые 5 часов"], ["daily", "Ежедневно"], ["weekly", "Еженедельно"]]) {
    const option = el("option", "", name);
    option.value = key;
    mode.append(option);
  }
  mode.value = conf.mode;
  const hint = el("small", "muted");
  const calendar = el("div", "refresh-body");
  const days = el("div", "autoupdate-grid autoupdate-days");
  const slots = el("div", "refresh-slots");
  const editor = el("div", "refresh-editor");
  const time = el("input");
  time.type = "time";
  time.setAttribute("aria-label", "Время обновления");
  const add = el("button", "", "Добавить");
  add.type = "button";
  const status = el("small", "muted");
  status.setAttribute("aria-live", "polite");
  editor.append(time, add);
  calendar.append(days, editor, slots);
  body.append(mode, hint, calendar, el("small", "muted", param.about), status);
  card.append(label, body);

  let day = AUTOUPDATE_DAYS.find(([key]) => conf.weekly[key]?.length)?.[0] || "mon";
  const weekly = () => conf.mode === "weekly";
  const values = () => weekly() ? conf.weekly[day] || [] : conf.daily;
  function showSlots() {
    if (!time.disabled) time.value = serverHour(Date.now() + 3600000);
    days.hidden = !weekly();
    for (const button of days.children) {
      const active = button.dataset.day === day;
      button.setAttribute("aria-pressed", String(active));
      button.classList.toggle("on", active);
      button.classList.toggle("scheduled", !!conf.weekly[button.dataset.day]?.length);
    }
    slots.replaceChildren();
    if (!values().length) slots.append(el("small", "muted", "Время пока не добавлено"));
    for (const slot of values()) {
      const remove = el("button", "", slot + "  ×");
      remove.type = "button";
      remove.setAttribute("aria-label", "Убрать " + slot);
      remove.onclick = () => setTimes(values().filter(t => t !== slot));
      slots.append(remove);
    }
    add.disabled = !time.value || values().includes(time.value);
  }
  function setTimes(times) {
    if (!weekly()) conf.daily = times;
    else if (times.length) conf.weekly[day] = times;
    else delete conf.weekly[day];
    sync();
  }
  for (const [key, title] of AUTOUPDATE_DAYS) {
    const button = el("button", "autoupdate-chip", title);
    button.type = "button";
    button.dataset.day = key;
    button.onclick = () => { day = key; showSlots(); };
    days.append(button);
  }
  time.oninput = () => { add.disabled = !time.value || values().includes(time.value); };
  time.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); add.click(); } };
  add.onclick = () => setTimes([...values(), time.value].sort());
  function sync() {
    conf.enabled = toggle.checked;
    conf.mode = mode.value;
    body.hidden = !conf.enabled;
    calendar.hidden = conf.mode === "interval";
    time.disabled = body.hidden || calendar.hidden;
    hint.textContent = calendar.hidden
      ? "После сохранения отправим «Привет». Первый повтор — при сбросе лимита, затем каждые 5 ч 1 мин."
      : "Время сервера" + (item.refresh?.zone ? " (" + item.refresh.zone + ")" : "") +
        ". При создании сессии отправим «Привет».";
    showSlots();
    conf.weekly = Object.fromEntries(AUTOUPDATE_DAYS.flatMap(([key]) =>
      conf.weekly[key] ? [[key, conf.weekly[key]]] : []));
    const dirty = JSON.stringify(conf) !== JSON.stringify(param.value);
    status.hidden = dirty;
    card.classList.toggle("changed", dirty);
    onChange(dirty ? conf : null);
  }
  toggle.onchange = mode.onchange = sync;
  sync();

  function showStatus(state) {
    if (!state || !param.value.enabled) return;
    const lines = [];
    if (state.last_at) lines.push("Последнее обновление — " + state.last_at);
    if (!item.available) lines.push("Ожидаем подключения сети");
    else if (state.running) lines.push("Обновляем…");
    else {
      if (state.error) lines.push(state.error);
      if (state.retry_at) lines.push("Повторная проверка — " + state.retry_at);
      else if (state.next_at) lines.push("Следующий запуск — " + state.next_at);
      else if (!state.error) lines.push("Настраиваем расписание…");
    }
    status.textContent = lines.join(" · ") + (state.zone ? " (" + state.zone + ")" : "");
    if (!item.available) return;
    setTimeout(async () => {
      if (!card.isConnected || card.closest("dialog:not([open])") || body.hidden || status.hidden) return;
      try {
        const items = await api("/api/engines");
        showStatus(items.find(x => x.engine === item.engine)?.refresh);
      } catch { /* При повторном открытии получим актуальное состояние. */ }
    }, state.running || !state.next_at && !state.error ? 3000 : 60000);
  }
  showStatus(item.refresh);
  return card;
}

function formatAutoUpdate(conf) {
  if (!conf?.enabled || !conf.days?.length || !conf.hours?.length) return "";
  const dayLabels = AUTOUPDATE_DAYS.filter(([k]) => conf.days.includes(k)).map(([, label]) => label);
  const hourLabels = [...conf.hours].sort((a, b) => a - b).map((h) => `${String(h).padStart(2, "0")}:00`);
  return `${dayLabels.join(", ")} · ${hourLabels.join(", ")}`;
}

let autoUpdateState = null;

function openAutoUpdateDialog(param, onSaved, onCancel) {
  const currentConf = param.value;
  const archiving = param.name === "chat_archive";
  const dialog = $("#autoupdate-dialog");
  if (!dialog) return;
  const days = new Set(currentConf?.days || []);
  const hours = new Set((currentConf?.hours || []).map(Number));
  autoUpdateState = { name: param.name, days, hours, saved: false, onSaved, onCancel };
  $("#autoupdate-dialog-title").textContent = param.title;
  const zone = me?.server_time?.label;
  $("#autoupdate-about").textContent = param.about + (zone ? ` Время сервера (${zone}).` : " Время сервера.");
  $("#archive-age-row").hidden = !archiving;
  const age = $("#archive-age");
  age.disabled = !archiving;
  age.required = archiving;
  age.value = currentConf?.inactive_days ?? 30;

  const errEl = $("#autoupdate-error");
  const saveBtn = $("#autoupdate-save");
  const sync = () => {
    const valid = days.size > 0 && hours.size > 0;
    if (saveBtn) saveBtn.disabled = !valid;
    if (errEl) { errEl.textContent = ""; errEl.hidden = true; }
  };

  const daysBox = $("#autoupdate-days");
  daysBox.replaceChildren(...AUTOUPDATE_DAYS.map(([key, label]) => {
    const b = el("button", "autoupdate-chip" + (days.has(key) ? " on" : ""), label);
    b.type = "button";
    b.dataset.day = key;
    b.setAttribute("aria-pressed", String(days.has(key)));
    b.onclick = () => {
      if (days.has(key)) days.delete(key); else days.add(key);
      b.classList.toggle("on", days.has(key));
      b.setAttribute("aria-pressed", String(days.has(key)));
      sync();
    };
    return b;
  }));

  const hoursBox = $("#autoupdate-hours");
  hoursBox.replaceChildren(...Array.from({ length: 24 }, (_, h) => {
    const b = el("button", "autoupdate-chip" + (hours.has(h) ? " on" : ""), `${String(h).padStart(2, "0")}:00`);
    b.type = "button";
    b.dataset.hour = String(h);
    b.setAttribute("aria-pressed", String(hours.has(h)));
    b.onclick = () => {
      if (hours.has(h)) hours.delete(h); else hours.add(h);
      b.classList.toggle("on", hours.has(h));
      b.setAttribute("aria-pressed", String(hours.has(h)));
      sync();
    };
    return b;
  }));

  sync();
  if (!dialog.open) dialog.showModal();
}

$("#autoupdate-dialog")?.addEventListener?.("close", () => {
  const st = autoUpdateState;
  autoUpdateState = null;
  if (st && !st.saved) st.onCancel?.();
});

if ($("#autoupdate-cancel")) $("#autoupdate-cancel").onclick = () => $("#autoupdate-dialog")?.close();

if ($("#autoupdate-form")) $("#autoupdate-form").onsubmit = async (e) => {
  e.preventDefault();
  const st = autoUpdateState;
  if (!st) return;
  const errEl = $("#autoupdate-error");
  const saveBtn = $("#autoupdate-save");
  const days = AUTOUPDATE_DAYS.map(([k]) => k).filter((k) => st.days.has(k));
  const hours = [...st.hours].sort((a, b) => a - b);
  if (!days.length || !hours.length) {
    if (errEl) { errEl.textContent = "Выберите хотя бы один день недели и один час"; errEl.hidden = false; }
    return;
  }
  if (saveBtn) saveBtn.disabled = true;
  if (errEl) { errEl.textContent = ""; errEl.hidden = true; }
  try {
    const schedule = { enabled: true, days, hours };
    if (st.name === "chat_archive") schedule.inactive_days = Number($("#archive-age").value);
    await api("/api/settings", { method: "PUT", json: { [st.name]: schedule } });
    st.saved = true;
    $("#autoupdate-dialog")?.close();
    st.onSaved?.();
  } catch (err) {
    if (errEl) { errEl.textContent = err.message || "Не удалось сохранить расписание"; errEl.hidden = false; }
    if (saveBtn) saveBtn.disabled = false;
  }
};

function autoUpdateSection(param) {
  const conf = param.value || { enabled: false, days: [], hours: [] };
  const section = el("section", "autoupdate-section");
  const head = el("div", "autoupdate-head");
  const label = el("label", "check autoupdate-check");
  const input = el("input");
  input.type = "checkbox";
  input.id = param.name === "chat_archive" ? "archive-toggle" : "autoupdate-toggle";
  input.checked = !!conf.enabled;
  label.append(input, param.title || "Автообновление");
  head.append(label);
  if (conf.enabled) {
    const edit = el("button", "", "Изменить расписание");
    edit.type = "button";
    edit.onclick = () => openAutoUpdateDialog(param, () => openGeneral(), null);
    head.append(edit);
  }
  input.onchange = async () => {
    if (input.checked) {
      openAutoUpdateDialog(param, () => openGeneral(), () => { input.checked = !!conf.enabled; });
      return;
    }
    input.disabled = true;
    try {
      await api("/api/settings", {
        method: "PUT",
        json: { [param.name]: { ...conf, enabled: false } },
      });
      await openGeneral();
    } catch (err) {
      input.checked = true;
      input.disabled = false;
      alert(err.message);
    }
  };
  section.append(head);
  const schedule = formatAutoUpdate(conf);
  const ageLabel = conf.inactive_days ? ` · Дней без обращений — ${conf.inactive_days}` : "";
  section.append(el("small", "muted", schedule ? schedule + ageLabel : (param.about || "")));
  return section;
}

// Общие настройки сервиса (data/settings.json). Форма строится по списку с сервера
// и компактно группируется по тематическим карточкам.
async function openGeneral(checkEngines = true) {
  let list, engineStates;
  try { [list, engineStates] = await Promise.all([api("/api/settings"), api("/api/engines")]); }
  catch (e) { alert(e.message); return; }
  if (checkEngines) startEngineChecks(engineStates);
  card = null;
  document.querySelectorAll(".account-nav button, .admin-nav button, #users-list button").forEach((b) => b.classList.toggle("active", b.id === "general-open"));
  const form = el("form", "general-settings");
  const autoParam = list.find((p) => p.type === "auto_update");
  const archiveParam = list.find((p) => p.type === "chat_archive");
  form.append(el("h3", "", "Настройки системы"),
    el("p", "muted", "Хранятся в data/settings.json и применяются сразу, без перезапуска."));
  const changed = {};
  const rows = [];  // [строка, параметр] — для показа по условию shown_if
  const byName = new Map();
  const valueOf = (name) => changed[name] ?? list.find((x) => x.name === name)?.value;
  const showDependent = () => rows.forEach(([row, p]) => {
    if (p.shown_if) row.hidden = !(valueOf(p.shown_if.name) || []).includes(p.shown_if.value);
  });
  const bar = el("div", "save-bar");
  bar.append(el("button", "primary", "Сохранить"));
  bar.hidden = true;

  for (const p of list) {
    if (p.type === "auto_update" || p.type === "chat_archive" || p.type === "limit_refresh" ||
        ["claude_model", "codex_model", "agy_model"].includes(p.name)) continue;
    const row = el("label", "setting");
    row.title = p.name;  // техническое имя — в подсказке, на экране русское название
    let input;
    if (p.type === "list") {
      // Несколько значений: нажатие включает и выключает галочку справа.
      const picked = new Set(p.value);
      row.className = "setting setting-list";
      const box = el("div", "toggles");
      for (const c of p.choices) {
        const b = el("button", "toggle" + (picked.has(c.value) ? " on" : ""));
        b.type = "button";
        b.setAttribute("aria-pressed", String(picked.has(c.value)));
        b.append(el("span", "", c.label), el("span", "tick"));
        b.querySelector(".tick").innerHTML = '<svg width="18" height="18"><use href="#i-check"/></svg>';
        b.onclick = () => {
          if (picked.has(c.value)) picked.delete(c.value); else picked.add(c.value);
          b.classList.toggle("on", picked.has(c.value));
          b.setAttribute("aria-pressed", String(picked.has(c.value)));
          const now = p.choices.map((x) => x.value).filter((v) => picked.has(v));
          if (JSON.stringify(now) !== JSON.stringify(p.value)) changed[p.name] = now;
          else delete changed[p.name];
          row.classList.toggle("changed", p.name in changed);
          bar.hidden = !Object.keys(changed).length;
          showDependent();
        };
        box.append(b);
      }
      row.append(el("span", "setting-name", p.title), box);
      if (p.about) row.append(el("small", "muted", p.about));
      rows.push([row, p]);
      byName.set(p.name, row);
      continue;
    }
    if (p.choices.length) {
      // Только определённые значения — выбор из списка.
      input = el("select");
      input.append(...p.choices.map((c) => { const o = el("option", "", c.label); o.value = c.value; return o; }));
    } else {
      input = el("input");
      input.type = p.secret ? "password" : p.type === "int" ? "number" : "text";
      if (p.type === "int") { input.min = "0"; input.step = "1"; }
      input.autocomplete = "off";
      input.spellcheck = false;
    }
    input.value = p.value;
    input.oninput = input.onchange = () => {
      if (input.value !== String(p.value)) changed[p.name] = input.value;
      else delete changed[p.name];
      row.classList.toggle("changed", p.name in changed);
      bar.hidden = !Object.keys(changed).length;
    };
    row.append(el("span", "setting-name", p.title), input);
    if (p.about) row.append(el("small", "muted", p.about));
    if (p.shown_if) row.classList.add("dependent");
    rows.push([row, p]);
    byName.set(p.name, row);
  }

  const placed = new Set();
  const take = (names) => names.filter((n) => byName.has(n)).map((n) => { placed.add(n); return byName.get(n); });
  const makeCard = (title, nodes, gridClass = "") => {
    const cardBox = el("section", "settings-card");
    if (title) cardBox.append(el("h4", "", title));
    if (gridClass) {
      const grid = el("div", `settings-grid ${gridClass}`);
      grid.append(...nodes);
      cardBox.append(grid);
    } else {
      cardBox.append(...nodes);
    }
    return cardBox;
  };

  // 1. Обновление системы (автообновление + ожидание ответов)
  const updateNodes = [];
  if (autoParam) updateNodes.push(autoUpdateSection(autoParam));
  updateNodes.push(...take(["update_wait"]));
  if (updateNodes.length) form.append(makeCard("Обновление системы", updateNodes));

  // 2. Нейросети и обновления CLI (прямой потомок form с классом engine-settings)
  function modelField(item) {
    const name = item.engine + "_model";
    const row = el("label", "setting engine-default");
    row.append(el("span", "setting-name", "Модель по умолчанию"));
    const catalog = item.catalog || [];
    if (!catalog.length) {
      row.append(el("small", "muted", "Не удалось получить модели. Нажмите «Проверить»."));
      return row;
    }
    const select = el("select");
    const add = (value, label) => {
      const option = el("option", "", label);
      option.value = value;
      select.append(option);
      return option;
    };
    const value = valueOf(name);
    if (item.engine !== "claude") add("", "Первая в каталоге " + item.name);
    if (value && !catalog.some(m => m.slug === value)) add(value, value + " (недоступна)").disabled = true;
    for (const model of catalog) add(model.slug, model.name);
    select.value = value;
    row.classList.toggle("changed", name in changed);
    select.onchange = () => {
      if (select.value === list.find(p => p.name === name).value) delete changed[name];
      else changed[name] = select.value;
      row.classList.toggle("changed", name in changed);
      bar.hidden = !Object.keys(changed).length;
    };
    row.append(select);
    return row;
  }
  form.append(engineSettings(engineStates, item => {
    const model = modelField(item);
    const param = list.find(p => p.name === item.engine + "_limit_refresh");
    if (!param) return model;
    const fields = el("div");
    fields.append(model, limitRefreshField(item, param, valueOf(param.name), value => {
      if (value) changed[param.name] = value;
      else delete changed[param.name];
      bar.hidden = !Object.keys(changed).length;
    }));
    return fields;
  }));

  // 4. Беседы и лимиты
  const chatNodes = take(["timeout", "compact_mb", "usage_refresh"]);
  if (chatNodes.length || archiveParam) {
    const chatCard = makeCard("Беседы и лимиты", chatNodes, "cols-3");
    if (archiveParam) chatCard.append(autoUpdateSection(archiveParam));
    form.append(chatCard);
  }

  // 5. Голосовые и Telegram
  const voiceNodes = take(["stt_model", "stt_lang"]);
  const tgNodes = take(["tg_token"]);
  if (voiceNodes.length || tgNodes.length) {
    const mediaCard = el("section", "settings-card");
    mediaCard.append(el("h4", "", "Голосовые и Telegram"));
    if (voiceNodes.length) {
      const grid = el("div", "settings-grid cols-2");
      grid.append(...voiceNodes);
      mediaCard.append(grid);
    }
    if (tgNodes.length) mediaCard.append(...tgNodes);
    form.append(mediaCard);
  }

  // 6. Любые прочие параметры
  const extraNodes = [...byName.entries()].filter(([name]) => !placed.has(name)).map(([, row]) => row);
  if (extraNodes.length) form.append(makeCard("Дополнительно", extraNodes));

  showDependent();
  form.append(bar);
  form.onsubmit = async (e) => {
    e.preventDefault();
    try { await api("/api/settings", { method: "PUT", json: changed }); } catch (err) { alert(err.message); return; }
    await openGeneral(false);  // Перечитать настройки без дополнительных пробных сообщений всем сетям.
    refreshMe();  // могли поменяться сети или бот Telegram
  };
  $("#card").replaceChildren(form);
  setLevel("section");
}

$("#general-open").onclick = openGeneral;

// Одна общая папка скиллов для всех нейросетей сайта.
let siteSkillsOpenGeneration = 0;
async function openSiteSkills() {
  const generation = ++siteSkillsOpenGeneration;
  card = null;
  document.querySelectorAll(".account-nav button, .admin-nav button, #users-list button").forEach((b) => b.classList.toggle("active", b.id === "skills-open"));
  const form = el("form", "site-skills");
  const intro = el("p", "muted", "Общие инструкции, скрипты и шаблоны для всех нейросетей сайта.");
  const list = el("div", "site-skills-list");
  list.append(el("p", "muted", "Загрузка скиллов…"));
  const actions = el("div", "site-skills-actions");
  const add = el("button", "primary", "Добавить скилл");
  add.type = "button";
  add.disabled = true;
  const save = el("button", "", "Сохранить выбор");
  save.type = "submit";
  save.hidden = true;
  const upload = el("input");
  upload.type = "file";
  upload.accept = ".md,.zip";
  upload.hidden = true;
  const notice = el("p", "muted site-skills-notice");
  notice.setAttribute("role", "status");
  notice.setAttribute("aria-live", "polite");
  actions.append(add, save);
  form.append(el("h3", "", "Скиллы сайта"), intro, list, actions, upload,
    el("p", "muted", "Загрузите SKILL.md или ZIP одного скилла со скриптами и ресурсами, до 5 МБ. Общие скиллы подключаются пользователям, у которых разрешены «Скиллы»."), notice);
  $("#card").replaceChildren(form);
  setLevel("section");
  const live = () => generation === siteSkillsOpenGeneration && document.querySelector("#card .site-skills") === form;
  let on = new Set();
  let loaded = false;
  function render(data, preserve = false) {
    if (!live()) return;
    if (!preserve) on = new Set(Object.keys(data.site));
    if (data.added) on.add(data.added);
    if (data.networks?.length) intro.textContent = "Общие инструкции, скрипты и шаблоны для " + new Intl.ListFormat("ru").format(data.networks) + ". Добавленный скилл хранится в одном экземпляре.";
    list.replaceChildren();
    const all = {...data.account, ...data.site};
    for (const name of Object.keys(all).sort((a,b) => a.localeCompare(b))) {
      const option = el("div", "option");
      if (name in data.account) {
        option.append(checkbox(name, on.has(name), (v) => { if (v) on.add(name); else on.delete(name); }));
      } else {
        option.classList.add("skill-local");
        option.append(el("strong", "", name), el("span", "skill-badge", "Общий скилл"));
      }
      if (all[name]) option.append(el("div", "muted", all[name]));
      list.append(option);
    }
    if (!Object.keys(all).length) list.append(el("p", "muted", "Общих скиллов пока нет. Нажмите «Добавить скилл», чтобы загрузить первый."));
    if (Object.keys(data.account).length) list.append(el("p", "muted", "Отметьте скиллы аккаунта, которые нужно сделать общими, и сохраните выбор."));
    save.hidden = !Object.keys(data.account).length;
    loaded = true;
    add.disabled = false;
  }
  function message(text, error = false) {
    if (!live()) return;
    notice.textContent = text;
    notice.classList.toggle("error", error);
  }
  add.onclick = () => upload.click();
  upload.onchange = async () => {
    const file = upload.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { message("Скилл должен быть не больше 5 МБ.", true); upload.value = ""; return; }
    add.disabled = save.disabled = true;
    message("Добавляем скилл…");
    const body = new FormData();
    body.append("file", file);
    try {
      const data = await api("/api/skills", {method: "POST", body});
      render(data, true);
      message("Скилл «" + data.added + "» добавлен для всех нейросетей сайта.");
    } catch (err) { message(err.message, true); }
    finally { if (live()) { add.disabled = !loaded; save.disabled = false; upload.value = ""; } }
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    add.disabled = save.disabled = true;
    message("Сохраняем…");
    try {
      const data = await api("/api/skills", {method: "PUT", json: [...on]});
      render(data);
      message("Выбор сохранён для всех нейросетей сайта.");
    } catch (err) { message(err.message, true); }
    finally { if (live()) add.disabled = save.disabled = false; }
  };
  try { render(await api("/api/skills")); }
  catch (err) {
    if (!live()) return;
    list.replaceChildren();
    const retry = el("button", "", "Повторить");
    retry.type = "button";
    retry.onclick = openSiteSkills;
    list.append(el("p", "muted", "Не удалось получить список скиллов."), retry);
    message(err.message, true);
  }
}
$("#skills-open").onclick = openSiteSkills;

function userColor(id) {
  return `hsl(${(244 + (id - 1) * 137.508) % 360} 65% 58%)`;
}

function statsChart(parts, total, free, format, limits = false) {
  const chart = el("div", "disk-chart");
  const ring = el("div", "disk-ring");
  const center = el("div", "disk-center");
  center.append(el("strong", "", format(free)), el("span", "", limits ? "осталось" : "свободно"));
  ring.append(center);
  const legend = el("ul", "disk-legend");
  if (limits) {
    legend.classList.add("limit-legend");
    const header = el("li", "muted");
    header.append(el("span"), el("span", "", "Участник"), el("span", "", "Расход"), el("span", "", "Доступно"));
    legend.append(header);
  }
  const stops = [];
  let start = 0;
  for (const part of parts) {
    const end = start + 100 * (part.sector ?? part.value) / total;
    if (end > start) stops.push(`${part.color} ${start}% ${end}%`);
    start = end;
    const item = el("li");
    const dot = el("span", "disk-dot");
    dot.style.backgroundColor = part.color;
    item.append(dot, el("span", "", part.name), el("strong", "", part.value == null ? "—" : format(part.value)));
    if (limits) item.append(el("strong", "", part.left == null ? "—" : format(part.left)));
    legend.append(item);
  }
  ring.style.background = `conic-gradient(${stops.join(", ")})`;
  chart.append(ring, legend);
  return chart;
}

function diskChart(data) {
  const parts = data.users.map((u) => ({ name: u.name, value: u.used, color: userColor(u.id) }))
    .sort((a, b) => b.value - a.value);
  parts.push({ name: "Система и прочее", value: data.other, color: "var(--disk-other)" },
    { name: "Свободно", value: data.free, color: "var(--disk-free)" });
  return statsChart(parts, data.total, data.free, size);
}

function limitChart(title, period) {
  const section = el("section", "limit-window");
  section.append(el("h5", "", title));
  if (!period || period.resets_at * 1000 <= Date.now()) {
    section.append(el("p", "muted", "Нет данных за текущий период."));
    return section;
  }
  const used = Math.round((100 - period.free) * 100) / 100;
  const sum = Math.round(period.users.reduce((n, u) => n + u.used, 0) * 100) / 100;
  // Параллельные запросы могут учитывать один и тот же расход несколько раз.
  const scale = sum > used ? used / sum : 1;
  const parts = period.users.map((u) => ({
    name: u.name, value: u.used, sector: u.used * scale, left: u.left, color: userColor(u.id),
  })).sort((a, b) => b.value - a.value);
  parts.push({ name: "Остаток сети", sector: period.free, left: period.free, color: "var(--disk-free)" });
  section.append(statsChart(parts, 100, period.free, percent, true));
  if (sum > used) section.append(el("p", "muted",
    `Сеть учла ${percent(used)}, по пользователям получилось ${percent(sum)}. Расход запросов мог пересечься. Секторы уменьшены пропорционально.`));
  section.append(el("p", "muted", `Сброс ${when(period.resets_at)} · Данные на ${when(period.seen)}`));
  return section;
}

function limitTabs(data) {
  const engines = Object.keys(data);
  if (!engines.length) return el("p", "muted", "Нет доступных сетей.");
  const tabs = el("div", "limit-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Лимиты сетей");
  const panel = el("div");
  panel.id = "limit-panel";
  panel.setAttribute("role", "tabpanel");
  panel.tabIndex = 0;
  function select(engine) {
    for (const tab of tabs.children) {
      const active = tab.dataset.engine === engine;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    panel.setAttribute("aria-labelledby", "limit-tab-" + engine);
    panel.replaceChildren(limitChart("Лимит на 5 часов", data[engine].five_hour),
      limitChart("Недельный лимит", data[engine].seven_day));
  }
  engines.forEach((engine, i) => {
    const button = el("button");
    button.type = "button";
    button.id = "limit-tab-" + engine;
    button.dataset.engine = engine;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", panel.id);
    button.append(engineLabel(engine));
    button.onclick = () => select(engine);
    button.onkeydown = (event) => {
      const n = engines.length;
      const next = { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(engines[next]);
      tabs.children[next].focus();
    };
    tabs.append(button);
  });
  select(engines[0]);
  const group = el("div");
  group.append(tabs, panel, el("p", "muted", "Проценты от общего лимита сети. Доступный объём учитывает личный лимит и общий остаток. Остатки участников не складываются."));
  return group;
}

async function loadStats(box, path, render, message, error) {
  const loading = el("div", "disk-loading", message);
  loading.setAttribute("role", "status");
  box.replaceChildren(loading);
  try {
    box.replaceChildren(render(await api(path)));
  } catch {
    const retry = el("button", "", "Повторить");
    retry.onclick = () => loadStats(box, path, render, message, error);
    box.replaceChildren(el("p", "error", error), retry);
  }
}

$("#stats-open").onclick = async () => {
  if (!me.is_admin) return;
  card = null;
  document.querySelectorAll(".account-nav button, .admin-nav button, #users-list button").forEach((b) => b.classList.toggle("active", b.id === "stats-open"));
  const panel = el("section", "panel");
  const limits = el("section", "disk-stats");
  const tabs = el("div");
  limits.append(el("h4", "", "Лимиты подписок"), tabs);
  const storage = el("section", "disk-stats");
  const content = el("div");
  storage.append(el("h4", "", "Хранилище"), content);
  panel.append(el("h3", "", "Статистика"), limits, storage);
  $("#card").replaceChildren(panel);
  setLevel("section");
  loadStats(tabs, "/api/stats/limits", limitTabs, "Загружаем лимиты…", "Не удалось получить лимиты.");
  loadStats(content, "/api/stats/disk", (data) => {
    const group = el("div");
    group.append(diskChart(data),
      el("p", "muted", "Объём диска — " + size(data.total) + ". Резерв диска учтён в разделе «Система и прочее»."));
    return group;
  }, "Считаем занятое место…", "Не удалось получить данные о диске.");
};

let usersDialogGen = 0;
async function openUsersDialog() {
  if (!me.is_admin) return;
  const generation = ++usersDialogGen;
  card = null;
  $("#users-card").replaceChildren(el("p", "muted", "Выберите участника слева."));
  setUsersLevel("list");
  const dialog = $("#users-dialog");
  if (!dialog.open) dialog.showModal();
  const live = () => generation === usersDialogGen && dialog.open;
  $("#users-list").replaceChildren(el("li", "muted", "Загрузка участников…"));
  try {
    await loadUsers(undefined, live);
  } catch (err) {
    if (!live()) return;
    const message = el("li", "error", "Не удалось загрузить участников. ");
    const retry = el("button", "link", "Повторить");
    retry.type = "button";
    retry.onclick = () => openUsersDialog();
    message.append(retry);
    $("#users-list").replaceChildren(message);
    console.error("User list failed", err);
  }
}
if ($("#people-open")) $("#people-open").onclick = openUsersDialog;
$("#users-dialog")?.addEventListener?.("close", () => { usersDialogGen++; card = null; });

let settingsOpenGen = 0;
function syncAccountSection() {
  const nick = me.nickname || me.name || "";
  const login = me.login || me.name || "";
  $("#account-name").textContent = nick;
  const loginEl = $("#account-login");
  loginEl.textContent = login ? "@" + login : "";
  loginEl.hidden = !login;
  const role = me.is_creator ? "Создатель" : me.is_admin ? "Администратор" : "";
  const roleEl = $("#account-role");
  roleEl.textContent = role ? "· " + role : "";
  roleEl.hidden = !role;
  const av = $("#account-avatar");
  const setEmpty = () => {
    av.dataset.empty = "true";
    av.replaceChildren();
    av.innerHTML = '<svg aria-hidden="true"><use href="#i-user"/></svg>';
  };
  if (me.avatar_url) {
    delete av.dataset.empty;
    const img = el("img");
    img.src = me.avatar_url;
    img.alt = "";
    img.onerror = setEmpty;
    av.replaceChildren(img);
  } else {
    setEmpty();
  }
}
$("#settings-open").onclick = async () => {
  ++settingsOpenGen;
  pauseVoice();
  side(false);
  syncAccountSection();
  setLevel("list");
  const dialog = $("#settings");
  if (!dialog.open) dialog.showModal();
  showPush();
};
$("#settings").addEventListener("close", () => { settingsOpenGen++; });

function startupError(err) {
  showLogin();
  $("#login-error").textContent = err.message || "Не удалось подключиться к сайту.";
  const retry = $("#startup-retry");
  if (retry) retry.hidden = err.message === "Нужно войти";
}

// A restored PWA can briefly pair new JS with its previous cached HTML.
const startupRetry = $("#startup-retry");
if (startupRetry) startupRetry.onclick = async () => {
  const retry = startupRetry;
  retry.disabled = true;
  $("#login-error").textContent = "Подключение…";
  try { await start(); } catch (err) { startupError(err); }
  finally { retry.disabled = false; }
};

start().catch(startupError);
