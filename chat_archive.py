"""Weekly cold storage for individual chats, with reversible file moves."""
import asyncio
import contextlib
import filecmp
import glob
import gzip
import json
import logging
import os
import shutil
import stat
import tarfile
import time
import uuid
from collections import Counter
from datetime import datetime
from pathlib import Path, PurePosixPath

import core
import jobs
import session_files
import settings
import usage
import users

log = logging.getLogger("nexus.archive")
running = set()
restorations = {}
MANUAL_ARCHIVE_DELAY_SECONDS = 3
manual_archives = {}  # (uid, chat) -> monotonic deadline


def archive_root(uid):
    return Path(core.user_dir(uid)) / "archive"


def record(directory):
    if not directory.is_dir() or directory.is_symlink() or not core.CHAT_ID.fullmatch(directory.name):
        return None
    try:
        info = json.loads((directory / "manifest.json").read_text())
        info["size"] = (directory / "chat.tar.gz").stat().st_size
    except (OSError, ValueError):
        return None
    return info if info.get("id") == directory.name and info.get("version") == 1 else None


def listing(uid):
    directory = archive_root(uid)
    if not directory.is_dir():
        return []
    return sorted(filter(None, (record(path) for path in directory.iterdir())),
                  key=lambda item: item["archived"], reverse=True)


def has_archives(uid):
    directory = archive_root(uid)
    return directory.is_dir() and any(record(path) for path in directory.iterdir())


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, value):
    temp = path.with_suffix(".tmp")
    with temp.open("w", encoding="utf-8") as file:
        json.dump(value, file, ensure_ascii=False)
        file.flush()
        os.fsync(file.fileno())
    temp.replace(path)
    sync_directory(path.parent)


def rollback(user_root, transaction):
    journal = transaction / "moves.json"
    if journal.exists():
        for source, target in reversed(json.loads(journal.read_text())):
            src, dst = user_root / source, user_root / target
            if os.path.lexists(dst) and not os.path.lexists(src):
                session_files.directory(src.parent)
                dst.rename(src)
                sync_directory(src.parent)
                sync_directory(dst.parent)
    shutil.rmtree(transaction)


def recover(uid):
    root = archive_root(uid)
    for path in root.glob(".done-*"):
        shutil.rmtree(path)
    for path in root.glob(".pending-*"):
        rollback(root.parent, path)


@contextlib.contextmanager
def transaction(uid, chat):
    directory = session_files.directory(archive_root(uid))
    recover(uid)
    stage = directory / (".pending-" + chat)
    stage.mkdir(mode=0o700)
    try:
        yield stage
    except BaseException:
        rollback(directory.parent, stage)
        raise
    else:
        committed = stage.rename(directory / (".done-" + chat))
        sync_directory(directory)
        try:
            shutil.rmtree(committed)
        except OSError:
            log.exception("Could not clear committed archive staging %s", chat)


def move_files(uid, stage, moves):
    root = archive_root(uid).parent
    write_json(stage / "moves.json", [(str(a.relative_to(root)), str(b.relative_to(root))) for a, b in moves])
    for source, target in moves:
        if os.path.lexists(target):
            raise FileExistsError(target)
        session_files.directory(target.parent)
        source.rename(target)
        sync_directory(source.parent)
        sync_directory(target.parent)


def session_ids(meta):
    return {(meta["engine"], meta.get("sid"))} | {
        (t["from_engine"], t.get("from_sid")) for t in meta.get("transfers", [])}


def native_paths(home, sessions):
    for engine, sid in sessions:
        if not sid or Path(sid).name != sid or sid in (".", ".."):
            continue
        if engine == "claude":
            for folder in (home / "claude/projects").glob("*"):
                yield folder / (sid + ".jsonl")
                yield folder / sid
        elif engine == "codex":
            yield from (home / "codex-home/sessions").glob(f"*/*/*/rollout-*-{glob.escape(sid)}.jsonl")
        elif engine == "agy":
            agy = home / "agy/.gemini/antigravity-cli"
            yield from (agy / "conversations").glob(glob.escape(sid) + ".*")
            yield agy / "brain" / sid


