"""Учёт подписки и диска: сколько процентов окон и места занял пользователь.

Подписка одна на всех, и сколько потратил конкретный запрос, она не сообщает —
видны только общие проценты 5-часового и недельного окна. Для участников берём
сдвиг общего процента за время запуска. На создателя приходится весь расход сети
за вычетом остальных профилей в том же окне. При одновременных запросах оценки
участников могут пересекаться.
"""
import asyncio
import json
import logging
import os
import shutil
import threading
import time
from pathlib import Path

import core
import settings
import users

log = logging.getLogger("nexus.usage")
FRESH = 300  # общий снимок старше этого не годится как база: сдвиг мог сделать кто-то ещё
LIMIT_KEYS = {"five_hour": "limit_5h", "seven_day": "limit_week"}
NAMES = {"five_hour": "на 5 часов", "seven_day": "на неделю"}


def _load(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _save(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(data, f)
    os.replace(path + ".tmp", path)


def global_path():
    return os.path.join(core.DATA, "limits.json")


def user_path(uid):
    return os.path.join(core.user_dir(uid), "usage.json")


# Учётные данные читает только CLI. Для Claude используем rate_limit_event обычных
# ответов (core.claude_limits), отдельные запросы к модели ради опроса не запускаем.
CODEX_WINDOWS = {300: "five_hour", 10080: "seven_day"}


async def _codex_rate_limits(timeout=20):
    """Официальный app-server: только initialize и чтение лимитов, без запуска модели."""
    if not core.installed("codex"):
        return {}
    proc = await asyncio.create_subprocess_exec(
        core.CODEX_BIN, "app-server", stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        cwd=core.HERE, env=core.model_env(CODEX_HOME=core.codex_service_home()),
        start_new_session=True, limit=core.LINE_LIMIT)

    async def request(message):
        proc.stdin.write((json.dumps(message) + "\n").encode())
        await proc.stdin.drain()

    async def response(expected):
        while line := await proc.stdout.readline():
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get("id") != expected:
                continue
            if msg.get("error"):
                # Не переносим произвольный вывод CLI в логи сайта.
                raise RuntimeError("Codex не смог прочитать лимиты через app-server")
            return msg.get("result") or {}
        raise RuntimeError("Codex завершился до получения лимитов")

    async def read():
        await request({"id": 0, "method": "initialize", "params": {
            "clientInfo": {"name": "nexus", "version": "1"}}})
        await response(0)
        await request({"method": "initialized"})
        await request({"id": 1, "method": "account/rateLimits/read"})
        return await response(1)

    try:
        return await asyncio.wait_for(read(), timeout)
    finally:
        core.stop(proc)
        await proc.wait()
        proc.stdin.close()


def fetch_codex():
    data = asyncio.run(_codex_rate_limits())
    by_id = data.get("rateLimitsByLimitId") or {}
    limits = by_id.get("codex") or data.get("rateLimits") or {}
    if limits.get("limitId") not in (None, "codex"):
        return {}
    found = {}
    for key in ("primary", "secondary"):
        value = limits.get(key) or {}
        window = CODEX_WINDOWS.get(value.get("windowDurationMins"))
        if window and value.get("usedPercent") is not None:
            found[window] = (float(value["usedPercent"]), value.get("resetsAt") or 0)
    return found


async def _agy_usage(timeout=20):
    """Чтение квот через встроенную команду /usage в print-режиме, без запуска модели."""
    if not core.installed("agy"):
        return {}
    home = core.agy_service_home()
    proc = await asyncio.create_subprocess_exec(
        core.AGY_BIN, "-p", "/usage", "--output-format", "json",
        "--log-file", os.path.join(home, "cli.log"),
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, cwd=core.HERE,
        env=core.agy_env(home),
        start_new_session=True, limit=core.LINE_LIMIT)
    try:
        output, _ = await asyncio.wait_for(proc.communicate(), timeout)
    finally:
        core.stop(proc)
        await proc.wait()
    if proc.returncode:
        raise RuntimeError("Antigravity не смог прочитать лимиты через /usage")
    for line in reversed(output.splitlines()):
        try:
            result = json.loads(line)
        except ValueError:
            continue
        if isinstance(result, dict) and (result.get("command") or {}).get("name") in ("usage", "quota"):
            return result
    raise RuntimeError("Antigravity не вернул JSON лимитов")


def fetch_agy():
    return {event["window"]: (event["percent"], event["resets_at"])
            for event in core.agy_limits(asyncio.run(_agy_usage()))}


async def agy_points():
    try:
        return list(core.agy_limits(await _agy_usage()))
    except (OSError, RuntimeError, TimeoutError) as exc:
        log.debug("usage agy: %s", exc)
        return []


FETCH = {"codex": fetch_codex, "agy": fetch_agy}
failing = set()
_write_lock = threading.Lock()
_chat_refreshes = {}


def store(engine, found, *, started=None):
    with _write_lock:
        snapshot = _load(global_path())
        shared = snapshot.setdefault(engine, {})
        for window, (percent, resets) in found.items():
            if started is not None and shared.get(window, {}).get("seen", 0) > started:
                continue  # пока CLI отвечал, мог завершиться запрос и записать более свежий снимок
            shared[window] = {"percent": percent, "resets_at": resets, "seen": time.time()}
        _save(global_path(), snapshot)


async def agy_baseline(base):
    now = time.time()
    if any(now - point["seen"] < FRESH and point["resets_at"] > now
           for point in base.get("agy", {}).values()):
        return base
    found = {event["window"]: (event["percent"], event["resets_at"]) for event in await agy_points()}
    if found:
        store("agy", found)
        return global_snapshot()
    return base


def refresh(engine):
    """Обновить снимок через CLI; False — нет новых данных или опрос не поддерживается."""
    fetch = FETCH.get(engine)
    if fetch is None:
        return False
    with core.engine_auth_locks[engine]:
        if engine in core.engine_logouts:
            return False
        started = time.time()
        try:
            found = fetch()
        except Exception as e:
            if engine not in failing:  # одна запись на полосу неудач, а не каждые две минуты
                log.warning("usage %s: %s", engine, e)
            failing.add(engine)
            return False
        failing.discard(engine)
        if found:
            store(engine, found, started=started)
        return bool(found)


async def refresh_for_chat(engine):
    """Вкладки могут одновременно запросить квоту одной подписки."""
    if engine not in FETCH:
        return

    async def read():
        try:
            await asyncio.to_thread(refresh, engine)
        finally:
            _chat_refreshes.pop(engine, None)

    task = _chat_refreshes.get(engine)
    if task is None:
        task = _chat_refreshes[engine] = asyncio.create_task(read())
    await asyncio.shield(task)


async def poll():
    """Опрос раз в usage_refresh секунд; 0 — пауза, настройку проверяем раз в минуту."""
    while True:
        every = settings.get(settings.USAGE_REFRESH.name)
        active = core.engines()
        if every > 0:
            for engine in active:
                if engine in FETCH:
                    await asyncio.to_thread(refresh, engine)
        if "agy" in active:
            try:
                await asyncio.to_thread(core.refresh_agy_catalog)
            except Exception as exc:
                log.warning("catalog agy: %s", exc)
        await asyncio.sleep(every or 60)


def same_window(a, b):
    # Время сброса у окна фиксировано; небольшой допуск на округление.
    return abs((a or 0) - (b or 0)) < 600


def _apply_points(shared, own, points, started, before):
    """База — снимок на старте, поскольку опрос посреди запуска уже включает часть расхода."""
    for window in core.WINDOWS:
        seen = [p for p in points if p["window"] == window]
        if not seen:
            continue
        last = seen[-1]
        prev = before.get(window)
        shared[window] = {"percent": last["percent"], "resets_at": last["resets_at"], "seen": time.time()}
        if own is None:
            continue  # у создателя расход зависит от всей подписки
        if prev and same_window(prev["resets_at"], last["resets_at"]) and started - prev["seen"] < FRESH:
            base = prev["percent"]
        elif same_window(seen[0]["resets_at"], last["resets_at"]):
            base = seen[0]["percent"]  # первый снимок уже включает первый вызов модели
        else:
            base = 0  # окно сменилось прямо во время запуска
        record = own.get(window)
        if not record or not same_window(record["resets_at"], last["resets_at"]):
            record = {"resets_at": last["resets_at"], "used": 0}
        record["used"] = round(record["used"] + max(0, last["percent"] - base), 2)
        own[window] = record


def _current(data, engine, window, now, resets=0):
    """Запись активного окна, при известном сбросе подписки сверяем и его."""
    record = (data.get(engine) or {}).get(window)
    if not record or record["resets_at"] <= now:
        return {}
    if resets and not same_window(record["resets_at"], resets):
        return {}
    return record


def subscription(snapshot, engine, window, now=None):
    """(сколько процентов окна подписки занято, сброс); окно уже сбросилось — (0, 0)."""
    record = _current(snapshot, engine, window, time.time() if now is None else now)
    return record.get("percent", 0), record.get("resets_at", 0)


def _assign_creator(records, creator, snapshot, now):
    """Пересчитываем и при чтении: опрос CLI может изменить расход без запроса на сайте."""
    for engine in core.ENGINES:
        own = records[creator].setdefault(engine, {})
        for window in core.WINDOWS:
            total, resets = subscription(snapshot, engine, window, now)
            if not resets:
                own.pop(window, None)
                continue
            others = sum(_current(record, engine, window, now, resets).get("used", 0)
                         for uid, record in records.items() if uid != creator)
            own[window] = {"used": max(0, round(total - others, 2)), "resets_at": resets}


def tally(uid, engine=None, points=(), started=0, base=None):
    """Расход профиля и снимок подписки с учётом событий текущего запуска, без записи."""
    snapshot, mine = global_snapshot(), _load(user_path(uid))
    accounts = users.listing()
    creator = any(u["id"] == uid and u.get("is_creator") for u in accounts)
    if points:
        shared = snapshot.setdefault(engine, {})
        before = shared if base is None else base.get(engine, {})
        _apply_points(shared, None if creator else mine.setdefault(engine, {}), points, started, before)
    if creator:
        records = {u["id"]: _load(user_path(u["id"])) for u in accounts if u["id"] != uid}
        records[uid] = mine
        _assign_creator(records, uid, snapshot, time.time())
    return mine, snapshot


def charge(uid, engine, points, started, tokens=(0, 0), base=None):
    with _write_lock:
        mine, snapshot = tally(uid, engine, points, started, base)
        totals = mine.setdefault(engine, {}).setdefault("tokens", {"in": 0, "out": 0})
        totals["in"] += tokens[0]
        totals["out"] += tokens[1]
        _save(user_path(uid), mine)
        if points:
            _save(global_path(), snapshot)


def windows(mine, snapshot, engine, conf, now=None):
    """По окнам: свой расход (used), лимит, занятость подписки и share — сколько процентов
    своей части уже нет. Часть пропадает и от своих запросов, и от чужих: если подписки
    осталось меньше, чем пользователю по лимиту, доступен только остаток подписки.
    Двое по 60%: первый потратил 60% — у него 100%, у второго осталось 40 из 60 — 33.33%."""
    if now is None:
        now = time.time()
    result = {}
    for window in core.WINDOWS:
        limit = conf[LIMIT_KEYS[window]]
        total, resets = subscription(snapshot, engine, window, now)
        own = _current(mine, engine, window, now, resets)
        used = own.get("used", 0)
        left = max(0.0, min(limit - used, 100 - total))
        share = round(100 - left / limit * 100, 2) if limit else 100
        result[window] = {"used": used, "limit": limit, "subscription": total, "share": share,
                          "resets_at": resets or own.get("resets_at", 0), "left": round(left, 2)}
    return result


def summary(uid, data):
    """Расход и лимиты пользователя по всем сетям, токены за всё время."""
    with _write_lock:
        mine, snapshot = tally(uid)
    now = time.time()
    result = {}
    for engine in core.ENGINES:
        result[engine] = windows(mine, snapshot, engine, users.engine_conf(data, engine), now)
        result[engine]["tokens"] = (mine.get(engine) or {}).get("tokens", {"in": 0, "out": 0})
    return result


def over(state):
    """Текст «лимит исчерпан» по первому окну, где своей части не осталось, или None."""
    for window in core.WINDOWS:
        w = state[window]
        if w["share"] < 100:
            continue
        reset = time.strftime("%d.%m %H:%M", time.localtime(w["resets_at"])) if w["resets_at"] else "—"
        return f"Лимит {NAMES[window]} исчерпан: осталось 0%, сброс {reset}"
    return None


def check(uid, engine, data, points=(), started=0, base=None):
    """Превышен ли лимит; с points — с учётом ещё не списанного текущего запуска."""
    with _write_lock:
        mine, snapshot = tally(uid, engine, list(points), started, base)
    return over(windows(mine, snapshot, engine, users.engine_conf(data, engine)))


def disk(uid):
    """Байты в папке пользователя: сессии CLI и история отдельно от файлов.

    ponytail: обход на каждый запрос; кэшировать, если папки станут большими.
    """
    sizes, seen = {}, set()
    for part in ("claude", "codex-home", "agy", "chats", "voice", "archive", "data"):
        total = 0
        for current, dirs, names in os.walk(os.path.join(core.user_dir(uid), part)):
            if part == "archive" and current == os.path.join(core.user_dir(uid), part):
                # Working copies are temporary and do not count against the user's quota.
                dirs[:] = [d for d in dirs if core.CHAT_ID.fullmatch(d)]
            for name in names:
                try:
                    info = os.lstat(os.path.join(current, name))
                except OSError:
                    continue
                # Файл беседы и его ссылка в библиотеке — одно место на диске.
                if info.st_nlink > 1:
                    if (info.st_dev, info.st_ino) in seen:
                        continue
                    seen.add((info.st_dev, info.st_ino))
                total += info.st_size
        sizes[part] = total
    files = sizes.pop("data")
    sessions = sum(sizes.values())
    return {"sessions": sessions, "files": files, "total": sessions + files}


def server_limits():
    """Доли общей подписки в текущих окнах всех подключённых сетей."""
    engines = core.engines()
    accounts = users.listing()
    with _write_lock:
        snapshot = global_snapshot()
        records = {u["id"]: _load(user_path(u["id"])) for u in accounts}
    result = {engine: {} for engine in engines}
    now = time.time()
    creator = next((u["id"] for u in accounts if u.get("is_creator")), None)
    if creator is not None:
        _assign_creator(records, creator, snapshot, now)
    for engine in engines:
        for window in core.WINDOWS:
            point = _current(snapshot, engine, window, now)
            if not point:
                continue  # без актуального снимка остаток неизвестен
            result[engine][window] = {
                "free": round(max(0, min(100, 100 - point["percent"])), 2),
                "resets_at": point["resets_at"], "seen": point["seen"], "users": [],
            }
    for account in accounts:
        uid = account["id"]
        data = users.settings(uid)
        available = users.available(data)
        for engine, periods in result.items():
            conf = users.engine_conf(data, engine)
            own = windows(records[uid], snapshot, engine, conf, now)
            for window, period in periods.items():
                entry = own[window]
                display = account.get("nickname") or account["name"]
                period["users"].append({"id": uid, "name": display, "login": account.get("login", account["name"]),
                                        "used": entry["used"],
                                        "left": entry["left"] if engine in available else 0})
    return result


def server_disk():
    """Физическое место на разделе NexusAI. Один inode учитывается только один раз."""
    device = os.stat(core.DATA).st_dev
    seen = set()
    accounts = []
    for user in users.listing():
        used = 0
        try:
            for _, dirs, names, fd in os.fwalk(core.user_dir(user["id"])):
                folder = os.fstat(fd)
                if folder.st_dev != device:
                    dirs.clear()
                    continue
                used += folder.st_blocks * 512
                for name in names:
                    try:
                        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    except FileNotFoundError:
                        continue  # временный файл уже удалён
                    if info.st_dev != device:
                        continue
                    if info.st_nlink > 1:
                        key = (info.st_dev, info.st_ino)
                        if key in seen:
                            continue
                        seen.add(key)
                    used += info.st_blocks * 512
        except FileNotFoundError:
            pass  # у нового участника может ещё не быть папки
        display = user.get("nickname") or user["name"]
        accounts.append({"id": user["id"], "name": display, "login": user.get("login", user["name"]), "used": used})
    disk_usage = shutil.disk_usage(core.DATA)
    # free — доступное сервису место без резерва файловой системы.
    other = disk_usage.total - disk_usage.free - sum(a["used"] for a in accounts)
    return {"total": disk_usage.total, "free": disk_usage.free, "other": max(0, other), "users": accounts}


IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".heic", ".heif", ".tif", ".tiff", ".svg", ".ico"}
DOC_EXT = {".pdf", ".doc", ".docx", ".odt", ".rtf", ".xls", ".xlsx", ".ods", ".ppt", ".pptx", ".odp",
           ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".xml", ".yaml", ".yml"}
MEDIA_EXT = {".mp3", ".m4a", ".ogg", ".oga", ".opus", ".wav", ".flac", ".aac", ".mp4", ".m4v", ".mov", ".webm", ".mkv"}


def user_limits(uid, data):
    """Лимиты и расход одного пользователя по доступным ему сетям (для раздела «Использование и лимиты»)."""
    avail = users.available(data)
    with _write_lock:
        mine, snapshot = tally(uid)
    now = time.time()
    result = {}
    for engine in avail:
        conf = users.engine_conf(data, engine)
        own = windows(mine, snapshot, engine, conf, now)
        tokens = (mine.get(engine) or {}).get("tokens", {"in": 0, "out": 0})
        entry = {"tokens": tokens}
        for window in core.WINDOWS:
            point = _current(snapshot, engine, window, now)
            w = own[window]
            entry[window] = {
                "used": w["used"],
                "left": w["left"],
                "limit": w["limit"],
                "share": w["share"],
                "subscription": w["subscription"],
                "resets_at": w["resets_at"],
                "seen": point.get("seen", 0) if point else 0,
                "active": bool(point),
            }
        result[engine] = entry
    return result


def _file_kind(filename):
    ext = os.path.splitext(filename)[1].lower()
    if ext in IMAGE_EXT:
        return "images"
    if ext in DOC_EXT:
        return "documents"
    if ext in MEDIA_EXT:
        return "media"
    return "other"


def user_storage(uid, quota=0):
    """Занятое место одного пользователя с разбивкой по типам данных (жёсткие ссылки учитываются один раз)."""
    root = core.user_dir(uid)
    buckets = {"sessions": 0, "images": 0, "documents": 0, "media": 0, "voice": 0, "archives": 0, "other": 0, "cache": 0}
    seen = set()

    def count_file(path):
        try:
            info = os.lstat(path)
        except OSError:
            return 0
        if info.st_nlink > 1:
            key = (info.st_dev, info.st_ino)
            if key in seen:
                return 0
            seen.add(key)
        return info.st_size

    for part in ("claude", "codex-home", "agy", "chats"):
        for current, _, names in os.walk(os.path.join(root, part)):
            for name in names:
                buckets["sessions"] += count_file(os.path.join(current, name))
    for directory in Path(root, "archive").glob("*"):
        if core.CHAT_ID.fullmatch(directory.name):
            for current, _, names in os.walk(directory):
                for name in names:
                    buckets["archives"] += count_file(os.path.join(current, name))
    for current, _, names in os.walk(os.path.join(root, "voice")):
        for name in names:
            buckets["voice"] += count_file(os.path.join(current, name))
    for current, _, names in os.walk(os.path.join(root, "data")):
        for name in names:
            buckets[_file_kind(name)] += count_file(os.path.join(current, name))
    for current, _, names in os.walk(os.path.join(root, "thumbs")):
        for name in names:
            buckets["cache"] += count_file(os.path.join(current, name))
    if os.path.isdir(root):
        for name in os.listdir(root):
            path = os.path.join(root, name)
            if os.path.isfile(path):
                buckets["cache"] += count_file(path)

    labels = [
        ("sessions", "Сессии ИИ и история"),
        ("images", "Изображения"),
        ("documents", "Документы"),
        ("media", "Аудио и видео"),
        ("voice", "Голосовые сообщения"),
        ("archives", "Архивные чаты"),
        ("other", "Прочие файлы"),
        ("cache", "Миниатюры и служебное"),
    ]
    used = sum(buckets.values())
    free = max(0, quota - used) if quota else None
    return {
        "used": used,
        "quota": quota,
        "free": free,
        "categories": [{"key": key, "name": label, "bytes": buckets[key]} for key, label in labels],
    }


def global_snapshot():
    return _load(global_path())
