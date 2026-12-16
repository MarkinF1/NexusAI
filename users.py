"""Пользователи сайта и их входы: sqlite из стандартной библиотеки.

Создать первого администратора: python users.py add <логин> --admin
"""
import argparse
import contextlib
import getpass
import hashlib
import hmac
import io
import json
import logging
import os
import re
import secrets
import shlex
import sqlite3
import threading
import time

from PIL import Image, ImageOps

try:
    from pillow_heif import register_heif_opener
    register_heif_opener()
except ImportError:
    pass

import core
import settings as general  # общие настройки сервиса; settings() здесь — настройки пользователя

log = logging.getLogger("nexus.users")

# Версия данных сервиса в nexus.db (PRAGMA user_version).
# Версии < 2 — старые установки без иконок профиля и разделения логина и никнейма.
# Версия 3 — добавлены личные предпочтения пользователя (модели по умолчанию, уведомления).
SERVICE_VERSION = 3
AVATAR_SIZE = 256
AVATAR_QUALITY = 82
MAX_AVATAR_BYTES = 10 * 1024 * 1024
MAX_AVATAR_PIXELS = 40_000_000
MAX_LOGIN_LEN = 64
MAX_NICKNAME_LEN = 80

LOGIN_TTL = 30 * 24 * 3600
LOCK_AFTER, LOCK_FOR = 5, 15 * 60  # столько неудачных входов подряд — и вход по имени закрыт на 15 мин
# Порог «Сжать беседу» у тех, кому его ещё не задали; 0 — не предлагать.
# Галочки «Доступ» у каждой сети свои: что модели можно делать в песочнице.
# Значение — умолчание для того, у кого галочки ещё нет: прежние права остаются,
# новые ограничения выключены.
ACCESS = {"claude": {"bash": True, "write": True, "memory": True, "network": True, "web": True,
                     "all_chats": True, "site_allow": False, "site_deny": False, "commands": False,
                     "unsandboxed": False, "skills": True, "full_access": False},
          "codex": {"bash": True, "write": True, "memory": True, "network": True,
                    "web": True, "web_cached": False, "all_chats": True,
                    "multi_agent": True, "skills": True, "site_allow": False, "site_deny": False,
                    "unsandboxed": False, "full_access": False},
          "agy": {"bash": True, "write": True, "memory": True, "network": True, "web": True,
                  "all_chats": True, "multi_agent": True, "skills": True, "site_allow": False,
                  "site_deny": False, "commands": False, "unsandboxed": False, "full_access": False}}
# Списки к галочкам site_allow, site_deny, commands и unsandboxed; skills_off — снятые скиллы.
LISTS = {"claude": ("allowed_sites", "denied_sites", "allowed_commands", "denied_commands",
                    "unsandboxed_commands", "skills_off"),
         "codex": ("allowed_sites", "denied_sites", "unsandboxed_commands", "skills_off"),
         "agy": ("allowed_sites", "denied_sites", "allowed_commands", "denied_commands",
                 "unsandboxed_commands", "skills_off")}
SITE = re.compile(r"(\*\.)?([a-z0-9-]+\.)*[a-z0-9-]+")


def avatar_path(user_id):
    return os.path.join(core.user_dir(user_id), "avatar.webp")


