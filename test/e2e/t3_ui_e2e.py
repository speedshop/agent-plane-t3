#!/usr/bin/env python3
"""Real T3 Code Playwright E2E suite (zero fake peers).

Drives a pinned real T3 Code server (`t3 serve --mode web`) in headless Chromium
via Playwright, wired to real `ap-t3` (`--install`, `--sync-projects`, ACP) and
a real Agent Plane stack (`AP_CLIENT_HOME` or `AP_DISPATCHER_URL` +
`AP_OPERATOR_TOKEN`). Asserts strictly on what a T3 user observes in the UI.
"""

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]
BIN_AP_T3 = REPO_ROOT / "bin" / "ap-t3.mjs"
ARTIFACTS_DIR = Path(
    os.environ.get("AP_T3_E2E_ARTIFACTS", str(REPO_ROOT / "test" / "e2e" / "artifacts"))
)
REAL_HARNESS_ENABLED = os.environ.get("AP_E2E_REAL_HARNESS") == "1"
E2E_TIMEOUT_MS = int(os.environ.get("AP_T3_E2E_TIMEOUT_MS", "25000"))


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def resolve_t3_bin() -> str:
    explicit = os.environ.get("T3_BIN", "").strip()
    if explicit:
        if not os.path.isfile(explicit):
            raise RuntimeError(f"T3_BIN does not exist: {explicit}")
        return explicit
    on_path = shutil.which("t3")
    if on_path:
        return on_path
    mac_shim = os.path.expanduser("~/.t3/bin/t3")
    if os.path.isfile(mac_shim) and os.access(mac_shim, os.X_OK):
        return mac_shim
    raise RuntimeError(
        "Real `t3` binary not found. Install pinned T3 (`npm install -g t3@0.1.14-nightly.20261130.5465`) "
        "or set T3_BIN."
    )


def resolve_ap_bin() -> str:
    explicit = os.environ.get("AP_BIN", "").strip()
    if explicit and os.path.isfile(explicit):
        return explicit
    on_path = shutil.which("ap")
    if on_path:
        return on_path
    local_share = os.path.expanduser("~/.local/share/ap/bin/ap")
    if os.path.isfile(local_share) and os.access(local_share, os.X_OK):
        return local_share
    raise RuntimeError("Real `ap` CLI binary not found. Set AP_BIN or put `ap` on PATH.")


def prepare_client_home(tmp_root: Path) -> Path:
    dest = tmp_root / "ap-client-home"
    dest.mkdir(parents=True, mode=0o700)

    src_home = os.environ.get("AP_CLIENT_HOME", "").strip()
    if src_home:
        src = Path(src_home)
        for name in ("client.json", "operator.token", "operator-private.pem"):
            candidate = src / name
            if candidate.is_file():
                target = dest / name
                shutil.copyfile(candidate, target)
                os.chmod(target, 0o600)
        client_json_path = dest / "client.json"
        if not client_json_path.is_file():
            raise RuntimeError(f"AP_CLIENT_HOME missing client.json: {src}")
        client_data = json.loads(client_json_path.read_text("utf-8"))
    else:
        dispatcher_url = os.environ.get("AP_DISPATCHER_URL", "").strip()
        operator_token = os.environ.get("AP_OPERATOR_TOKEN", "").strip()
        if not dispatcher_url or not operator_token:
            raise RuntimeError(
                "Target not configured: set AP_CLIENT_HOME or AP_DISPATCHER_URL + AP_OPERATOR_TOKEN."
            )
        client_data = {
            "dispatcher_url": dispatcher_url,
            "repository": os.environ.get("AP_REPOSITORY", "octocat/Hello-World").strip(),
        }
        for env_key, json_key in (
            ("AP_PROJECT", "project"),
            ("AP_TEMPLATE", "template"),
            ("AP_COMPARTMENT", "compartment"),
            ("AP_POLICY_REVISION", "policy_revision"),
            ("AP_BROKER_ID", "broker_id"),
        ):
            val = os.environ.get(env_key, "").strip()
            if val:
                client_data[json_key] = val
        token_path = dest / "operator.token"
        token_path.write_text(operator_token + "\n", encoding="utf-8")
        os.chmod(token_path, 0o600)

    if not client_data.get("preview_origin"):
        client_data["preview_origin"] = "http://localhost:19451"
    client_json_path = dest / "client.json"
    client_json_path.write_text(json.dumps(client_data, indent=2) + "\n", encoding="utf-8")
    os.chmod(client_json_path, 0o600)
    return dest


