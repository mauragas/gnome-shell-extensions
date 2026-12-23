"""Unit tests for service/aggregator.py (no network access required)."""

import importlib.util
import pathlib
import unittest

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


if __name__ == "__main__":
    unittest.main()