def chat_paths(home, meta):
    chat = meta["id"]
    return [
        *(home / "chats" / (chat + ext) for ext in (".json", ".jsonl", ".links.json")),
        home / "data/workspaces" / chat,
        home / "voice" / chat,
        *native_paths(home, session_ids(meta)),
    ]


def private_library_files(workspace, library):
    """Only remove shelf entries whose hard links are all in this workspace."""
    linked = session_files.shelved(library)
    counts = Counter()
    for current, dirs, names in os.walk(workspace):
        if Path(current) == workspace:
            dirs[:] = [name for name in dirs if name not in {".nexus-tmp", ".nexus-cache"}]
        for name in names:
            info = (Path(current) / name).lstat()
            if stat.S_ISREG(info.st_mode):
                counts[session_files.inode(info)] += 1
    for key, path in linked.items():
        if counts[key] and path.stat().st_nlink == counts[key] + 1:
            yield path


def archive_chat(uid, chat, cutoff=None):
    meta = core.load_chat(uid, chat)
    if not meta or (archive_root(uid) / chat).exists():
        return False
    if cutoff is not None and (meta.get("important") or meta["last_accessed"] > cutoff):
        return False
    root = archive_root(uid).parent
    workspace = root / "data/workspaces" / chat
    used_by_others = set().union(*(session_ids(other) for other in core.list_chats(uid) if other["id"] != chat))
    shared_sessions = set(native_paths(root, session_ids(meta) & used_by_others))
    paths = sorted({p for p in chat_paths(root, meta) if os.path.lexists(p)})
    for path in paths:
        if path.parent.resolve() != path.parent:
            raise OSError("Chat directory contains a symbolic link in its path")

    def include(member):
        name = PurePosixPath(member.name)
        if name.parts[:3] == ("data", "workspaces", chat) and name.parts[3:4] in (
                (".nexus-tmp",), (".nexus-cache",)):
            return None
        if not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
            raise OSError(f"Cannot archive special file {member.name}")
        return member

    with transaction(uid, chat) as stage:
        package = stage / "package"
        package.mkdir(mode=0o700)
        payload = package / "chat.tar.gz"
        with payload.open("wb") as file:
            with tarfile.open(fileobj=file, mode="w:gz", compresslevel=5) as archive:
                for path in paths:
                    archive.add(path, arcname=str(path.relative_to(root)), filter=include)
            file.flush()
            os.fsync(file.fileno())
        # Read through gzip's checksum before replacing the active copy.
        with gzip.open(payload, "rb") as file:
            while file.read(1024 * 1024):
                pass
        current = core.load_chat(uid, chat)
        if current != meta:
            return False
        write_json(package / "manifest.json", {
            "version": 1, "id": chat, "title": meta.get("title") or "Новая беседа",
            "created": meta["created"], "archived": time.time(),
        })
        shelf = list(private_library_files(workspace, core.library(uid)))
        moves = [(p, stage / "original" / p.relative_to(root))
                 for p in paths + shelf if p not in shared_sessions]
        moves.append((package, archive_root(uid) / chat))
        move_files(uid, stage, moves)
    return True


def unpack(payload, target):
    """Extract regular data first, then recreate symlinks, never walking through them."""
    symlinks = []
    with tarfile.open(payload, "r:gz") as archive:
        members = archive.getmembers()
        required = sum(m.size for m in members if m.isfile())
        if required > shutil.disk_usage(target).free:
            raise jobs.Refused(507, "На сервере недостаточно места для распаковки архива.")
        for member in members:
            if member.issym():
                # data_filter would reject an absolute link even though we are only recording it.
                path = PurePosixPath(member.name)
                if path.is_absolute() or ".." in path.parts:
                    raise ValueError("Invalid archive link path")
                symlinks.append(member)
        archive.extractall(target, members=(m for m in members if not m.issym()), filter="data")
    for member in symlinks:
        link = target / member.name
        session_files.directory(link.parent)
        link.symlink_to(member.linkname)


