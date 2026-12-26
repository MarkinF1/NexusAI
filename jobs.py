"""Идущие ответы: проверки, запуск модели и журнал беседы. Общие для сайта и бота."""
import asyncio
import collections
import contextlib
import json
import logging
import mimetypes
import os
import time
from pathlib import Path

import core
import push as web_push  # push() здесь — запись события в ленту
import settings
import titles
import usage
import users

log = logging.getLogger("nexus")
IMAGE_TYPES = {"image/jpeg", "image/png", "image/gif", "image/webp"}


class Refused(Exception):
    """Отказ запустить ответ: сайт отдаёт его HTTP-кодом, бот — текстом."""

    def __init__(self, status, text):
        super().__init__(text)
        self.status = status


class Job:
    """Идущий ответ. Живёт отдельно от HTTP: закрытая вкладка его не обрывает."""

    def __init__(self, engine=None):
        self.engine = engine
        self.proc = None
        self.task = None  # ссылка держит задачу от сборщика мусора
        self.stopped = False
        self.raw = False  # служебная команда CLI: уходит как есть, без приписки о папке
        self.rewind = None  # повтор: флаги отката сессии claude
        self.title_prompt = None
        self.cond = asyncio.Condition()

    def attach(self, proc):
        self.proc = proc
        if self.stopped:  # «Стоп» нажали раньше, чем процесс успел запуститься
            core.stop(proc)


# Один ответ на беседу за раз: одна сессия CLI не переживёт два параллельных --resume.
archive_users = set()
account_requests = collections.Counter()


@contextlib.contextmanager
def account_activity(uid):
    account_requests[uid] += 1
    try:
        yield
    finally:
        account_requests[uid] -= 1
        if not account_requests[uid]:
            del account_requests[uid]
ARCHIVE_BUSY = "Выполняется архивирование или восстановление бесед. Повторите позже."
jobs = {}  # (uid, chat) -> Job
watchers = collections.Counter()  # (uid, chat) -> открытые вкладки с этой беседой
notify = None  # async (uid, text): бот Telegram, если запущен


def in_tg(meta):
    """Беседа идёт в Telegram: писать в неё с сайта нельзя, пока её не перенесут."""
    return bool(meta.get("tg")) and not meta["tg"].get("moved")


def allowed_model(avail, engine, model, effort):
    """Текст отказа, если пользователю нельзя эту сеть, модель или уровень."""
    found = next((m for m in avail.get(engine, []) if m["slug"] == model), None)
    if engine not in avail:
        return "Эта сеть вам недоступна"
    if not found:
        return "Эта модель вам недоступна — выберите другую"
    if effort not in found["efforts"] and not (effort == "" and found["auto"]):
        return "Этот уровень размышления вам недоступен — выберите другой"
    return None


def default_effort(avail, engine, model):
    m = next(m for m in avail[engine] if m["slug"] == model)
    return "" if m["auto"] else m["efforts"][0]


def pick_default(avail, engine, pref=None):
    """Модель и уровень рассуждения по умолчанию: сначала личный выбор, иначе настройка сервиса."""
    models = avail[engine]
    slugs = [m["slug"] for m in models]
    wanted = (pref or {}).get("model") or settings.get(settings.DEFAULT_MODEL[engine].name)
    model = wanted if wanted in slugs else slugs[0]
    wanted_effort = (pref or {}).get("effort", "")
    if wanted_effort and not allowed_model(avail, engine, model, wanted_effort):
        effort = wanted_effort
    else:
        effort = default_effort(avail, engine, model)
    return model, effort


def new_chat(uid, engine, **extra):
    """Беседа с моделью по умолчанию, если она пользователю доступна."""
    avail = users.available(users.settings(uid))
    if engine not in avail:
        raise Refused(403, "Эта сеть вам недоступна")
    pref = users.prefs(uid)["defaults"].get(engine)
    model, effort = pick_default(avail, engine, pref)
    meta = core.create_chat(uid, engine, model, effort)
    return core.save_chat(uid, {**meta, **extra}) if extra else meta