class T3CodeE2ETest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.t3_bin = resolve_t3_bin()
        cls.ap_bin = resolve_ap_bin()
        cls.tmp_root = Path(tempfile.mkdtemp(prefix="ap-t3-real-e2e-")).resolve()
        cls.home_dir = cls.tmp_root / "home"
        cls.home_dir.mkdir(parents=True, mode=0o700)
        cls.t3_home = cls.tmp_root / "t3-home"
        cls.t3_home.mkdir(parents=True, mode=0o700)
        cls.client_home = prepare_client_home(cls.tmp_root)

        # Disable T3's built-in local providers (matching production t3-server)
        # so every thread talks exclusively to Agent Plane via ap-t3.
        # Keep the built-in `pi` instance enabled with a nonexistent binary and
        # `usageAccess: "allowed"` so T3's `piUsageReader` scans the Pi-format
        # usage logs written by `ap-t3` (`lib/usage-log.mjs`) into
        # `$PI_CODING_AGENT_DIR/sessions/agent-plane/*.jsonl` (BUG-012).
        settings_path = cls.t3_home / "userdata" / "settings.json"
        settings_path.parent.mkdir(parents=True, exist_ok=True)
        settings_path.write_text(
            json.dumps(
                {
                    "providerInstances": {
                        "pi": {
                            "driver": "pi",
                            "enabled": True,
                            "usageAccess": "allowed",
                            "config": {"binaryPath": "/nonexistent/agent-plane-usage-reader"},
                        },
                        "claudeAgent": {
                            "driver": "claudeAgent",
                            "enabled": True,
                            "usageAccess": "allowed",
                            "config": {"binaryPath": "/nonexistent/agent-plane-usage-reader"},
                        },
                        "codex": {
                            "driver": "codex",
                            "enabled": True,
                            "usageAccess": "allowed",
                            "config": {"binaryPath": "/nonexistent/agent-plane-usage-reader"},
                        },
                    }
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

        # Install real ap-t3 providers & sync projects from real Dispatcher.
        subprocess.run(
            [
                "node",
                str(BIN_AP_T3),
                "--ap",
                cls.ap_bin,
                "--home",
                str(cls.client_home),
                "--install",
                str(settings_path),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        sync_res = subprocess.run(
            [
                "node",
                str(BIN_AP_T3),
                "--home",
                str(cls.client_home),
                "--sync-projects",
                str(cls.t3_home),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        cls.sync_data = json.loads(sync_res.stdout)
        synced = cls.sync_data.get("syncedProjects") or []
        if not synced:
            raise RuntimeError(f"Expected synced projects from real Dispatcher, got: {cls.sync_data}")
        cls.primary_project = next(
            (p for p in synced if p.get("name") == "scratch"),
            next((p for p in synced if p.get("name") == "demo-app"), synced[0]),
        )
        cls.primary_project_dir = Path(cls.primary_project["path"])

        # Unauthorized repository stub for BUG-015 UX verification.
        cls.unauth_repo = "nonexistent-qa-org-xyz/private-secret-repo"
        cls.unauth_project_dir = cls.t3_home / "gh" / "nonexistent-qa-org-xyz" / "private-secret-repo"
        cls.unauth_project_dir.mkdir(parents=True, exist_ok=True)

        # Boot real T3 Code server (`t3 serve --mode web`) in isolated home.
        cls.port = find_free_port()
        cls.base_url = f"http://127.0.0.1:{cls.port}"
        cls.stdout_lines: list[str] = []
        cls.stderr_lines: list[str] = []

        env = os.environ.copy()
        env["HOME"] = str(cls.home_dir)
        env["T3CODE_HOME"] = str(cls.t3_home)
        env["PI_CODING_AGENT_DIR"] = str(cls.home_dir / ".pi" / "agent")
        env.setdefault("AP_LEASE_SECONDS", "300")

        cls.t3_proc = subprocess.Popen(
            [
                cls.t3_bin,
                "serve",
                "--mode",
                "web",
                "--host",
                "127.0.0.1",
                "--port",
                str(cls.port),
                "--base-dir",
                str(cls.t3_home),
                "--no-browser",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )

        threading.Thread(target=cls._drain, args=(cls.t3_proc.stdout, cls.stdout_lines), daemon=True).start()
        threading.Thread(target=cls._drain, args=(cls.t3_proc.stderr, cls.stderr_lines), daemon=True).start()

        cls.pair_url = cls._wait_for_pair_url(timeout_sec=30.0)
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(headless=True)
        cls.context = cls.browser.new_context(viewport={"width": 1440, "height": 900})
        cls.page = cls.context.new_page()
        cls.page.set_default_timeout(E2E_TIMEOUT_MS)

        # Pair browser session with real T3 server and dismiss welcome onboarding.
        cls.page.goto(cls.pair_url, wait_until="networkidle", timeout=30000)
        cls._wait_until_past_pairing()
        start_btn = cls.page.get_by_role("button", name="Start")
        try:
            start_btn.wait_for(state="visible", timeout=5000)
            start_btn.click()
            cls.page.wait_for_url(re.compile(rf"^{re.escape(cls.base_url)}/(?!welcome)"), timeout=10000)
        except Exception:
            pass
        cls.projects_added = 0

    @classmethod
    def _drain(cls, stream, bucket: list[str]):
        if stream is None:
            return
        for line in stream:
            bucket.append(line)

    @classmethod
    def _wait_for_pair_url(cls, timeout_sec: float) -> str:
        deadline = time.time() + timeout_sec
        pattern = re.compile(r"http://127\.0\.0\.1:\d+/pair#token=\S+")
        while time.time() < deadline:
            if cls.t3_proc.poll() is not None:
                raise RuntimeError(
                    f"t3 serve exited early ({cls.t3_proc.returncode}).\n"
                    f"stdout:\n{''.join(cls.stdout_lines)}\n"
                    f"stderr:\n{''.join(cls.stderr_lines)}"
                )
            joined = "".join(cls.stdout_lines) + "\n" + "".join(cls.stderr_lines)
            match = pattern.search(joined)
            if match:
                return match.group(0).rstrip(".,)")
            time.sleep(0.2)
        raise RuntimeError(
            f"Timed out waiting for t3 serve Pairing URL.\n"
            f"stdout:\n{''.join(cls.stdout_lines)[-2000:]}\n"
            f"stderr:\n{''.join(cls.stderr_lines)[-2000:]}"
        )

    @classmethod
    def _wait_until_past_pairing(cls):
        deadline = time.time() + 15.0
        while time.time() < deadline:
            if "/pair" not in cls.page.url:
                return
            time.sleep(0.2)

    @classmethod
    def tearDownClass(cls):
        if hasattr(cls, "browser") and cls.browser:
            cls.browser.close()
        if hasattr(cls, "playwright") and cls.playwright:
            cls.playwright.stop()
        if hasattr(cls, "t3_proc") and cls.t3_proc:
            cls.t3_proc.terminate()
            try:
                cls.t3_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                cls.t3_proc.kill()
        if hasattr(cls, "tmp_root") and cls.tmp_root.exists():
            shutil.rmtree(cls.tmp_root, ignore_errors=True)

    def _capture_failure_artifacts(self, name: str):
        ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)
        safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", name)
        try:
            self.page.screenshot(path=str(ARTIFACTS_DIR / f"{safe}.png"), full_page=True)
            (ARTIFACTS_DIR / f"{safe}.txt").write_text(
                f"URL: {self.page.url}\n\n{self.page.locator('body').inner_text()}\n",
                encoding="utf-8",
            )
        except Exception:
            pass
        (ARTIFACTS_DIR / "t3_server.log").write_text(
            "=== STDOUT ===\n"
            + "".join(self.stdout_lines)
            + "\n=== STDERR ===\n"
            + "".join(self.stderr_lines),
            encoding="utf-8",
        )

    def run(self, result=None):
        before_failures = len(result.failures) + len(result.errors) if result else 0
        out = super().run(result)
        after_failures = len(result.failures) + len(result.errors) if result else 0
        if after_failures > before_failures:
            self._capture_failure_artifacts(self._testMethodName)
        return out

    def _wait_for_body_text(self, needle: str, timeout_sec: float = 20.0) -> str:
        deadline = time.time() + timeout_sec
        last_text = ""
        while time.time() < deadline:
            last_text = self.page.locator("body").inner_text()
            if needle in last_text:
                return last_text
            time.sleep(0.25)
        self.fail(f"Timed out waiting for text {needle!r} in T3 UI.\nLast page text:\n{last_text[:2500]}")

    def _add_local_project(self, folder_path: Path):
        if self.__class__.projects_added == 0:
            self.page.goto(f"{self.base_url}/", wait_until="networkidle")
            self.page.get_by_role("button", name="Add project").first.click()
        else:
            self.page.locator("button[aria-label='Projects']").first.click()
            self.page.get_by_text("Add project", exact=True).last.click()

        self.page.get_by_text("Local folder").first.click()
        path_input = self.page.get_by_placeholder("Enter path (e.g. ~/projects/my-app)")
        path_input.wait_for(state="visible")
        path_input.fill(str(folder_path))
        self.page.locator("button[aria-label='Add (Enter)']").click()
        self.page.locator("[role='textbox'][aria-label^='Message']").first.wait_for(
            state="visible", timeout=15000
        )
        self.__class__.projects_added += 1

    def _submit_prompt(self, text: str):
        box = self.page.locator("[role='textbox'][aria-label^='Message']").first
        box.wait_for(state="visible")
        box.click()
        box.fill(text)
        submit = self.page.locator("button[aria-label='Submit message']").first
        submit.wait_for(state="visible")
        submit.click()

    def test_01_providers_connect_to_real_dispatcher(self):
        """Real T3 Code initializes ap-t3 providers against real Agent Plane Dispatcher."""
        self.page.goto(f"{self.base_url}/settings/providers", wait_until="networkidle")
        deadline = time.time() + 25.0
        body = ""
        expected_providers = ("Agent Plane Pi", "Agent Plane Claude", "Agent Plane Codex")
        while time.time() < deadline:
            body = self.page.locator("body").inner_text()
            if all(re.search(rf"{re.escape(p)}\s+(?:v\S+\s+)?Available", body) for p in expected_providers):
                break
            time.sleep(0.4)
        for provider_name in expected_providers:
            self.assertRegex(
                body,
                rf"{re.escape(provider_name)}\s+(?:v\S+\s+)?Available",
                f"Expected {provider_name} to report Available in T3 /settings/providers:\n{body[:2000]}",
            )

    def test_02_synced_project_hydrates_live_models_in_composer(self):
        """Opening a synced Agent Plane project shows live Dispatcher models in T3's picker."""
        self._add_local_project(self.primary_project_dir)

        picker = self.page.locator("button[aria-label='Attach files']").locator("xpath=following::button[1]")
        deadline = time.time() + 20.0
        label = ""
        while time.time() < deadline:
            label = (picker.get_attribute("aria-label") or picker.inner_text() or "").strip()
            if label and label.lower() != "default":
                break
            time.sleep(0.3)

        self.assertTrue(
            label and label.lower() != "default",
            f"Expected composer model selector to hydrate from real Dispatcher, stayed {label!r}",
        )

    def test_03_readonly_preview_command_in_t3_ui(self):
        """Sending /preview 3000 in T3 runs read-only lookup via real ap-t3 + ap CLI."""
        self._submit_prompt("/preview 3000")
        expected_markers = (
            "No running Agent Plane workspace for this thread. Nothing was started or woken.",
            "ap preview start",
            "http://localhost:19451",
        )
        deadline = time.time() + 20.0
        body = ""
        while time.time() < deadline:
            body = self.page.locator("body").inner_text()
            if any(marker in body for marker in expected_markers):
                break
            time.sleep(0.3)
        self.assertTrue(
            any(marker in body for marker in expected_markers),
            f"Expected read-only preview response in T3 thread, got:\n{body[:2500]}",
        )
        self.assertNotIn("Set a valid preview_origin", body)
        self.assertNotIn("Failed to open acpRegistry provider session", body)

    def test_04_usage_dashboard_renders_and_verifies_real_harness_turn_when_enabled(self):
        """Usage screen renders cleanly; with real harnesses enabled, verifies streamed reply, sandbox bash, html_preview, and Usage."""
        if REAL_HARNESS_ENABLED:
            # Reuse the active authorized `scratch` thread opened in test_02 (after read-only /preview in test_03).
            # Every assertion waits for output that does NOT appear in the user prompt text itself.
            # 1. Streamed text completion through real smolvm harness + model-gateway + Broker.
            self._submit_prompt("SCRIPT_ECHO_MODEL")
            self._wait_for_body_text("SCRIPTED_MODEL:", timeout_sec=120.0)

            # 2. Real on-demand smolvm sandbox bash execution (evaluates arithmetic inside microVM).
            self._submit_prompt("SCRIPT_SANDBOX_BASH:printf 'T3_SBX_%s\\n' $((21 + 21))")
            self._wait_for_body_text("T3_SBX_42", timeout_sec=180.0)

            # 3. Real html_preview through real mcp-gateway -> Dispatcher /mcp/t3 -> ap-t3 -> real T3 local MCP server.
            self._submit_prompt(
                'SCRIPT_HTML_PREVIEW:QA Preview|<div class="ok"><h1>T3_PREVIEW_OK</h1>'
                '<img src="data:image/png;base64,iVBORw0KGgo="></div>'
            )
            preview_body = self._wait_for_body_text("HTML_PREVIEW_RESULT:", timeout_sec=90.0)
            self.assertNotIn(
                "T3 UI tools are not connected",
                preview_body,
                f"Expected real T3 local MCP server to execute html_preview:\n{preview_body[:2500]}",
            )
            self.assertNotIn("External URLs are forbidden", preview_body)

            # Wait for the turn to settle so ap-t3 flushes usage logs on invocation_complete.
            self.page.locator("button[aria-label='Submit message']").first.wait_for(
                state="visible", timeout=30000
            )

        self.page.goto(f"{self.base_url}/usage", wait_until="networkidle")
        body = self._wait_for_body_text("Usage", timeout_sec=15.0)
        self.assertIn("Tokens", body)
        self.assertIn("Cost", body)

        if REAL_HARNESS_ENABLED:
            self.page.get_by_text("Tokens", exact=True).first.click()
            deadline = time.time() + 15.0
            usage_body = ""
            while time.time() < deadline:
                usage_body = self.page.locator("body").inner_text()
                if "No activity in this window" not in usage_body:
                    break
                time.sleep(0.5)
                self.page.reload(wait_until="networkidle")
                self.page.get_by_text("Tokens", exact=True).first.click()
            self.assertNotIn(
                "No activity in this window",
                usage_body,
                f"BUG-012 regression: Usage -> Tokens stayed empty after real turn:\n{usage_body[:2000]}",
            )

    def test_05_unauthorized_repo_renders_clear_refusal_in_t3_ui(self):
        """BUG-015: Unauthorized repo shows clean Agent Plane refusal instead of opaque session error."""
        self.page.goto(f"{self.base_url}/", wait_until="networkidle")
        self._add_local_project(self.unauth_project_dir)
        self._submit_prompt("Confirm unauthorized repository refusal in T3 UI")
        body = self._wait_for_body_text(
            f"Repository '{self.unauth_repo}' is not authorized in Agent Plane",
            timeout_sec=20.0,
        )
        self.assertNotIn("Failed to open acpRegistry provider session", body)
        self.assertNotIn("BrokerClient::", body)


if __name__ == "__main__":
    unittest.main(verbosity=2)
