from __future__ import annotations

import contextlib
import importlib.util
import inspect
import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parents[1]
HELPER_PATH = SCRIPT_DIR / "cooling-pad-hid.py"
MODULE_SPEC = importlib.util.spec_from_file_location("cooling_pad_hid", HELPER_PATH)
assert MODULE_SPEC is not None and MODULE_SPEC.loader is not None
cooling_pad_hid = importlib.util.module_from_spec(MODULE_SPEC)
sys.modules[MODULE_SPEC.name] = cooling_pad_hid
MODULE_SPEC.loader.exec_module(cooling_pad_hid)


def _completed(returncode: int = 0, stdout: str = "", stderr: str = ""):
    return subprocess.CompletedProcess(
        args=[], returncode=returncode, stdout=stdout, stderr=stderr
    )


def _write_hwmon(root: Path, dirname: str, driver: str, temps: dict[int, tuple[str, int]], device_target: Path | None = None) -> Path:
    entry = root / dirname
    entry.mkdir(parents=True)
    (entry / "name").write_text(driver + "\n", encoding="utf-8")
    for index, (label, millidegree) in temps.items():
        (entry / f"temp{index}_input").write_text(f"{millidegree}\n", encoding="utf-8")
        (entry / f"temp{index}_label").write_text(label + "\n", encoding="utf-8")
    if device_target is not None:
        device_target.mkdir(parents=True, exist_ok=True)
        (entry / "device").symlink_to(device_target, target_is_directory=True)
    return entry


class FakeNotifier:
    def __init__(self, fail_first: bool = False):
        self.calls: list[tuple[str, str, str, int, int | None]] = []
        self._next_id = 42
        self._fail_first = fail_first

    def __call__(self, title, body, urgency, expire_time_ms, replace_id):
        self.calls.append((title, body, urgency, expire_time_ms, replace_id))
        if self._fail_first:
            self._fail_first = False
            return None
        notification_id = self._next_id
        self._next_id += 1
        return notification_id


LOW_READINGS = [
    cooling_pad_hid.ThermalReading("cpu", "Tctl", 50.0),
    cooling_pad_hid.ThermalReading("gpu", "edge", 45.0),
    cooling_pad_hid.ThermalReading("ssd", "nvme0", 35.0),
]
def _fake_state_reader(percent: int):
    return lambda: {"percent": percent}


HOT_CPU_READINGS = [
    cooling_pad_hid.ThermalReading("cpu", "Tctl", 84.0),
    cooling_pad_hid.ThermalReading("gpu", "edge", 45.0),
    cooling_pad_hid.ThermalReading("ssd", "nvme0", 35.0),
]


