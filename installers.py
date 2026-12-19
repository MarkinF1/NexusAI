"""Admin-triggered official CLI installers and updaters. Never read credentials or accept URLs from clients."""
import json
import os
from pathlib import Path
import platform as py_platform
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request

SOURCES = {
    "claude": ("https://claude.ai/install.sh", "/bin/bash"),
    "codex": ("https://chatgpt.com/codex/install.sh", "/bin/sh"),
    "agy": ("https://antigravity.google/cli/install.sh", "/bin/bash"),
}
CLAUDE_LATEST_URL = "https://downloads.claude.ai/claude-code-releases/latest"
CODEX_LATEST_URL = "https://releases.openai.com/codex/channels/latest"
CODEX_GITHUB_LATEST_URL = "https://api.github.com/repos/openai/codex/releases/latest"
AGY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests"

VERSION_RE = re.compile(r"(\d+\.\d+\.\d+)")
UPDATE_CHECK_TTL = 600

_lock = threading.Lock()
_states = {}
_processes = {}
_stopping = threading.Event()
_version_cache = {}  # engine -> (checked_ts, {"version": ..., "latest_version": ..., "update_available": ...})


def status(engine):
    if engine not in SOURCES:
        raise ValueError("Неизвестная нейросеть")
    with _lock:
        return dict(_states.get(engine, {"running": False, "complete": False, "error": "", "mode": "install"}))


def parse_version(text):
    found = VERSION_RE.search(str(text or ""))
    return found.group(1) if found else ""


def version_tuple(version):
    parsed = parse_version(version)
    if not parsed:
        return ()
    return tuple(int(part) for part in parsed.split("."))


def _agy_platform():
    sys_name = py_platform.system().lower()
    machine = py_platform.machine().lower()
    arch = "amd64" if machine in ("x86_64", "amd64") else "arm64" if machine in ("arm64", "aarch64") else ""
    if not arch:
        return ""
    if sys_name == "linux":
        if Path("/lib/libc.musl-x86_64.so.1").exists() or Path("/lib/libc.musl-aarch64.so.1").exists():
            return f"linux_{arch}_musl"
        return f"linux_{arch}"
    if sys_name == "darwin":
        return f"darwin_{arch}"
    return ""


