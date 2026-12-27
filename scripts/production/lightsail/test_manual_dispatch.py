import os
from pathlib import Path
import unittest
from unittest import mock

from scripts.production.lightsail.manual_dispatch import require_manual_dispatch


TRUSTED = {
    "GITHUB_EVENT_NAME": "workflow_dispatch",
    "GITHUB_REF": "refs/heads/main",
    "GITHUB_REPOSITORY": "hamed-vasheghani/QuizForge-AI",
    "GITHUB_REPOSITORY_ID": "1307099196",
    "GITHUB_RUN_ATTEMPT": "1",
}


class ManualDispatchTests(unittest.TestCase):
    def test_only_first_manual_dispatch_from_trusted_main_is_allowed(self):
        with mock.patch.dict(os.environ, TRUSTED, clear=True):
            require_manual_dispatch()
        invalid = {
            "GITHUB_EVENT_NAME": ["push", "pull_request"],
            "GITHUB_REF": ["refs/heads/other", "refs/tags/main"],
            "GITHUB_REPOSITORY": ["HamedGithubforwork/QuizForge-AI", "fork/QuizForge-AI"],
            "GITHUB_REPOSITORY_ID": ["1307099197"],
            "GITHUB_RUN_ATTEMPT": ["2"],
        }
        for key, values in invalid.items():
            for value in [None, *values]:
                with self.subTest(key=key, value=value), mock.patch.dict(os.environ, TRUSTED, clear=True):
                    if value is None:
                        del os.environ[key]
                    else:
                        os.environ[key] = value
                    with self.assertRaisesRegex(ValueError, "first manual dispatch"):
                        require_manual_dispatch()

    def test_privileged_workflow_jobs_require_the_same_dispatch(self):
        workflows = Path(__file__).resolve().parents[3] / ".github" / "workflows"
        for name, job in (
            ("lightsail-release-promote.yml", "promote"),
            ("lightsail-production-recovery-drill.yml", "recover"),
        ):
            with self.subTest(name=name):
                source = (workflows / name).read_text(encoding="utf-8")
                section = source.split(f"\n  {job}:\n", 1)[1].split("\n    runs-on:", 1)[0]
                self.assertEqual(" ".join(section.split()), (
                    "needs: validate if: >- github.event_name == 'workflow_dispatch' && "
                    "github.ref == 'refs/heads/main' && "
                    "github.repository == 'hamed-vasheghani/QuizForge-AI' && "
                    "github.repository_id == '1307099196' && github.run_attempt == 1"
                ))
