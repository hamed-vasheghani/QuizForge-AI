from datetime import datetime, timezone, timedelta
import json
from pathlib import Path
import unittest
from unittest.mock import patch
from scripts.production.lightsail.google_activation import (
    APPLICATION, WORKFLOW, ActivationIneligible, authorize_rollback, main, read_evidence, verify_eligibility,
    verify_preflight,
)
from scripts.production.lightsail.google_plan_guard import IDENTITY_PROVIDER, BROWSER_CLIENT


class GoogleActivationTests(unittest.TestCase):
    def fixture(self):
        now = datetime(2026, 10, 13, tzinfo=timezone.utc)
        metadata = {"updated_at": now.isoformat(), "event": "workflow_dispatch", "path": WORKFLOW,
                    "head_branch": "main", "status": "completed", "conclusion": "success",
                    "run_attempt": 1, "repository": {"full_name": "hamed-vasheghani/QuizForge-AI", "id": 1307099196}}
        # Historical release artifacts from 9c465b6d, independent of the checked-out selection.
        selection = {"schema": 1, "reviewed_pr": 579, "rollout_stage": "build-only-google-disabled",
                     "application_candidate_sha": APPLICATION,
                     "reviewed_source_tree_sha": "8016b2fce8056bd642bd615eef71eab106ae3800"}
        lock = {
          "ai_enabled": False,
          "application_candidate_sha": "77a060cce504008a4479deacdc31279633d0fe4f",
          "ecr_repository": "quizforge-api",
          "ecr_tags": {
            "api": "lightsail-api-27b4d377b30873330ca4ff521ffde517f03569ca",
            "caddy": "lightsail-caddy-27b4d377b30873330ca4ff521ffde517f03569ca",
            "operations": "lightsail-operations-27b4d377b30873330ca4ff521ffde517f03569ca"
          },
          "frontend_archive_sha256": "06bbc5b931a5d042d71b84f8ccac6612ce8af0c0bd1dcf4ff02d824da2d44529",
          "image_digests": {
            "api": "sha256:9088f1509d018cb2620269dfd653729d88c1830a3c85c2a60a32d456ae891090",
            "caddy": "sha256:6464c748ea621bc9a282649b9cd6d2b440183e79a5e14f9638a24bb21d380266",
            "caddy_base": "sha256:f2a1290d0463aad60660d4ec134943f183ee2a5f6c3eb7bf32dd984f2f020772",
            "operations": "sha256:9bf360c0a51c4e240742d3e296e59305055c0b74ec2be96b29f758e7accf33e6",
            "postgres": "sha256:2d2b8998d31037bf721cfdf764d76ba74171b4fab3431b7f72c27c56ddbdf9e3",
            "redis": "sha256:4fa24486b8bcca8eec45ee0eb166edc674795e53a2b53d1a9ef263eecebaac85"
          },
          "public_configuration_validated": True,
          "release_sha": "27b4d377b30873330ca4ff521ffde517f03569ca",
          "schema": 1
        }
        report = {"inspection_only": True, "preflight_verified": True,
                  "observed_current_release_sha": lock["release_sha"],
                  "release_sha": lock["release_sha"], "release_switched": False, "frontend_switched": False,
                  "baseline_firewall_restored": True, "temporary_ssh_rule_closed": True,
                  "result": "production_promotion_preflight_verified"}
        return metadata, report, lock, selection, now

    def test_checked_in_release_is_ineligible_before_production_access(self):
        root = Path(__file__).parent
        selection = json.loads((root / "auth-release-selection.json").read_text())
        lock = json.loads((root / "release-lock.json").read_text())
        self.assertEqual(selection["rollout_stage"], "google-enabled-release")
        self.assertEqual(selection["application_candidate_sha"], lock["application_candidate_sha"])
        with self.assertRaises(ActivationIneligible):
            verify_eligibility(selection, lock)
        with patch("sys.argv", ["google_activation", "eligibility"]):
            with self.assertRaisesRegex(SystemExit, "read-only production-google-oauth-readiness.yml"):
                main()

    def test_rejects_ambiguous_release_evidence(self):
        ambiguous = '{"rollout_stage":"google-enabled-release","rollout_stage":"build-only-google-disabled"}'
        with patch.object(Path, "read_text", return_value=ambiguous):
            with self.assertRaisesRegex(ValueError, "Duplicate release evidence field"):
                read_evidence("auth-release-selection.json")

    def test_ineligible_or_malformed_backend_pins(self):
        _, _, lock, selection, _ = self.fixture()
        # The first Google-enabled frontend retained the same application SHA.
        with self.assertRaises(ActivationIneligible):
            verify_eligibility(dict(selection, rollout_stage="google-enabled-release"), lock)
        for field, value in (("rollout_stage", None), ("application_candidate_sha", "b" * 40),
                             ("reviewed_source_tree_sha", "b" * 40), ("reviewed_pr", 619), ("schema", True)):
            with self.subTest(field=field), self.assertRaises(ValueError):
                verify_eligibility({**selection, field: value}, lock)
        for invalid in (None, [], {}, dict(lock, release_sha="b" * 40),
                        dict(lock, image_digests={}), dict(lock, public_configuration_validated=False)):
            with self.subTest(lock=invalid), self.assertRaises(ValueError):
                verify_eligibility(selection, invalid)

    def test_fresh_exact_backend_required(self):
        self.assertTrue(verify_preflight(*self.fixture())["backend_release_verified"])
        for index, key, value in [(0, "event", "pull_request"), (0, "head_branch", "unreviewed"),
                                  (0, "run_attempt", 2),
                                  (0, "repository", {"full_name": "HamedGithubforwork/QuizForge-AI", "id": 1307099196}),
                                  (0, "repository", {"full_name": "hamed-vasheghani/QuizForge-AI", "id": 1307099197}),
                                  (0, "repository", {"full_name": "hamed-vasheghani/QuizForge-AI"}),
                                  (0, "path", "other.yml"), (0, "conclusion", "failure"),
                                  (1, "observed_current_release_sha", "b" * 40),
                                  (1, "preflight_verified", False), (1, "inspection_only", False),
                                  (1, "baseline_firewall_restored", False),
                                  (2, "application_candidate_sha", "b" * 40), (2, "ai_enabled", True)]:
            fixture = list(self.fixture())
            fixture[index][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                verify_preflight(*fixture)
        metadata, report, lock, selection, now = self.fixture()
        with self.assertRaises(ValueError):
            verify_preflight(metadata, report, lock, selection, now + timedelta(minutes=16))

    def rollback(self):
        client = {"user_pool_id": "ca-central-1_Synthetic", "callback_urls": ["https://quizfromnotes.com/auth/callback"],
                  "supported_identity_providers": ["COGNITO", "Google"]}
        return {"format_version": "1.2", "resource_changes": [
            {"address": IDENTITY_PROVIDER, "change": {"actions": ["delete"], "before": {
                "user_pool_id": "ca-central-1_Synthetic", "provider_name": "Google", "provider_type": "Google"}, "after": None}},
            {"address": BROWSER_CLIENT, "change": {"actions": ["update"], "before": client,
                "after": {**client, "supported_identity_providers": ["COGNITO"]}}},
        ]}

    def test_rollback_complete_partial_and_no_change(self):
        p = self.rollback()
        self.assertTrue(authorize_rollback(p, "ca-central-1_Synthetic")["rollback_scope_verified"])
        p["resource_changes"].pop()
        self.assertTrue(authorize_rollback(p, "ca-central-1_Synthetic")["rollback_scope_verified"])
        p["resource_changes"].clear()
        self.assertTrue(authorize_rollback(p, "ca-central-1_Synthetic")["rollback_scope_verified"])

    def test_rollback_rejects_unrelated_destructive_and_browser_changes(self):
        cases = []
        p = self.rollback(); p["resource_changes"].append({"address": "aws_lightsail_instance.server", "change": {"actions": ["delete"]}}); cases.append(p)
        p = self.rollback(); p["resource_changes"][0]["change"]["before"]["provider_name"] = "Other"; cases.append(p)
        p = self.rollback(); p["resource_changes"][0]["change"]["before"]["user_pool_id"] = "ca-central-1_Other"; cases.append(p)
        p = self.rollback(); p["resource_changes"][1]["change"]["after"]["callback_urls"] = ["https://evil.example"]; cases.append(p)
        p = self.rollback(); p["resource_drift"] = [{"address": "other"}]; cases.append(p)
        for p in cases:
            with self.assertRaises(ValueError):
                authorize_rollback(p, "ca-central-1_Synthetic")

    def test_workflow_requires_live_backend_and_exact_scope_before_apply(self):
        workflow = (Path(__file__).parents[3] / ".github/workflows/production-google-activation.yml").read_text()
        self.assertIn("backend_preflight_run_id", workflow)
        validation, activation = workflow.split("\n  activate:\n")
        self.assertIn("if: github.event_name == 'workflow_dispatch'\n"
                      "      run: python -m scripts.production.lightsail.google_activation eligibility", validation)
        self.assertNotIn("id-token: write", validation)
        self.assertNotIn("secrets.", validation)
        self.assertNotIn("continue-on-error", validation)
        self.assertIn("needs: validate", activation)
        self.assertIn("https://api.github.com/repos/hamed-vasheghani/QuizForge-AI/actions/runs/", workflow)
        self.assertIn("quizforge-permanent-existing-release-promotion", workflow)
        self.assertLess(workflow.index("google_activation preflight"), workflow.index("apply -input=false"))
        self.assertLess(workflow.index('google_plan_guard "$RUNNER_TEMP/terraform-plan.json"'),
                        workflow.index("apply -input=false"))
        self.assertIn("steps.scope.outputs.pool_arn", workflow)
        self.assertIn("terraform.tfstate.tflock", workflow)
        self.assertIn("google_activation rollback", workflow)
        for forbidden in ("lambda:UpdateFunction", "lightsail:Create", "cognito-idp:UpdateUserPool\"",
                          "cognito-idp:DeleteUserPool\"", "s3:DeleteBucket"):
            self.assertNotIn(forbidden, workflow)

    def test_frontend_repair_cannot_publish_on_release_lock_push(self):
        workflow = (Path(__file__).parents[3] / ".github/workflows/lightsail-frontend-hotfix.yml").read_text()
        self.assertNotIn("  push:", workflow)
        self.assertIn("github.event_name == 'workflow_dispatch'", workflow)
        self.assertIn("quizforge-permanent-existing-release-promotion", workflow)
        self.assertIn("cognito-idp:DescribeUserPoolClient", workflow)
        self.assertIn("cognito-idp:DescribeIdentityProvider", workflow)


if __name__ == "__main__":
    unittest.main()