def transfer_targets(uid, meta):
    avail = users.available(users.settings(uid))
    defaults = users.prefs(uid)["defaults"]
    targets = []
    for engine, models in avail.items():
        if engine == meta["engine"] or not models:
            continue
        model, effort = pick_default(avail, engine, defaults.get(engine))
        targets.append({"engine": engine, "name": core.ENGINE_NAMES[engine], "model": model,
                        "effort": effort})
    return targets


def transfer(uid, meta, engine, previous_engine, revision):
    """Must be called without await from the request's event loop, like start's reservation."""
    if draining():
        raise Refused(503, UPDATING)
    if (uid, meta["id"]) in jobs or transcribing[(uid, meta["id"])]:
        raise Refused(409, "Дождитесь окончания ответа или расшифровки")
    if in_tg(meta):
        raise Refused(409, "Сначала перенесите беседу из Telegram на сайт")
    if meta["engine"] != previous_engine or meta["updated"] != revision:
        raise Refused(409, "Беседа изменилась. Откройте её настройки заново")
    target = next((t for t in transfer_targets(uid, meta) if t["engine"] == engine), None)
    if not target:
        raise Refused(403, "Нет доступной модели другой нейросети для переноса")
    snapshot = core.export_markdown(meta, core.history(uid, meta["id"]))
    # Crucially do not check the exhausted source network's quota or call its CLI.
    room(uid, users.settings(uid), len(snapshot.encode("utf-8")))
    return core.transfer_chat(uid, meta, engine, target["model"], target["effort"], snapshot)


def human(n):
    for unit in ("Б", "КБ", "МБ", "ГБ"):
        if n < 1024 or unit == "ГБ":
            return f"{n:.0f} {unit}" if unit == "Б" else f"{n:.1f} {unit}"
        n /= 1024


def check(uid, meta, incoming=0):
    """Настройки пользователя, если ему можно отправить сообщение в эту беседу."""
    if draining():
        raise Refused(503, UPDATING)
    data = users.settings(uid)
    reason = allowed_model(users.available(data), meta["engine"], meta["model"], meta["effort"])
    if reason:
        raise Refused(403, reason)
    reason = usage.check(uid, meta["engine"], data)
    if reason:
        raise Refused(429, reason)
    room(uid, data, incoming)
    return data


def room(uid, data, incoming):
    """Влезут ли новые файлы в лимит памяти пользователя."""
    quota = data["quota_mb"] * 2 ** 20
    if quota and incoming:
        used = usage.disk(uid)["total"]
        if used + incoming > quota:
            raise Refused(507, f"Недостаточно места: свободно {human(max(0, quota - used))} из {human(quota)}, "
                               f"а файлы весят {human(incoming)}. Удалите ненужные беседы "
                               "или попросите администратора увеличить лимит.")


refreshing = set()  # сети с активным служебным обновлением лимитов
transcribing = collections.Counter()  # (uid, chat) -> сколько голосовых сейчас расшифровывается

# Обновление без обрыва (update.sh): пока лежит DRAIN, новые ответы не начинаются, а
# перезапуск ждёт, пока в BUSY не станет ноль идущих ответов и расшифровок.
BUSY = os.path.join(core.DATA, "busy.json")
DRAIN = os.path.join(core.DATA, "draining")
UPDATING = "Сайт обновляется: отправьте сообщение через минуту"


def draining():
    return os.path.exists(DRAIN)


def save_busy():
    """pid — чтобы update.sh не поверил файлу, оставшемуся от прежнего процесса."""
    try:
        tmp = BUSY + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"pid": os.getpid(), "jobs": len(jobs) + len(archive_users) + len(refreshing),
                       "transcribing": sum(transcribing.values())}, f)
        os.replace(tmp, BUSY)
    except OSError:
        log.exception("busy.json")


def compact_due(uid, meta):
    """(размер, порог), если беседу пора предложить сжать; иначе None."""
    limit = users.settings(uid)["compact_mb"] * 2 ** 20
    size = core.chat_size(uid, meta)["context"] if limit else 0
    return (size, limit) if limit and size > limit else None


async def compact(uid, meta, channel="web"):
    """Сжатие контекста через механизм текущей сети, с событиями и лимитами обычного ответа."""
    if draining():
        raise Refused(503, UPDATING)
    if not core.chat_size(uid, meta)["context"]:
        raise Refused(400, "Сжимать пока нечего")
    data = check(uid, meta)
    command = core.COMPACT_COMMANDS[meta["engine"]]
    return await start(uid, meta, command, data, channel=channel, shown={"kind": "compact", "ts": time.time()})


