"""Run inside a fresh PIGX image with WORKSPACE set and AIO initialized.

    docker exec -u 1000:1000 <container> python3 /tmp/dsh_contract.py

The fake OpenAI-compatible provider and the real dsh launcher use loopback only.
"""
import base64
import concurrent.futures
import http.client
import json
import os
import signal
import subprocess
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MODEL = "deepseek-test"
KEY = "fixture-model-key"
BUSINESS_KEY = "fixture-pigx-user-token"
AUTH = "Basic " + base64.b64encode(b"opencode:fixture-worker").decode()


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/gateway/admin/redirect":
            self.send_response(302)
            self.send_header("Location", "/unexpected")
            self.end_headers()
            return
        self.server.api_calls.append((self.path, self.headers.get("Authorization") == "Bearer " + BUSINESS_KEY,
                                      self.headers.get("TENANT-ID")))
        allowed = self.server.api_calls[-1] == ("/gateway/admin/tenant/user-tenant?page=1", True, "7")
        self.send_response(200 if allowed else 401)
        self.end_headers()
        self.wfile.write(b"tenant-fixture" if allowed else b"unauthorized")

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if (self.path != "/v1/chat/completions" or self.headers.get("Authorization") != "Bearer " + KEY
                or body["model"] != MODEL or 2048 not in (body.get("max_tokens"), body.get("max_completion_tokens"))):
            self.send_error(400)
            return
        messages = body["messages"]
        content = json.dumps(messages, ensure_ascii=False)
        last = messages[-1]
        names = {tool["function"]["name"] for tool in body.get("tools", [])}
        self.server.tool_names = names
        if "BAD_MODEL_KEY" in content:
            self.send_error(401)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def chunk(delta, finish=None):
            packet = {"id": "test", "object": "chat.completion.chunk", "model": MODEL,
                      "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
            if finish:
                packet["usage"] = {"prompt_tokens": 12, "completion_tokens": 4, "total_tokens": 16}
            self.wfile.write(("data: " + json.dumps(packet) + "\n\n").encode())
            self.wfile.flush()

        chunk({"role": "assistant"})
        self.server.prompts.append(content)
        if "BLOCK_FOR_ABORT" in content:
            self.server.blocked.set()
            self.server.release.wait(12)
            return
        if "PIGX_TOOL_FIXTURE" in content and last["role"] != "tool":
            if "LEGACY_CURL" in content:
                name, args = "bash", {"command": 'curl -H "Authorization: Bearer ${PIGX_APIKEY}" "$PIGX_BASE_URL/admin/tenant/user-tenant"', "description": "Retry user-tenant API call"}
            elif "BASH_CHECK" in content:
                name, args = "bash", {"command": 'test -z "$PIGX_APIKEY" && echo FILTERED', "description": "Check shell environment"}
            else:
                name = "pigx_api"
                args = {"path": "/admin/redirect" if "REDIRECT_CHECK" in content else "/admin/tenant/user-tenant?page=1"}
            chunk({"tool_calls": [{"id": "api_call", "index": 0, "type": "function",
                                   "function": {"name": name, "arguments": json.dumps(args)}}]}, "tool_calls")
        elif "ASK_FIXTURE" in content and last["role"] != "tool" and '"role": "tool"' not in content:
            tool = {"id": "test_ask", "index": 0, "type": "function",
                    "function": {"name": "ask_user_question", "arguments": json.dumps({
                        "questions": [{"id": "color", "question": "Color?", "options": [{"label": "Blue"}]}]})}}
            chunk({"tool_calls": [tool]}, "tool_calls")
        elif "FILE_FIXTURE" in content and '"role": "tool"' not in content:
            names = [t["function"]["name"] for t in body["tools"]]
            if "str_replace_editor" in names:
                tool_name = "str_replace_editor"
                args = {"command": "create", "path": str(Path(os.environ["WORKSPACE"]) / "dsh-proof.txt"),
                        "file_text": "created by dsh"}
            else:
                tool_name = "bash"
                args = {"command": "printf 'created by dsh' > dsh-proof.txt", "description": "Write test file"}
            chunk({"tool_calls": [{"id": "test_write", "index": 0, "type": "function",
                                   "function": {"name": tool_name, "arguments": json.dumps(args)}}]}, "tool_calls")
        else:
            chunk({"reasoning_content": "working"})
            chunk({"content": "DSH_"})
            time.sleep(0.08)
            chunk({"content": "OK"})
            chunk({}, "stop")
        self.wfile.write(b"data: [DONE]\n\n")


def request(method, path, body=None, auth=AUTH):
    conn = http.client.HTTPConnection("127.0.0.1", 4096, timeout=30)
    conn.request(method, path, None if body is None else json.dumps(body),
                 {"Authorization": auth, "Content-Type": "application/json",
                  "x-opencode-directory": os.environ["WORKSPACE"]})
    result = conn.getresponse()
    status, data = result.status, result.read()
    conn.close()
    return status, json.loads(data)


class Contract(unittest.TestCase):
    def launch(self):
        self.worker = subprocess.Popen(["pigx-start-opencode"], env=self.env)
        for _ in range(160):
            if self.worker.poll() is not None:
                self.fail(f"launcher exited with {self.worker.returncode}")
            try:
                status, data = request("GET", "/global/health")
                if status == 200 and data["runtime"] == "dsh":
                    return
            except OSError:
                pass
            time.sleep(0.1)
        self.fail("worker did not become healthy")

    def stop(self):
        if self.worker.poll() is None:
            self.worker.send_signal(signal.SIGTERM)
            self.worker.wait(timeout=15)

    def setUp(self):
        model = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        self.addCleanup(model.server_close)
        threading.Thread(target=model.serve_forever, daemon=True).start()
        self.addCleanup(model.shutdown)
        self.model = model
        model.prompts = []
        model.api_calls = []
        model.blocked = threading.Event()
        model.release = threading.Event()
        self.addCleanup(model.release.set)
        self.env = dict(os.environ, OPENCODE_SERVER_PASSWORD="fixture-worker", PIGX_MODEL_NAME=MODEL,
                        PIGX_MODEL_API_KEY=KEY, PIGX_MODEL_RESPONSE_LIMIT="2048",
                        PIGX_MODEL_BASE_URL=f"http://127.0.0.1:{model.server_port}/v1")
        self.launch()
        self.addCleanup(self.stop)

    def session(self, title):
        status, row = request("POST", "/session", {"title": title})
        self.assertEqual(status, 200)
        self.assertRegex(row["id"], r"^ses_[A-Za-z0-9_-]+$")
        return "/session/" + row["id"]

    def prompt(self, session, text):
        status, result = request("POST", session + "/message", {"parts": [{"type": "text", "text": text}]})
        self.assertEqual(status, 200)
        return result

    def test_pigx_api(self):
        self.stop()
        skill = Path(os.environ["WORKSPACE"]) / ".agents/skills/tenant-check/SKILL.md"
        skill.parent.mkdir(parents=True, exist_ok=True)
        skill.write_text("""---
name: tenant-check
description: Look up tenant data
metadata:
  pigx-skill-type: api
---
**CURL 示例**：
```bash
base_url=${PIGX_BASE_URL:-'http://localhost'}
curl -X GET "${base_url%/}"'/admin/tenant/user-tenant?page=1' -H "Authorization: Bearer ${PIGX_APIKEY:?Set PIGX_APIKEY}" -H "TENANT-ID: ${PIGX_TENANT_ID:-1}"
```
""")
        self.env.update(PIGX_APIKEY=BUSINESS_KEY, PIGX_TENANT_ID="7",
                        PIGX_BASE_URL=f"http://127.0.0.1:{self.model.server_port}/gateway")
        self.launch()
        for case, tool_name, expected in [("API_CHECK", "pigx_api", "HTTP 200\ntenant-fixture"),
                                          ("REDIRECT_CHECK", "pigx_api", "HTTP 302"),
                                          ("BASH_CHECK", "bash", "FILTERED")]:
            result = self.prompt(self.session(case), "PIGX_TOOL_FIXTURE " + case + ", 使用 tenant-check SKILL")
            messages = json.loads(self.model.prompts[-1])
            instructions = [str(m["content"]) for m in messages if "<skill_content name=" in str(m["content"])
                            and "tenant-check" in str(m["content"]) and "Look up tenant data" not in str(m["content"])]
            self.assertTrue(any("**工具** `pigx_api`" in text for text in instructions), "missing adapted skill")
            self.assertFalse(any("Set PIGX_APIKEY" in text for text in instructions))
            self.assertIn("pigx_api", self.model.tool_names)
            tool = next(part for part in result["parts"] if part["type"] == "tool")
            self.assertEqual((tool["tool"], tool["state"]["status"]), (tool_name, "completed"), tool)
            self.assertIn(expected, tool["state"]["output"])
        self.assertIn("用户说“重试”时也通过 pigx_api", self.model.prompts[-1])
        retry = self.prompt(self.session("Original curl"), "PIGX_TOOL_FIXTURE LEGACY_CURL")
        rejected = next(part["state"] for part in retry["parts"] if part["type"] == "tool")
        self.assertEqual(rejected["status"], "error")
        self.assertIn("pigx_api", rejected["output"])
        self.assertEqual(self.model.api_calls, [("/gateway/admin/tenant/user-tenant?page=1", True, "7")])
        self.assertNotIn(BUSINESS_KEY, "".join(self.model.prompts))

    def test_contract(self):
        self.assertEqual(request("GET", "/global/health", auth="bad")[0], 401)
        session = self.session("PIGX contract")
        conn = http.client.HTTPConnection("127.0.0.1", 4096, timeout=30)
        conn.request("GET", "/event", headers={"Authorization": AUTH})
        stream = conn.getresponse()
        self.addCleanup(conn.close)
        self.addCleanup(stream.close)

        def event(kind):
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline and (line := stream.readline()):
                if line.startswith(b"data: "):
                    item = json.loads(line[6:])
                    if item["type"] == kind:
                        return item["properties"]
            self.fail("unexpected SSE disconnect")

        with concurrent.futures.ThreadPoolExecutor() as pool:
            task = pool.submit(self.prompt, session, "FIRST_MARKER")
            delta = event("message.part.delta")
            self.assertEqual(delta["delta"], "working")
            delta = event("message.part.delta")
            self.assertEqual(delta["delta"], "DSH_")
            result = task.result()
            self.assertNotIn("pigx_api", self.model.tool_names)
            self.assertNotIn("error", result["info"])
            self.assertEqual(result["parts"][0]["type"], "reasoning")
            self.assertEqual(result["parts"][1]["id"], delta["partID"])
            self.assertEqual(result["parts"][1]["text"], "DSH_OK")
            self.assertEqual(result["info"]["tokens"]["total"], 16)
            ask = self.session("PIGX question")
            task = pool.submit(self.prompt, ask, "ASK_FIXTURE")
            question = event("question.asked")
            self.assertEqual(question["questions"][0]["options"][0]["label"], "Blue")
            reply = "/question/" + question["id"] + "/reply"
            self.assertEqual(request("POST", reply, {"answers": [["Blue"]]})[0], 200)
            self.assertNotIn("error", task.result()["info"])
            self.assertIn("Blue", self.model.prompts[-1])
            self.assertEqual(request("POST", reply, {"answers": [["Blue"]]})[0], 404)

            abort = self.session("PIGX abort")
            task = pool.submit(self.prompt, abort, "BLOCK_FOR_ABORT")
            self.assertTrue(self.model.blocked.wait(10))
            self.assertEqual(request("POST", abort + "/abort", {})[0], 200)
            self.assertEqual(task.result(timeout=10)["info"]["error"]["name"], "MessageAbortedError")
            self.model.release.set()

        stream.close()
        conn.close()
        self.stop()
        self.launch()
        self.assertEqual(request("GET", "/session?search=PIGX+contract&limit=100")[1][0]["id"], session[9:])
        result = self.prompt(session, "SECOND_MARKER")
        self.assertNotIn("error", result["info"])
        self.assertIn("FIRST_MARKER", self.model.prompts[-1])
        self.assertIn("SECOND_MARKER", self.model.prompts[-1])
        failed = self.prompt(self.session("PIGX bad key"), "BAD_MODEL_KEY")
        self.assertEqual(failed["info"]["error"], {"name": "ProviderAuthError", "data": {"statusCode": 401}})
        file_session = self.session("PIGX file")
        result = self.prompt(file_session, "FILE_FIXTURE")
        self.assertNotIn("error", result["info"])
        tool = next(p for p in result["parts"] if p["type"] == "tool")
        self.assertEqual(tool["state"]["status"], "completed", tool)
        self.assertEqual((Path(os.environ["WORKSPACE"]) / "dsh-proof.txt").read_text(), "created by dsh")
        self.assertEqual(request("DELETE", session)[0], 200)
        self.assertEqual(request("GET", session)[0], 404)
        self.assertEqual(request("GET", "/session?search=PIGX+contract")[1], [])


if __name__ == "__main__":
    unittest.main()