def _http_get_text(url, timeout=10):
    req = urllib.request.Request(url, headers={"User-Agent": "NexusAI-Updater/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read(2 * 1024 * 1024).decode("utf-8", errors="replace")


def installed_version(engine):
    import core
    if not core.installed(engine):
        return ""
    binary = {"claude": core.CLAUDE_BIN, "codex": core.CODEX_BIN, "agy": core.AGY_BIN}.get(engine)
    if not binary:
        return ""
    try:
        output = subprocess.check_output(
            [binary, "--version"],
            text=True,
            timeout=10,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
        )
        return parse_version(output)
    except (OSError, subprocess.SubprocessError):
        return ""


def latest_version(engine):
    try:
        if engine == "claude":
            return parse_version(_http_get_text(CLAUDE_LATEST_URL))
        if engine == "codex":
            for url in (CODEX_LATEST_URL, CODEX_GITHUB_LATEST_URL):
                try:
                    raw = _http_get_text(url)
                    data = json.loads(raw)
                    for key in ("version", "tag_name", "name"):
                        v = parse_version(data.get(key, ""))
                        if v:
                            return v
                    for asset in data.get("assets") or ():
                        v = parse_version(asset.get("browser_download_url", ""))
                        if v:
                            return v
                except (urllib.error.URLError, OSError, ValueError, TypeError):
                    continue
            return ""
        if engine == "agy":
            plat = _agy_platform()
            if not plat:
                return ""
            data = json.loads(_http_get_text(f"{AGY_MANIFEST_BASE}/{plat}.json"))
            return parse_version(data.get("version", ""))
    except (urllib.error.URLError, OSError, ValueError, TypeError):
        return ""
    return ""


def cached_update(engine):
    with _lock:
        entry = _version_cache.get(engine)
        if entry:
            return dict(entry[1])
    return {"version": "", "latest_version": "", "update_available": False}


def check_update(engine, refresh=False):
    """Определить текущую и последнюю официальную версию CLI для установленной сети."""
    import core
    if engine not in SOURCES:
        return {"version": "", "latest_version": "", "update_available": False}
    if not core.installed(engine):
        info = {"version": "", "latest_version": "", "update_available": False}
        with _lock:
            _version_cache[engine] = (time.time(), info)
        return dict(info)
    now = time.time()
    if not refresh:
        with _lock:
            entry = _version_cache.get(engine)
            if entry and now - entry[0] < UPDATE_CHECK_TTL:
                return dict(entry[1])
    current = installed_version(engine)
    latest = latest_version(engine) if current else ""
    avail = bool(current and latest and version_tuple(latest) > version_tuple(current))
    info = {"version": current, "latest_version": latest, "update_available": avail}
    with _lock:
        _version_cache[engine] = (now, info)
    return dict(info)


def clear_version_cache(engine=None):
    with _lock:
        if engine:
            _version_cache.pop(engine, None)
        else:
            _version_cache.clear()


def environment():
    home = str(Path.home())
    # In particular: no bot/API tokens, session-specific CODEX_HOME or CLAUDE_CONFIG_DIR.
    allowed = ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy",
               "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE")
    env = {key: os.environ[key] for key in allowed if key in os.environ}
    env.update(HOME=home, PATH=home + "/.local/bin:/usr/local/bin:/usr/bin:/bin",
               LANG="C.UTF-8", TERM="dumb", NO_COLOR="1", CI="1", CODEX_NON_INTERACTIVE="1",
               CODEX_INSTALL_DIR=home + "/.local/bin",
               # Keep packages out of optional host-mounted ~/.codex auth/config directories.
               CODEX_HOME=home + "/.local/share/nexus/codex")
    return env


def _execute(engine, args, env, timeout):
    with _lock:
        if _stopping.is_set():
            raise RuntimeError("Установка прервана остановкой сервиса")
        proc = subprocess.Popen(args, cwd=str(Path.home()), env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                start_new_session=True)
        _processes[engine] = proc
    try:
        try:
            code = proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            _kill(proc)
            proc.wait()
            raise RuntimeError("Истекло время ожидания установщика. Попробуйте ещё раз.") from None
        if code:
            raise RuntimeError(f"Установщик завершился с кодом {code}. Проверьте сеть, "
                               "свободное место и права пользователя сервиса, затем повторите установку.")
    finally:
        with _lock:
            _processes.pop(engine, None)


def _kill(proc):
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def _worker(engine, update=False):
    import core
    error = ""
    mode = "update" if update else "install"
    try:
        url, shell = SOURCES[engine]
        env = environment()
        with tempfile.TemporaryDirectory(prefix="nexus-install-") as folder:
            script = str(Path(folder) / "install.sh")
            # Download completely before execution; never execute a partial response.
            _execute(engine, ["/usr/bin/curl", "--fail", "--silent", "--show-error", "--location",
                              "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "20",
                              "--max-time", "60", "--max-filesize", "2097152", "--output", script, url], env, 75)
            with _lock:
                _states[engine]["message"] = (
                    "Выполняется обновление CLI…" if update else "Выполняется официальный установщик…"
                )
            if update and engine == "agy":
                # Официальный install.sh для agy пропускает установку, если бинарь уже существует:
                # ставим во временную папку и атомарно заменяем целевой файл.
                stage = Path(folder) / "bin"
                stage.mkdir(parents=True, exist_ok=True)
                _execute(engine, [shell, script, "-d", str(stage)], env, 600)
                new_bin = stage / "agy"
                if not new_bin.is_file():
                    raise RuntimeError("Обновление не создало новый бинарный файл agy.")
                target_dir = Path.home() / ".local/bin"
                target_dir.mkdir(parents=True, exist_ok=True)
                target = target_dir / "agy"
                tmp_target = target_dir / f".agy.new.{os.getpid()}"
                try:
                    shutil.copy2(new_bin, tmp_target)
                    os.chmod(tmp_target, 0o755)
                    os.replace(tmp_target, target)
                finally:
                    tmp_target.unlink(missing_ok=True)
            else:
                _execute(engine, [shell, script], env, 600)
        clear_version_cache(engine)
        with _lock:
            _states[engine]["message"] = (
                "Обновлено. Проверяем подключение…" if update else "Установлена. Проверяем подключение…"
            )
        result = core.rescan_and_check(engine)
        if not result["installed"]:
            raise RuntimeError("Установщик завершился, но рабочий CLI не найден. Повторите установку.")
    except (OSError, RuntimeError, subprocess.SubprocessError):
        # Do not publish installer output or exception paths: they may include proxy credentials.
        error = (
            "Не удалось обновить CLI. Проверьте доступ к официальному сайту и свободное место, затем попробуйте снова."
            if update else
            "Не удалось установить CLI. Проверьте доступ к официальному сайту, свободное "
            "место и права пользователя сервиса. Можно повторить установку."
        )
        clear_version_cache(engine)
        try:
            if not _stopping.is_set():
                core.rescan_and_check(engine)
        except Exception:
            pass
    except Exception:
        error = "Обновление не завершено. Повторите проверку." if update else "Установка не завершена. Повторите проверку или установку."
    finally:
        with _lock:
            _states[engine] = {"running": False, "complete": not bool(error), "error": error, "mode": mode,
                               "message": error or ("CLI обновлён" if update else "CLI установлен")}


def start(engine, update=False):
    import core
    if engine not in SOURCES:
        raise ValueError("Неизвестная нейросеть")
    if os.getuid() == 0:
        raise ValueError("Запустите сервис от обычного пользователя: установка CLI от root запрещена")
    with _lock:
        if _stopping.is_set():
            raise ValueError("Сервис останавливается")
        if _states.get(engine, {}).get("running"):
            return dict(_states[engine])
        if update:
            if not core.installed(engine):
                raise ValueError("CLI ещё не установлен на сервере")
        elif core.installed(engine):
            return {"running": False, "complete": True, "error": "", "mode": "install", "message": "CLI уже установлен"}
        state = {"running": True, "complete": False, "error": "", "mode": "update" if update else "install",
                 "message": "Скачивается обновление…" if update else "Скачивается официальный установщик…"}
        _states[engine] = state
        thread = threading.Thread(target=_worker, args=(engine, update), daemon=True)
        try:
            thread.start()
        except RuntimeError:
            _states.pop(engine, None)
            raise
        return dict(state)


def stop():
    with _lock:
        _stopping.set()
        processes = list(_processes.values())
    for proc in processes:
        _kill(proc)