class HwmonTemperatureTests(unittest.TestCase):
    def test_reads_cpu_gpu_ssd_sorted_by_kind(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "hwmon"
            root.mkdir()
            _write_hwmon(root, "hwmon6", "k10temp", {1: ("Tctl", 48625)})
            _write_hwmon(root, "hwmon11", "amdgpu", {1: ("edge", 45000)})
            _write_hwmon(
                root,
                "hwmon5",
                "nvme",
                {1: ("Composite", 33850), 2: ("Sensor 2", 40000)},
                device_target=Path(temp_dir) / "devices" / "nvme0",
            )

            readings = cooling_pad_hid.read_hwmon_temperatures(root)

        self.assertEqual([r.kind for r in readings], ["cpu", "gpu", "ssd"])
        self.assertEqual([r.label for r in readings], ["Tctl", "edge", "nvme0"])
        self.assertAlmostEqual(readings[0].celsius, 48.625)
        self.assertAlmostEqual(readings[1].celsius, 45.0)
        self.assertAlmostEqual(readings[2].celsius, 33.85)

    def test_cpu_prefers_package_label_over_higher_core_temp(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "hwmon"
            root.mkdir()
            _write_hwmon(
                root,
                "hwmon0",
                "coretemp",
                {1: ("Core 0", 90000), 2: ("Package id 0", 75000)},
            )

            readings = cooling_pad_hid.read_hwmon_temperatures(root)

        self.assertEqual(len(readings), 1)
        self.assertAlmostEqual(readings[0].celsius, 75.0)

    def test_cpu_falls_back_to_max_without_preferred_label(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "hwmon"
            root.mkdir()
            _write_hwmon(root, "hwmon0", "k10temp", {1: ("", 50000), 2: ("", 60000)})

            readings = cooling_pad_hid.read_hwmon_temperatures(root)

        self.assertEqual(len(readings), 1)
        self.assertAlmostEqual(readings[0].celsius, 60.0)

    def test_missing_root_unknown_driver_and_junk_values_are_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "hwmon"
            root.mkdir()
            _write_hwmon(root, "hwmon0", "acpitz", {1: ("", 50000)})
            entry = _write_hwmon(root, "hwmon1", "k10temp", {1: ("Tctl", 50000)})
            (entry / "temp1_input").write_text("junk\n", encoding="utf-8")

            self.assertEqual(cooling_pad_hid.read_hwmon_temperatures(root), [])
            self.assertEqual(
                cooling_pad_hid.read_hwmon_temperatures(Path(temp_dir) / "missing"), []
            )


class NvidiaFallbackTests(unittest.TestCase):
    def test_used_only_when_no_gpu_hwmon_reading(self) -> None:
        calls: list[list[str]] = []

        def runner(argv):
            calls.append(list(argv))
            return _completed(stdout="55\n")

        with tempfile.TemporaryDirectory() as temp_dir:
            readings = cooling_pad_hid.read_temperatures(
                Path(temp_dir),
                runner=runner,
                which=lambda _name: "/usr/bin/nvidia-smi",
            )

        self.assertEqual(readings, [cooling_pad_hid.ThermalReading("gpu", "nvidia-smi", 55.0)])
        self.assertIn("--query-gpu=temperature.gpu", calls[0])

    def test_not_used_when_gpu_hwmon_present(self) -> None:
        def runner(argv):
            raise AssertionError("nvidia-smi runner must not be called")

        with tempfile.TemporaryDirectory() as temp_dir:
            root = Path(temp_dir) / "hwmon"
            root.mkdir()
            _write_hwmon(root, "hwmon0", "amdgpu", {1: ("edge", 45000)})

            readings = cooling_pad_hid.read_temperatures(
                root,
                runner=runner,
                which=lambda _name: "/usr/bin/nvidia-smi",
            )

        self.assertEqual([r.label for r in readings], ["edge"])

    def test_absent_binary_and_bad_output_return_none(self) -> None:
        def raising_runner(argv):
            raise OSError("boom")

        self.assertIsNone(
            cooling_pad_hid.read_nvidia_gpu_temperature(which=lambda _name: None)
        )
        self.assertIsNone(
            cooling_pad_hid.read_nvidia_gpu_temperature(
                runner=raising_runner, which=lambda _name: "/usr/bin/nvidia-smi"
            )
        )
        self.assertIsNone(
            cooling_pad_hid.read_nvidia_gpu_temperature(
                runner=lambda argv: _completed(returncode=1, stderr="nope"),
                which=lambda _name: "/usr/bin/nvidia-smi",
            )
        )
        self.assertIsNone(
            cooling_pad_hid.read_nvidia_gpu_temperature(
                runner=lambda argv: _completed(stdout="junk\n"),
                which=lambda _name: "/usr/bin/nvidia-smi",
            )
        )


class SendNotificationTests(unittest.TestCase):
    def test_first_send_prints_id_and_uses_print_flag(self) -> None:
        calls: list[list[str]] = []

        def runner(argv):
            calls.append(list(argv))
            return _completed(stdout="7\n")

        notification_id = cooling_pad_hid.send_notification(
            "Title",
            "Body",
            "critical",
            120_000,
            None,
            runner=runner,
            which=lambda _name: "/usr/bin/notify-send",
        )

        self.assertEqual(notification_id, 7)
        self.assertIn("-p", calls[0])
        self.assertNotIn("-r", calls[0])
        self.assertIn("--urgency=critical", calls[0])
        self.assertIn("--expire-time=120000", calls[0])
        self.assertEqual(calls[0][-2:], ["Title", "Body"])

    def test_replace_send_reuses_existing_id(self) -> None:
        calls: list[list[str]] = []

        def runner(argv):
            calls.append(list(argv))
            return _completed(stdout="")

        notification_id = cooling_pad_hid.send_notification(
            "Title",
            "Body",
            "critical",
            120_000,
            7,
            runner=runner,
            which=lambda _name: "/usr/bin/notify-send",
        )

        self.assertEqual(notification_id, 7)
        self.assertIn("-r", calls[0])
        self.assertIn("7", calls[0])
        self.assertNotIn("-p", calls[0])

    def test_missing_binary_or_runner_failure_returns_none(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertIsNone(
                cooling_pad_hid.send_notification(
                    "Title", "Body", which=lambda _name: None
                )
            )
            self.assertIsNone(
                cooling_pad_hid.send_notification(
                    "Title",
                    "Body",
                    runner=lambda argv: (_ for _ in ()).throw(OSError("boom")),
                    which=lambda _name: "/usr/bin/notify-send",
                )
            )
            self.assertIsNone(
                cooling_pad_hid.send_notification(
                    "Title",
                    "Body",
                    runner=lambda argv: _completed(returncode=1, stderr="no bus"),
                    which=lambda _name: "/usr/bin/notify-send",
                )
            )
            self.assertIsNone(
                cooling_pad_hid.send_notification(
                    "Title",
                    "Body",
                    runner=lambda argv: _completed(stdout="nope\n"),
                    which=lambda _name: "/usr/bin/notify-send",
                )
            )


class PadWatchStateMachineTests(unittest.TestCase):
    def test_one_initial_notification_after_grace_per_episode(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        notifier = FakeNotifier()

        cooling_pad_hid.evaluate_pad_watch(state, now=100.0, off=True, readings=LOW_READINGS, notifier=notifier)
        cooling_pad_hid.evaluate_pad_watch(state, now=119.0, off=True, readings=LOW_READINGS, notifier=notifier)
        self.assertEqual(notifier.calls, [])

        cooling_pad_hid.evaluate_pad_watch(state, now=120.0, off=True, readings=LOW_READINGS, notifier=notifier)
        self.assertEqual(len(notifier.calls), 1)
        title, body, urgency, expire, replace_id = notifier.calls[0]
        self.assertEqual(title, "Cooling pad is off")
        self.assertEqual(urgency, "normal")
        self.assertEqual(expire, cooling_pad_hid.INITIAL_NOTIFICATION_EXPIRE_MS)
        self.assertEqual(expire, 0)
        self.assertIsNone(replace_id)
        self.assertIn("CPU 50°C", body)
        self.assertIn("nvme0 35°C", body)

        cooling_pad_hid.evaluate_pad_watch(state, now=300.0, off=True, readings=LOW_READINGS, notifier=notifier)
        self.assertEqual(len(notifier.calls), 1)

    def test_initial_failure_retries_on_next_tick(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        notifier = FakeNotifier(fail_first=True)

        cooling_pad_hid.evaluate_pad_watch(state, now=0.0, off=True, readings=LOW_READINGS, notifier=notifier)
        cooling_pad_hid.evaluate_pad_watch(state, now=20.0, off=True, readings=LOW_READINGS, notifier=notifier)
        self.assertFalse(state.initial_notified)

        cooling_pad_hid.evaluate_pad_watch(state, now=25.0, off=True, readings=LOW_READINGS, notifier=notifier)
        self.assertTrue(state.initial_notified)
        self.assertEqual(len(notifier.calls), 2)

    def test_overheat_alerts_rate_limited_and_replace_notification(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        notifier = FakeNotifier()

        cooling_pad_hid.evaluate_pad_watch(state, now=0.0, off=True, readings=LOW_READINGS, notifier=notifier)
        cooling_pad_hid.evaluate_pad_watch(state, now=20.0, off=True, readings=LOW_READINGS, notifier=notifier)
        cooling_pad_hid.evaluate_pad_watch(state, now=25.0, off=True, readings=HOT_CPU_READINGS, notifier=notifier)
        self.assertEqual(len(notifier.calls), 2)
        title, body, urgency, _expire, replace_id = notifier.calls[1]
        self.assertEqual(urgency, "critical")
        self.assertEqual(replace_id, 42)
        self.assertIn("CPU 84°C", body)

        cooling_pad_hid.evaluate_pad_watch(state, now=80.0, off=True, readings=HOT_CPU_READINGS, notifier=notifier)
        self.assertEqual(len(notifier.calls), 2)

        cooling_pad_hid.evaluate_pad_watch(state, now=85.0, off=True, readings=HOT_CPU_READINGS, notifier=notifier)
        self.assertEqual(len(notifier.calls), 3)
        self.assertEqual(notifier.calls[2][4], 43)

    def test_recovery_resets_silently_and_rearms(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        notifier = FakeNotifier()

        cooling_pad_hid.evaluate_pad_watch(state, now=0.0, off=True, readings=LOW_READINGS, notifier=notifier)
        cooling_pad_hid.evaluate_pad_watch(state, now=20.0, off=True, readings=LOW_READINGS, notifier=notifier)
        calls_before_recovery = len(notifier.calls)

        cooling_pad_hid.evaluate_pad_watch(state, now=30.0, off=False, readings=[], notifier=notifier)
        self.assertEqual(len(notifier.calls), calls_before_recovery)
        self.assertIsNone(state.off_since)
        self.assertFalse(state.initial_notified)
        self.assertIsNone(state.notification_id)

        cooling_pad_hid.evaluate_pad_watch(state, now=40.0, off=True, readings=LOW_READINGS, notifier=notifier)
        cooling_pad_hid.evaluate_pad_watch(state, now=59.0, off=True, readings=LOW_READINGS, notifier=notifier)
        self.assertEqual(len(notifier.calls), calls_before_recovery)
        cooling_pad_hid.evaluate_pad_watch(state, now=60.0, off=True, readings=LOW_READINGS, notifier=notifier)
        self.assertEqual(len(notifier.calls), calls_before_recovery + 1)
        self.assertIsNone(notifier.calls[-1][4])

    def test_no_sensors_still_sends_initial_and_stays_silent_after(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        notifier = FakeNotifier()

        with contextlib.redirect_stderr(io.StringIO()):
            cooling_pad_hid.evaluate_pad_watch(state, now=0.0, off=True, readings=[], notifier=notifier)
            cooling_pad_hid.evaluate_pad_watch(state, now=20.0, off=True, readings=[], notifier=notifier)
            cooling_pad_hid.evaluate_pad_watch(state, now=200.0, off=True, readings=[], notifier=notifier)

        self.assertEqual(len(notifier.calls), 1)
        self.assertIn("No temperature sensors", notifier.calls[0][1])

    def test_thresholds_per_kind(self) -> None:
        exceeds = cooling_pad_hid.reading_exceeds_threshold
        self.assertTrue(exceeds(cooling_pad_hid.ThermalReading("cpu", "Tctl", 80.0)))
        self.assertFalse(exceeds(cooling_pad_hid.ThermalReading("cpu", "Tctl", 79.9)))
        self.assertTrue(exceeds(cooling_pad_hid.ThermalReading("gpu", "edge", 80.0)))
        self.assertFalse(exceeds(cooling_pad_hid.ThermalReading("gpu", "edge", 79.9)))
        self.assertTrue(exceeds(cooling_pad_hid.ThermalReading("ssd", "nvme0", 70.0)))
        self.assertFalse(exceeds(cooling_pad_hid.ThermalReading("ssd", "nvme0", 69.9)))
        self.assertFalse(exceeds(cooling_pad_hid.ThermalReading("other", "x", 999.0)))


class IsPadOffTests(unittest.TestCase):
    def test_absent_or_known_zero_rpm_is_off_unknown_readback_is_on(self) -> None:
        is_off = cooling_pad_hid.is_pad_off
        self.assertTrue(is_off({"present": False}, {"fanStatusKnown": False}))
        self.assertTrue(
            is_off(
                {"present": True},
                {"fanStatusKnown": True, "rpm": 0},
            )
        )
        self.assertFalse(
            is_off(
                {"present": True},
                {"fanStatusKnown": True, "rpm": 1000},
            )
        )
        self.assertFalse(
            is_off(
                {"present": True},
                {"fanStatusKnown": False, "rpm": 0},
            )
        )
        self.assertFalse(is_off({"present": True}, {}))


class RunPadWatchTickTests(unittest.TestCase):
    def test_throttles_and_skips_fan_read_when_absent(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        fan_calls: list[dict[str, object]] = []
        reading_calls: list[int] = []

        def fan_reader(info):
            fan_calls.append(info)
            return {"fanStatusKnown": True, "rpm": 0}

        def readings_reader():
            reading_calls.append(1)
            return LOW_READINGS

        notifier = FakeNotifier()
        color_calls: list[tuple[int, int, int]] = []

        def color_writer(red, green, blue):
            color_calls.append((red, green, blue))

        absent = {"present": False}
        cooling_pad_hid.run_pad_watch_tick(
            state, absent, now=0.0, fan_status_reader=fan_reader,
            readings_reader=readings_reader, notifier=notifier,
            color_writer=color_writer, state_reader=_fake_state_reader(20),
        )
        cooling_pad_hid.run_pad_watch_tick(
            state, absent, now=3.0, fan_status_reader=fan_reader,
            readings_reader=readings_reader, notifier=notifier,
            color_writer=color_writer, state_reader=_fake_state_reader(20),
        )
        self.assertEqual(fan_calls, [])
        self.assertEqual(len(reading_calls), 1)
        self.assertEqual(color_calls, [])

        present = {"present": True}
        cooling_pad_hid.run_pad_watch_tick(
            state, present, now=5.0, fan_status_reader=fan_reader,
            readings_reader=readings_reader, notifier=notifier,
            color_writer=color_writer, state_reader=_fake_state_reader(20),
        )
        self.assertEqual(fan_calls, [present])
        self.assertEqual(state.off_since, 0.0)
        # Fan readback known at 0 RPM while present counts as off: red applied.
        self.assertEqual(color_calls, [cooling_pad_hid.PAD_OFF_RGB])

    def test_color_follows_pad_state_and_only_changes_on_transition(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        rpm = [1000]
        color_calls: list[tuple[int, int, int]] = []

        def fan_reader(info):
            return {"fanStatusKnown": True, "rpm": rpm[0]}

        def color_writer(red, green, blue):
            color_calls.append((red, green, blue))

        def tick(now):
            cooling_pad_hid.run_pad_watch_tick(
                state, {"present": True}, now=now, fan_status_reader=fan_reader,
                readings_reader=lambda: LOW_READINGS, notifier=FakeNotifier(),
                color_writer=color_writer, state_reader=_fake_state_reader(20),
            )

        tick(0.0)
        tick(5.0)
        self.assertEqual(color_calls, [cooling_pad_hid.PAD_ON_RGB])
        self.assertEqual(state.applied_color, cooling_pad_hid.PAD_ON_RGB)

        rpm[0] = 0
        tick(10.0)
        tick(15.0)
        self.assertEqual(
            color_calls,
            [cooling_pad_hid.PAD_ON_RGB, cooling_pad_hid.PAD_OFF_RGB],
        )
        self.assertEqual(state.applied_color, cooling_pad_hid.PAD_OFF_RGB)

    def test_color_failure_is_not_applied_and_retries_next_tick(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        color_calls: list[tuple[int, int, int]] = []

        def failing_writer(red, green, blue):
            color_calls.append((red, green, blue))
            raise cooling_pad_hid.RazerProtocolError("led write failed")

        def fan_reader(info):
            return {"fanStatusKnown": True, "rpm": 1000}

        with contextlib.redirect_stderr(io.StringIO()):
            cooling_pad_hid.run_pad_watch_tick(
                state, {"present": True}, now=0.0, fan_status_reader=fan_reader,
                readings_reader=lambda: LOW_READINGS, notifier=FakeNotifier(),
                color_writer=failing_writer, state_reader=_fake_state_reader(20),
            )
        self.assertIsNone(state.applied_color)

        def succeeding_writer(red, green, blue):
            color_calls.append((red, green, blue))

        cooling_pad_hid.run_pad_watch_tick(
            state, {"present": True}, now=5.0, fan_status_reader=fan_reader,
            readings_reader=lambda: LOW_READINGS, notifier=FakeNotifier(),
            color_writer=succeeding_writer, state_reader=_fake_state_reader(20),
        )
        self.assertEqual(state.applied_color, cooling_pad_hid.PAD_ON_RGB)
        self.assertEqual(len(color_calls), 2)

    def test_absent_pad_clears_applied_color_without_writing(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        state.applied_color = cooling_pad_hid.PAD_ON_RGB
        color_calls: list[tuple[int, int, int]] = []

        cooling_pad_hid.run_pad_watch_tick(
            state, {"present": False}, now=0.0,
            fan_status_reader=lambda info: {},
            readings_reader=lambda: LOW_READINGS, notifier=FakeNotifier(),
            color_writer=lambda r, g, b: color_calls.append((r, g, b)),
            state_reader=_fake_state_reader(20),
        )

        self.assertEqual(color_calls, [])
        self.assertIsNone(state.applied_color)

    def test_color_reapplied_when_device_identity_changes(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        state.applied_color = cooling_pad_hid.PAD_ON_RGB
        state.last_device_identity = "/dev/bus/usb/005/014"
        color_calls: list[tuple[int, int, int]] = []

        def fan_reader(info):
            return {"fanStatusKnown": True, "rpm": 1000}

        # Same device identity: desired color already applied, no rewrite.
        cooling_pad_hid.run_pad_watch_tick(
            state,
            {"present": True, "usbDevicePath": "/dev/bus/usb/005/014"},
            now=0.0, fan_status_reader=fan_reader,
            readings_reader=lambda: LOW_READINGS, notifier=FakeNotifier(),
            color_writer=lambda r, g, b: color_calls.append((r, g, b)),
            state_reader=_fake_state_reader(20),
        )
        self.assertEqual(color_calls, [])

        # Replugged as a new device: keepalive rewrote the state-file color,
        # so the watcher color must be applied again for the new identity.
        cooling_pad_hid.run_pad_watch_tick(
            state,
            {"present": True, "usbDevicePath": "/dev/bus/usb/005/015"},
            now=5.0, fan_status_reader=fan_reader,
            readings_reader=lambda: LOW_READINGS, notifier=FakeNotifier(),
            color_writer=lambda r, g, b: color_calls.append((r, g, b)),
            state_reader=_fake_state_reader(20),
        )
        self.assertEqual(color_calls, [cooling_pad_hid.PAD_ON_RGB])
        self.assertEqual(state.last_device_identity, "/dev/bus/usb/005/015")

    def test_tick_normalizes_manual_percent_from_state_file(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        percent_calls: list[int] = []

        cooling_pad_hid.run_pad_watch_tick(
            state, {"present": True}, now=0.0,
            fan_status_reader=lambda info: {"fanStatusKnown": True, "rpm": 1000},
            readings_reader=lambda: LOW_READINGS, notifier=FakeNotifier(),
            color_writer=lambda r, g, b: None,
            percent_writer=percent_calls.append,
            state_reader=_fake_state_reader(50),
        )

        self.assertEqual(percent_calls, [cooling_pad_hid.DEFAULT_FAN_PERCENT])
        self.assertEqual(state.fan_percent, cooling_pad_hid.DEFAULT_FAN_PERCENT)


HOT_BOOST_READINGS = [
    cooling_pad_hid.ThermalReading("cpu", "Tctl", 76.0),
    cooling_pad_hid.ThermalReading("gpu", "edge", 50.0),
    cooling_pad_hid.ThermalReading("ssd", "nvme0", 40.0),
]


class FanBoostTests(unittest.TestCase):
    def test_boost_thresholds_per_kind(self) -> None:
        exceeds = cooling_pad_hid.reading_exceeds_boost_threshold
        self.assertTrue(exceeds(cooling_pad_hid.ThermalReading("cpu", "Tctl", 75.0)))
        self.assertFalse(exceeds(cooling_pad_hid.ThermalReading("cpu", "Tctl", 74.9)))
        self.assertTrue(exceeds(cooling_pad_hid.ThermalReading("gpu", "edge", 75.0)))
        self.assertFalse(exceeds(cooling_pad_hid.ThermalReading("gpu", "edge", 74.9)))
        self.assertTrue(exceeds(cooling_pad_hid.ThermalReading("ssd", "nvme0", 65.0)))
        self.assertFalse(exceeds(cooling_pad_hid.ThermalReading("ssd", "nvme0", 64.9)))
        self.assertFalse(exceeds(cooling_pad_hid.ThermalReading("other", "x", 999.0)))

    def test_boosts_only_after_sustained_high_temperatures(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        evaluate = cooling_pad_hid.evaluate_fan_boost

        self.assertEqual(evaluate(state, now=0.0, readings=HOT_BOOST_READINGS), 20)
        self.assertEqual(evaluate(state, now=119.0, readings=HOT_BOOST_READINGS), 20)
        self.assertFalse(state.boosted)
        self.assertEqual(evaluate(state, now=120.0, readings=HOT_BOOST_READINGS), 30)
        self.assertTrue(state.boosted)
        self.assertEqual(evaluate(state, now=999.0, readings=HOT_BOOST_READINGS), 30)

    def test_cool_blip_restarts_sustained_window(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        evaluate = cooling_pad_hid.evaluate_fan_boost

        evaluate(state, now=0.0, readings=HOT_BOOST_READINGS)
        evaluate(state, now=10.0, readings=LOW_READINGS)
        evaluate(state, now=20.0, readings=HOT_BOOST_READINGS)
        self.assertEqual(evaluate(state, now=139.0, readings=HOT_BOOST_READINGS), 20)
        self.assertEqual(evaluate(state, now=140.0, readings=HOT_BOOST_READINGS), 30)

    def test_returns_to_default_after_sustained_cool(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        evaluate = cooling_pad_hid.evaluate_fan_boost

        evaluate(state, now=0.0, readings=HOT_BOOST_READINGS)
        self.assertEqual(evaluate(state, now=120.0, readings=HOT_BOOST_READINGS), 30)
        self.assertEqual(evaluate(state, now=200.0, readings=LOW_READINGS), 30)
        self.assertEqual(evaluate(state, now=319.0, readings=LOW_READINGS), 30)
        self.assertEqual(evaluate(state, now=320.0, readings=LOW_READINGS), 20)
        self.assertFalse(state.boosted)

    def test_no_readings_never_boosts(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        evaluate = cooling_pad_hid.evaluate_fan_boost

        self.assertEqual(evaluate(state, now=0.0, readings=[]), 20)
        self.assertEqual(evaluate(state, now=1000.0, readings=[]), 20)
        self.assertFalse(state.boosted)

    def test_default_percent_synced_with_service_unit(self) -> None:
        service_text = (
            SCRIPT_DIR / "systemd" / "razer-cooling-pad.service"
        ).read_text(encoding="utf-8")
        self.assertIn(
            f"profile-daemon {cooling_pad_hid.DEFAULT_FAN_PERCENT} 255 0 0",
            service_text,
        )
        self.assertEqual(cooling_pad_hid.DEFAULT_FAN_PERCENT, 20)
        self.assertEqual(cooling_pad_hid.BOOST_FAN_PERCENT, 30)

    def test_tick_writes_boost_then_default_percents(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        readings = [HOT_BOOST_READINGS]
        percent_calls: list[int] = []
        file_percent = [20]

        def fan_reader(info):
            return {"fanStatusKnown": True, "rpm": 1000}

        def percent_writer(percent):
            percent_calls.append(percent)
            file_percent[0] = percent

        def tick(now):
            cooling_pad_hid.run_pad_watch_tick(
                state, {"present": True}, now=now, fan_status_reader=fan_reader,
                readings_reader=lambda: readings[0], notifier=FakeNotifier(),
                color_writer=lambda r, g, b: None,
                percent_writer=percent_writer,
                state_reader=lambda: {"percent": file_percent[0]},
            )

        tick(0.0)
        tick(60.0)
        self.assertEqual(percent_calls, [])
        tick(120.0)
        self.assertEqual(percent_calls, [30])
        self.assertEqual(state.fan_percent, 30)

        readings[0] = LOW_READINGS
        tick(130.0)
        tick(245.0)
        self.assertEqual(percent_calls, [30])
        tick(250.0)
        self.assertEqual(percent_calls, [30, 20])
        self.assertEqual(state.fan_percent, 20)

    def test_absent_tick_resets_boost_to_default(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        state.boosted = True
        state.fan_percent = cooling_pad_hid.BOOST_FAN_PERCENT
        state.high_since = 0.0
        percent_calls: list[int] = []

        cooling_pad_hid.run_pad_watch_tick(
            state, {"present": False}, now=10.0,
            fan_status_reader=lambda info: {},
            readings_reader=lambda: LOW_READINGS, notifier=FakeNotifier(),
            color_writer=lambda r, g, b: None,
            percent_writer=percent_calls.append,
            state_reader=_fake_state_reader(30),
        )

        self.assertEqual(percent_calls, [cooling_pad_hid.DEFAULT_FAN_PERCENT])
        self.assertFalse(state.boosted)
        self.assertIsNone(state.high_since)
        self.assertEqual(state.fan_percent, cooling_pad_hid.DEFAULT_FAN_PERCENT)

    def test_percent_write_failure_retries_next_tick(self) -> None:
        state = cooling_pad_hid.PadWatchState()
        attempts: list[int] = []

        def flaky_writer(percent):
            attempts.append(percent)
            if len(attempts) == 1:
                raise OSError("state write failed")

        def fan_reader(info):
            return {"fanStatusKnown": True, "rpm": 1000}

        def tick(now):
            cooling_pad_hid.run_pad_watch_tick(
                state, {"present": True}, now=now, fan_status_reader=fan_reader,
                readings_reader=lambda: HOT_BOOST_READINGS, notifier=FakeNotifier(),
                color_writer=lambda r, g, b: None, percent_writer=flaky_writer,
                state_reader=_fake_state_reader(20),
            )

        tick(0.0)
        with contextlib.redirect_stderr(io.StringIO()):
            tick(120.0)
        self.assertEqual(state.fan_percent, 20)
        tick(125.0)
        self.assertEqual(attempts, [30, 30])
        self.assertEqual(state.fan_percent, 30)


def _fan_value_response(raw: int) -> bytearray:
    response = bytearray(cooling_pad_hid.REPORT_LEN)
    response[1] = cooling_pad_hid.RESPONSE_STATUS_SUCCESS
    response[2] = 0x3F
    response[6] = 2
    response[7] = 0x0D
    response[8] = cooling_pad_hid.FAN_GET_COMMAND_ID
    response[9] = cooling_pad_hid.FAN_GET_SUB_VERSION
    response[10] = cooling_pad_hid.FAN_CURVE_ID
    response[11] = raw & 0xFF
    response[12] = (raw >> 8) & 0xFF
    return response


class ActualFanStatusTests(unittest.TestCase):
    def _info(self) -> dict[str, object]:
        return {"present": True, "hidrawName": "hidraw7", "hidrawPath": "/dev/hidraw7"}

    def test_parse_actual_fan_value_report(self) -> None:
        parsed = cooling_pad_hid.parse_actual_fan_value_report(_fan_value_response(20))
        self.assertEqual(parsed["rawRpmValue"], 20)
        self.assertEqual(parsed["rpm"], 1000)
        self.assertEqual(parsed["reportCode"], cooling_pad_hid.FAN_GET_COMMAND_ID)

    def test_read_actual_fan_status_on_and_off(self) -> None:
        for raw, expected_rpm in ((20, 1000), (0, 0)):
            with tempfile.TemporaryDirectory() as temp_dir:
                fd = os.open(Path(temp_dir) / "fake-hidraw", os.O_RDWR | os.O_CREAT)
                with mock.patch.object(cooling_pad_hid, "open_device", return_value=fd), \
                     mock.patch.object(
                         cooling_pad_hid, "send_razer_report", return_value=_fan_value_response(raw)
                     ) as send_report:
                    status = cooling_pad_hid.read_actual_fan_status(self._info())

            self.assertTrue(status["fanStatusKnown"])
            self.assertEqual(status["rpm"], expected_rpm)
            self.assertEqual(send_report.call_count, 1)
            sent = send_report.call_args[0][1]
            self.assertEqual(sent[7], 0x0D)
            self.assertEqual(sent[8], cooling_pad_hid.FAN_GET_COMMAND_ID)

    def test_read_actual_fan_status_absent_and_unreadable(self) -> None:
        with mock.patch.object(cooling_pad_hid, "open_device") as open_device:
            status = cooling_pad_hid.read_actual_fan_status({"present": False})
        open_device.assert_not_called()
        self.assertFalse(status["fanStatusKnown"])

        with mock.patch.object(
            cooling_pad_hid, "open_device", side_effect=PermissionError("denied")
        ), mock.patch.object(cooling_pad_hid.time, "sleep"):
            status = cooling_pad_hid.read_actual_fan_status(self._info())
        self.assertFalse(status["fanStatusKnown"])
        self.assertIn("denied", str(status["fanReadError"]))

    def test_read_actual_fan_status_retries_after_driver_mode(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            fd = os.open(Path(temp_dir) / "fake-hidraw", os.O_RDWR | os.O_CREAT)
            with mock.patch.object(cooling_pad_hid, "open_device", return_value=fd), \
                 mock.patch.object(
                     cooling_pad_hid,
                     "send_razer_report",
                     side_effect=[
                         cooling_pad_hid.RazerProtocolError("not supported"),
                         _fan_value_response(0),
                     ],
                 ), \
                 mock.patch.object(cooling_pad_hid, "ensure_driver_mode") as ensure_driver_mode:
                status = cooling_pad_hid.read_actual_fan_status(self._info())

        ensure_driver_mode.assert_called_once_with(fd)
        self.assertTrue(status["fanStatusKnown"])
        self.assertEqual(status["rpm"], 0)

    def test_read_actual_fan_status_persistent_failure_is_unknown(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            fd = os.open(Path(temp_dir) / "fake-hidraw", os.O_RDWR | os.O_CREAT)
            with mock.patch.object(cooling_pad_hid, "open_device", return_value=fd), \
                 mock.patch.object(
                     cooling_pad_hid,
                     "send_razer_report",
                     side_effect=cooling_pad_hid.RazerProtocolError("failed"),
                 ), \
                 mock.patch.object(cooling_pad_hid, "ensure_driver_mode"), \
                 mock.patch.object(cooling_pad_hid.time, "sleep"):
                status = cooling_pad_hid.read_actual_fan_status(self._info())

        self.assertFalse(status["fanStatusKnown"])
        self.assertIn("failed", str(status["fanReadError"]))

    def test_read_actual_fan_status_retries_transient_open_failure(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            fd = os.open(Path(temp_dir) / "fake-hidraw", os.O_RDWR | os.O_CREAT)
            with mock.patch.object(
                cooling_pad_hid,
                "open_device",
                side_effect=[PermissionError("node recreating"), fd],
            ) as open_device, \
                 mock.patch.object(
                     cooling_pad_hid, "send_razer_report", return_value=_fan_value_response(0)
                 ), \
                 mock.patch.object(cooling_pad_hid.time, "sleep") as sleep:
                status = cooling_pad_hid.read_actual_fan_status(self._info())

        self.assertEqual(open_device.call_count, 2)
        sleep.assert_called_once_with(cooling_pad_hid.ACTUAL_FAN_READ_RETRY_SECONDS)
        self.assertTrue(status["fanStatusKnown"])
        self.assertEqual(status["rpm"], 0)

    def test_watch_tick_defaults_to_actual_fan_reader(self) -> None:
        default = inspect.signature(cooling_pad_hid.run_pad_watch_tick).parameters[
            "fan_status_reader"
        ].default
        self.assertIs(default, cooling_pad_hid.read_actual_fan_status)


class ThermalStatusTests(unittest.TestCase):
    def test_read_thermal_status_shape(self) -> None:
        with mock.patch.object(
            cooling_pad_hid,
            "read_temperatures",
            return_value=[cooling_pad_hid.ThermalReading("cpu", "Tctl", 50.04)],
        ):
            status = cooling_pad_hid.read_thermal_status({"present": False})

        self.assertTrue(status["ok"])
        self.assertFalse(status["present"])
        self.assertFalse(status["fanStatusKnown"])
        self.assertTrue(status["padOff"])
        self.assertEqual(
            status["readings"],
            [{"kind": "cpu", "label": "Tctl", "celsius": 50.0}],
        )
        self.assertEqual(status["thresholds"], {"cpu": 80, "gpu": 80, "ssd": 70})


if __name__ == "__main__":
    unittest.main()
