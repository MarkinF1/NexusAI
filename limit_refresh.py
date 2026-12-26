"""Общий контроллер служебных сессий. По одному последовательному таймеру на сеть."""
import asyncio
import json
import logging
import time
from datetime import datetime, timedelta
from pathlib import Path

import core
import jobs
import refresh_turn
import settings
import usage

log = logging.getLogger("nexus.limit_refresh")
INTERVAL = 5 * 3600 + 60
RESET_RETRY = 120
_wake = {}


def next_calendar(conf, now):
    """Как у архиватора, день и часы задаются в локальном времени сервера."""
    today = datetime.fromtimestamp(now).date()
    for offset in range(15):  # весенний перевод часов может пропустить единственный запуск недели
        day = today + timedelta(days=offset)
        times = (conf["daily"] if conf["mode"] == "daily"
                 else conf["weekly"].get(settings.AUTO_UPDATE_DAYS[day.weekday()], []))
        for slot in times:
            hour, minute = map(int, slot.split(":"))
            wall = datetime(day.year, day.month, day.day, hour, minute)
            stamp = wall.timestamp()
            if stamp > now and datetime.fromtimestamp(stamp) == wall:
                return stamp
    raise ValueError("Нет времени запуска")


def folder(engine):
    return Path(core.DATA) / "engine" / engine / "limit-refresh"


def read(engine):
    try:
        return json.loads((folder(engine) / "state.json").read_text())
    except FileNotFoundError:
        return {}


def save(engine, state):
    root = folder(engine)
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = root / "state.tmp"
    tmp.write_text(json.dumps(state, ensure_ascii=False))
    tmp.replace(root / "state.json")


def status(engine):
    """Служебные id и вывод CLI в браузер не отправляются."""
    try:
        state = read(engine)
    except (OSError, ValueError):
        return {"error": "Не удалось прочитать состояние расписания"}
    result = {"zone": core.server_time()["label"], "running": engine in jobs.refreshing}
    if state.get("schedule") == settings.get(settings.LIMIT_REFRESH[engine].name):
        for key in ("next_at", "last_at", "retry_at", "error"):
            if state.get(key):
                result[key] = (state[key] if key == "error" else
                               time.strftime("%d.%m %H:%M", time.localtime(state[key])))
    return result


def reset_time(engine, since, now):
    point = usage.global_snapshot().get(engine, {}).get("five_hour", {})
    stamp = point.get("resets_at") or 0
    return stamp if point.get("seen", 0) >= since and now < stamp <= now + 6 * 3600 else 0


async def update(engine, state, conf):
    """Сохраняем факт успешного хода до опроса квоты. Сбой опроса не повторяет сообщение."""
    interval = conf["mode"] == "interval"
    due = state.get("next_at", 0)
    if not state.get("waiting_since"):
        started = time.time()
        previous = state.get("sid")
        sid, reported_reset = await refresh_turn.regenerate(engine, folder(engine), previous)
        now = time.time()
        state.update(sid=sid, last_at=now, error="", failures=0, retry_at=0)
        if not interval:
            state["next_at"] = next_calendar(conf, now)
        elif due:
            # От планового момента, независимо от длительности ответа, без серии догоняющих запросов.
            state["next_at"] = due + (1 + int(max(0, now - due) // INTERVAL)) * INTERVAL
        elif now < reported_reset <= now + 6 * 3600:
            state["next_at"] = reported_reset
        else:
            state["waiting_since"] = started
        save(engine, state)
        if previous and previous != sid and engine != "codex":
            home = Path(core.DATA) / "engine" / engine
            try:
                await asyncio.to_thread(core.delete_single_session, engine, home, previous)
            except OSError:
                log.warning("Не удалось удалить прежнюю служебную сессию %s", engine)

    if engine in usage.FETCH:
        await asyncio.to_thread(usage.refresh, engine)
    if state.get("waiting_since"):
        now = time.time()
        reset = reset_time(engine, state["waiting_since"], now)
        if reset:
            state.update(next_at=reset, retry_at=0, error="")
            del state["waiting_since"]
        else:
            state.update(retry_at=now + RESET_RETRY, error="Сеть пока не сообщила время сброса")
        save(engine, state)


async def tick(engine):
    conf = settings.get(settings.LIMIT_REFRESH[engine].name)
    state = read(engine)
    now = time.time()
    changed_schedule = state.get("schedule") != conf
    if changed_schedule:
        if not conf["enabled"] and not state:
            return None
        state = {"schedule": conf, "sid": state.get("sid"), "last_at": state.get("last_at")}
    calendar = conf["mode"] != "interval"
    if conf["enabled"] and calendar:
        local = core.server_time()
        zone = local["zone"] or local["offset"]
        # При смене пояса пересчитываем календарь без нового сообщения.
        # Срок сброса подписки и интервал 5 ч 1 мин от пояса не зависят.
        if state.get("calendar_zone") != zone or state.get("next_at", 0) < now - 60:
            state.update(calendar_zone=zone, next_at=next_calendar(conf, now))
            changed_schedule = True
    if changed_schedule:
        save(engine, state)
    if not conf["enabled"]:
        return None

    due = state.get("next_at", 0) if state.get("sid") else 0
    when = max(due, state.get("retry_at", 0))
    if when > now:
        return min(60, when - now)
    if jobs.draining() or engine in core.engine_logouts or engine not in core.engines():
        return 30
    jobs.refreshing.add(engine)
    jobs.save_busy()
    try:
        await update(engine, state, conf)
    except Exception as exc:
        # Вывод CLI может содержать данные аккаунта.
        log.warning("limit refresh %s: %s", engine, type(exc).__name__)
        failures = state.get("failures", 0) + 1
        now = time.time()
        state.update(failures=failures, error="Не удалось обновить лимиты")
        if calendar:
            state["next_at"] = next_calendar(conf, now)
        if calendar and state.get("sid"):
            state["retry_at"] = 0
        else:
            retry = now + min(3600, 60 * 2 ** min(failures - 1, 6))
            point = usage.global_snapshot().get(engine, {}).get("five_hour", {})
            if point.get("percent", 0) >= 100:
                retry = reset_time(engine, now - usage.FRESH, now) or retry
            state["retry_at"] = min(retry, state["next_at"]) if calendar else retry
        save(engine, state)
    finally:
        jobs.refreshing.discard(engine)
        jobs.save_busy()
    return 0


async def worker(engine):
    event = _wake[engine] = asyncio.Event()
    try:
        while True:
            event.clear()
            try:
                delay = await tick(engine)
            except Exception:
                log.exception("limit refresh controller %s", engine)
                delay = 60
            if delay != 0:
                try:
                    await asyncio.wait_for(event.wait(), delay)
                except TimeoutError:
                    pass
    finally:
        _wake.pop(engine, None)


def changed(engine):
    if engine in _wake:
        _wake[engine].set()


for name, param in settings.LIMIT_REFRESH.items():
    settings.watch(param.name, lambda _, engine=name: changed(engine))
