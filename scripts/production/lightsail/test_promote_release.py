import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock
import subprocess
import shlex

from scripts.production.lightsail import promote_release
from scripts.production.lightsail.test_manual_dispatch import TRUSTED


class PromoteReleaseTests(unittest.TestCase):
    def test_untrusted_promotion_rejects_before_side_effects(self):
        with (
            mock.patch.dict("os.environ", {**TRUSTED, "GITHUB_EVENT_NAME": "push"}, clear=True),
            mock.patch("sys.argv", ["promote_release", "bundle", "manifest", "pins"]),
            mock.patch("boto3.client") as client,
            mock.patch.object(promote_release, "write_report") as report,
        ):
            with self.assertRaisesRegex(ValueError, "first manual dispatch"):
                promote_release.main()
            client.assert_not_called()
            report.assert_not_called()

    def test_missing_inspection_input_cannot_default_to_promotion(self):
        with (
            mock.patch.dict("os.environ", TRUSTED, clear=True),
            mock.patch("sys.argv", ["promote_release", "bundle", "manifest", "pins"]),
            mock.patch.object(Path, "is_file") as bundle_check,
            mock.patch.object(promote_release, "write_report"),
        ):
            self.assertEqual(promote_release.main(), 1)
            bundle_check.assert_not_called()

    def test_inspection_runs_real_read_only_gates_without_rollout_commands(self):
        # Only the read-only host commands below are permitted by this fixture.
        # In particular, an image pull, backup, or service restart fails it.
        helpers = """test() { return 0; }
systemctl() { [ "$1" = is-active ] || [ "$1" = is-enabled ]; }
readlink() { printf '/opt/quizforge/releases/%040d\\n' 0; }
stat() { printf '600\\n'; }
sudo() {
  [ "$1 $2" = 'docker compose' ] && [ "$5 $6 $7" = 'exec -T db' ] || return 99
  cat >/dev/null
  printf '1\\n'
}
"""
        result = subprocess.run(
            ["bash", "-s", "--", "0" * 40, "/unused", "true"],
            input=helpers + promote_release.REMOTE_INSPECT,
            text=True, capture_output=True, timeout=5,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            promote_release.combined_qf_results(result.stdout, result.stderr),
            ['{"preflight_verified":true}'],
        )
        self.assertEqual(
            promote_release.current_release_details(result.stdout, result.stderr),
            {"observed_current_release_sha": "0" * 40},
        )

    def test_inspection_allows_active_release_but_promotion_rejects_it(self):
        # Inspection may accept an already active release; a real promotion still cannot.
        result = subprocess.run(
            ["bash", "-s", "--", "0" * 40, "/unused"],
            input="test() { return 0; }\nsystemctl() { return 0; }\n"
                  "readlink() { printf '/opt/quizforge/releases/%040d\\n' 0; }\n"
                  + promote_release.REMOTE_PROMOTE,
            text=True, capture_output=True, timeout=5,
        )
        self.assertEqual(result.returncode, 35)

    def test_frontend_promotion_retains_live_hotfix_and_original_snapshot(self):
        for mode in ("original", "versioned", "hotfix", "collision", "wrong_link"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                frontends = root / "frontends"
                frontends.mkdir()
                old_sha, release_sha = "a" * 40, "b" * 40
                original = frontends / old_sha
                preserved = frontends / f"{old_sha}-before-{release_sha}"
                live = root / "frontend"
                if mode != "original":
                    original.mkdir()
                    (original / "index.html").write_text("original release")
                if mode == "versioned":
                    live.symlink_to(original, target_is_directory=True)
                elif mode == "wrong_link":
                    other = root / "unreviewed"
                    other.mkdir()
                    live.symlink_to(other, target_is_directory=True)
                else:
                    live.mkdir()
                    (live / "index.html").write_text("live frontend")
                if mode == "collision":
                    preserved.mkdir()
                    (preserved / "index.html").write_text("existing recovery copy")
                before = sorted(str(p.relative_to(root)) for p in root.rglob("*"))
                setup = (
                    "set -euo pipefail\n"
                    + f"frontends={shlex.quote(str(frontends))}\n"
                    + f"old_sha={old_sha}\nrelease_sha={release_sha}\n"
                    + 'old_frontend="$frontends/$old_sha"\n'
                    + 'sudo() { command "$@"; }\n'
                )
                preflight = promote_release.FRONTEND_PREFLIGHT.replace(
                    "/opt/quizforge/frontend", str(live),
                )
                checked = subprocess.run(
                    ["bash", "-s"], input=setup + preflight,
                    text=True, capture_output=True, timeout=5,
                )
                self.assertEqual(before, sorted(str(p.relative_to(root)) for p in root.rglob("*")))
                if mode in ("collision", "wrong_link"):
                    self.assertNotEqual(checked.returncode, 0)
                    self.assertTrue(original.is_dir())
                    if mode == "collision":
                        self.assertEqual((preserved / "index.html").read_text(), "existing recovery copy")
                        self.assertEqual((live / "index.html").read_text(), "live frontend")
                    continue
                self.assertEqual(checked.returncode, 0, checked.stderr)
                conversion = promote_release.REMOTE_PROMOTE.split(
                    "# Convert the live directory", 1,
                )[1].split('sudo mv "$stage" "$final"', 1)[0]
                conversion = "# Convert the live directory" + conversion
                result = subprocess.run(
                    ["bash", "-s"],
                    input=setup + preflight + conversion.replace("/opt/quizforge/frontend", str(live)),
                    text=True, capture_output=True, timeout=5,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                expected = preserved if mode == "hotfix" else original
                self.assertTrue(live.is_symlink())
                self.assertEqual(live.resolve(), expected)
                self.assertEqual((live / "index.html").read_text(),
                                 "original release" if mode == "versioned" else "live frontend")
                if mode == "hotfix":
                    self.assertEqual((original / "index.html").read_text(), "original release")

    def test_failed_remote_gate_reports_location_without_command_or_output(self):
        remote = promote_release.REMOTE_PROMOTE
        # Fail the first host gate before any actual host operation can run.
        script = 'test() { echo "private detail" >&2; return 73; }\n' + remote
        result = subprocess.run(
            ["bash", "-s", "--", "a" * 40, "/unused"],
            input=script, text=True, capture_output=True, timeout=5,
        )
        self.assertEqual(result.returncode, 73)
        line = script.splitlines().index("test -f /etc/quizforge/launch-approved") + 1
        self.assertEqual(
            promote_release.remote_failure_details(result.stdout, result.stderr),
            {"remote_failure_status": 73, "remote_failure_line": line},
        )
        self.assertNotIn("private detail", json.dumps(
            promote_release.remote_failure_details(result.stdout, result.stderr),
        ))

    def test_failure_diagnostics_reject_unbounded_or_ambiguous_data(self):
        for raw in (
            'QF_FAILURE=private:1', 'QF_FAILURE=0:1', 'QF_FAILURE=256:1',
            'QF_FAILURE=1:0', 'QF_FAILURE=1:99999',
            'QF_FAILURE=1:10\nQF_FAILURE=1:11',
            'QF_FAILURE=1:10 private data',
        ):
            with self.subTest(raw=raw):
                self.assertEqual(promote_release.remote_failure_details("", raw), {})

    def test_remote_switch_requires_backup_migrations_and_rollback(self):
        remote = promote_release.REMOTE_PROMOTE

        for value in (
            "systemctl start quizforge-backup.service",
            "backup_completed=true",
            "app.study_notification_deliveries",
            "quizforge_notifier",
            "web-push-private.env",
            "web-push-public.env",
            'docker compose -f "$stage/compose.json" --profile scheduled config --quiet',
            "rollback()",
            'ln -sfn "$final" /opt/quizforge/current.next',
            'ln -sfn "$new_frontend" /opt/quizforge/frontend.next',
            "https://quizfromnotes.com/",
            "https://api.quizfromnotes.com/api/health",
            "rollback_retained",
        ):
            self.assertIn(value, remote)

        for forbidden in (
            "DROP TABLE",
            "DROP SCHEMA",
            "terraform apply",
            "OPENAI_API_KEY=",
        ):
            self.assertNotIn(
                forbidden,
                remote,
            )

    def test_switch_keeps_previous_release_and_frontend_for_rollback(self):
        remote = promote_release.REMOTE_PROMOTE

        self.assertIn(
            'old_sha="$(basename "$current")"',
            remote,
        )
        self.assertIn(
            'old_frontend="$frontends/$old_sha"',
            remote,
        )
        self.assertNotIn(
            'rm -rf "$current"',
            remote,
        )
        self.assertNotIn(
            'rm -rf "$old_frontend"',
            remote,
        )

    def test_backup_runtime_refresh_precedes_backup_and_release_mutation(self):
        remote = promote_release.REMOTE_PROMOTE
        refresh = remote.index('python3 "$work/refresh_backup_runtime.py"')
        backup = remote.index("systemctl start quizforge-backup.service")
        stage = remote.index('sudo rm -rf "$stage"')
        switch = remote.index('ln -sfn "$final" /opt/quizforge/current.next')
        self.assertLess(refresh, backup)
        self.assertLess(backup, stage)
        self.assertLess(stage, switch)
        self.assertNotIn("refresh_backup_runtime.py", promote_release.REMOTE_INSPECT)

    def test_result_parser_accepts_stderr_transport_and_mirrored_marker(self):
        payload = '{"ok":true}'
        self.assertEqual(
            promote_release.combined_qf_results(
                "",
                "sudo-note\nQF_RESULT=" + payload + "\n",
            ),
            [payload],
        )
        line = "QF_RESULT=" + payload + "\n"
        self.assertEqual(
            promote_release.combined_qf_results(
                line,
                line,
            ),
            [payload],
        )

    def test_sanitized_report_rejects_ips_and_private_values(self):
        with tempfile.TemporaryDirectory() as directory:
            old = promote_release.RESULT
            try:
                promote_release.RESULT = (
                    Path(directory)
                    / "summary.json"
                )
                promote_release.write_report(
                    {
                        "schema": 1,
                        "result":
                            "production_release_promoted",
                    },
                    ["private-value"],
                )
                value = json.loads(
                    promote_release.RESULT
                    .read_text()
                )
                self.assertEqual(
                    value["schema"],
                    1,
                )

                with self.assertRaises(
                    ValueError
                ):
                    promote_release.write_report(
                        {
                            "result":
                                "private-value",
                        },
                        ["private-value"],
                    )

                with self.assertRaises(
                    ValueError
                ):
                    promote_release.write_report(
                        {
                            "value":
                                "203.0.113.42",
                        },
                        [],
                    )
            finally:
                promote_release.RESULT = old


if __name__ == "__main__":
    unittest.main()
