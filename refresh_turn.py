"""Один служебный ход без инструментов, пользовательских чатов и их файлов."""
import asyncio
import json
import time
import uuid
from pathlib import Path

import core
import settings
import usage

GREETING = "Привет"


class Codex:
    def __init__(self, process):
        self.process = process
        self.request_id = 0

    async def send(self, message):
        self.process.stdin.write((json.dumps(message) + "\n").encode())
        await self.process.stdin.drain()

    async def receive(self):
        line = await self.process.stdout.readline()
        if not line:
            raise RuntimeError("Codex disconnected")
        return json.loads(line)

    async def call(self, method, **params):
        self.request_id += 1
        await self.send({"id": self.request_id, "method": method, "params": params})
        while True:
            message = await self.receive()
            if message.get("id") != self.request_id:
                continue
            if "error" in message:
                raise RuntimeError(method)
            return message["result"]

    async def greet(self, sid, cwd, model, effort):
        await self.call("initialize", clientInfo={"name": "nexus", "version": "1"},
                        capabilities={"experimentalApi": True})
        await self.send({"method": "initialized"})
        config = {"cwd": str(cwd), "model": model, "sandbox": "read-only", "approvalPolicy": "never"}
        if not sid:
            result = await self.call("thread/start", **config, historyMode="paginated",
                                     allowProviderModelFallback=False)
            sid = result["thread"]["id"]
        else:
            result = await self.call("thread/resume", **config, threadId=sid, excludeTurns=True)
            if result["thread"]["status"]["type"] == "active":
                raise RuntimeError("Session busy")
            page = await self.call("thread/turns/list", threadId=sid, limit=2, itemsView="full")
            turns = page["data"]
            if len(turns) > 1 or page.get("nextCursor"):
                raise RuntimeError("Unexpected history")
            if turns:
                turn = turns[0]
                messages = [i["content"] for i in turn["items"] if i["type"] == "userMessage"]
                if (turn["status"] == "inProgress" or len(messages) != 1 or len(messages[0]) != 1
                        or messages[0][0].get("type") != "text" or messages[0][0].get("text") != GREETING):
                    raise RuntimeError("Unexpected turn")
                await self.call("thread/revert", threadId=sid, beforeTurnId=turn["id"])
        result = await self.call("turn/start", threadId=sid, model=model, effort=effort,
                                 input=[{"type": "text", "text": GREETING}])
        while True:
            message = await self.receive()
            params = message.get("params") or {}
            if message.get("method") != "turn/completed" or params.get("threadId") != sid:
                continue
            turn = params["turn"]
            if turn["id"] == result["turn"]["id"]:
                if turn["status"] != "completed":
                    raise RuntimeError("Turn failed")
                return sid


async def regenerate(engine, cwd, previous):
    """Как в core.rewind, для отката первого хода Claude и Gemini заменяем всю сессию."""
    catalog = core.models()[engine]
    selected = settings.get(settings.DEFAULT_MODEL[engine].name)
    model = next((m for m in catalog if m["slug"] == selected), None)
    if not model and catalog:
        model = catalog[0]
    slug = model["slug"] if model else selected
    efforts = model["efforts"] if model else []
    effort = "low" if "low" in efforts else None
    if previous:
        previous = str(uuid.UUID(previous))
    if engine == "codex":
        home = core.codex_service_home()
        if previous and not any(Path(home).glob(f"sessions/*/*/*/rollout-*-{previous}.jsonl")):
            previous = ""
        env = core.model_env(CODEX_HOME=home)
        args = [core.CODEX_BIN, "app-server", "-c", 'default_permissions=":read-only"',
                "-c", 'web_search="disabled"', "--disable", "shell_tool", "--disable", "plugins"]
    elif engine == "claude":
        home = core.claude_service_home()
        env = core.model_env(CLAUDE_CONFIG_DIR=home, CLAUDE_CODE_DISABLE_AUTO_MEMORY="1")
        sid = str(uuid.uuid4())
        args = [core.CLAUDE_BIN, "-p", GREETING, "--model", slug, "--session-id", sid,
                "--output-format", "stream-json", "--verbose", "--safe-mode", "--tools", ""]
    else:
        home = core.agy_service_home()
        env = core.agy_env(home)
        sid = ""
        args = [core.AGY_BIN, "-p", GREETING, "--output-format", "stream-json", "--sandbox",
                "--disable-slash-commands", "--settings", json.dumps(core.agy_no_tools()),
                "--log-file", str(cwd / "cli.log"), *core.agy_model_args(slug, effort or "")]
    started = time.time()
    proc = await asyncio.create_subprocess_exec(
        *args, cwd=cwd, env=env, stdin=asyncio.subprocess.PIPE if engine == "codex" else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        start_new_session=True, limit=core.LINE_LIMIT)
    try:
        async with asyncio.timeout(240):
            if engine == "codex":
                return await Codex(proc).greet(previous, cwd, slug or None, effort), 0
            output, _ = await proc.communicate()
    finally:
        core.stop(proc)
        await proc.wait()
        if engine == "claude":
            core.claude_service_home()  # синхронизация обновлённого токена
    success = False
    reset = 0
    for line in output.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if engine == "claude":
            if event.get("type") == "rate_limit_event":
                # Для таймера достаточно resetsAt, даже если CLI не вернул процент.
                info = event.get("rate_limit_info") or {}
                window = (info.get("unifiedWindows") or {}).get("five_hour") or {}
                if info.get("rateLimitType") == "five_hour":
                    window = window or info
                if isinstance(window.get("resetsAt"), (float, int)):
                    reset = window["resetsAt"]
                points = {p["window"]: (p["percent"], p["resets_at"]) for p in core.claude_limits(event)}
                if points:
                    usage.store(engine, points, started=started)
            if event.get("type") == "result":
                success = not event.get("is_error") and bool(event.get("result"))
        elif event.get("event") in ("init", "result"):
            result = event.get("result") or {}
            sid = event.get("conversation_id") or result.get("conversation_id") or sid
            if event["event"] == "result":
                success = result.get("status") not in ("ERROR", "FATAL") and not result.get("error")
    sid = str(uuid.UUID(sid)) if sid else ""
    if proc.returncode or not success or not sid:
        if sid and sid != previous:
            await asyncio.to_thread(core.delete_single_session, engine, home, sid)
        raise RuntimeError("Turn failed")
    return sid, reset