async def retry(uid, meta, text=None, channel="web"):
    """Ответ заново на последний запрос; text — изменённый запрос. Ход убирается и из ленты
    (отметка retry), и из сессии CLI — модель его не помнит. Нельзя — Refused."""
    if draining():
        raise Refused(503, UPDATING)
    past = core.visible(core.history(uid, meta["id"]))
    at = core.last_request(past)
    if at is None:
        raise Refused(400, "Повторить можно только последний запрос, и не после сжатия беседы")
    asked = past[at]
    text = asked["text"] if text is None else text
    if not text.strip():
        text = ""
    # Вложения после удачного ответа уже в files/general — берём оттуда, картинки снова картинками.
    cwd = Path(core.workspace(uid, meta["id"])) / "files"
    files = asked.get("files") or []
    paths = []
    for name in files:
        path = next((cwd / d / name for d in ("from_user", "general") if (cwd / d / name).is_file()), None)
        if not path:
            continue
        paths.append(f"files/{path.parent.name}/{name}")
    if not text and not paths:
        raise Refused(400, "Напишите, что сделать")
    data = check(uid, meta)
    if (uid, meta["id"]) in jobs:
        raise Refused(409, "Дождитесь ответа или остановите его")
    images = []
    for path in paths:
        kind = mimetypes.guess_type(path)[0]
        if kind in IMAGE_TYPES and (cwd.parent / path).stat().st_size <= core.MAX_IMAGE:
            images.append(((cwd.parent / path).read_bytes(), kind))
    # Название взято из первого запроса — изменённый первый запрос даёт новое.
    if not any(e.get("kind") == "user" for e in past[:at]) and \
            meta["title"] == asked["text"].strip().replace("\n", " ")[:60]:
        meta["title"] = ""
    boundary = max((i for i, e in enumerate(past[:at]) if e.get("kind") == "engine_changed"), default=-1)
    if meta.get("handoff") and not any(e.get("kind") == "user" for e in past[boundary + 1:at]):
        meta["handoff"]["pending"] = True
    try:
        rewind = core.rewind(uid, meta, asked["text"], files[0] if files else None)
    except RuntimeError as exc:
        raise Refused(409, str(exc)) from exc
    core.append_history(uid, meta["id"], {"kind": "retry", "ts": time.time()})
    return await start(uid, meta, text, data, list(asked.get("files") or []), images, channel,
                       paths=paths, rewind=rewind)


async def start(uid, meta, text, data, saved=(), images=(), channel="web", shown=None, paths=None, rewind=None):
    """Запуск ответа. saved — имена уже сохранённых в files/from_user вложений.
    shown — событие ленты вместо реплики пользователя (служебная команда вроде /compact).
    paths — где вложения на самом деле (повтор: уже в files/general); rewind — откат claude."""
    key = (uid, meta["id"])
    if key in jobs:
        raise Refused(409, "Дождитесь ответа или остановите его")
    if draining():
        raise Refused(503, UPDATING)
    if meta["engine"] in core.engine_logouts:
        raise Refused(409, "Выполняется выход из аккаунта этой сети")
    jobs[key] = job = Job(meta["engine"])  # занимаем беседу до первого await
    save_busy()
    notes = "\n".join(f"Вложение: {path}" for path in
                      (paths if paths is not None else [f"files/from_user/{name}" for name in saved]))
    prompt = "\n\n".join(p for p in (text, notes) if p)
    if not shown and meta.get("auto_title") == "pending" and not meta["title"] and not any(
            e.get("kind") == "user" for e in core.visible(core.history(uid, meta["id"]))):
        job.title_prompt = prompt
    if not meta["title"] and not shown:
        meta["title"] = text.strip().replace("\n", " ")[:60]
    meta["updated"] = time.time()
    core.save_chat(uid, meta)
    await push(key, job, shown or {"kind": "user", "text": text, "files": list(saved), "ts": time.time()})
    job.raw = bool(shown)
    job.rewind = rewind
    job.task = asyncio.create_task(work(uid, meta, prompt, list(images), job, data, channel))
    return job


