"""Unit tests for service/aggregator.py (no network access required)."""

import argparse
import asyncio
import importlib.util
import io
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

_AGGREGATOR_PATH = (
    pathlib.Path(__file__).resolve().parent.parent / "service" / "aggregator.py"
)
_spec = importlib.util.spec_from_file_location("aggregator", _AGGREGATOR_PATH)
agg = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(agg)


class TestLevelsAndSources(unittest.TestCase):
    def test_level_order_and_default(self):
        self.assertEqual(
            agg.LEVELS, ["essential", "light", "normal", "hard", "full"]
        )
        self.assertEqual(agg.DEFAULT_LEVEL, "normal")

    def test_cumulative_source_counts(self):
        expected = {
            "essential": 8,
            "light": 14,
            "normal": 28,
            "hard": 37,
            "full": 38,
        }
        for level, count in expected.items():
            with self.subTest(level=level):
                self.assertEqual(len(agg.get_sources(level)), count)

    def test_levels_are_strict_subsets(self):
        previous = set()
        for level in agg.LEVELS:
            current = set(agg.get_sources(level))
            self.assertTrue(previous < current, level)
            previous = current

    def test_no_duplicate_sources_and_order_preserved(self):
        sources = agg.get_sources("full")
        self.assertEqual(len(sources), len(set(sources)))
        self.assertEqual(sources[: len(agg.get_sources("essential"))],
                         agg.get_sources("essential"))

    def test_unknown_level_raises(self):
        with self.assertRaises(ValueError):
            agg.get_sources("extreme")


class TestHostnameValidation(unittest.TestCase):
    def test_valid_hostnames(self):
        for host in ["ads.example.com", "a.b", "x-y.example.co.uk", "EXAMPLE.COM"]:
            with self.subTest(host=host):
                self.assertTrue(agg._is_valid_hostname(host))

    def test_invalid_hostnames(self):
        for host in [
            "",
            "localhost",
            "-bad.example.com",
            "bad-.example.com",
            "under_score.example.com",
            "a" * 64 + ".example.com",
            "double..dot.example.com",
            "1.2.3.4",
            "192.168.0.1",
        ]:
            with self.subTest(host=host):
                self.assertFalse(agg._is_valid_hostname(host))


