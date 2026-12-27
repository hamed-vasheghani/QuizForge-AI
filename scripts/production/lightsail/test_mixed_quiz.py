"""Offline controller checks. AWS, SSH and production secrets are never needed."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from scripts.production.lightsail import mixed_quiz as controller


class ControllerTests(unittest.TestCase):
    ADMIN = "198.51.100.9/32"
    RUNNER = "192.0.2.9"
    IP = "203.0.113.9"


    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.dict(os.environ, {
            "GITHUB_EVENT_NAME": "workflow_dispatch",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_REPOSITORY": "hamed-vasheghani/QuizForge-AI",
            "GITHUB_REPOSITORY_ID": "1307099196",
            "GITHUB_RUN_ATTEMPT": "1",
            "GITHUB_ACTOR_ID": "148009407",
            "GITHUB_ACTOR": "hamed-vasheghani",
            "GITHUB_TRIGGERING_ACTOR": "hamed-vasheghani",
            "CONCEPT_PERIODS_MODE": "inspect",
            "CONCEPT_PERIODS_CONFIRMATION": "inspect-concept-periods",
            "LIGHTSAIL_ADMIN_IPV4_CIDR": self.ADMIN,
            "AWS_SESSION_TOKEN": "synthetic-cloud-session",
        }, clear=True))
        self.out = stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.sources = {name: "synthetic " + name + " – test" for name in controller.remote.MODULES}
        for name, source in self.sources.items():
            (self.root / name).write_bytes(source.encode())
        self.payload = json.dumps(self.sources, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
        stack.enter_context(patch.object(controller, "SOURCE_DIR", self.root))
        stack.enter_context(patch.object(controller.remote, "PATCH_SHAS", {
            name: hashlib.sha256(value.encode()).hexdigest() for name, value in self.sources.items()
        }))
        self.cloud = Mock()
        self.sdk = stack.enter_context(patch.object(controller, "boto3"))
        self.sdk.client.return_value = self.cloud
        self.cloud.get_instance.return_value = {"instance": {
            "blueprintId": "ubuntu_24_04", "bundleId": "small_3_0", "isStaticIp": True,
            "publicIpAddress": self.IP, "state": {"name": "running"},
        }}
        self.cloud.get_static_ip.return_value = {"staticIp": {
            "attachedTo": controller.INSTANCE_NAME, "ipAddress": self.IP,
        }}
        self.cloud.get_instance_access_details.return_value = {"accessDetails": {
            "privateKey": "synthetic-private", "certKey": "synthetic-cert", "username": "ubuntu",
        }}
        entries = [{"fromPort": p, "toPort": p, "protocol": "tcp", "cidrs": [cidr]}
                   for p, cidr in ((22, self.ADMIN), (80, "0.0.0.0/0"), (443, "0.0.0.0/0"))]
        self.base = {"portStates": entries}
        self.opened = {"portStates": [dict(entries[0], cidrs=[self.ADMIN, self.RUNNER + "/32"]), *entries[1:]]}
        self.cloud.get_instance_port_states.side_effect = (self.base, self.opened, self.base)
        self.runner = stack.enter_context(patch.object(controller, "runner_ipv4", return_value=self.RUNNER))
        self.scan = stack.enter_context(patch.object(controller, "scan_host", return_value="pinned-host"))
        self.ssh = stack.enter_context(patch.object(controller.subprocess, "run", return_value=Mock(returncode=0)))

    def test_accepted_modes_require_exact_confirmation(self):
        for mode in ("inspect", "apply", "rollback"):
            with self.subTest(mode=mode), patch.dict(os.environ, {
                "CONCEPT_PERIODS_MODE": mode, "CONCEPT_PERIODS_CONFIRMATION": f"{mode}-concept-periods",
            }):
                self.assertEqual(controller.reviewed_request(), (mode, self.payload))
        self.sdk.client.assert_not_called()

    def test_invalid_dispatch_before_aws(self):
        for name, value in (("GITHUB_REF", "refs/heads/topic"), ("GITHUB_RUN_ATTEMPT", "2"),
                            ("GITHUB_REPOSITORY_ID", "123"), ("GITHUB_REPOSITORY", "other/QuizForge-AI"),
                            ("GITHUB_ACTOR_ID", "123"), ("GITHUB_ACTOR", "other"),
                            ("GITHUB_TRIGGERING_ACTOR", "other"),
                            ("GITHUB_EVENT_NAME", "pull_request"), ("CONCEPT_PERIODS_MODE", "apply"),
                            ("CONCEPT_PERIODS_CONFIRMATION", "inspect-mixed-quiz"),
                            ("CONCEPT_PERIODS_CONFIRMATION", "inspect-weak-practice"),
                            ("CONCEPT_PERIODS_CONFIRMATION", "inspect-targeted-practice"),
                            ("CONCEPT_PERIODS_CONFIRMATION", "apply-concept-periods")):
            with self.subTest(name=name), patch.dict(os.environ, {name: value}):
                self.assertEqual(controller.main(), 1)
        with patch.dict(os.environ, {"CONCEPT_PERIODS_MODE": "other", "CONCEPT_PERIODS_CONFIRMATION": "other-concept-periods"}):
            self.assertEqual(controller.main(), 1)
        self.sdk.client.assert_not_called()
        self.ssh.assert_not_called()

    def test_wrong_hash_or_symlink_stops_before_aws(self):
        for name, content in self.sources.items():
            with self.subTest(name=name):
                path = self.root / name
                path.write_bytes(content.encode() + b" altered")
                self.assertEqual(controller.main(), 1)
                path.unlink()
                self.assertEqual(controller.main(), 1)
                target = path.with_suffix(".other")
                target.write_bytes(content.encode())
                path.symlink_to(target)
                self.assertEqual(controller.main(), 1)
                path.unlink()
                target.rename(path)
        self.sdk.client.assert_not_called()
        self.runner.assert_not_called()

    def test_trusted_shell_bootstrap_only_uses_mixed_entrypoint(self):
        # Run the real import wrapper with inert synthetic module contents.
        modules = (
            "if __name__ == '__main__': raise AssertionError('rotation executed')\nVALUE = 17",
            "import rotate_openai_key_remote as host\ndef main(mode, payload):\n"
            "    return host.VALUE if mode == 'rollback' and payload == b'stub' else 99",
        )
        with patch.object(Path, "read_text", side_effect=modules):
            script = controller.bootstrap("rollback")
        with patch.dict(sys.modules), patch.object(sys, "stdin", Mock(buffer=io.BytesIO(b"stub"))):
            with self.assertRaises(SystemExit) as exit_status:
                exec(script, {})
            self.assertEqual(exit_status.exception.code, 17)

    def test_pinned_stdin_private_transport_and_exact_cleanup(self):
        self.assertEqual(controller.main(), 0)
        self.scan.assert_called_once_with(self.IP, controller.load_pins(controller.HERE / "ssh-host-pins.json"))
        command = self.ssh.call_args.args[0]
        self.assertIn("StrictHostKeyChecking=yes", command)
        self.assertEqual(command[-6:-1], ["sudo", "-n", "python3", "-I", "-c"])
        self.assertEqual(shlex.split(command[-1]), [controller.bootstrap("inspect")])
        self.assertLess(len(command[-1].encode()), 131072)
        for source in self.sources.values():
            self.assertNotIn(source, " ".join(command))
        options = self.ssh.call_args.kwargs
        self.assertEqual(options["input"], self.payload)
        self.assertEqual(options["stdout"], subprocess.DEVNULL)
        self.assertEqual(options["stderr"], subprocess.DEVNULL)
        self.assertEqual(options["timeout"], 480)
        self.assertEqual(options["env"], {"PATH": os.defpath})
        self.assertFalse(Path(command[2]).exists())
        opened = self.cloud.open_instance_public_ports.call_args
        self.assertEqual(opened.kwargs["portInfo"]["cidrs"], [self.RUNNER + "/32"])
        self.assertEqual(opened.kwargs["portInfo"]["fromPort"], 22)
        self.assertEqual(opened, self.cloud.close_instance_public_ports.call_args)
        self.assertIn(f"ubuntu@{self.IP}", command)
        self.assertNotIn(self.IP, self.out.getvalue())
        for secret in (self.ADMIN, "synthetic-private", "synthetic-cert", "synthetic-cloud-session"):
            self.assertNotIn(secret, self.out.getvalue())
            self.assertNotIn(secret, " ".join(command))

    def test_unexpected_firewall_refused_before_change(self):
        self.cloud.get_instance_port_states.side_effect = (self.opened,)
        self.assertEqual(controller.main(), 1)
        self.cloud.open_instance_public_ports.assert_not_called()
        self.cloud.close_instance_public_ports.assert_not_called()
        self.ssh.assert_not_called()

    def test_wrong_temporary_rule_stops_before_ssh(self):
        self.cloud.get_instance_port_states.side_effect = (self.base, self.base, self.base)
        self.assertEqual(controller.main(), 1)
        self.scan.assert_not_called()
        self.ssh.assert_not_called()
        self.cloud.close_instance_public_ports.assert_called_once()

    def test_admin_address_cannot_be_removed(self):
        self.runner.return_value = self.ADMIN.split("/")[0]
        self.assertEqual(controller.main(), 1)
        self.cloud.open_instance_public_ports.assert_not_called()
        self.cloud.close_instance_public_ports.assert_not_called()

    def test_ssh_pin_failure_blocks_access_details_and_cleans_up(self):
        self.scan.side_effect = ValueError("sensitive SSH diagnostic")
        self.assertEqual(controller.main(), 1)
        self.cloud.get_instance_access_details.assert_not_called()
        self.cloud.close_instance_public_ports.assert_called_once()
        self.assertNotIn("sensitive SSH diagnostic", self.out.getvalue())

    def test_interrupted_open_still_attempts_exact_cleanup(self):
        self.cloud.open_instance_public_ports.side_effect = InterruptedError()
        self.cloud.get_instance_port_states.side_effect = (self.base, self.base)
        self.assertEqual(controller.main(), 1)
        self.assertEqual(self.cloud.open_instance_public_ports.call_args,
                         self.cloud.close_instance_public_ports.call_args)
        self.ssh.assert_not_called()

    def test_timeout_is_uncertain_and_still_closes_firewall(self):
        self.ssh.side_effect = subprocess.TimeoutExpired("private diagnostic", 480)
        self.assertEqual(controller.main(), 1)
        self.cloud.close_instance_public_ports.assert_called_once()
        self.assertIn("Remote outcome unverified", self.out.getvalue())
        self.assertNotIn("private diagnostic", self.out.getvalue())

    def test_automatic_restoration_is_not_success(self):
        self.ssh.return_value.returncode = 40
        self.assertEqual(controller.main(), 1)
        self.assertIn("restored and verified", self.out.getvalue())
        self.cloud.close_instance_public_ports.assert_called_once()

    def test_refusal_codes_report_only_static_categories_after_cleanup(self):
        for code, category in ((51, "release, Compose"), (52, "backup or file mount"),
                               (53, "protected files"), (54, "API container"),
                               (55, "guard container"), (56, "health probe"),
                               (255, "Remote outcome unverified")):
            with self.subTest(code=code), contextlib.redirect_stdout(io.StringIO()) as output:
                self.cloud.reset_mock()
                self.cloud.get_instance_port_states.side_effect = (self.base, self.opened, self.base)
                self.ssh.return_value = Mock(returncode=code, stdout="private output", stderr="private error")
                self.assertEqual(controller.main(), 1)
                self.cloud.close_instance_public_ports.assert_called_once()
                expected = controller.FAILURES.get(code, controller.FAILURES[controller.UNCERTAIN])
                self.assertIn(category, expected)
                self.assertEqual(output.getvalue().splitlines(), ["Production firewall baseline verified.", expected])

    def test_close_failure_blocks_success(self):
        self.cloud.close_instance_public_ports.side_effect = RuntimeError("private diagnostic")
        self.assertEqual(controller.main(), 1)
        self.assertIn("Firewall restoration unverified", self.out.getvalue())
        self.assertNotIn("private diagnostic", self.out.getvalue())

    def test_unexpected_firewall_after_close_blocks_success(self):
        self.cloud.get_instance_port_states.side_effect = (self.base, self.opened, self.opened)
        self.assertEqual(controller.main(), 1)
        self.assertIn("Firewall restoration unverified", self.out.getvalue())


class WorkflowTests(unittest.TestCase):
    def test_workflow_gates_and_aws_scope(self):
        path = controller.HERE.parents[2] / ".github/workflows/lightsail-mixed-quiz.yml"
        workflow = path.read_text(encoding="utf-8")
        self.assertNotIn("OPENAI", workflow)
        self.assertNotIn("  push:", workflow)
        self.assertIn("default: inspect", workflow)
        validation, operation = workflow.split("\n  operate:\n")
        self.assertNotIn("secrets.", validation)
        self.assertNotIn("id-token: write", validation)
        for line in ("github.event_name == 'workflow_dispatch'", "github.ref == 'refs/heads/main'",
                     "github.repository == 'hamed-vasheghani/QuizForge-AI'", "github.repository_id == '1307099196'",
                     "github.actor == 'hamed-vasheghani'", "github.triggering_actor == 'hamed-vasheghani'",
                     "github.run_attempt == 1", "group: quizforge-permanent-existing-release-promotion",
                     "ref: cd1407b3809bcd2062194853e6b96f04a2525105", "sparse-checkout: |",
                     "/backend/quiz_service.py", "/backend/cache_identity.py", "/backend/answer_review.py"):
            self.assertIn(line, operation)
        condition = operation.split("    if: >-\n")[1].split("\n    runs-on:")[0]
        for mode in controller.MODES:
            self.assertIn(f"inputs.mode == '{mode}' && inputs.confirmation == '{mode}-concept-periods'", condition)
        self.assertLess(operation.index("reviewed_request()"), operation.index("configure-aws-credentials"))
        policy = json.loads(operation.split("inline-session-policy: >-")[1].split("\n      - name:")[0])
        self.assertEqual(len(policy["Statement"]), 1)
        self.assertEqual(policy["Statement"][0]["Effect"], "Allow")
        self.assertEqual(set(policy["Statement"][0]), {"Effect", "Resource", "Action"})
        self.assertEqual(set(policy["Statement"][0]["Action"]), {
            "lightsail:GetInstance", "lightsail:GetStaticIp", "lightsail:GetInstancePortStates",
            "lightsail:OpenInstancePublicPorts", "lightsail:CloseInstancePublicPorts", "lightsail:GetInstanceAccessDetails",
        })
