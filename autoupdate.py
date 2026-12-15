"""Автообновление сайта по расписанию: пользовательский таймер systemd (git pull + перезапуск)."""
import os
from pathlib import Path
import subprocess
import tempfile

import settings
import setup_site

HERE = Path(__file__).resolve().parent
SERVICE_NAME = "nexus-autoupdate.service"
TIMER_NAME = "nexus-autoupdate.timer"

SYSTEMD_DAYS = {
    "mon": "Mon",
    "tue": "Tue",
    "wed": "Wed",
    "thu": "Thu",
    "fri": "Fri",
    "sat": "Sat",
    "sun": "Sun",
}


def unit_dir(config=None):
    base = Path(config or os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    return base / "systemd/user"


def unit_paths(config=None):
    folder = unit_dir(config)
    return folder / SERVICE_NAME, folder / TIMER_NAME


def calendar_spec(days, hours):
    """Формат OnCalendar для systemd: например 'Mon,Thu *-*-* 03,04:00:00'."""
    norm_days = [SYSTEMD_DAYS[d] for d in settings.AUTO_UPDATE_DAYS if d in set(days)]
    norm_hours = sorted({int(h) for h in hours if 0 <= int(h) <= 23})
    if not norm_days or not norm_hours:
        raise ValueError("Выберите хотя бы один день недели и один час")
    return f"{','.join(norm_days)} *-*-* {','.join(f'{h:02d}' for h in norm_hours)}:00:00"


def render_service(folder=HERE):
    folder = Path(folder).resolve()
    setup_site.quote_unit(folder)
    project = str(folder).replace("%", "%%")
    search_path = os.pathsep.join((str(Path.home() / ".local/bin"), "/usr/local/bin", "/usr/bin", "/bin"))
    script = setup_site.quote_unit(folder / "update.sh", True)
    env_path = setup_site.quote_unit("PATH=" + search_path)
    return (
        "[Unit]\n"
        "Description=NexusAI auto-update (git pull and restart)\n\n"
        "[Service]\n"
        "Type=oneshot\n"
        f"WorkingDirectory={project}\n"
        f"Environment={env_path}\n"
        f'ExecStart="/bin/bash" {script}\n'
    )


def render_timer(days, hours):
    spec = calendar_spec(days, hours)
    return (
        "[Unit]\n"
        "Description=NexusAI scheduled auto-update timer\n\n"
        "[Timer]\n"
        f"OnCalendar={spec}\n"
        "Persistent=false\n"
        f"Unit={SERVICE_NAME}\n\n"
        "[Install]\n"
        "WantedBy=timers.target\n"
    )


def _write_atomic(target: Path, content: str):
    if not target.is_symlink() and target.exists() and target.read_text(encoding="utf-8") == content:
        return False
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=target.parent, delete=False) as f:
        temp = Path(f.name)
        f.write(content)
    try:
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)
    return True


def _systemctl(*args):
    try:
        return subprocess.run(
            ["systemctl", "--user", *args],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (FileNotFoundError, OSError, subprocess.SubprocessError) as exc:
        return subprocess.CompletedProcess(["systemctl", "--user", *args], 127, "", str(exc))


def timer_state():
    """Возвращает (active, enabled) для nexus-autoupdate.timer."""
    active = _systemctl("is-active", TIMER_NAME).returncode == 0
    enabled = _systemctl("is-enabled", TIMER_NAME).returncode == 0
    return active, enabled


def enable_timer(days, hours, folder=HERE, config=None, strict=False):
    """Записывает unit-файлы и включает/перезапускает пользовательский таймер systemd."""
    service_path, timer_path = unit_paths(config)
    svc_changed = _write_atomic(service_path, render_service(folder))
    tmr_changed = _write_atomic(timer_path, render_timer(days, hours))
    active, enabled = timer_state()
    if svc_changed or tmr_changed or not active or not enabled:
        reload_res = _systemctl("daemon-reload")
        if reload_res.returncode != 0:
            if strict:
                raise RuntimeError(reload_res.stderr.strip() or "Не удалось выполнить systemctl --user daemon-reload")
            return False
        en_res = _systemctl("enable", "--now", TIMER_NAME)
        if en_res.returncode != 0:
            if strict:
                raise RuntimeError(en_res.stderr.strip() or "Не удалось включить таймер автообновления")
            return False
        if active and tmr_changed:
            rst_res = _systemctl("restart", TIMER_NAME)
            if rst_res.returncode != 0 and strict:
                raise RuntimeError(rst_res.stderr.strip() or "Не удалось обновить расписание таймера")
    return True


def disable_timer(config=None, strict=False):
    """Отключает и удаляет пользовательский таймер автообновления, если он есть."""
    service_path, timer_path = unit_paths(config)
    active, enabled = timer_state()
    had_files = service_path.exists() or timer_path.exists()
    if active or enabled:
        res = _systemctl("disable", "--now", TIMER_NAME)
        if res.returncode != 0 and strict:
            # Если юнит уже отсутствует, не считаем это ошибкой.
            still_active, still_enabled = timer_state()
            if still_active or still_enabled:
                raise RuntimeError(res.stderr.strip() or "Не удалось отключить таймер автообновления")
    removed = False
    for target in (timer_path, service_path):
        if target.exists() or target.is_symlink():
            target.unlink(missing_ok=True)
            removed = True
    if had_files or removed or active or enabled:
        _systemctl("daemon-reload")
    return True


def valid_schedule(conf):
    """Проверяет, что days и hours непустые и корректные."""
    if not isinstance(conf, dict):
        return False, [], []
    raw_days = conf.get("days") if isinstance(conf.get("days"), list) else []
    raw_hours = conf.get("hours") if isinstance(conf.get("hours"), list) else []
    days = [d for d in settings.AUTO_UPDATE_DAYS if d in {str(x).strip().lower() for x in raw_days}]
    hours = sorted({int(x) for x in raw_hours if str(x).strip().isdigit() and 0 <= int(str(x).strip()) <= 23})
    return bool(days and hours), days, hours


def reconcile(strict=False, folder=HERE, config=None):
    """Сверяет настройку auto_update из settings.json с системным таймером systemd.

    - Если автообновление включено, но не указаны дни или часы — выключает его в settings.json и отключает таймер.
    - Если автообновление включено и расписание корректно — проверяет наличие/активность таймера и ставит его при необходимости.
    - Если автообновление выключено — проверяет, что таймер не запущен и удаляет его, если он есть.
    """
    conf = settings.get(settings.AUTO_UPDATE.name)
    enabled = bool(isinstance(conf, dict) and conf.get("enabled"))
    ok, days, hours = valid_schedule(conf)
    if enabled and not ok:
        settings.set(settings.AUTO_UPDATE.name, {"enabled": False, "days": days, "hours": hours})
        disable_timer(config=config, strict=strict)
        return {"enabled": False, "days": days, "hours": hours, "timer_active": False}
    if not enabled:
        disable_timer(config=config, strict=strict)
        return {"enabled": False, "days": days, "hours": hours, "timer_active": False}
    timer_ok = enable_timer(days, hours, folder=folder, config=config, strict=strict)
    return {"enabled": True, "days": days, "hours": hours, "timer_active": timer_ok}