class TestParseHosts(unittest.TestCase):
    def test_standard_hosts_format(self):
        content = "0.0.0.0 ads.example.com\n127.0.0.1 tracker.example.net\n"
        self.assertEqual(
            agg._parse_hosts(content, "0.0.0.0"),
            {"0.0.0.0 ads.example.com", "0.0.0.0 tracker.example.net"},
        )

    def test_plain_domain_list(self):
        content = "ads.example.com\ntracker.example.net\n"
        self.assertEqual(
            agg._parse_hosts(content, "0.0.0.0"),
            {"0.0.0.0 ads.example.com", "0.0.0.0 tracker.example.net"},
        )

    def test_comments_and_blank_lines_are_ignored(self):
        content = "# header\n\n0.0.0.0 ads.example.com # inline comment\n   \n"
        self.assertEqual(
            agg._parse_hosts(content, "0.0.0.0"), {"0.0.0.0 ads.example.com"}
        )

    def test_plain_list_multiple_domains_per_line(self):
        # First token is not an IP, so no token may be dropped as an
        # assumed IP column.
        content = "ads.example.com tracker.example.net\n"
        self.assertEqual(
            agg._parse_hosts(content, "0.0.0.0"),
            {"0.0.0.0 ads.example.com", "0.0.0.0 tracker.example.net"},
        )

    def test_non_ip_first_token_is_treated_as_hostname_candidate(self):
        content = "not-an-ip ads.example.com\n"
        self.assertEqual(
            agg._parse_hosts(content, "0.0.0.0"), {"0.0.0.0 ads.example.com"}
        )

    def test_multiple_hostnames_on_one_line(self):
        content = "0.0.0.0 a.example.com b.example.com\n"
        self.assertEqual(
            agg._parse_hosts(content, "0.0.0.0"),
            {"0.0.0.0 a.example.com", "0.0.0.0 b.example.com"},
        )

    def test_blocked_ip_replaces_source_ip(self):
        content = "203.0.113.9 ads.example.com\n"
        self.assertEqual(
            agg._parse_hosts(content, "127.0.0.1"), {"127.0.0.1 ads.example.com"}
        )

    def test_invalid_entries_are_filtered(self):
        content = "0.0.0.0 under_score.example.com\nsinglelabel\n0.0.0.0 ok.example.com\n"
        self.assertEqual(
            agg._parse_hosts(content, "0.0.0.0"), {"0.0.0.0 ok.example.com"}
        )

    def test_deduplication_across_formats(self):
        content = "0.0.0.0 ads.example.com\nads.example.com\n"
        self.assertEqual(
            agg._parse_hosts(content, "0.0.0.0"), {"0.0.0.0 ads.example.com"}
        )

    def test_empty_content(self):
        self.assertEqual(agg._parse_hosts("", "0.0.0.0"), set())
        self.assertEqual(agg._parse_hosts("# only a comment\n", "0.0.0.0"), set())

    def test_hostnames_are_normalized_for_dedup(self):
        content = (
            "0.0.0.0 Ads.Example.COM\n"
            "0.0.0.0 ads.example.com.\n"
            "ADS.EXAMPLE.COM\n"
        )
        self.assertEqual(
            agg._parse_hosts(content, "0.0.0.0"), {"0.0.0.0 ads.example.com"}
        )

    def test_ip_literals_are_filtered(self):
        content = "0.0.0.0 1.2.3.4\n0.0.0.0 ok.example.com\n"
        self.assertEqual(
            agg._parse_hosts(content, "0.0.0.0"), {"0.0.0.0 ok.example.com"}
        )


class TestArgumentValidation(unittest.TestCase):
    def test_valid_ips(self):
        self.assertEqual(agg._ip_type("0.0.0.0"), "0.0.0.0")
        self.assertEqual(agg._ip_type("127.0.0.1"), "127.0.0.1")
        self.assertEqual(agg._ip_type("::1"), "::1")
        self.assertEqual(agg._ip_type("::"), "::")
        # Expanded IPv6 spellings normalize to the allowlisted form.
        self.assertEqual(agg._ip_type("0:0:0:0:0:0:0:1"), "::1")

    def test_non_allowlisted_ips_rejected(self):
        # Valid IP literals, but not null-route/loopback: the privileged
        # apply script refuses to install redirect entries.
        for value in ["8.8.8.8", "192.168.1.1", "6.6.6.6", "2001:db8::1"]:
            with self.subTest(value=value):
                with self.assertRaises(argparse.ArgumentTypeError):
                    agg._ip_type(value)

    def test_invalid_ips_rejected(self):
        for value in ["", "not-an-ip", "999.1.1.1", "0.0.0.0\n127.0.0.1 evil.example.com", "0.0.0.0 extra"]:
            with self.subTest(value=value):
                with self.assertRaises(argparse.ArgumentTypeError):
                    agg._ip_type(value)

    def test_valid_threads(self):
        self.assertEqual(agg._threads_type("1"), 1)
        self.assertEqual(agg._threads_type("16"), 16)
        self.assertEqual(agg._threads_type("64"), 64)

    def test_invalid_threads_rejected(self):
        for value in ["0", "-1", "65", "abc", ""]:
            with self.subTest(value=value):
                with self.assertRaises(argparse.ArgumentTypeError):
                    agg._threads_type(value)


