#!/usr/bin/env python3
"""Minimal profile wrapper for the Razer Laptop Cooling Pad helper."""

from __future__ import annotations

from dataclasses import dataclass
import json
import subprocess
import sys
from pathlib import Path
from typing import Callable, Sequence

# Keep in sync with DEFAULT_FAN_PERCENT in cooling-pad-hid.py and the fan
# percent in systemd/razer-cooling-pad.service.
DEFAULT_FAN_PERCENT = 20
DEFAULT_RED_RGB = (255, 0, 0)
HELPER_NAME = "cooling-pad-hid.py"
JsonDict = dict[str, object]
CommandArgs = tuple[str | int, ...]
Runner = Callable[[Sequence[str]], subprocess.CompletedProcess[str]]


@dataclass(frozen=True)
class HelperOperation:
    result_key: str
    command: str
    args: CommandArgs = ()

    def string_args(self) -> tuple[str, ...]:
        return tuple(str(arg) for arg in self.args)


APPLY_OPERATION = HelperOperation(
    "profile",
    "apply-profile",
    (DEFAULT_FAN_PERCENT, *DEFAULT_RED_RGB),
)
SHUTDOWN_OPERATION = HelperOperation("profile", "soft-power-off")


def default_runner(argv: Sequence[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(argv, capture_output=True, text=True, check=False)


def resolve_helper_path(script_path: Path | None = None) -> Path:
    base_dir = (script_path or Path(__file__)).resolve().parent
    helper_path = base_dir / HELPER_NAME
    if helper_path.is_file():
        return helper_path

    raise FileNotFoundError(
        "Could not find cooling-pad-hid.py next to the wrapper."
    )


def build_helper_error_result(
    command: str,
    message: str,
    *,
    stdout: str = "",
    stderr: str = "",
) -> JsonDict:
    payload: JsonDict = {
        "ok": False,
        "error": message,
    }
    if stdout:
        payload["stdout"] = stdout
    if stderr:
        payload["stderr"] = stderr
    payload["command"] = command
    return payload


def parse_helper_result(command: str, completed: subprocess.CompletedProcess[str]) -> JsonDict:
    stdout = completed.stdout.strip()
    stderr = completed.stderr.strip()

    if not stdout:
        payload = build_helper_error_result(
            command,
            stderr or f"Helper command {command} returned no JSON output.",
            stderr=stderr,
        )
    else:
        try:
            payload = json.loads(stdout)
        except json.JSONDecodeError:
            payload = build_helper_error_result(
                command,
                f"Helper command {command} did not return valid JSON.",
                stdout=stdout,
                stderr=stderr,
            )

    if not isinstance(payload, dict):
        payload = build_helper_error_result(
            command,
            f"Helper command {command} returned unexpected JSON data.",
            stdout=stdout,
            stderr=stderr,
        )

    if completed.returncode != 0:
        payload = {
            **payload,
            "ok": False,
            "error": str(payload.get("error") or stderr or stdout or f"Helper command {command} failed."),
        }

    payload.setdefault("command", command)
    payload.setdefault("exitCode", completed.returncode)
    return payload


def invoke_helper(
    helper_path: Path,
    command: str,
    *args: str,
    runner: Runner = default_runner,
) -> JsonDict:
    return parse_helper_result(
        command,
        runner([sys.executable, str(helper_path), command, *args]),
    )


def build_failure_result(action: str, probe: JsonDict) -> JsonDict:
    error = str(probe.get("error") or f"Cooling-pad {action} probe failed.")
    return {
        "ok": False,
        "action": action,
        "probe": probe,
        "errors": [error],
    }


def build_skip_result(action: str, probe: JsonDict) -> JsonDict:
    return {
        "ok": True,
        "action": action,
        "skipped": True,
        "reason": "Cooling pad not detected.",
        "probe": probe,
        "errors": [],
    }


def build_action_result(action: str, probe: JsonDict, **operations: JsonDict) -> JsonDict:
    errors = [
        str(result.get("error"))
        for result in operations.values()
        if result.get("ok") is not True and result.get("error")
    ]
    return {
        "ok": all(result.get("ok") is True for result in operations.values()),
        "action": action,
        "probe": probe,
        **operations,
        "errors": errors,
    }


def run_single_operation(
    action: str,
    helper_path: Path,
    operation: HelperOperation,
    runner: Runner = default_runner,
) -> JsonDict:
    payload = invoke_helper(
        helper_path,
        operation.command,
        *operation.string_args(),
        runner=runner,
    )
    payload["action"] = action
    payload.setdefault(
        "errors",
        [str(payload["error"])] if payload.get("ok") is not True and payload.get("error") else [],
    )
    return payload


def run_profile(
    action: str,
    helper_path: Path,
    operations: tuple[HelperOperation, ...],
    runner: Runner = default_runner,
) -> JsonDict:
    probe = invoke_helper(helper_path, "probe", runner=runner)
    if probe.get("ok") is not True:
        return build_failure_result(action, probe)
    if probe.get("present") is not True:
        return build_skip_result(action, probe)

    results = {
        operation.result_key: invoke_helper(
            helper_path,
            operation.command,
            *operation.string_args(),
            runner=runner,
        )
        for operation in operations
    }
    return build_action_result(action, probe, **results)


def apply_profile(helper_path: Path, runner: Runner = default_runner) -> JsonDict:
    return run_single_operation("apply", helper_path, APPLY_OPERATION, runner=runner)


def shutdown_profile(helper_path: Path, runner: Runner = default_runner) -> JsonDict:
    return run_single_operation("shutdown", helper_path, SHUTDOWN_OPERATION, runner=runner)


def emit(payload: JsonDict, exit_code: int) -> int:
    json.dump(payload, sys.stdout)
    sys.stdout.write("\n")
    return exit_code


def action_exit_code(payload: JsonDict) -> int:
    if payload.get("ok") is True or payload.get("skipped") is True:
        return 0
    return 1


def dispatch_command(command: str, helper_path: Path) -> JsonDict:
    handlers = {
        "apply": apply_profile,
        "start": apply_profile,
        "shutdown": shutdown_profile,
        "stop": shutdown_profile,
    }

    handler = handlers.get(command)
    if handler is not None:
        return handler(helper_path)

    if command == "probe":
        return invoke_helper(helper_path, "probe")

    if command == "thermal-status":
        return invoke_helper(helper_path, "thermal-status")

    raise ValueError(f"Unknown command: {command}")


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        return emit({"ok": False, "error": "Missing command."}, 2)

    try:
        helper_path = resolve_helper_path()
    except FileNotFoundError as exc:
        return emit({"ok": False, "error": str(exc)}, 2)

    try:
        payload = dispatch_command(argv[1], helper_path)
    except ValueError as exc:
        return emit({"ok": False, "error": str(exc)}, 2)

    return emit(payload, action_exit_code(payload))


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