def _open_conn():
    os.makedirs(core.DATA, exist_ok=True)
    conn = sqlite3.connect(os.path.join(core.DATA, "nexus.db"))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def _upgrade_database(conn):
    """Доводит схему и данные пользователей до SERVICE_VERSION."""
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY,
            name TEXT UNIQUE NOT NULL,
            pw TEXT NOT NULL,
            is_admin INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS logins (
            token TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS tg_groups (
            chat_id INTEGER PRIMARY KEY,
            owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS login_failures (
            name TEXT PRIMARY KEY,
            count INTEGER NOT NULL,
            last REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS tg_codes (
            code TEXT PRIMARY KEY,  -- sha256 кода: сам код есть только в ссылке
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires REAL NOT NULL);
    """)
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        before = conn.execute("PRAGMA user_version").fetchone()[0]
        columns = {r["name"] for r in conn.execute("PRAGMA table_info(users)")}
        for name, kind in (("settings", "TEXT NOT NULL DEFAULT '{}'"), ("tg_id", "INTEGER"), ("tg_name", "TEXT"),
                           ("tg_show", "INTEGER NOT NULL DEFAULT 0"), ("tg_notify", "INTEGER NOT NULL DEFAULT 1")):
            if name not in columns:
                conn.execute(f"ALTER TABLE users ADD COLUMN {name} {kind}")
        conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS users_tg ON users(tg_id)")
        if "is_creator" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN is_creator INTEGER NOT NULL DEFAULT 0")
            conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS users_creator ON users(is_creator) WHERE is_creator = 1")
            conn.execute("""
                UPDATE users SET is_creator = 1
                WHERE id = (SELECT MIN(id) FROM users WHERE is_admin = 1)
            """)
        else:
            conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS users_creator ON users(is_creator) WHERE is_creator = 1")
        if before < 2:
            # Старая версия сервиса без аватаров и разделения логина/никнейма:
            # добавляем пустые иконки профиля и дублируем логин в никнейм всем пользователям.
            if "nickname" not in columns:
                conn.execute("ALTER TABLE users ADD COLUMN nickname TEXT NOT NULL DEFAULT ''")
            if "avatar" not in columns:
                conn.execute("ALTER TABLE users ADD COLUMN avatar TEXT NOT NULL DEFAULT ''")
            conn.execute("UPDATE users SET nickname = name WHERE nickname IS NULL OR trim(nickname) = ''")
            conn.execute("UPDATE users SET avatar = '' WHERE avatar IS NULL OR trim(avatar) = ''")
            for row in conn.execute("SELECT id, avatar FROM users WHERE avatar != ''").fetchall():
                if not os.path.isfile(avatar_path(row["id"])):
                    conn.execute("UPDATE users SET avatar = '' WHERE id = ?", (row["id"],))
        if before < 3:
            if "prefs" not in columns:
                conn.execute("ALTER TABLE users ADD COLUMN prefs TEXT NOT NULL DEFAULT '{}'")
        if before < SERVICE_VERSION:
            conn.execute(f"PRAGMA user_version = {SERVICE_VERSION}")
        after = conn.execute("PRAGMA user_version").fetchone()[0]
    return before, after


def service_version():
    """Текущая версия базы данных сервиса (0 — база ещё не инициализирована или старой версии)."""
    path = os.path.join(core.DATA, "nexus.db")
    if not os.path.exists(path):
        return 0
    with contextlib.closing(_open_conn()) as conn:
        return conn.execute("PRAGMA user_version").fetchone()[0]


def migrate():
    """Проверка версии сервиса при запуске и автоматическая миграция старой базы."""
    with contextlib.closing(_open_conn()) as conn:
        before = conn.execute("PRAGMA user_version").fetchone()[0]
        if before < SERVICE_VERSION:
            before, after = _upgrade_database(conn)
            count = conn.execute("SELECT count(*) FROM users").fetchone()[0]
            log.info("Обновление версии сервиса v%d -> v%d: пользователям (%d) добавлены пустые иконки и никнеймы",
                     before, after, count)
            return before, after
        # База уже актуальной версии: сверяем, что файлы аватаров не пропали с диска и никнеймы не пусты.
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("UPDATE users SET nickname = name WHERE nickname IS NULL OR trim(nickname) = ''")
            for row in conn.execute("SELECT id, avatar FROM users WHERE avatar != ''").fetchall():
                if not os.path.isfile(avatar_path(row["id"])):
                    conn.execute("UPDATE users SET avatar = '' WHERE id = ?", (row["id"],))
        log.info("Проверка версии сервиса: актуальная версия v%d", before)
        return before, before


def db():
    conn = _open_conn()
    try:
        if conn.execute("PRAGMA user_version").fetchone()[0] < SERVICE_VERSION:
            _upgrade_database(conn)
    except Exception:
        conn.close()
        raise
    return conn


def hash_password(password):
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=2 ** 14, r=8, p=1)
    return salt.hex() + "$" + digest.hex()


def verify_password(password, stored):
    salt, digest = stored.split("$")
    actual = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=2 ** 14, r=8, p=1)
    return hmac.compare_digest(actual.hex(), digest)


def _clean_login(value):
    value = "" if value is None else str(value).strip()
    if not value:
        raise ValueError("Нужен логин")
    if len(value) > MAX_LOGIN_LEN or any(ord(c) < 32 for c in value):
        raise ValueError(f"Логин должен быть без управляющих символов и не длиннее {MAX_LOGIN_LEN} знаков")
    return value


def _clean_nickname(value):
    value = "" if value is None else str(value).strip()
    if not value:
        raise ValueError("Никнейм не может быть пустым")
    if len(value) > MAX_NICKNAME_LEN or any(ord(c) < 32 for c in value):
        raise ValueError(f"Никнейм должен быть в одну строку и не длиннее {MAX_NICKNAME_LEN} знаков")
    return value


def public(row):
    login_name = row["name"]
    nickname = (row["nickname"] or "").strip() or login_name
    avatar = (row["avatar"] or "").strip()
    return {"id": row["id"], "name": login_name, "login": login_name,
            "nickname": nickname, "avatar": avatar,
            "avatar_url": f"/api/users/{row['id']}/avatar?v={avatar}" if avatar else "",
            "is_admin": bool(row["is_admin"]),
            "is_creator": bool(row["is_creator"]),
            "tg": row["tg_id"] and {"id": row["tg_id"], "name": row["tg_name"],
                                    "show": bool(row["tg_show"]), "notify": bool(row["tg_notify"])}}


def add(name, password, admin=False, nickname=None):
    if not (name or "").strip() or not password:
        raise ValueError("Нужны логин и пароль")
    login_name = _clean_login(name)
    nick = login_name if nickname is None or not str(nickname).strip() else _clean_nickname(nickname)
    with db() as conn:
        try:
            cur = conn.execute("""
                INSERT INTO users (name, nickname, avatar, pw, is_admin, is_creator)
                VALUES (?, ?, '', ?, ?, ? AND NOT EXISTS (SELECT 1 FROM users WHERE is_creator = 1))
            """, (login_name, nick, hash_password(password), int(admin), int(admin)))
        except sqlite3.IntegrityError:
            raise ValueError(f"Логин {login_name} уже занят") from None
        return cur.lastrowid


def _check_editable_profile(conn, user_id, allow_host_access):
    row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    if not row:
        raise LookupError("Нет такого пользователя")
    if not allow_host_access:
        if any(full or outside for full, outside, _ in host_access(read_settings(conn, user_id)).values()):
            raise PermissionError("Только создатель может менять профиль с доступом вне песочницы")
    return row


def update_profile(user_id, *, login=None, nickname=None, allow_host_access=True):
    new_login = None if login is None else _clean_login(login)
    new_nick = None if nickname is None else _clean_nickname(nickname)
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = _check_editable_profile(conn, user_id, allow_host_access)
        final_login = row["name"] if new_login is None else new_login
        final_nick = ((row["nickname"] or "").strip() or row["name"]) if new_nick is None else new_nick
        try:
            conn.execute("UPDATE users SET name = ?, nickname = ? WHERE id = ?",
                         (final_login, final_nick, user_id))
        except sqlite3.IntegrityError:
            raise ValueError(f"Логин {final_login} уже занят") from None
        if final_login != row["name"]:
            conn.execute("DELETE FROM login_failures WHERE name = ?", (row["name"],))
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    return public(updated)


def _encode_avatar(data):
    if not data:
        raise ValueError("Пустой файл изображения")
    if len(data) > MAX_AVATAR_BYTES:
        raise ValueError(f"Изображение больше {MAX_AVATAR_BYTES // 2 ** 20} МБ")
    try:
        with Image.open(io.BytesIO(data)) as image:
            if image.width * image.height > MAX_AVATAR_PIXELS:
                raise ValueError("Слишком большое разрешение изображения")
            image = ImageOps.exif_transpose(image)
            alpha = "A" in image.getbands() or "transparency" in image.info
            image = image.convert("RGBA" if alpha else "RGB")
            image = ImageOps.fit(image, (AVATAR_SIZE, AVATAR_SIZE), method=Image.Resampling.LANCZOS)
            out = io.BytesIO()
            image.save(out, "WEBP", quality=AVATAR_QUALITY, method=4)
            return out.getvalue()
    except ValueError as err:
        if "разрешение" in str(err):
            raise
        raise ValueError("Не удалось прочитать изображение") from err
    except (OSError, SyntaxError, Image.DecompressionBombError) as err:
        raise ValueError("Неподдерживаемый формат изображения") from err


def set_avatar(user_id, data, *, allow_host_access=True):
    webp = _encode_avatar(data)
    rev = hashlib.sha256(webp).hexdigest()[:12]
    target = avatar_path(user_id)
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _check_editable_profile(conn, user_id, allow_host_access)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        temp = f"{target}.{os.getpid()}.{threading.get_ident()}.tmp"
        try:
            with open(temp, "wb") as f:
                f.write(webp)
            os.replace(temp, target)
        except OSError:
            with contextlib.suppress(FileNotFoundError):
                os.remove(temp)
            raise
        conn.execute("UPDATE users SET avatar = ? WHERE id = ?", (rev, user_id))
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    return public(updated)


def clear_avatar(user_id, *, allow_host_access=True):
    with db() as conn:
        conn.execute("BEGIN IMMEDIATE")
        _check_editable_profile(conn, user_id, allow_host_access)
        conn.execute("UPDATE users SET avatar = '' WHERE id = ?", (user_id,))
        updated = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    with contextlib.suppress(FileNotFoundError):
        os.remove(avatar_path(user_id))
    return public(updated)


def set_password(user_id, password, *, current_password=None, require_current=False, allow_host_access=True):
    if not password:
        raise ValueError("Пустой пароль")
    if require_current and not current_password:
        raise ValueError("Введите старый пароль")
    hashed = hash_password(password)
    with db() as conn:
        if require_current or not allow_host_access:
            conn.execute("BEGIN IMMEDIATE")
        if require_current:
            row = conn.execute("SELECT pw FROM users WHERE id = ?", (user_id,)).fetchone()
            if not row or not verify_password(current_password, row["pw"]):
                raise ValueError("Неверный старый пароль")
        if not allow_host_access:
            if any(full or outside for full, outside, _ in host_access(read_settings(conn, user_id)).values()):
                raise PermissionError("Только создатель может сбросить пароль профиля с доступом вне песочницы")
        conn.execute("UPDATE users SET pw = ? WHERE id = ?", (hashed, user_id))
        # Смена пароля выкидывает все открытые входы.
        conn.execute("DELETE FROM logins WHERE user_id = ?", (user_id,))


def delete(user_id):
    with db() as conn:
        conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
    with contextlib.suppress(FileNotFoundError):
        os.remove(avatar_path(user_id))


def listing():
    with db() as conn:
        return [public(r) for r in conn.execute("SELECT * FROM users ORDER BY id")]


def check(name, password):
    with db() as conn:
        row = conn.execute("SELECT * FROM users WHERE name = ?", (name.strip(),)).fetchone()
    if row and verify_password(password, row["pw"]):
        return public(row)
    return None


def login(user_id):
    token = secrets.token_urlsafe(32)
    with db() as conn:
        conn.execute("DELETE FROM logins WHERE expires < ?", (time.time(),))
        conn.execute("INSERT INTO logins VALUES (?, ?, ?)", (token, user_id, time.time() + LOGIN_TTL))
    return token


def by_token(token):
    if not token:
        return None
    with db() as conn:
        row = conn.execute("SELECT users.* FROM logins JOIN users ON users.id = logins.user_id "
                           "WHERE token = ? AND expires > ?", (token, time.time())).fetchone()
    return public(row) if row else None


def logout(token):
    with db() as conn:
        conn.execute("DELETE FROM logins WHERE token = ?", (token,))


# Неудачные входы — в базе: перезапуск сервиса не обнуляет счётчик подбора пароля.

def locked(name):
    """Вход по имени закрыт: LOCK_AFTER неудач подряд, последняя — меньше LOCK_FOR назад."""
    with db() as conn:
        row = conn.execute("SELECT count, last FROM login_failures WHERE name = ?", (name,)).fetchone()
    return bool(row) and row["count"] >= LOCK_AFTER and time.time() - row["last"] < LOCK_FOR


def failed(name):
    """Ещё одна неудача. Если прошлая была дольше LOCK_FOR назад, счёт начинается заново."""
    now = time.time()
    with db() as conn:
        conn.execute("DELETE FROM login_failures WHERE last < ?", (now - LOCK_FOR,))  # старые не копим
        conn.execute("INSERT INTO login_failures VALUES (?, 1, ?) "
                     "ON CONFLICT(name) DO UPDATE SET count = count + 1, last = excluded.last", (name, now))


def succeeded(name):
    with db() as conn:
        conn.execute("DELETE FROM login_failures WHERE name = ?", (name,))


# Коды привязки Telegram — в базе: ссылка с сайта работает и после перезапуска.

def code_hash(code):
    return hashlib.sha256(code.encode()).hexdigest()


def new_tg_code(user_id, ttl):
    code = secrets.token_urlsafe(16)
    now = time.time()
    with db() as conn:
        conn.execute("DELETE FROM tg_codes WHERE expires < ?", (now,))
        conn.execute("INSERT INTO tg_codes VALUES (?, ?, ?)", (code_hash(code), user_id, now + ttl))
    return code


def take_tg_code(code):
    """id пользователя по коду; код одноразовый. None — нет такого или срок вышел."""
    with db() as conn:
        row = conn.execute("DELETE FROM tg_codes WHERE code = ? RETURNING user_id, expires",
                           (code_hash(code),)).fetchone()
    return row["user_id"] if row and row["expires"] >= time.time() else None


# --- Telegram ---

def link_tg(user_id, tg_id, tg_name):
    """Привязка Telegram-аккаунта; занятый другим пользователем аккаунт — ошибка."""
    with db() as conn:
        try:
            conn.execute("UPDATE users SET tg_id = ?, tg_name = ? WHERE id = ?", (tg_id, tg_name, user_id))
        except sqlite3.IntegrityError:
            raise ValueError("Этот Telegram уже привязан к другому пользователю") from None


def unlink_tg(user_id):
    with db() as conn:
        conn.execute("UPDATE users SET tg_id = NULL, tg_name = NULL WHERE id = ?", (user_id,))
        conn.execute("DELETE FROM tg_groups WHERE owner = ?", (user_id,))


def tg_prefs(user_id, show=None, notify=None):
    with db() as conn:
        if show is not None:
            conn.execute("UPDATE users SET tg_show = ? WHERE id = ?", (int(show), user_id))
        if notify is not None:
            conn.execute("UPDATE users SET tg_notify = ? WHERE id = ?", (int(notify), user_id))


def get(user_id):
    with db() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    return public(row) if row else None


def by_tg(tg_id):
    with db() as conn:
        row = conn.execute("SELECT * FROM users WHERE tg_id = ?", (tg_id,)).fetchone()
    return public(row) if row else None


def group_owner(chat_id):
    with db() as conn:
        row = conn.execute("SELECT owner FROM tg_groups WHERE chat_id = ?", (chat_id,)).fetchone()
    return row["owner"] if row else None


def set_group_owner(chat_id, user_id):
    with db() as conn:
        conn.execute("INSERT OR REPLACE INTO tg_groups VALUES (?, ?)", (chat_id, user_id))


# --- Права пользователя ---
# Отсутствующий ключ значит «разрешено» или «без лимита»: так новые модели
# из каталога codex доступны сразу, а старые пользователи ничего не теряют.

def read_settings(conn, user_id):
    row = conn.execute("SELECT settings FROM users WHERE id = ?", (user_id,)).fetchone()
    return clean(json.loads(row["settings"]) if row else {})


def settings(user_id):
    with db() as conn:
        return read_settings(conn, user_id)


def clean_prefs(raw):
    """Личные настройки пользователя: модели по умолчанию и типы уведомлений."""
    raw = raw if isinstance(raw, dict) else {}
    raw_defaults = raw.get("defaults") if isinstance(raw.get("defaults"), dict) else {}
    defaults = {}
    for engine in core.ENGINES:
        entry = raw_defaults.get(engine) if isinstance(raw_defaults.get(engine), dict) else {}
        model = str(entry.get("model") or "").strip()[:120]
        effort = str(entry.get("effort") or "").strip()[:40]
        defaults[engine] = {"model": model, "effort": effort}
    raw_notif = raw.get("notifications") if isinstance(raw.get("notifications"), dict) else {}
    notifications = {
        "enabled": bool(raw_notif.get("enabled", True)),
        "reply_ready": bool(raw_notif.get("reply_ready", True)),
        "errors": bool(raw_notif.get("errors", True)),
        "limits": bool(raw_notif.get("limits", True)),
    }
    return {"defaults": defaults, "notifications": notifications}


def prefs(user_id):
    with db() as conn:
        row = conn.execute("SELECT prefs FROM users WHERE id = ?", (user_id,)).fetchone()
    try:
        stored = json.loads(row["prefs"]) if row and row["prefs"] else {}
    except ValueError:
        stored = {}
    return clean_prefs(stored)


def save_prefs(user_id, raw):
    data = clean_prefs(raw)
    with db() as conn:
        conn.execute("UPDATE users SET prefs = ? WHERE id = ?", (json.dumps(data, ensure_ascii=False), user_id))
    return data


def host_access(data):
    return {engine: (access["full_access"], access["unsandboxed"], access["unsandboxed_commands"])
            for engine, access in data["access"].items()}


def save_settings(user_id, raw, *, allow_host_access=True):
    data = clean(raw)
    with db() as conn:
        if not allow_host_access or "show_chat_limits" not in raw:
            conn.execute("BEGIN IMMEDIATE")
            previous = read_settings(conn, user_id)
            if not allow_host_access and host_access(data) != host_access(previous):
                raise PermissionError("Только создатель может менять доступ вне песочницы")
            if "show_chat_limits" not in raw:
                data["show_chat_limits"] = previous["show_chat_limits"]
        conn.execute("UPDATE users SET settings = ? WHERE id = ?", (json.dumps(data), user_id))
    return data


def set_chat_limit_display(user_id, show):
    with contextlib.closing(db()) as conn, conn:
        conn.execute(
            "UPDATE users SET settings = json_set(settings, '$.show_chat_limits', json(?)) WHERE id = ?",
            (json.dumps(show), user_id),
        )


def percent(value):
    value = int(value)
    if not 0 <= value <= 100:
        raise ValueError("Лимит — от 0 до 100%")
    return value


def clean(raw):
    """Настройки с умолчаниями; мусор и неизвестные ключи отбрасываются."""
    quota = int(raw.get("quota_mb") or 0)
    if quota < 0:
        raise ValueError("Квота не может быть отрицательной")
    compact = int(raw.get("compact_mb", general.get(general.COMPACT_MB.name)) or 0)
    if compact < 0:
        raise ValueError("Порог сжатия не может быть отрицательным")
    access = raw.get("access") or {}
    engines = {}
    for engine, conf in (raw.get("engines") or {}).items():
        if engine not in core.ENGINES:
            raise ValueError(f"Неизвестная сеть {engine}")
        engines[engine] = {
            "on": bool(conf.get("on", True)),
            "limit_5h": percent(conf.get("limit_5h", 100)),
            "limit_week": percent(conf.get("limit_week", 100)),
            "models": {str(slug): {"on": bool(m.get("on", True)),
                                   "efforts": [str(e) for e in m.get("efforts", [])]}
                       for slug, m in (conf.get("models") or {}).items()},
        }
    return {"quota_mb": quota,
            "show_chat_limits": raw.get("show_chat_limits") is not False,
            "compact_mb": compact,  # сессия больше — предложить «Сжать беседу»; 0 — не предлагать
            "access": {engine: engine_access(access, engine) for engine in ACCESS},
            "engines": engines}


def engine_access(access, engine):
    conf = access.get(engine)
    if not isinstance(conf, dict):
        conf = access  # старый формат: одни галочки на все сети
    result = {k: bool(conf.get(k, default)) for k, default in ACCESS[engine].items()}
    if "memory" in result and "memory" not in conf:
        result["memory"] = result["write"]  # раньше память шла под «Изменением файлов»
    if engine == "codex" and not result["write"]:
        result["memory"] = False  # CLI не поддерживает writable-root в виде отдельного файла
    for key in LISTS[engine]:
        check = (site if key.endswith("sites") else skill if key == "skills_off"
                 else codex_command if engine == "codex" else command)
        result[key] = [check(v) for v in conf.get(key) or [] if str(v).strip()]
    return result


def site(value):
    """«https://Пример.рф/путь» -> «xn--e1afmkfd.xn--p1ai»: в правило CLI идёт только хост."""
    host = re.sub(r"^[a-z]+://", "", str(value).strip().lower()).split("/")[0]
    try:
        host = host.encode("idna").decode()
    except UnicodeError:
        pass  # SITE ниже отклонит
    if not SITE.fullmatch(host):
        raise ValueError(f"Не похоже на адрес сайта: {value}")
    return host


def skill(value):
    value = str(value).strip()
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", value):
        raise ValueError(f"Неверное имя скилла: {value}")
    return value


def command(value):
    value = " ".join(str(value).split())
    # Скобки закрыли бы правило Bash(...) раньше времени.
    if len(value) > 200 or "(" in value or ")" in value:
        raise ValueError(f"Команда должна быть без скобок и короче 200 знаков: {value}")
    return value


def codex_command(value):
    """У codex правило — начало команды по словам: без звёздочек, кавычки закрыты."""
    value = command(value)
    try:
        words = shlex.split(value)
    except ValueError:
        words = []
    if not words or "*" in value:
        raise ValueError(f"Команда для ChatGPT — без звёздочек и с закрытыми кавычками: {value}")
    return value


def engine_conf(data, engine):
    return data["engines"].get(engine) or {"on": True, "limit_5h": 100, "limit_week": 100, "models": {}}


def available(data):
    """Сети и модели, доступные пользователю: в .env, в системе и в его правах.

    У модели efforts — разрешённые уровни, auto — можно ли не задавать уровень
    (только если ни один уровень не урезан: иначе CLI мог бы выбрать запрещённый).
    """
    catalog = core.models()
    result = {}
    for engine in core.engines():
        conf = engine_conf(data, engine)
        if not conf["on"]:
            continue
        listed = []
        for m in catalog[engine]:
            rule = conf["models"].get(m["slug"])
            if rule and not rule["on"]:
                continue
            efforts = [e for e in m["efforts"] if not rule or e in rule["efforts"]]
            if m["efforts"] and not efforts:
                continue  # сняты все уровни — модель недоступна
            listed.append({**m, "efforts": efforts, "auto": efforts == m["efforts"]})
        if listed:
            result[engine] = listed
    return result


def main():
    parser = argparse.ArgumentParser(description="Пользователи NexusAI")
    sub = parser.add_subparsers(dest="cmd", required=True)
    cmd = sub.add_parser("add", help="создать пользователя")
    cmd.add_argument("name", help="логин для входа")
    cmd.add_argument("--nickname", help="отображаемый никнейм (по умолчанию совпадает с логином)")
    cmd.add_argument("--admin", action="store_true")
    sub.add_parser("passwd", help="сменить пароль").add_argument("name", help="логин пользователя")
    sub.add_parser("list", help="список пользователей")
    args = parser.parse_args()
    if args.cmd == "list":
        for u in listing():
            label = u["login"] if u["nickname"] == u["login"] else f"{u['nickname']} (@{u['login']})"
            role = "(создатель)" if u["is_creator"] else "(админ)" if u["is_admin"] else ""
            print(u["id"], label, role)
        return
    password = getpass.getpass("Пароль: ")
    if password != getpass.getpass("Ещё раз: "):
        raise SystemExit("Пароли не совпали")
    if args.cmd == "add":
        print("Создан пользователь", add(args.name, password, args.admin, nickname=args.nickname))
    else:
        found = [u for u in listing() if u["login"] == args.name]
        if not found:
            raise SystemExit("Нет такого пользователя")
        set_password(found[0]["id"], password)
        print("Пароль изменён")


if __name__ == "__main__":
    main()