class TestReadLimited(unittest.TestCase):
    def test_under_limit_decodes(self):
        self.assertEqual(agg._read_limited(io.BytesIO(b"abc\n"), limit=16), "abc\n")

    def test_over_limit_returns_none(self):
        self.assertIsNone(agg._read_limited(io.BytesIO(b"x" * 64), limit=16))

    def test_global_budget_exhaustion_returns_none(self):
        budget = agg._DownloadBudget(4)
        self.assertIsNone(
            agg._read_limited(io.BytesIO(b"x" * 32), limit=1024, budget=budget))

    def test_budget_is_shared_across_downloads(self):
        budget = agg._DownloadBudget(8)
        self.assertEqual(
            agg._read_limited(io.BytesIO(b"abcd"), limit=1024, budget=budget), "abcd")
        self.assertIsNone(
            agg._read_limited(io.BytesIO(b"12345"), limit=1024, budget=budget))


class TestExcessiveFailures(unittest.TestCase):
    def test_threshold(self):
        self.assertFalse(agg._excessive_failures(0, 28))
        self.assertFalse(agg._excessive_failures(14, 28))
        self.assertTrue(agg._excessive_failures(15, 28))
        self.assertTrue(agg._excessive_failures(1, 1))
        self.assertFalse(agg._excessive_failures(0, 0))


