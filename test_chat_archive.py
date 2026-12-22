"""Archive round trips using isolated users and fixture CLI sessions."""
import asyncio
import os
import shutil
import time
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

import test_core  # initialize the isolated test environment
import chat_archive
import core
import jobs
import settings
import usage


class ChatArchive(unittest.TestCase):
    def setUp(self):
        self.uid = 712
        self.home = Path(core.user_dir(self.uid))
        self.meta = core.create_chat(self.uid, "codex", "gpt")
        self.chat = self.meta["id"]
        self.meta.update(sid="thread-archive", title="Отчёты")
        core.save_chat(self.uid, self.meta)
        self.workspace = Path(core.workspace(self.uid, self.chat))
        self.archive = chat_archive.archive_root(self.uid) / self.chat
        self.addCleanup(shutil.rmtree, self.home, True)
        self.session = self.home / "codex-home/sessions/2026/12/20/rollout-2026-12-20-thread-archive.jsonl"
        self.session.parent.mkdir(parents=True)
        self.session.write_text("native session")
        core.append_history(self.uid, self.chat, {"kind": "user", "text": "Переписка"})
        self.voice = Path(core.voice_dir(self.uid, self.chat)) / "voice.webm"
        self.voice.parent.mkdir(parents=True)
        self.voice.write_bytes(b"recording")
        (self.workspace / "files/general/report.txt").write_bytes(b"abc" * 80000)
        (self.workspace / "files/from_user/pending.txt").write_text("pending")
        (self.workspace / "link").symlink_to(self.workspace / "files/from_user/pending.txt")
        (self.workspace / ".nexus-tmp").mkdir()
        os.mkfifo(self.workspace / ".nexus-tmp/tracing")
        core.shelve(self.uid, self.chat)
        self.shelf = Path(core.library(self.uid)) / "report.txt"

    def move_to_archive(self):
        self.assertTrue(chat_archive.archive_chat(self.uid, self.chat, self.meta["last_accessed"]))

    def test_round_trip_and_quota(self):
        self.assertFalse(chat_archive.archive_chat(self.uid, self.chat, self.meta["last_accessed"] - 1))
        self.move_to_archive()
        self.assertFalse(self.session.exists())
        self.assertFalse(self.workspace.exists())
        self.assertFalse(self.voice.exists())
        self.assertFalse(self.shelf.exists())
        self.assertIsNone(core.load_chat(self.uid, self.chat))
        info, = chat_archive.listing(self.uid)
        self.assertEqual(info["title"], "Отчёты")
        self.assertEqual(info["created"], self.meta["created"])
        self.assertEqual(info["size"], (self.archive / "chat.tar.gz").stat().st_size)
        self.assertGreaterEqual(usage.disk(self.uid)["total"], info["size"])
        with patch("users.settings", return_value={"quota_mb": 1}), patch(
                "usage.disk", return_value={"total": 2 ** 20 + info["size"] - 100}):
            with self.assertRaises(jobs.Refused) as refused:
                chat_archive.restore(self.uid, self.chat)
            self.assertEqual(refused.exception.status, 507)
        self.assertTrue(self.archive.is_dir())
        self.assertFalse(self.workspace.exists())
        with patch("users.settings", return_value={"quota_mb": 1}):
            chat_archive.restore(self.uid, self.chat)
        meta = core.load_chat(self.uid, self.chat)
        self.assertGreater(meta["last_accessed"], self.meta["last_accessed"])
        self.assertEqual(meta["updated"], self.meta["updated"])
        self.assertEqual(core.history(self.uid, self.chat)[0]["text"], "Переписка")
        self.assertEqual(self.session.read_text(), "native session")
        self.assertEqual(self.voice.read_bytes(), b"recording")
        self.assertEqual((self.workspace / "link").read_text(), "pending")
        self.assertFalse((self.workspace / ".nexus-tmp").exists())
        self.assertTrue(os.path.samefile(self.shelf, self.workspace / "files/general/report.txt"))
        self.assertFalse(chat_archive.has_archives(self.uid))

    def test_shared_library_file_stays_linked(self):
        other = core.create_chat(self.uid, "claude", "sonnet")
        other_file = Path(core.workspace(self.uid, other["id"])) / "files/general/report.txt"
        os.link(self.shelf, other_file)
        core.shelve(self.uid, other["id"])
        self.move_to_archive()
        self.assertTrue(os.path.samefile(self.shelf, other_file))
        with patch("users.settings", return_value={"quota_mb": 0}):
            chat_archive.restore(self.uid, self.chat)
        self.assertTrue(os.path.samefile(self.shelf, self.workspace / "files/general/report.txt"))

    def test_failed_move_leaves_the_active_chat_intact(self):
        rename = Path.rename
        def fail_publish(src, dest):
            if dest == self.archive:
                raise OSError("simulated failure")
            return rename(src, dest)
        with patch.object(Path, "rename", fail_publish), self.assertRaises(OSError):
            self.move_to_archive()
        self.assertFalse(self.archive.exists())
        self.assertTrue(self.session.is_file())
        self.assertTrue(self.shelf.is_file())
        self.assertTrue(self.workspace.is_dir())
        self.assertEqual(core.load_chat(self.uid, self.chat), self.meta)

    def test_crash_recovery_reverts_incomplete_moves(self):
        stage = chat_archive.archive_root(self.uid) / (".pending-" + self.chat)
        stage.mkdir(parents=True)
        chat_archive.move_files(self.uid, stage, [(self.workspace, stage / "original")])
        self.assertFalse(self.workspace.exists())
        chat_archive.recover(self.uid)
        self.assertTrue(self.workspace.exists())
        self.assertFalse(stage.exists())

    def test_archive_survives_failed_restore(self):
        self.move_to_archive()
        rename = Path.rename
        def fail_restore(src, dest):
            if dest == self.workspace:
                raise OSError("simulated failure")
            return rename(src, dest)
        with patch("users.settings", return_value={"quota_mb": 0}), patch.object(Path, "rename", fail_restore):
            with self.assertRaises(OSError):
                chat_archive.restore(self.uid, self.chat)
        self.assertTrue(self.archive.is_dir())
        self.assertFalse(self.shelf.exists())
        self.assertIsNone(core.load_chat(self.uid, self.chat))

    def test_sweep_checks_users_in_order_and_retries_busy_accounts(self):
        conf = {"enabled": True, "inactive_days": 30}
        now = time.time()
        threshold = now - 30 * 86400
        accounts = [{"id": uid} for uid in (1, 2, 3)]
        chats = [{"id": "stale", "last_accessed": threshold}, {"id": "fresh", "last_accessed": now}]
        with patch("chat_archive.time.time", return_value=now), patch("chat_archive.users.listing", return_value=accounts), \
                patch("chat_archive.core.list_chats", return_value=chats), patch("chat_archive.settings.get", return_value=conf), \
                patch("chat_archive.jobs.draining", return_value=False), patch("chat_archive.account_busy", side_effect=lambda uid: uid == 2), \
                patch("chat_archive.run_reserved", new_callable=unittest.mock.AsyncMock) as archive:
            self.assertFalse(asyncio.run(chat_archive.sweep(conf)))
        self.assertEqual(archive.await_args_list, [
            unittest.mock.call(1, chat_archive.archive_chat, "stale", threshold),
            unittest.mock.call(3, chat_archive.archive_chat, "stale", threshold),
        ])

    def test_important_chat_stays_active_until_unmarked(self):
        from app import ChatImportance, change_chat_importance

        owner = {"id": self.uid}
        stale_metadata = self.meta.copy()
        self.assertEqual(change_chat_importance(self.chat, ChatImportance(important=True), owner),
                         {"important": True})
        core.save_chat(self.uid, stale_metadata)
        self.assertTrue(core.load_chat(self.uid, self.chat)["important"])
        self.assertTrue(core.search(self.uid, "Отчёты")[0]["important"])
        self.assertFalse(chat_archive.archive_chat(self.uid, self.chat, time.time()))
        self.assertTrue(self.workspace.is_dir())
        self.assertFalse(self.archive.exists())
        change_chat_importance(self.chat, ChatImportance(important=False), owner)
        self.assertFalse(core.load_chat(self.uid, self.chat)["important"])
        self.move_to_archive()

    def test_manual_archive_timeout_and_independent_cancellation(self):
        import app

        owner = {"id": self.uid, "tg": None}
        other = core.create_chat(self.uid, "claude", "sonnet")["id"]
        core.set_chat_important(self.uid, other, True)

        async def run():
            first = await app.schedule_chat_archive(self.chat, owner)
            second = await app.schedule_chat_archive(other, owner)
            self.assertGreater(first["remaining"], 0)
            self.assertEqual(second["duration"], first["duration"])
            self.assertEqual(app.chats(owner), [])
            self.assertEqual((await app.chat_archive_status(other, owner))["state"], "pending")
            with self.assertRaises(app.HTTPException):
                await app.cancel_chat_archive(self.chat, {"id": self.uid + 1})
            await app.cancel_chat_archive(self.chat, owner)
            self.assertEqual([meta["id"] for meta in app.chats(owner)], [self.chat])
            await asyncio.gather(*chat_archive.running)
            self.assertEqual((await app.chat_archive_status(other, owner))["state"], "archived")
            self.assertEqual((await app.chat_archive_status(self.chat, owner))["state"], "active")
            self.assertIsNotNone(core.load_chat(self.uid, self.chat))

        with patch("chat_archive.MANUAL_ARCHIVE_DELAY_SECONDS", 0.1):
            asyncio.run(run())

    def test_schedule_slot(self):
        conf = settings.CHAT_ARCHIVE.convert({"enabled": True, "days": ["mon"], "hours": [3], "inactive_days": 20})
        self.assertEqual(chat_archive.slot(conf, datetime(2026, 12, 21, 3, 42)), "2026-12-21T03")
        self.assertIsNone(chat_archive.slot(conf, datetime(2026, 12, 21, 4)))
        with self.assertRaises(ValueError):
            settings.CHAT_ARCHIVE.convert({**conf, "inactive_days": 0})

    def test_background_restore_status(self):
        self.move_to_archive()
        async def restore():
            chat_archive.start_restore(self.uid, self.chat)
            self.assertEqual(chat_archive.restorations[self.uid]["state"], "running")
            self.assertIn(self.uid, jobs.archive_users)
            await asyncio.gather(*chat_archive.running)
            self.assertEqual(chat_archive.restorations[self.uid]["state"], "done")
            self.assertNotIn(self.uid, jobs.archive_users)
        with patch("users.settings", return_value={"quota_mb": 0}):
            asyncio.run(restore())
