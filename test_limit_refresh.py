"""Расписания и служебные сессии, без обращения к подпискам."""
import asyncio
import atexit
import json
import os
import tempfile
import time
import unittest
import uuid
from datetime import datetime
from pathlib import Path
from unittest.mock import AsyncMock, patch

if "NEXUS_DATA" not in os.environ:
    root = tempfile.TemporaryDirectory()
    atexit.register(root.cleanup)
    os.environ["NEXUS_DATA"] = root.name

import core
import jobs
import limit_refresh as controller
import refresh_turn
import settings
import usage


class Refresh(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(patch.object(core, "DATA", tmp.name))
        self.enterContext(patch.object(settings, "path", return_value=str(Path(tmp.name) / "settings.json")))
        self.enterContext(patch.dict(settings._values))
        self.enterContext(patch.object(core, "engines", return_value=core.ENGINES))
        self.enterContext(patch.object(jobs, "save_busy"))
        self.enterContext(patch.object(jobs, "draining", return_value=False))
        self.now = datetime(2026, 12, 21, 5, 59).timestamp()  # понедельник
        self.enterContext(patch("time.time", side_effect=lambda: self.now))
        self.refresh = self.enterContext(patch.object(usage, "refresh"))
        self.sid = str(uuid.uuid4())
        self.turn = self.enterContext(patch.object(refresh_turn, "regenerate", return_value=(self.sid, 0)))
        for param in settings.LIMIT_REFRESH.values():
            settings.set(param.name, {"enabled": False})

    def test_validation(self):
        p = settings.LIMIT_REFRESH["codex"]
        for invalid in [{"enabled": "false"}, {"mode": "bad"}, {"mode": "daily"},
                        {"mode": "weekly", "weekly": {"sun": []}}, {"weekly": {"bad": ["12:00"]}},
                        {"daily": ["24:00"]}, {"daily": ["06:60"]}, {"daily": [6]}]:
            with self.assertRaises(ValueError):
                p.convert({"enabled": True, **invalid})
        conf = p.convert({"enabled": True, "mode": "daily", "daily": ["12:30", "06:00", "06:00"]})
        self.assertEqual(conf["daily"], ["06:00", "12:30"])
        self.assertEqual(controller.next_calendar(conf, self.now + 60), self.now + 60 + 390 * 60)

    async def test_first_reset_then_fixed_interval_persisted(self):
        settings.set("codex_limit_refresh", {"enabled": True})
        reset = self.now + 800
        self.refresh.side_effect = lambda name: usage.store(name, {"five_hour": (40, reset)})
        await controller.tick("codex")
        self.turn.assert_awaited_once_with("codex", controller.folder("codex"), None)
        self.assertEqual(controller.read("codex")["next_at"], reset)
        settings.load()
        self.assertGreater(await controller.tick("codex"), 0)
        self.now = reset + 9
        await controller.tick("codex")
        self.turn.assert_awaited_with("codex", controller.folder("codex"), self.sid)
        self.assertEqual(controller.read("codex")["next_at"], reset + 18060)
        self.assertNotIn("sid", controller.status("codex"))
        self.now = reset + 3 * 18060 + 60
        await controller.tick("codex")
        self.assertEqual(controller.read("codex")["next_at"], reset + 4 * 18060)
        settings.set("codex_limit_refresh", {"enabled": False})
        self.assertIsNone(await controller.tick("codex"))
        self.assertNotIn("next_at", controller.read("codex"))
        self.assertEqual(self.turn.await_count, 3)

    async def test_calendar_follows_server_zone_after_change(self):
        self.addCleanup(time.tzset)
        self.enterContext(patch.dict(os.environ, TZ="Etc/UTC"))
        time.tzset()
        self.now = datetime(2026, 12, 20, 20, 55).timestamp()
        settings.set("codex_limit_refresh", {"enabled": True, "mode": "weekly",
                                            "weekly": {"mon": ["00:10"]}})
        await controller.tick("codex")
        self.assertEqual(controller.read("codex")["next_at"], self.now + 195 * 60)
        os.environ["TZ"] = "Europe/Moscow"
        time.tzset()
        self.assertEqual(core.server_time(), {"zone": "Europe/Moscow", "offset": 10800, "label": "MSK"})
        await controller.tick("codex")
        self.assertEqual(controller.read("codex")["next_at"], self.now + 15 * 60)
        self.assertEqual(controller.status("codex")["next_at"], "21.12 00:10")
        self.turn.assert_awaited_once()

    async def test_claude_reset_without_percent(self):
        settings.set("claude_limit_refresh", {"enabled": True})
        self.turn.return_value = (self.sid, self.now + 123)
        await controller.tick("claude")
        self.assertEqual(controller.read("claude")["next_at"], self.now + 123)
        self.refresh.assert_not_called()

    async def test_exhausted_account_waits_for_reset(self):
        settings.set("codex_limit_refresh", {"enabled": True})
        usage.store("codex", {"five_hour": (100, self.now + 3000)})
        self.turn.side_effect = RuntimeError("exhausted")
        with self.assertLogs("nexus.limit_refresh"):
            await controller.tick("codex")
        self.assertEqual(controller.read("codex")["retry_at"], self.now + 3000)

    async def test_stale_snapshot_and_missing_reset_do_not_repeat_greeting(self):
        settings.set("agy_limit_refresh", {"enabled": True})
        usage.store("agy", {"five_hour": (0, self.now + 18000)})
        self.now += 1
        await controller.tick("agy")
        self.assertTrue(controller.status("agy")["error"])
        self.assertGreater(await controller.tick("agy"), 0)
        self.now += controller.RESET_RETRY
        usage.store("agy", {"five_hour": (1, self.now + 500)})
        await controller.tick("agy")
        self.assertEqual(controller.read("agy")["next_at"], self.now + 500)
        self.assertEqual(self.refresh.call_count, 2)
        self.turn.assert_awaited_once()

    async def test_calendar_changes_and_independent_workers(self):
        settings.set("claude_limit_refresh", {"enabled": True, "mode": "daily", "daily": ["06:00", "12:30"]})
        await controller.tick("claude")
        await controller.tick("codex")
        self.turn.assert_awaited_once()
        self.assertEqual(controller.read("claude")["next_at"], self.now + 60)
        self.now += 60
        await controller.tick("claude")
        self.assertEqual(controller.read("claude")["next_at"], self.now + 390 * 60)
        week = {"mon": ["06:00", "18:00"], "sun": ["09:00", "14:00", "19:00"]}
        settings.set("claude_limit_refresh", {"enabled": True, "mode": "weekly", "weekly": week})
        await controller.tick("claude")
        self.assertEqual(self.turn.await_count, 2)
        self.now += 12 * 3600
        await controller.tick("claude")
        self.assertEqual(controller.read("claude")["next_at"], datetime(2026, 12, 27, 9).timestamp())
        self.now = datetime(2026, 12, 27, 19).timestamp()
        await controller.tick("claude")
        self.assertEqual(controller.read("claude")["next_at"], datetime(2026, 12, 28, 6).timestamp())
        self.assertEqual(self.turn.await_count, 3)

    async def test_error_backoff_no_secret_and_disable(self):
        settings.set("codex_limit_refresh", {"enabled": True})
        self.turn.side_effect = RuntimeError("sensitive")
        with self.assertLogs("nexus.limit_refresh") as logs:
            await controller.tick("codex")
        self.assertNotIn("sensitive", str(logs.output) + str(controller.read("codex")))
        self.assertEqual(await controller.tick("codex"), 60)
        self.assertFalse(jobs.refreshing)
        self.turn.assert_awaited_once()

    async def test_save_wakes_disabled_worker(self):
        task = asyncio.create_task(controller.worker("agy"))
        try:
            await asyncio.sleep(0)
            settings.set("agy_limit_refresh", {"enabled": True, "mode": "daily", "daily": ["06:00"]})
            async with asyncio.timeout(2):
                while not controller.read("agy").get("sid"):
                    await asyncio.sleep(.01)
            self.turn.assert_awaited_once()
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


class Turns(unittest.IsolatedAsyncioTestCase):
    async def test_revert_only_the_dedicated_turn(self):
        rpc = refresh_turn.Codex(None)
        rpc.send = AsyncMock()
        text = {"type": "text", "text": "Привет"}
        turn = {"id": "first", "status": "completed", "items": [{"type": "userMessage", "content": [text]}]}
        rpc.receive = AsyncMock(return_value={"method": "turn/completed",
            "params": {"threadId": "sid", "turn": {"id": "second", "status": "completed"}}})
        responses = {"thread/resume": {"thread": {"status": {"type": "idle"}}},
                     "thread/turns/list": {"data": [turn]}, "turn/start": {"turn": {"id": "second"}}}
        rpc.call = AsyncMock(side_effect=lambda method, **kwargs: responses.get(method))
        self.assertEqual(await rpc.greet("sid", ".", "model", "low"), "sid")
        self.assertEqual([call.args[0] for call in rpc.call.await_args_list],
                         ["initialize", "thread/resume", "thread/turns/list", "thread/revert", "turn/start"])
        text["text"] = "private chat"
        rpc.call.reset_mock()
        with self.assertRaises(RuntimeError):
            await rpc.greet("sid", ".", "model", "low")
        self.assertEqual(rpc.call.await_count, 3)

    async def test_claude_and_gemini_cli(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(core, "DATA", tmp))
        self.enterContext(patch.object(core, "models", return_value={"claude": [], "agy": []}))
        self.enterContext(patch.object(core, "claude_service_home", return_value=tmp))
        self.enterContext(patch.object(core, "agy_service_home", return_value=tmp))
        sid = str(uuid.uuid4())
        proc = AsyncMock(returncode=0)
        launch = self.enterContext(patch("asyncio.create_subprocess_exec", return_value=proc))
        for engine, events in [
            ("claude", [{"type": "rate_limit_event", "rate_limit_info": {
                "rateLimitType": "five_hour", "utilization": .33, "resetsAt": 123}},
                {"type": "result", "result": "Привет"}]),
            ("agy", [{"event": "init", "conversation_id": sid},
                     {"event": "result", "result": {"status": "OK", "response": "Привет"}}])
        ]:
            proc.communicate.return_value = ("\n".join(map(json.dumps, events)).encode(), None)
            result, reset = await refresh_turn.regenerate(engine, Path(tmp), str(uuid.uuid4()))
            self.assertIn("Привет", launch.call_args.args)
            if engine == "agy":
                self.assertEqual(result, sid)
                self.assertIn("--sandbox", launch.call_args.args)
            else:
                self.assertEqual(reset, 123)
                self.assertIn(result, launch.call_args.args)
                self.assertIn("--safe-mode", launch.call_args.args)
                self.assertEqual(usage.global_snapshot()["claude"]["five_hour"]["percent"], 33)