class TestMainRefusal(unittest.TestCase):
    """_main must not clobber the previous file on majority failure."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.output = pathlib.Path(self._tmp.name) / "hosts"
        self.output.write_text("previous good content\n", encoding="utf-8")

    def _run_main(self, results):
        urls = [url for url, _ in results]
        argv = ["aggregator.py", "--output", str(self.output)]
        download_all = mock.AsyncMock(return_value=results)
        with mock.patch.object(agg, "get_sources", return_value=urls), \
                mock.patch.object(agg, "_download_all", download_all), \
                mock.patch.object(sys, "argv", argv):
            asyncio.run(agg._main())

    def test_majority_failure_refuses_and_preserves_output(self):
        results = [
            ("https://a.example/hosts", "0.0.0.0 ads.example.com\n"),
            ("https://b.example/hosts", ""),
            ("https://c.example/hosts", ""),
            ("https://d.example/hosts", ""),
        ]
        with self.assertRaises(SystemExit) as ctx:
            self._run_main(results)
        self.assertEqual(ctx.exception.code, 1)
        self.assertEqual(self.output.read_text(encoding="utf-8"),
                         "previous good content\n")

    def test_minority_failure_writes_and_records_failed_count(self):
        results = [
            ("https://a.example/hosts", "0.0.0.0 ads.example.com\n"),
            ("https://b.example/hosts", ""),
            ("https://c.example/hosts", "0.0.0.0 tracker.example.net\n"),
            ("https://d.example/hosts", "0.0.0.0 other.example.org\n"),
        ]
        self._run_main(results)
        written = self.output.read_text(encoding="utf-8")
        self.assertIn("Failed: 1", written)
        self.assertIn("0.0.0.0 ads.example.com", written)


_APPLY_SCRIPT = (
    pathlib.Path(__file__).resolve().parent.parent / "service" / "apply-hosts.sh"
)
_BEGIN = "# BEGIN hosts-ads-blocker (managed block - do not edit)"
_END = "# END hosts-ads-blocker"


@unittest.skipUnless(shutil.which("bash"), "bash not available")
class TestApplyHostsScript(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        tmp = pathlib.Path(self._tmp.name)
        self.hosts = tmp / "hosts"
        self.generated = tmp / "generated"
        self.hosts.write_text("127.0.0.1 localhost\n", encoding="utf-8")

    def _run(self, *args):
        env = {**os.environ, "HOSTS_FILE": str(self.hosts)}
        return subprocess.run(
            ["bash", str(_APPLY_SCRIPT), *args],
            env=env, capture_output=True, text=True, timeout=30,
        )

    def test_apply_then_remove_roundtrip(self):
        self.generated.write_text(
            "# Generated by aggregator.py  —  2026-01-01 00:00:00 UTC\n"
            "0.0.0.0 ads.example.com\n",
            encoding="utf-8",
        )
        result = self._run("apply", str(self.generated))
        self.assertEqual(result.returncode, 0, result.stderr)
        applied = self.hosts.read_text(encoding="utf-8")
        self.assertIn(_BEGIN, applied)
        self.assertIn("0.0.0.0 ads.example.com", applied)
        self.assertIn(_END, applied)

        result = self._run("remove")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.hosts.read_text(encoding="utf-8"), "127.0.0.1 localhost\n"
        )

    def test_apply_rejects_forged_end_marker(self):
        original = self.hosts.read_text(encoding="utf-8")
        self.generated.write_text(
            f"0.0.0.0 a.example.com\n{_END}\n1.2.3.4 persistent.example.com\n",
            encoding="utf-8",
        )
        result = self._run("apply", str(self.generated))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.hosts.read_text(encoding="utf-8"), original)

    def test_apply_rejects_forged_begin_marker(self):
        original = self.hosts.read_text(encoding="utf-8")
        self.generated.write_text(
            f"{_BEGIN}\n0.0.0.0 a.example.com\n", encoding="utf-8"
        )
        result = self._run("apply", str(self.generated))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.hosts.read_text(encoding="utf-8"), original)

    def test_apply_rejects_unterminated_existing_block(self):
        orphaned = (
            "127.0.0.1 localhost\n"
            f"{_BEGIN}\n0.0.0.0 orphan.example.com\n"
            "192.0.2.1 manual.example.com\n"
        )
        self.hosts.write_text(orphaned, encoding="utf-8")
        self.generated.write_text("0.0.0.0 ads.example.com\n", encoding="utf-8")
        result = self._run("apply", str(self.generated))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.hosts.read_text(encoding="utf-8"), orphaned)

    def test_apply_rejects_redirect_ip(self):
        # A tampered generated file must not redirect domains to
        # attacker-chosen IPs through the privileged apply path.
        original = self.hosts.read_text(encoding="utf-8")
        self.generated.write_text("6.6.6.6 bank.example.com\n", encoding="utf-8")
        result = self._run("apply", str(self.generated))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.hosts.read_text(encoding="utf-8"), original)

    def test_apply_rejects_invalid_entries(self):
        original = self.hosts.read_text(encoding="utf-8")
        for content in [
            "999.999.0.1 evil.example.com\n",
            "8.8.8.8 evil.example.com\n",
            "0.0.0.0 under_score.example.com\n",
            "0.0.0.0 localhost\n",
            "0.0.0.0 1.2.3.4\n",
            "0.0.0.0 ads.example.com extra.example.com\n",
            "ads.example.com\n",
        ]:
            with self.subTest(content=content):
                self.generated.write_text(content, encoding="utf-8")
                result = self._run("apply", str(self.generated))
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.hosts.read_text(encoding="utf-8"), original)

    def test_apply_accepts_loopback_and_ipv6_entries(self):
        self.generated.write_text(
            "::1 ads.example.com\n127.0.0.1 tracker.example.net\n",
            encoding="utf-8",
        )
        result = self._run("apply", str(self.generated))
        self.assertEqual(result.returncode, 0, result.stderr)
        applied = self.hosts.read_text(encoding="utf-8")
        self.assertIn("::1 ads.example.com", applied)
        self.assertIn("127.0.0.1 tracker.example.net", applied)

    def test_remove_rejects_unterminated_existing_block(self):
        orphaned = (
            "127.0.0.1 localhost\n"
            f"{_BEGIN}\n0.0.0.0 orphan.example.com\n"
            "192.0.2.1 manual.example.com\n"
        )
        self.hosts.write_text(orphaned, encoding="utf-8")
        result = self._run("remove")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.hosts.read_text(encoding="utf-8"), orphaned)


if __name__ == "__main__":
    unittest.main()