def restore_library(uid, stage, extracted, chat):
    """Recreate shelf hard links, preserving existing files and shared links."""
    library = Path(core.library(uid))
    work = extracted / "data/workspaces" / chat
    manifest = extracted / "chats" / (chat + ".links.json")
    if not manifest.is_file():
        return [], set()
    session_files.directory(work / 'files/general')
    links = json.loads(manifest.read_text())
    moves, mapping, reused, seen = [], {}, set(), {}
    for rel, old in links.items():
        source = session_files.contained(work / "files/general", rel)
        if source is None or source.is_symlink() or not source.is_file():
            continue
        key = session_files.inode(source.stat())
        target = seen.get(key)
        if target is None:
            candidate = session_files.contained(library, old)
            if candidate and candidate.is_file() and not candidate.is_symlink() and filecmp.cmp(source, candidate, shallow=False):
                target = candidate
                reused.add(session_files.inode(target.stat()))
            else:
                target = session_files.vacant(candidate or (library / source.name))
                while target in seen.values():
                    target = target.with_name(uuid.uuid4().hex[:8] + "_" + source.name)
                link = stage / "shelf" / str(len(moves))
                link.parent.mkdir(exist_ok=True)
                os.link(source, link)
                moves.append((link, target))
            seen[key] = target
        if target.is_file() and session_files.inode(target.stat()) in reused:
            source.unlink()
            os.link(target, source)
        mapping[rel] = str(target.relative_to(library))
    write_json(manifest, mapping)
    return moves, reused


def restored_bytes(paths, reused):
    seen = set(reused)
    total = 0
    for path in paths:
        entries = [path]
        if path.is_dir() and not path.is_symlink():
            entries = (Path(folder) / name for folder, dirs, names in os.walk(path)
                       for name in names + dirs)
        for entry in entries:
            info = entry.lstat()
            key = session_files.inode(info)
            if not stat.S_ISDIR(info.st_mode) and key not in seen:
                seen.add(key)
                total += info.st_size
    return total


def restore(uid, chat):
    root = archive_root(uid).parent
    directory = archive_root(uid) / chat
    info = record(directory)
    if not info:
        raise jobs.Refused(404, "Архив не найден.")
    if core.load_chat(uid, chat):
        raise jobs.Refused(409, "Эта беседа уже восстановлена.")
    with transaction(uid, chat) as stage:
        extracted = stage / "extracted"
        extracted.mkdir()
        unpack(directory / "chat.tar.gz", extracted)
        metadata = extracted / "chats" / (chat + ".json")
        if metadata.is_symlink() or metadata.parent.is_symlink():
            raise ValueError("Invalid chat metadata path")
        meta = json.loads(metadata.read_text())
        if meta["id"] != chat:
            raise ValueError("Invalid chat metadata")
        meta["last_accessed"] = time.time()
        write_json(metadata, meta)
        shelf_moves, reused = restore_library(uid, stage, extracted, chat)
        moves = []
        native = set(native_paths(extracted, session_ids(meta)))
        for origin in dict.fromkeys(chat_paths(extracted, meta)):
            if not os.path.lexists(origin):
                continue
            destination = root / origin.relative_to(extracted)
            if os.path.lexists(destination):
                if origin in native:
                    continue  # The same session is still attached to another chat.
                raise jobs.Refused(409, "Данные беседы уже существуют.")
            moves.append((origin, destination))
        quota = users.settings(uid)["quota_mb"] * 2 ** 20
        used = usage.disk(uid)["total"] - core.tree_size(directory) if quota else 0
        required = restored_bytes([src for src, _ in moves], reused) if quota else 0
        if quota and used + required > quota:
            raise jobs.Refused(507, f"Недостаточно места для восстановления. Нужно {jobs.human(required)}, "
                                    f"доступно {jobs.human(max(0, quota - used))}.")
        move_files(uid, stage, shelf_moves + moves + [(directory, stage / "consumed")])


def account_busy(uid):
    import tg

    return (uid in jobs.archive_users or jobs.account_requests[uid]
            or any(owner == uid and lock.locked() for (owner, _), lock in tg.locks.items())
            or any(owner == uid for owner, _ in jobs.jobs)
            or any(owner == uid and count for (owner, _), count in jobs.transcribing.items()))


