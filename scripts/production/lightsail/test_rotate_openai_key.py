"""Synthetic rotation contract tests. No AWS, live OpenAI, Docker or SSH calls."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

from scripts.production.lightsail import rotate_openai_key as controller
from scripts.production.lightsail import rotate_openai_key_remote as remote

OLD = b"sk-" + b"o" * 24
NEW = b"sk-" + b"n" * 24
DATA = b"# retained\nPGPASSWORD=synthetic-$-password\nOPENAI_API_KEY=" + OLD + b"\nOTHER=unchanged"
REPLACEMENT = DATA.replace(OLD, NEW)
IDENTITY = (1, 1), DATA
INSTALLED = (1, 2), REPLACEMENT
IDS = {name: str(i) * 64 for i, name in enumerate(remote.SERVICES, 1)}
CHANGED = dict(IDS, guard="a" * 64)
IMAGE = b"sha256:" + b"a" * 64
IMAGE_REF = "123456789012.dkr.ecr.ca-central-1.amazonaws.com/quizforge-api@sha256:" + "f" * 64
GUARD_ENV = {"PGHOST": "db.quizforge.internal", "PGUSER": "quizforge_generation",
             "PGDATABASE": "quizforge", "AWS_EC2_METADATA_DISABLED": "true"}
GUARD_CMD = ["python", "generation_guard.py"]
GUARD_ENV_BYTES = "\n".join(name + "=" + value for name, value in GUARD_ENV.items()).encode()
GUARD_VOLUMES = ["/etc/quizforge/db-ca.pem:/run/quizforge/db-ca.pem:ro",
                 "/opt/quizforge/pricing-hotfix/generation_costs.py:/app/generation_costs.py:ro"]
RELEASE = (Path("/opt/quizforge/releases") / ("a" * 40),
           json.dumps({"services": {"guard": {"image": IMAGE_REF, "volumes": GUARD_VOLUMES,
                                             "command": GUARD_CMD, "environment": GUARD_ENV}}}).encode())
REAL_RECREATE = remote.recreate
REAL_VERIFY_GUARD_CONFIG = remote.verify_guard_config


class EnvTests(unittest.TestCase):
    def test_replacement_preserves_other_bytes_and_newline(self):
        self.assertEqual(remote.replacement(DATA, NEW), (REPLACEMENT, OLD))
        self.assertEqual(remote.replacement(DATA + b"\n", NEW), (REPLACEMENT + b"\n", OLD))

    def test_refuses_duplicate_missing_malformed_or_disabled_keys(self):
        for data in (DATA + b"\nOPENAI_API_KEY=" + OLD,
                     DATA.replace(b"PGPASSWORD=", b"OTHER_PASSWORD="),
                     DATA.replace(OLD, b"disabled-until-explicit-activation-token"),
                     DATA.replace(OLD, b"x" * 513),
                     DATA + b"\r\n",
                     DATA.replace(b"OTHER=unchanged", b"OTHER"),
                     DATA.replace(b"OTHER=unchanged", b"PGPASSWORD=other")):
            with self.subTest(data=data), self.assertRaises(remote.Refused):
                remote.replacement(data, NEW)
        for key in (b"", b"not-a-key", NEW + b"\n", NEW + b"=", b"sk-" + b"x" * 510):
            with self.assertRaises(remote.Refused):
                remote.replacement(DATA, key)

    def test_empty_or_malformed_active_old_key_is_preserved_for_rollback(self):
        for old in (b"", b"accidental key text"):
            data = DATA.replace(OLD, old)
            self.assertEqual(remote.replacement(data, NEW), (REPLACEMENT, old))

    def test_full_runtime_environment_match_includes_unrelated_db_credential(self):
        environment = {"OPENAI_API_KEY": OLD.decode(), "PGPASSWORD": "synthetic-$-password",
                       "OTHER": "unchanged"}
        for mismatch, expected in (({}, 0), ("changed", 1), ("missing", 1)):
            env = dict(environment)
            if mismatch == "changed":
                env["PGPASSWORD"] = "another-password"
            if mismatch == "missing":
                del env["OTHER"]
            with patch.dict(os.environ, env, clear=True), \
                 patch.object(sys, "stdin", types.SimpleNamespace(buffer=io.BytesIO(DATA))):
                with self.assertRaises(SystemExit) as exc:
                    exec(remote.MATCH_ENV, {})
                self.assertEqual(exc.exception.code, expected)

    def test_same_filesystem_atomic_write_preserves_mode_and_rejects_stale_snapshot(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "generation.env"
            target.write_bytes(DATA)
            target.chmod(0o600)
            def snapshot():
                info = target.stat()
                return (info.st_dev, info.st_ino), target.read_bytes()
            before = snapshot()
            installed = []
            with patch.object(remote, "TARGET", target), patch.object(remote, "private_dir"), \
                 patch.object(remote, "private_file", side_effect=snapshot):
                remote.atomic_replace(before, REPLACEMENT, installed)
                self.assertEqual(snapshot(), installed[0])
                self.assertNotEqual(before[0], installed[0][0])
                self.assertEqual(target.stat().st_mode & 0o777, 0o600)
                with self.assertRaises(remote.Refused):
                    remote.atomic_replace(before, DATA)
                self.assertEqual(target.read_bytes(), REPLACEMENT)
                self.assertEqual(list(Path(temp).iterdir()), [target])


class AuthTests(unittest.TestCase):
    def test_metadata_only_and_fail_closed_on_provider_status(self):
        for status, body, code in ((200, b'{"id":"model-x","object":"model"}', 0),
                                   (200, b'{"id":"other","object":"model"}', 32),
                                   (200, b"private response", 32),
                                   (401, b"private response", 31),
                                   (403, b"private response", 31),
                                   (404, b"private response", 31),
                                   (429, b"private response", 32),
                                   (302, b"private response", 32)):
            with self.subTest(status=status, body=body):
                conn = Mock()
                response = conn.getresponse.return_value
                response.status = status
                response.read.return_value = body
                model = types.SimpleNamespace(MODEL="model-x")
                with patch.dict(sys.modules, {"generation_costs": model}), \
                     patch("http.client.HTTPSConnection", return_value=conn) as https, \
                     patch.object(sys, "stdin", types.SimpleNamespace(buffer=io.BytesIO(NEW))):
                    try:
                        exec(remote.AUTH_CHECK, {})
                        actual = 0
                    except SystemExit as exc:
                        actual = exc.code
                    self.assertEqual(actual, code)
                https.assert_called_once_with("api.openai.com", timeout=15)
                conn.request.assert_called_once_with("GET", "/v1/models/model-x",
                                                     headers={"Authorization": "Bearer " + NEW.decode()})
                self.assertEqual(response.read.called, status == 200)
                conn.close.assert_called_once()


class GuardConfigTests(unittest.TestCase):
    def test_stale_image_or_bind_refuses_and_matching_hotfix_passes(self):
        mounts = [{"Type": "bind", "Source": spec.split(":")[0],
                   "Destination": spec.split(":")[1], "RW": False} for spec in GUARD_VOLUMES]
        for configured_ref, configured_id, live_mounts, accepted in (
            (IMAGE_REF, IMAGE, mounts, True),
            (IMAGE_REF.replace("f" * 64, "e" * 64), IMAGE, mounts, False),
            (IMAGE_REF, b"sha256:" + b"d" * 64, mounts, False),
            (IMAGE_REF, IMAGE, mounts[:1], False),
            (IMAGE_REF, IMAGE, [mounts[0], dict(mounts[1], RW=True)], False),
        ):
            with self.subTest(configured_ref=configured_ref, configured_id=configured_id,
                              live_mounts=live_mounts):
                commands = []
                def run(*args, **kwargs):
                    commands.append(args)
                    if "{{.Config.Image}}" in args:
                        raw = configured_ref.encode()
                    elif "{{.Image}}" in args:
                        raw = IMAGE
                    elif "{{.Id}}" in args:
                        raw = configured_id
                    elif "{{json .Mounts}}" in args:
                        raw = json.dumps(live_mounts).encode()
                    elif "{{json .Config.Cmd}}" in args:
                        raw = json.dumps(GUARD_CMD).encode()
                    elif args[:2] == ("docker", "exec"):
                        self.assertEqual(kwargs["data"], GUARD_ENV_BYTES)
                        self.assertIn(remote.MATCH_ENV, args)
                        raw = b""
                    else:
                        self.fail("Unexpected command")
                    return types.SimpleNamespace(stdout=raw)
                with patch.object(remote, "run", side_effect=run):
                    if accepted:
                        remote.verify_guard_config(RELEASE, IDS["guard"], IMAGE)
                    else:
                        with self.assertRaises(remote.Refused):
                            remote.verify_guard_config(RELEASE, IDS["guard"], IMAGE)
                self.assertTrue(all(cmd[0:2] in (("docker", "inspect"), ("docker", "image"), ("docker", "exec")) for cmd in commands))


class TransactionTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        def mock(name, **kwargs):
            return self.stack.enter_context(patch.object(remote, name, **kwargs))
        self.active = mock("check_active")
        self.release = mock("release_snapshot", return_value=RELEASE)
        self.file = mock("private_file", return_value=IDENTITY)
        self.ids = mock("container_ids", return_value=IDS)
        self.check = mock("check_container")
        self.image = mock("image_id", return_value=IMAGE)
        self.configured_image = mock("configured_image_id", return_value=IMAGE)
        self.guard_config = mock("verify_guard_config")
        self.match = mock("matches")
        self.gateway = mock("gateway_ready")
        self.auth = mock("exec_python", return_value=types.SimpleNamespace(returncode=0))
        self.atomic = mock("atomic_replace", side_effect=self.atomic_replace)
        self.recreate = mock("recreate")
        self.verify = mock("verify")

    def atomic_replace(self, expected, value, installed=None):
        self.assertEqual(self.file.return_value, expected)
        self.file.return_value = INSTALLED if value == REPLACEMENT else ((1, 3), DATA)
        if installed is not None:
            installed.append(self.file.return_value)

    def test_rotates_only_after_auth_and_verifies_new_runtime(self):
        self.assertEqual(remote.transaction(NEW), 0)
        self.auth.assert_called_once_with(IDS["guard"], remote.AUTH_CHECK, data=NEW,
                                          timeout=45, check=False)
        self.atomic.assert_called_once()
        self.assertEqual(self.atomic.call_args.args[:2], (IDENTITY, REPLACEMENT))
        self.recreate.assert_called_once()
        self.verify.assert_called_once_with(RELEASE, IDS, REPLACEMENT, IMAGE, new_guard=True)
        self.assertEqual(self.file.return_value, INSTALLED)

    def test_noop_if_key_already_matches_after_auth(self):
        self.assertEqual(remote.transaction(OLD), 0)
        self.atomic.assert_not_called()
        self.recreate.assert_not_called()
        self.verify.assert_called_once_with(RELEASE, IDS, DATA, IMAGE, new_guard=False)

    def test_stale_guard_config_refuses_before_auth_or_mutation(self):
        self.guard_config.side_effect = remote.Refused()
        with self.assertRaises(remote.Refused):
            remote.transaction(NEW)
        self.auth.assert_not_called()
        self.atomic.assert_not_called()
        self.recreate.assert_not_called()

    def test_stale_command_or_explicit_env_refuses_before_auth_or_mutation(self):
        # Exercise the actual guard config check through the transaction,
        # with only Docker inspection and the private stdin probe mocked.
        self.guard_config.side_effect = REAL_VERIFY_GUARD_CONFIG
        for command, env_mismatch in ((["python", "other.py"], False), (GUARD_CMD, True)):
            self.match.reset_mock()
            self.match.side_effect = remote.Refused() if env_mismatch else None
            def run(*args, **kwargs):
                if "{{.Config.Image}}" in args:
                    return types.SimpleNamespace(stdout=IMAGE_REF.encode())
                if "{{json .Config.Cmd}}" in args:
                    return types.SimpleNamespace(stdout=json.dumps(command).encode())
                self.fail("Unexpected Docker command")
            with self.subTest(command=command, env_mismatch=env_mismatch):
                with patch.object(remote, "run", side_effect=run), self.assertRaises(remote.Refused):
                    remote.transaction(NEW)
                if env_mismatch:
                    self.match.assert_called_once_with(IDS["guard"], GUARD_ENV_BYTES)
                else:
                    self.match.assert_not_called()
                self.auth.assert_not_called()
                self.atomic.assert_not_called()
                self.recreate.assert_not_called()

    def test_stale_unrelated_env_refuses_before_auth_or_mutation(self):
        self.match.side_effect = remote.Refused()
        with self.assertRaises(remote.Refused):
            remote.transaction(NEW)
        self.match.assert_called_once_with(IDS["guard"], DATA)
        self.auth.assert_not_called()
        self.atomic.assert_not_called()
        self.recreate.assert_not_called()

    def test_auth_refusal_never_writes_or_restarts(self):
        for code, expected in ((31, 31), (32, 32), (125, 32)):
            self.auth.return_value.returncode = code
            self.assertEqual(remote.transaction(NEW), expected)
        self.auth.side_effect = subprocess.TimeoutExpired("synthetic", 45)
        self.assertEqual(remote.transaction(NEW), remote.AUTH_UNAVAILABLE)
        self.atomic.assert_not_called()
        self.recreate.assert_not_called()

    def test_recreation_failure_with_missing_guard_restores_old_env_then_recreates(self):
        missing = dict(IDS, guard="")
        self.ids.side_effect = (IDS, IDS, IDS, missing)
        self.recreate.side_effect = (remote.Refused(), None)
        self.assertEqual(remote.transaction(NEW), remote.ROLLED_BACK)
        self.assertEqual(self.atomic.call_count, 2)
        self.assertEqual(self.atomic.call_args.args[:2], (INSTALLED, DATA))
        self.assertEqual(self.recreate.call_count, 2)
        self.verify.assert_called_once_with(RELEASE, IDS, DATA, IMAGE, new_guard=True)
        self.assertEqual(self.file.return_value[1], DATA)

    def test_changed_peer_or_release_refuses_unsafe_rollback(self):
        self.ids.side_effect = (IDS, IDS, IDS, dict(CHANGED, db="f" * 64))
        self.recreate.side_effect = remote.Refused()
        self.assertEqual(remote.transaction(NEW), remote.UNCERTAIN)
        self.atomic.assert_called_once()
        self.recreate.assert_called_once()

    def test_concurrent_replacement_same_bytes_not_overwritten(self):
        def replace_elsewhere():
            self.file.return_value = ((8, 8), REPLACEMENT)
            raise remote.Refused()
        self.recreate.side_effect = replace_elsewhere
        self.assertEqual(remote.transaction(NEW), remote.UNCERTAIN)
        self.atomic.assert_called_once()

    def test_rollback_failure_is_uncertain(self):
        self.recreate.side_effect = (remote.Refused(), remote.Refused())
        self.assertEqual(remote.transaction(NEW), remote.UNCERTAIN)
        self.assertEqual(self.file.return_value[1], DATA)

    def test_guard_recreation_command_only(self):
        with patch.object(remote, "compose") as compose:
            REAL_RECREATE()
            compose.assert_called_once_with("up", "-d", "--no-deps", "--force-recreate",
                                            "--pull", "never", "--no-build", "guard", timeout=60)


class ControllerTests(unittest.TestCase):
    ADMIN = "198.51.100.9/32"
    RUNNER = "192.0.2.9"
    IP = "203.0.113.9"

    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.env = self.stack.enter_context(patch.dict(os.environ, {
            "GITHUB_EVENT_NAME": "workflow_dispatch",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_REPOSITORY": "hamed-vasheghani/QuizForge-AI",
            "GITHUB_REPOSITORY_ID": "1307099196",
            "GITHUB_RUN_ATTEMPT": "1",
            "ROTATION_CONFIRMATION": controller.CONFIRMATION,
            "PRODUCTION_OPENAI_API_KEY": NEW.decode(),
            "LIGHTSAIL_ADMIN_IPV4_CIDR": self.ADMIN,
        }, clear=True))
        self.stack.enter_context(patch.object(sys, "argv", ["rotate", "pins.json"]))
        self.out = self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.aws = Mock()
        self.sdk = self.stack.enter_context(patch.object(controller, "boto3"))
        self.sdk.client.return_value = self.aws
        self.aws.get_instance.return_value = {"instance": {
            "blueprintId": "ubuntu_24_04", "bundleId": "small_3_0", "isStaticIp": True,
            "publicIpAddress": self.IP, "state": {"name": "running"},
        }}
        self.aws.get_static_ip.return_value = {"staticIp": {
            "attachedTo": controller.INSTANCE_NAME, "ipAddress": self.IP,
        }}
        baseline = [{"fromPort": p, "toPort": p, "protocol": "tcp", "cidrs": [cidr]}
                    for p, cidr in ((22, self.ADMIN), (80, "0.0.0.0/0"), (443, "0.0.0.0/0"))]
        combined = [dict(baseline[0], cidrs=[self.ADMIN, self.RUNNER + "/32"]), *baseline[1:]]
        self.baseline = {"portStates": baseline}
        self.aws.get_instance_port_states.side_effect = (
            self.baseline, {"portStates": combined}, self.baseline
        )
        self.aws.get_instance_access_details.return_value = {"accessDetails": {
            "privateKey": "synthetic-private", "certKey": "synthetic-cert", "username": "ubuntu",
        }}
        self.stack.enter_context(patch.object(controller, "load_pins"))
        self.stack.enter_context(patch.object(controller, "runner_ipv4", return_value=self.RUNNER))
        self.stack.enter_context(patch.object(controller, "scan_host", return_value="known"))
        self.ssh = self.stack.enter_context(patch.object(controller.subprocess, "run",
                                                       return_value=types.SimpleNamespace(returncode=0)))

    def test_only_stdin_carries_new_key_and_exact_firewall_cleanup(self):
        self.assertEqual(controller.main(), 0)
        command = self.ssh.call_args.args[0]
        self.assertNotIn(NEW.decode(), " ".join(command))
        self.assertNotIn("PRODUCTION_OPENAI_API_KEY", os.environ)
        self.assertEqual(self.ssh.call_args.kwargs["input"], NEW)
        self.assertEqual(self.ssh.call_args.kwargs["stdout"], subprocess.DEVNULL)
        self.assertEqual(self.ssh.call_args.kwargs["stderr"], subprocess.DEVNULL)
        self.assertEqual(self.aws.open_instance_public_ports.call_args, self.aws.close_instance_public_ports.call_args)
        self.assertNotIn(NEW.decode(), self.out.getvalue())
        self.assertNotIn(self.IP, self.out.getvalue())

    def test_invalid_dispatch_before_aws(self):
        for name, value in (("GITHUB_REF", "refs/heads/topic"), ("GITHUB_RUN_ATTEMPT", "2"),
                            ("GITHUB_REPOSITORY_ID", "123"), ("ROTATION_CONFIRMATION", "wrong"),
                            ("GITHUB_EVENT_NAME", "pull_request")):
            with patch.dict(os.environ, {name: value}):
                self.assertEqual(controller.main(), 1)
        self.sdk.client.assert_not_called()
        self.ssh.assert_not_called()

    def test_extra_firewall_sources_refuse_before_open(self):
        extra = dict(self.baseline)
        extra["portStates"] = [dict(self.baseline["portStates"][0], cidrListAliases=["lightsail-connect"]),
                               *self.baseline["portStates"][1:]]
        self.aws.get_instance_port_states.side_effect = (extra,)
        self.assertEqual(controller.main(), 1)
        self.aws.open_instance_public_ports.assert_not_called()
        self.aws.close_instance_public_ports.assert_not_called()
        self.ssh.assert_not_called()

    def test_transport_failure_still_closes_firewall_and_reports_uncertainty(self):
        self.ssh.side_effect = subprocess.TimeoutExpired("synthetic", 300)
        self.assertEqual(controller.main(), 1)
        self.aws.close_instance_public_ports.assert_called_once()
        self.assertIn("could not be verified", self.out.getvalue())

    def test_firewall_restoration_failure_blocks_success(self):
        self.aws.close_instance_public_ports.side_effect = RuntimeError("private diagnostic")
        self.assertEqual(controller.main(), 1)
        self.assertIn("Firewall restoration unverified", self.out.getvalue())
        self.assertNotIn("private diagnostic", self.out.getvalue())


if __name__ == "__main__":
    unittest.main()
