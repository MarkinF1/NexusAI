"""Тесты автообновления (settings.AUTO_UPDATE и autoupdate.reconcile)."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import autoupdate
import settings


class AutoUpdateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.data = Path(self.tmp.name) / "data"
        self.data.mkdir()
        self.config = Path(self.tmp.name) / "config"
        self.env_patch = patch.dict(os.environ, {"NEXUS_DATA": str(self.data)})
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        self.addCleanup(settings.load)
        settings.load()

    def test_default_disabled_and_first_in_parameters(self):
        self.assertEqual(settings.PARAMETERS[0].name, "auto_update")
        conf = settings.get(settings.AUTO_UPDATE.name)
        self.assertEqual(conf, {"enabled": False, "days": [], "hours": []})

    def test_strict_validation_requires_days_and_hours(self):
        with self.assertRaises(ValueError):
            settings.set("auto_update", {"enabled": True, "days": [], "hours": [3]})
        with self.assertRaises(ValueError):
            settings.set("auto_update", {"enabled": True, "days": ["mon"], "hours": []})
        with self.assertRaises(ValueError):
            settings.set("auto_update", {"enabled": True, "days": ["funday"], "hours": [3]})
        with self.assertRaises(ValueError):
            settings.set("auto_update", {"enabled": True, "days": ["mon"], "hours": [25]})
        saved = settings.set("auto_update", {"enabled": True, "days": ["thu", "mon"], "hours": [14, 3, 14]})
        self.assertEqual(saved, {"enabled": True, "days": ["mon", "thu"], "hours": [3, 14]})

    def test_load_disables_when_days_or_hours_missing(self):
        (self.data / "settings.json").write_text(
            json.dumps({"auto_update": {"enabled": True, "days": ["mon"], "hours": []}}),
            encoding="utf-8",
        )
        settings.load()
        self.assertEqual(settings.get("auto_update"), {"enabled": False, "days": ["mon"], "hours": []})
        stored = json.loads((self.data / "settings.json").read_text(encoding="utf-8"))
        self.assertFalse(stored["auto_update"]["enabled"])

    def test_calendar_spec_and_units(self):
        spec = autoupdate.calendar_spec(["sun", "mon"], [23, 3])
        self.assertEqual(spec, "Mon,Sun *-*-* 03,23:00:00")
        timer = autoupdate.render_timer(["mon", "thu"], [4, 2])
        self.assertIn("OnCalendar=Mon,Thu *-*-* 02,04:00:00", timer)
        service = autoupdate.render_service(Path("/opt/NexusAI"))
        self.assertIn("update.sh", service)

    def test_reconcile_installs_timer_when_enabled_and_missing(self):
        settings.set("auto_update", {"enabled": True, "days": ["mon", "wed"], "hours": [4]})
        calls = []
        state = {"active": False, "enabled": False}

        def fake_systemctl(*args):
            calls.append(args)
            if args == ("is-active", autoupdate.TIMER_NAME):
                return subprocess.CompletedProcess(args, 0 if state["active"] else 3, "", "")
            if args == ("is-enabled", autoupdate.TIMER_NAME):
                return subprocess.CompletedProcess(args, 0 if state["enabled"] else 1, "", "")
            if args == ("enable", "--now", autoupdate.TIMER_NAME):
                state["active"] = state["enabled"] = True
            return subprocess.CompletedProcess(args, 0, "", "")

        with patch.object(autoupdate, "_systemctl", side_effect=fake_systemctl):
            res = autoupdate.reconcile(strict=True, config=self.config)
        self.assertTrue(res["enabled"])
        self.assertTrue(res["timer_active"])
        svc, tmr = autoupdate.unit_paths(self.config)
        self.assertTrue(svc.exists())
        self.assertTrue(tmr.exists())
        self.assertIn("OnCalendar=Mon,Wed *-*-* 04:00:00", tmr.read_text(encoding="utf-8"))
        self.assertIn(("daemon-reload",), calls)
        self.assertIn(("enable", "--now", autoupdate.TIMER_NAME), calls)

    def test_reconcile_disables_timer_when_setting_disabled(self):
        svc, tmr = autoupdate.unit_paths(self.config)
        svc.parent.mkdir(parents=True, exist_ok=True)
        svc.write_text("old", encoding="utf-8")
        tmr.write_text("old", encoding="utf-8")
        calls = []

        def fake_systemctl(*args):
            calls.append(args)
            if args[0] in ("is-active", "is-enabled"):
                return subprocess.CompletedProcess(args, 0, "", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        with patch.object(autoupdate, "_systemctl", side_effect=fake_systemctl):
            res = autoupdate.reconcile(strict=True, config=self.config)
        self.assertFalse(res["enabled"])
        self.assertFalse(svc.exists())
        self.assertFalse(tmr.exists())
        self.assertIn(("disable", "--now", autoupdate.TIMER_NAME), calls)
        self.assertIn(("daemon-reload",), calls)

    def test_reconcile_disables_invalid_setting_and_stops_timer(self):
        # Имитируем невалидное состояние напрямую в памяти (например, без часов)
        with settings._lock:
            settings._values["auto_update"] = {"enabled": True, "days": ["mon"], "hours": []}
        svc, tmr = autoupdate.unit_paths(self.config)
        svc.parent.mkdir(parents=True, exist_ok=True)
        tmr.write_text("old", encoding="utf-8")
        calls = []

        def fake_systemctl(*args):
            calls.append(args)
            if args[0] in ("is-active", "is-enabled"):
                return subprocess.CompletedProcess(args, 0, "", "")
            return subprocess.CompletedProcess(args, 0, "", "")

        with patch.object(autoupdate, "_systemctl", side_effect=fake_systemctl):
            res = autoupdate.reconcile(strict=True, config=self.config)
        self.assertFalse(res["enabled"])
        self.assertFalse(settings.get("auto_update")["enabled"])
        self.assertFalse(tmr.exists())
        self.assertIn(("disable", "--now", autoupdate.TIMER_NAME), calls)


if __name__ == "__main__":
    unittest.main()