async def push(key, job, event):
    async with job.cond:
        core.append_history(*key, event)
        job.cond.notify_all()


async def work(uid, meta, prompt, images, job, data, channel="web"):
    key, ok = (uid, meta["id"]), False
    engine, started = meta["engine"], time.time()
    points, tokens, limited = [], [0, 0], None
    base = usage.global_snapshot()
    try:
        if job.title_prompt is not None and not job.stopped:
            try:
                title = await titles.generate(uid, engine, job.title_prompt, job.attach)
                if title and not job.stopped:
                    meta["title"] = title
                    core.save_chat(uid, meta)
                    await push(key, job, {"kind": "title", "title": title})
            except Exception:
                log.exception("chat title failed")
            meta["auto_title"] = "done"
            core.save_chat(uid, meta)
            # Отдельный запрос уже учтён: основной ответ начинает свой замер расхода.
            started, base = time.time(), usage.global_snapshot()
        if engine == "agy" and not job.stopped:
            base = await usage.agy_baseline(base)
            started = time.time()
        if job.stopped:
            raise RuntimeError("Остановлено")
        limited = usage.check(uid, engine, data)
        if limited:
            raise RuntimeError(limited)
        async for event in core.run(uid, meta, prompt, data["access"][engine], images,
                                    on_proc=job.attach, channel=channel, raw=job.raw,
                                    rewind=job.rewind):
            if event["kind"] == "limits":
                points.append(event)
                limited = limited or usage.check(uid, engine, data, points, started, base)
                if limited and job.proc:
                    core.stop(job.proc)  # лимит исчерпан посреди ответа
            elif event["kind"] == "tokens":
                tokens[0] += event["in"]
                tokens[1] += event["out"]
            else:
                await push(key, job, event)
        ok = True
    except Exception as e:
        if not (job.stopped or limited):
            log.exception("model failed")
        await push(key, job, {"kind": "error", "text": limited, "limit": True} if limited
                   else {"kind": "stopped"} if job.stopped else {"kind": "error", "text": str(e)})
    finally:
        try:
            if engine == "codex":
                points += core.codex_limits(uid, meta["sid"], started)
            elif engine == "agy" and (ok or tokens != [0, 0]):
                points += await usage.agy_points()
            usage.charge(uid, engine, points, started, tokens, base)
        except Exception:
            log.exception("usage failed")
        files = []
        try:
            files = core.finish(uid, meta["id"], ok)
        except Exception:
            log.exception("files failed")
        meta["updated"] = time.time()
        core.save_chat(uid, meta)  # у codex здесь появляется id сессии
        quota = data["quota_mb"] * 2 ** 20
        disk_over = bool(quota and usage.disk(uid)["total"] > quota)
        if disk_over:
            await push(key, job, {"kind": "warning", "text": "Память закончилась: новые файлы загрузить "
                                  "не получится. Удалите ненужные беседы или попросите администратора "
                                  "увеличить лимит."})
        async with job.cond:
            core.append_history(uid, meta["id"], {"kind": "done", "files": files, "ts": time.time()})
            del jobs[key]
            save_busy()
            job.cond.notify_all()
        if not in_tg(meta) and not watchers[key]:
            # Беседу никто не смотрит (вкладку закрыли или свернули): проверяем личные настройки уведомлений.
            notif = users.prefs(uid)["notifications"]
            if notif["enabled"]:
                title = meta["title"] or "беседа без названия"
                if ok and notif["reply_ready"]:
                    if notify:
                        await notify(uid, f"Ответ готов: {title}")
                    await web_push.notify(uid, "Ответ готов", title, "/#" + meta["id"])
                elif not ok and not job.stopped and notif["errors"]:
                    kind = "Лимит исчерпан" if limited else "Ошибка в беседе"
                    if notify:
                        await notify(uid, f"{kind}: {title}")
                    await web_push.notify(uid, kind, title, "/#" + meta["id"])
                if disk_over and notif["limits"]:
                    if notify:
                        await notify(uid, "Память закончилась: освободите место в хранилище.")
                    await web_push.notify(uid, "Память закончилась", "Освободите место в хранилище", "/#" + meta["id"])