async def run_reserved(uid, work, *args):
    jobs.archive_users.add(uid)
    jobs.save_busy()
    task = asyncio.create_task(asyncio.to_thread(work, uid, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise
    finally:
        jobs.archive_users.discard(uid)
        jobs.save_busy()


async def sweep(conf):
    cutoff = time.time() - conf["inactive_days"] * 86400
    pending = False
    for user in await asyncio.to_thread(users.listing):
        uid = user["id"]
        for chat in await asyncio.to_thread(core.list_chats, uid):
            if jobs.draining() or not settings.get(settings.CHAT_ARCHIVE.name)["enabled"]:
                return False
            if chat.get("important") or (uid, chat["id"]) in manual_archives or chat["last_accessed"] > cutoff:
                continue
            if account_busy(uid):
                pending = True
                break
            try:
                await run_reserved(uid, archive_chat, chat["id"], cutoff)
            except (OSError, ValueError, tarfile.TarError):
                log.exception("Could not archive chat %s for user %s", chat["id"], uid)
    return not pending


def slot(conf, now):
    if conf["enabled"] and settings.AUTO_UPDATE_DAYS[now.weekday()] in conf["days"] and now.hour in conf["hours"]:
        return now.strftime("%Y-%m-%dT%H")
    return None


def recover_all():
    for user in users.listing():
        recover(user["id"])


async def poll():
    state = Path(core.DATA) / "chat-archive-schedule.json"
    while True:
        try:
            conf = settings.get(settings.CHAT_ARCHIVE.name)
            scheduled = slot(conf, datetime.now())
            last = json.loads(state.read_text()) if state.exists() else None
            if scheduled and scheduled != last and not jobs.draining() and await sweep(conf):
                write_json(state, scheduled)
        except Exception:
            log.exception("Chat archive scheduler")
        await asyncio.sleep(30)


async def finish_manual_archive(uid, chat, deadline):
    key = (uid, chat)
    try:
        await asyncio.sleep(max(0, deadline - time.monotonic()))
        while manual_archives.get(key) == deadline and not jobs.draining():
            if not account_busy(uid):
                await run_reserved(uid, archive_chat, chat)
                return
            await asyncio.sleep(.25)
    except Exception:
        log.exception("Could not archive chat %s for user %s", chat, uid)
    finally:
        if manual_archives.get(key) == deadline:
            del manual_archives[key]


def schedule_manual_archive(uid, chat):
    key = (uid, chat)
    if jobs.draining() or uid in jobs.archive_users or key in jobs.jobs or jobs.transcribing[key]:
        raise jobs.Refused(409, "Дождитесь окончания обработки беседы и повторите.")
    deadline = manual_archives.get(key)
    if deadline is None:
        deadline = time.monotonic() + MANUAL_ARCHIVE_DELAY_SECONDS
        manual_archives[key] = deadline
        task = asyncio.create_task(finish_manual_archive(uid, chat, deadline))
        running.add(task)
        task.add_done_callback(running.discard)
    return {
        "duration": MANUAL_ARCHIVE_DELAY_SECONDS,
        "remaining": max(0, deadline - time.monotonic()),
    }


def cancel_manual_archive(uid, chat):
    key = (uid, chat)
    deadline = manual_archives.get(key)
    if deadline is None or time.monotonic() >= deadline:
        raise jobs.Refused(409, "Время отмены переноса в архив истекло.")
    del manual_archives[key]


async def finish_restore(uid, chat):
    try:
        await run_reserved(uid, restore, chat)
        restorations[uid] = {"id": chat, "state": "done"}
    except jobs.Refused as error:
        restorations[uid] = {"id": chat, "state": "error", "message": str(error)}
    except Exception:
        log.exception("Could not restore chat %s for user %s", chat, uid)
        restorations[uid] = {"id": chat, "state": "error", "message": "Не удалось восстановить беседу."}


def start_restore(uid, chat):
    if jobs.draining() or account_busy(uid):
        raise jobs.Refused(409, jobs.ARCHIVE_BUSY)
    if not core.CHAT_ID.fullmatch(chat) or not record(archive_root(uid) / chat):
        raise jobs.Refused(404, "Архив не найден.")
    restorations[uid] = {"id": chat, "state": "running"}
    # Reserve synchronously before another request can use this account.
    jobs.archive_users.add(uid)
    jobs.save_busy()
    task = asyncio.create_task(finish_restore(uid, chat))
    running.add(task)
    task.add_done_callback(running.discard)
