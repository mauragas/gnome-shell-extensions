from __future__ import annotations

import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPT_DIR))

import razer_cooling_pad  # noqa: E402


class FakeRunner:
    def __init__(self, responses: list[tuple[int, dict[str, object]]]):
        self._responses = list(responses)
        self.calls: list[list[str]] = []

    def __call__(self, argv: list[str]) -> subprocess.CompletedProcess[str]:
        self.calls.append(list(argv))
        if not self._responses:
            raise AssertionError(f"Unexpected helper invocation: {argv}")

        returncode, payload = self._responses.pop(0)
        return subprocess.CompletedProcess(
            args=argv,
            returncode=returncode,
            stdout=json.dumps(payload),
            stderr="",
        )


class RazerCoolingPadTests(unittest.TestCase):
    def setUp(self) -> None:
        self.helper_path = Path("/tmp/cooling-pad-hid.py")

    def test_resolve_helper_path_raises_when_helper_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            wrapper_path = Path(temp_dir) / "razer-cooling-pad" / "razer_cooling_pad.py"
            wrapper_path.parent.mkdir(parents=True)
            wrapper_path.write_text("#!/usr/bin/env python3\n", encoding="utf-8")

            with self.assertRaises(FileNotFoundError):
                razer_cooling_pad.resolve_helper_path(wrapper_path)

    def test_resolve_helper_path_prefers_local_helper_copy(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            wrapper_path = root / "razer-cooling-pad" / "razer_cooling_pad.py"
            wrapper_path.parent.mkdir(parents=True)
            wrapper_path.write_text("#!/usr/bin/env python3\n", encoding="utf-8")

            local_helper = wrapper_path.parent / razer_cooling_pad.HELPER_NAME
            local_helper.write_text("", encoding="utf-8")

            unrelated_helper = root / "other-project" / razer_cooling_pad.HELPER_NAME
            unrelated_helper.parent.mkdir(parents=True)
            unrelated_helper.write_text("", encoding="utf-8")

            resolved = razer_cooling_pad.resolve_helper_path(wrapper_path)

        self.assertEqual(resolved, local_helper)

    def test_resolve_helper_path_requires_local_helper_when_local_copy_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir)
            wrapper_path = root / "razer-cooling-pad" / "razer_cooling_pad.py"
            wrapper_path.parent.mkdir(parents=True)
            wrapper_path.write_text("#!/usr/bin/env python3\n", encoding="utf-8")

            unrelated_helper = root / "other-project" / razer_cooling_pad.HELPER_NAME
            unrelated_helper.parent.mkdir(parents=True)
            unrelated_helper.write_text("", encoding="utf-8")

            with self.assertRaises(FileNotFoundError):
                razer_cooling_pad.resolve_helper_path(wrapper_path)

    def test_apply_profile_skips_when_pad_not_detected(self) -> None:
        runner = FakeRunner([
            (0, {"ok": True, "present": False, "deferred": True, "keepaliveStarted": True}),
        ])

        result = razer_cooling_pad.apply_profile(self.helper_path, runner=runner)

        self.assertTrue(result["ok"])
        self.assertTrue(result["deferred"])
        self.assertEqual(result["action"], "apply")
        self.assertEqual(
            runner.calls,
            [[sys.executable, str(self.helper_path), "apply-profile", str(razer_cooling_pad.DEFAULT_FAN_PERCENT), "255", "0", "0"]],
        )

    def test_apply_profile_sets_red_and_fan_speed_when_pad_detected(self) -> None:
        runner = FakeRunner([
            (0, {
                "ok": True,
                "action": "apply",
                "present": True,
                "keepaliveStarted": True,
                "color": {"red": 255, "green": 0, "blue": 0, "hex": "#FF0000"},
                "fan": {"percent": razer_cooling_pad.DEFAULT_FAN_PERCENT, "targetRpm": 1000},
            }),
        ])

        result = razer_cooling_pad.apply_profile(self.helper_path, runner=runner)

        self.assertTrue(result["ok"])
        self.assertEqual(result["action"], "apply")
        self.assertEqual(
            runner.calls,
            [[sys.executable, str(self.helper_path), "apply-profile", str(razer_cooling_pad.DEFAULT_FAN_PERCENT), "255", "0", "0"]],
        )

    def test_shutdown_profile_sets_brightness_and_fan_to_zero(self) -> None:
        runner = FakeRunner([
            (0, {"ok": True, "action": "shutdown", "deviceMode": 0, "brightnessPercent": 0}),
        ])

        result = razer_cooling_pad.shutdown_profile(self.helper_path, runner=runner)

        self.assertTrue(result["ok"])
        self.assertEqual(result["action"], "shutdown")
        self.assertEqual(
            runner.calls,
            [[sys.executable, str(self.helper_path), "soft-power-off"]],
        )

    def test_apply_profile_reports_helper_failures(self) -> None:
        runner = FakeRunner([
            (1, {"ok": False, "error": "fan unavailable"}),
        ])

        result = razer_cooling_pad.apply_profile(self.helper_path, runner=runner)

        self.assertFalse(result["ok"])
        self.assertIn("fan unavailable", result["errors"])

    def test_parse_helper_result_reports_invalid_json(self) -> None:
        completed = subprocess.CompletedProcess(
            args=[sys.executable, str(self.helper_path), "probe"],
            returncode=0,
            stdout="{not-json",
            stderr="",
        )

        result = razer_cooling_pad.parse_helper_result("probe", completed)

        self.assertFalse(result["ok"])
        self.assertIn("did not return valid JSON", result["error"])
        self.assertEqual(result["command"], "probe")
        self.assertEqual(result["exitCode"], 0)

    def test_parse_helper_result_reports_missing_output(self) -> None:
        completed = subprocess.CompletedProcess(
            args=[sys.executable, str(self.helper_path), "probe"],
            returncode=0,
            stdout="",
            stderr="",
        )

        result = razer_cooling_pad.parse_helper_result("probe", completed)

        self.assertFalse(result["ok"])
        self.assertEqual(result["error"], "Helper command probe returned no JSON output.")

    def test_dispatch_command_supports_start_alias(self) -> None:
        with mock.patch.object(
            razer_cooling_pad,
            "apply_profile",
            return_value={"ok": True, "action": "apply"},
        ) as apply_profile:
            payload = razer_cooling_pad.dispatch_command("start", self.helper_path)

        apply_profile.assert_called_once_with(self.helper_path)
        self.assertTrue(payload["ok"])

    def test_dispatch_command_supports_probe(self) -> None:
        with mock.patch.object(
            razer_cooling_pad,
            "invoke_helper",
            return_value={"ok": True, "command": "probe"},
        ) as invoke_helper:
            payload = razer_cooling_pad.dispatch_command("probe", self.helper_path)

        invoke_helper.assert_called_once_with(self.helper_path, "probe")
        self.assertEqual(payload["command"], "probe")

    def test_dispatch_command_supports_thermal_status(self) -> None:
        with mock.patch.object(
            razer_cooling_pad,
            "invoke_helper",
            return_value={"ok": True, "command": "thermal-status"},
        ) as invoke_helper:
            payload = razer_cooling_pad.dispatch_command("thermal-status", self.helper_path)

        invoke_helper.assert_called_once_with(self.helper_path, "thermal-status")
        self.assertEqual(payload["command"], "thermal-status")

    def test_main_reports_missing_helper(self) -> None:
        stdout = io.StringIO()
        with mock.patch.object(
            razer_cooling_pad,
            "resolve_helper_path",
            side_effect=FileNotFoundError("helper missing"),
        ):
            with redirect_stdout(stdout):
                exit_code = razer_cooling_pad.main(["razer_cooling_pad.py", "apply"])

        payload = json.loads(stdout.getvalue())

        self.assertEqual(exit_code, 2)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["error"], "helper missing")

    def test_main_rejects_unknown_command(self) -> None:
        stdout = io.StringIO()
        with mock.patch.object(
            razer_cooling_pad,
            "resolve_helper_path",
            return_value=self.helper_path,
        ):
            with redirect_stdout(stdout):
                exit_code = razer_cooling_pad.main(["razer_cooling_pad.py", "mystery"])

        payload = json.loads(stdout.getvalue())

        self.assertEqual(exit_code, 2)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["error"], "Unknown command: mystery")

    def test_main_supports_stop_alias(self) -> None:
        stdout = io.StringIO()
        with mock.patch.object(
            razer_cooling_pad,
            "resolve_helper_path",
            return_value=self.helper_path,
        ):
            with mock.patch.object(
                razer_cooling_pad,
                "dispatch_command",
                return_value={"ok": True, "action": "shutdown"},
            ) as dispatch_command:
                with redirect_stdout(stdout):
                    exit_code = razer_cooling_pad.main(["razer_cooling_pad.py", "stop"])

        payload = json.loads(stdout.getvalue())

        dispatch_command.assert_called_once_with("stop", self.helper_path)
        self.assertEqual(exit_code, 0)
        self.assertEqual(payload["action"], "shutdown")


if __name__ == "__main__":
    unittest.main()
