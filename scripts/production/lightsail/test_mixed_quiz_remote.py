"""Synthetic host transaction and file safety tests; no live Docker or AWS."""
import contextlib
import json
import os
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import Mock, call, patch

from scripts.production.lightsail import mixed_quiz_remote as remote

API_REF = "123456789012.dkr.ecr.ca-central-1.amazonaws.com/quizforge-api@" + remote.API_DIGEST
GUARD_REF = "123456789012.dkr.ecr.ca-central-1.amazonaws.com/quizforge-api@" + remote.GUARD_DIGEST
API_IMAGE = b"sha256:" + b"a" * 64
GUARD_IMAGE = b"sha256:" + b"b" * 64
IDS = {name: str(i) * 64 for i, name in enumerate(remote.host.SERVICES, 1)}
NEW_IDS = dict(IDS, api="a" * 64, guard="b" * 64)
PROTECTED = ((123, b"synthetic-credential"), (), "synthetic-price")
PAYLOAD = b"synthetic reviewed source"
PAYLOAD_SHA = remote.digest(PAYLOAD)


def original():
    # Fixture mirrors the pinned renderer independently of the transaction's
    # canonical dictionary. Public IDs are synthetic, never production data.
    def service(image, memory):
        return {"image": image, "user": "10001:10001", "read_only": True,
                "restart": "unless-stopped", "init": True, "cap_drop": ["ALL"],
                "security_opt": ["no-new-privileges:true"], "pids_limit": 96,
                "mem_limit": f"{memory}m", "memswap_limit": f"{memory}m",
                "cgroup_parent": "quizforge.slice",
                "tmpfs": ["/tmp:size=32m,mode=1777,noexec,nosuid,nodev"],
                "logging": {"driver": "local", "options": {"max-size": "5m", "max-file": "2"}}}
    api = service(API_REF, 704) | {
        "command": ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000",
                    "--workers", "1", "--no-access-log", "--no-proxy-headers"],
        "environment": {
            "AUTH_PROVIDER": "cognito", "COGNITO_USER_POOL_ID": "ca-central-1_SyntheticPool",
            "COGNITO_CLIENT_ID": "syntheticclient123", "AWS_EC2_METADATA_DISABLED": "true",
            "HISTORY_DB_HOST": "db.quizforge.internal", "HISTORY_DB_NAME": "quizforge",
            "HISTORY_DB_USER": "quizforge_app", "HISTORY_DB_POOL_SIZE": "1",
            "HISTORY_DB_SSLROOTCERT": "/run/quizforge/db-ca.pem", "HISTORY_BACKEND": "postgres",
            "ALLOWED_ORIGINS": "https://quizfromnotes.com", "REDIS_URL": "redis://redis:6379/0",
            "OPENAI_API_KEY": "production-budget-guard", "OPENAI_BASE_URL": "http://127.0.0.1:8002/v1",
            "PDF_PROCESS_ISOLATION": "true", "PDF_BACKGROUND_JOBS": "true",
            "PDF_JOB_DIR": "/var/lib/quizforge/pdf-jobs", "OMP_THREAD_LIMIT": "1",
        },
        "env_file": [{"path": "/etc/quizforge/api.env", "format": "raw"},
                     {"path": "/etc/quizforge/web-push-public.env", "format": "raw"}],
        "ports": ["127.0.0.1:8000:8000"],
        "volumes": ["/etc/quizforge/db-ca.pem:/run/quizforge/db-ca.pem:ro",
                    "/var/lib/quizforge/pdf-jobs:/var/lib/quizforge/pdf-jobs",
                    f"{remote.PREVIOUS_DIR}/quiz_service.py:/app/quiz_service.py:ro"],
        "depends_on": {"db": {"condition": "service_healthy"}, "redis": {"condition": "service_healthy"}},
        "healthcheck": {"test": ["CMD", "python", "-c", "import socket; socket.create_connection(('127.0.0.1',8000),2).close()"],
                        "interval": "30s", "timeout": "5s", "retries": 3},
    }
    guard = service(GUARD_REF, 96) | {
        "network_mode": "service:api", "command": ["python", "generation_guard.py"],
        "env_file": [{"path": "/etc/quizforge/generation.env", "format": "raw"}],
        "environment": {
            "PGHOST": "db.quizforge.internal", "PGDATABASE": "quizforge",
            "PGUSER": "quizforge_generation", "PGSSLROOTCERT": "/run/quizforge/db-ca.pem",
            "PRODUCTION_DATABASE_TARGET": "lightsail", "AWS_EC2_METADATA_DISABLED": "true",
        },
        "volumes": ["/etc/quizforge/db-ca.pem:/run/quizforge/db-ca.pem:ro",
                    "/opt/quizforge/pricing-hotfix-2026-12-18/generation_costs.py:/app/generation_costs.py:ro"],
        "depends_on": {"api": {"condition": "service_healthy", "restart": True}},
    }
    return {"name": "quizforge-production", "services": {
        "api": api, "guard": guard,
        "identity": {"image": API_REF}, "web": {"image": "web"}, "redis": {"image": "redis"},
        "db": {"image": "db"}, "notifier": {"image": GUARD_REF},
    }}


def before_bytes():
    return (json.dumps(original(), indent=2) + "\n").encode()


def before_state(owner=(0, 0)):
    return remote.FileState((1, 1), owner, 0o600, before_bytes())


def store_for(before):
    return remote.Store(before.data, remote.patched_compose(before.data), before.owner, before.mode, (), (1, 3))


class ConfigurationTests(unittest.TestCase):
    def test_only_one_read_only_api_bind_changes(self):
        raw = before_bytes()
        actual = json.loads(remote.patched_compose(raw))
        expected = original()
        self.assertEqual(expected["services"]["api"]["volumes"][-1], remote.previous_bind())
        self.assertNotEqual(remote.bind(), remote.previous_bind())
        expected["services"]["api"]["volumes"][-1] = remote.bind()
        self.assertEqual(actual, expected)
        self.assertEqual(json.loads(raw), original())
        self.assertTrue(remote.bind().endswith(":/app/quiz_service.py:ro"))

    def test_refuses_stale_image_release_bind_and_ambiguous_compose(self):
        for change in (
            lambda value: value["services"]["api"].update(image=GUARD_REF),
            lambda value: value["services"]["guard"].update(volumes=remote.GUARD_VOLUMES[:1]),
            lambda value: value["services"]["api"]["volumes"].append(remote.bind()),
            lambda value: value["services"]["api"]["volumes"].pop(),
            lambda value: value["services"]["api"]["volumes"].append(remote.previous_bind()),
            lambda value: value["services"]["identity"].update(volumes=[remote.previous_bind()]),
            lambda value: value["services"]["identity"].update(volumes=[remote.bind()]),
            lambda value: value["services"]["api"].update(command=["python", "bad.py"]),
        ):
            value = original()
            change(value)
            with self.assertRaises(remote.host.Refused):
                remote.patched_compose(json.dumps(value).encode())
        with self.assertRaises(remote.host.Refused):
            remote.patched_compose(b'{"name":"wrong","name":"quizforge-production"}')

    def test_refuses_all_unapplied_api_or_guard_config_drift(self):
        mutations = {
            "user": "0:0", "read_only": False, "restart": "always", "init": 1,
            "cap_drop": [], "security_opt": [], "pids_limit": 256, "mem_limit": "128m",
            "memswap_limit": "256m", "cgroup_parent": "other.slice",
            "tmpfs": ["/tmp:exec"], "logging": {"driver": "json-file"},
            "privileged": True, "extra_hosts": ["api.openai.com:192.0.2.1"],
            "entrypoint": ["sh"], "working_dir": "/tmp", "labels": {"added": "unreviewed"},
            "devices": ["/dev/null"], "configs": [{"source": "unreviewed"}],
            "extends": {"service": "identity"},
        }
        for name in ("api", "guard"):
            for key, value in mutations.items():
                with self.subTest(service=name, field=key):
                    stack = original()
                    stack["services"][name][key] = value
                    with self.assertRaises(remote.host.Refused):
                        remote.patched_compose(json.dumps(stack).encode())
            for field in ("security_opt", "cap_drop", "user", "read_only", "init", "logging"):
                stack = original()
                del stack["services"][name][field]
                with self.subTest(service=name, removed=field), self.assertRaises(remote.host.Refused):
                    remote.patched_compose(json.dumps(stack).encode())
        for name, key, value in (
            ("api", "ports", ["0.0.0.0:8000:8000"]),
            ("api", "healthcheck", {"disable": True}),
            ("api", "depends_on", {"identity": {"condition": "service_started"}}),
            ("guard", "depends_on", {"api": {"condition": "service_started"}}),
            ("guard", "network_mode", "host"),
            ("guard", "ports", ["8002:8002"]),
        ):
            stack = original()
            stack["services"][name][key] = value
            with self.subTest(service=name, field=key), self.assertRaises(remote.host.Refused):
                remote.patched_compose(json.dumps(stack).encode())

    def test_dynamic_public_values_only_and_no_unsupported_compose_keys(self):
        stack = original()
        api = stack["services"]["api"]
        api["environment"]["COGNITO_DESKTOP_CLIENT_ID"] = "syntheticdesktop123"
        self.assertEqual(remote.compose_contract(json.dumps(stack).encode(), False), stack)
        for name, key, value in (
            ("api", "COGNITO_USER_POOL_ID", "us-east-1_foreign"),
            ("api", "COGNITO_CLIENT_ID", "not-a-client/$"),
            ("api", "COGNITO_DESKTOP_CLIENT_ID", "syntheticclient123"),
            ("api", "ALLOWED_ORIGINS", "*"),
            ("api", "PDF_PROCESS_ISOLATION", "false"),
            ("api", "HISTORY_DB_USER", "quizforge_owner"),
            ("api", "REDIS_URL", "redis://other:6379/0"),
            ("api", "OPENAI_BASE_URL", "https://api.openai.com/v1"),
            ("guard", "PGUSER", "quizforge_owner"),
            ("guard", "OPENAI_BASE_URL", "https://example.invalid"),
        ):
            drift = original()
            drift["services"][name]["environment"][key] = value
            with self.subTest(service=name, environment=key), self.assertRaises(remote.host.Refused):
                remote.patched_compose(json.dumps(drift).encode())
        for key in ("include", "networks", "volumes", "secrets", "configs", "x-override"):
            drift = original()
            drift[key] = {}
            with self.subTest(top_level=key), self.assertRaises(remote.host.Refused):
                remote.patched_compose(json.dumps(drift).encode())
        drift = original()
        drift["services"]["extra"] = {}
        with self.assertRaises(remote.host.Refused):
            remote.patched_compose(json.dumps(drift).encode())

    def test_running_api_checks_mixed_on_both_sources_and_practice_only_on_new_source(self):
        for patched in (False, True):
            raw = remote.patched_compose(before_bytes()) if patched else before_bytes()
            stack = remote.compose_contract(raw, patched)
            mounts = [{"Type":"bind", "Source":spec.split(":")[0], "Destination":spec.split(":")[1],
                       "RW":not spec.endswith(":ro")} for spec in stack["services"]["api"]["volumes"]]
            def inspect(value):
                return types.SimpleNamespace(stdout=json.dumps(value).encode())
            with self.subTest(patched=patched), patch.object(remote, "check_local_image", return_value=API_IMAGE), \
                 patch.object(remote.host, "run", side_effect=[inspect(remote.API_COMMAND), inspect(mounts)]), \
                 patch.object(remote.host, "matches"), patch.object(remote.host, "exec_python") as execute:
                self.assertEqual(remote.api_check(stack, IDS["api"], (), patched), API_IMAGE)
                expected = remote.SOURCE_CHECK + (remote.PRACTICE_CHECK if patched else "")
                compile(expected, "<synthetic-container-probe>", "exec")
                execute.assert_called_once_with(IDS["api"], expected,
                                                data=(remote.PATCH_SHA if patched else remote.ORIGINAL_SHA).encode())
                self.assertIn("question_count=15", expected)
                self.assertEqual("question_count=5" in expected, patched)

    def test_idempotent_mode_and_exact_drift_refusal(self):
        before = before_state()
        store = store_for(before)
        patched = remote.FileState((1, 2), before.owner, before.mode, store.after)
        self.assertFalse(remote.state_mode(before, None))
        self.assertFalse(remote.state_mode(before, store))
        self.assertTrue(remote.state_mode(patched, store))
        for drift in (
            remote.FileState(patched.inode, patched.owner, patched.mode, patched.data + b" "),
            remote.FileState(patched.inode, patched.owner, 0o644, patched.data),
            remote.FileState(patched.inode, (1001, 1001), patched.mode, patched.data),
        ):
            with self.assertRaises(remote.host.Refused):
                remote.state_mode(drift, store)


class FileTests(unittest.TestCase):
    @contextlib.contextmanager
    def predecessor(self):
        source = b"synthetic reviewed #725 source"
        owner = (os.getuid(), os.getgid())
        with tempfile.TemporaryDirectory() as directory:
            old = Path(directory) / "previous"
            old.mkdir(mode=0o700)
            with patch.multiple(remote, PREVIOUS_DIR=old, PATCH_DIR=Path(directory) / "patch", ROOT_OWNER=owner,
                                ORIGINAL_SHA=remote.digest(source), PATCH_SHA=PAYLOAD_SHA):
                before = before_state(owner)
                unbound = original()
                unbound["services"]["api"]["volumes"].pop()
                raw = (json.dumps(unbound, indent=4) + "\n").encode()
                metadata = {"schema": 1, "release": remote.RELEASE, "patch_sha256": remote.digest(source),
                            "before_sha256": remote.digest(raw), "after_sha256": remote.digest(before.data),
                            "owner": list(owner), "mode": before.mode}
                remote.write_new(old / "quiz_service.py", source, 0o444)
                remote.write_new(old / "compose.before.json", raw, 0o600)
                remote.write_new(old / "manifest.json", (json.dumps(metadata) + "\n").encode(), 0o600)
                self.assertEqual(remote.previous_compose(raw), before.data)
                with patch.object(remote, "compose_state", return_value=before):
                    yield before, remote.read_previous()

    def test_prepare_complete_private_store_preserves_exact_backup(self):
        with self.predecessor() as (before, previous):
            patch_dir = remote.PATCH_DIR
            store = remote.create_store(before, PAYLOAD, previous)
            self.assertEqual(store.before, before.data)
            self.assertEqual(store.before, previous.after)
            self.assertEqual(store.after, remote.patched_compose(before.data))
            self.assertEqual(remote.read_store(), store)
            self.assertEqual(remote.read_previous(), previous)
            self.assertEqual(patch_dir.stat().st_mode & 0o777, 0o700)
            self.assertEqual((patch_dir / "quiz_service.py").stat().st_mode & 0o777, 0o444)
            self.assertEqual((patch_dir / "compose.before.json").stat().st_mode & 0o777, 0o600)
            self.assertEqual((patch_dir / "manifest.json").stat().st_mode & 0o777, 0o600)
            with self.assertRaises(remote.host.Refused):
                remote.create_store(before, PAYLOAD, previous)
            (patch_dir / "quiz_service.py").chmod(0o644)
            with self.assertRaises(remote.host.Refused):
                remote.read_store()

    def test_requires_intact_predecessor_before_any_new_backup(self):
        for change in (
            lambda old: old.rename(old.with_name("missing")),
            lambda old: old.chmod(0o755),
            lambda old: (old / "extra").touch(),
            lambda old: (old / "quiz_service.py").chmod(0o644),
            lambda old: (old / "manifest.json").chmod(0o644),
            lambda old: (old / "compose.before.json").chmod(0o644),
            lambda old: (old / "compose.before.json").write_bytes((old / "compose.before.json").read_bytes() + b" "),
            lambda old: (old / "manifest.json").write_bytes((old / "manifest.json").read_bytes() + b" "),
        ):
            with self.subTest(change=change), self.predecessor() as (before, previous):
                change(remote.PREVIOUS_DIR)
                with self.assertRaises(remote.host.Refused):
                    remote.create_store(before, PAYLOAD, previous)
                self.assertFalse(remote.PATCH_DIR.exists())

    def test_predecessor_source_hash_and_inode_both_checked(self):
        for identical in (True, False):
            with self.subTest(identical=identical), self.predecessor() as (before, previous):
                old = remote.PREVIOUS_DIR / "quiz_service.py"
                raw = previous.files[0].data if identical else PAYLOAD
                staged = old.with_name("replacement")
                remote.write_new(staged, raw, 0o444)
                staged.replace(old)
                if not identical:
                    with self.assertRaises(remote.host.Refused):
                        remote.read_previous()
                else:
                    self.assertNotEqual(remote.read_previous(), previous)
                with self.assertRaises(remote.host.Refused):
                    remote.create_store(before, PAYLOAD, previous)
                self.assertFalse(remote.PATCH_DIR.exists())

    def test_preflight_requires_exact_predecessor_bytes_before_and_after_apply(self):
        with self.predecessor() as (before, previous), patch.object(remote, "all_ids", return_value=IDS), \
             patch.object(remote, "protected_files", return_value=PROTECTED), \
             patch.object(remote, "verify_runtime", return_value=(API_IMAGE, GUARD_IMAGE)):
            self.assertEqual(remote.preflight().previous, previous)
            drift = remote.FileState(before.inode, before.owner, before.mode, before.data + b" ")
            with patch.object(remote, "compose_state", return_value=drift):
                with self.assertRaises(remote.host.Refused) as error:
                    remote.preflight()
                self.assertEqual(error.exception.code, remote.STORAGE_REFUSED)
            store = remote.create_store(before, PAYLOAD, previous)
            applied = remote.FileState((1, 2), before.owner, before.mode, store.after)
            with patch.object(remote, "compose_state", return_value=applied):
                self.assertTrue(remote.preflight().patched)
                with patch.object(remote, "read_store", return_value=store_for(drift)):
                    with self.assertRaises(remote.host.Refused) as error:
                        remote.preflight()
                    self.assertEqual(error.exception.code, remote.STORAGE_REFUSED)

    def test_atomic_compose_replace_preserves_ownership_mode_and_refuses_stale_file(self):
        with tempfile.TemporaryDirectory() as directory:
            releases = Path(directory)
            release = releases / remote.RELEASE
            release.mkdir()
            compose = release / "compose.json"
            compose.write_bytes(before_bytes())
            compose.chmod(0o600)
            def current():
                return remote.read_file(compose)
            before = current()
            with patch.object(remote.host, "RELEASES", releases), patch.object(remote, "compose_state", side_effect=current):
                installed = []
                changed = remote.patched_compose(before.data)
                remote.replace_compose(before, changed, installed)
                self.assertEqual(current(), installed[0])
                self.assertEqual(current().owner, before.owner)
                self.assertEqual(current().mode, before.mode)
                self.assertNotEqual(current().inode, before.inode)
                with self.assertRaises(remote.host.Refused):
                    remote.replace_compose(before, before.data, [])
                self.assertEqual(compose.read_bytes(), changed)
                self.assertEqual(list(release.iterdir()), [compose])
            link = release / "link"
            link.symlink_to(compose)
            with self.assertRaises(OSError):
                remote.read_file(link)

    def test_inspect_does_not_create_lock_or_any_file(self):
        with tempfile.TemporaryDirectory() as directory:
            lock = Path(directory) / "lock"
            with patch.object(remote.host, "LOCK", lock), patch.object(remote.host, "private_dir"):
                with remote.lock("inspect"):
                    pass
                self.assertFalse(lock.exists())


class TransactionTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.before = before_state()
        self.store = store_for(self.before)
        self.applied = remote.FileState((1, 2), self.before.owner, self.before.mode, self.store.after)
        self.previous = Mock()
        self.live = remote.Live(self.before, IDS, API_IMAGE, GUARD_IMAGE, PROTECTED, None, False, self.previous)
        def mock(name, **kwargs):
            return self.stack.enter_context(patch.object(remote, name, **kwargs))
        self.pre = mock("preflight", return_value=self.live)
        self.create = mock("create_store", return_value=self.store)
        self.unchanged = mock("unchanged")
        self.compose = mock("compose_state", return_value=self.before)
        self.replace = mock("replace_compose", side_effect=self.replace_compose)
        self.recreate = mock("recreate")
        self.verify = mock("verify_change")

    def replace_compose(self, expected, data, installed):
        self.assertEqual(self.compose.return_value, expected)
        state = remote.FileState((1, len(self.replace.call_args_list) + 1), expected.owner, expected.mode, data)
        installed.append(state)
        self.compose.return_value = state

    def test_apply_and_explicit_rollback_only_expected_compose(self):
        self.assertEqual(remote.transaction("apply", PAYLOAD), 0)
        self.create.assert_called_once_with(self.before, PAYLOAD, self.previous)
        self.recreate.assert_called_once_with(self.live, self.applied, self.store)
        self.verify.assert_called_once_with(self.live, self.applied, self.store)
        self.assertEqual(self.compose.return_value, self.applied)
        self.pre.return_value = remote.Live(self.applied, NEW_IDS, API_IMAGE, GUARD_IMAGE,
                                           PROTECTED, self.store, True, self.previous)
        self.assertEqual(remote.transaction("rollback", PAYLOAD), 0)
        self.assertEqual(self.create.call_count, 1)
        self.assertEqual(self.compose.return_value.data, self.before.data)
        self.assertEqual(self.replace.call_count, 2)

    def test_inspect_and_idempotent_noops_never_mutate(self):
        with patch.object(remote, "readiness") as readiness, patch.object(remote, "all_ids", return_value=IDS) as ids, \
             patch.object(remote, "read_previous", return_value=self.previous), \
             patch.object(remote, "read_store", return_value=None) as store, \
             patch.object(remote, "protected_files", return_value=PROTECTED):
            self.assertEqual(remote.transaction("inspect", PAYLOAD), 0)
            readiness.assert_not_called()
            self.assertEqual(remote.transaction("rollback", PAYLOAD), 0)
            readiness.assert_called_once_with(IDS["api"], probe_http=True)
            self.pre.return_value = remote.Live(self.applied, NEW_IDS, API_IMAGE, GUARD_IMAGE,
                                               PROTECTED, self.store, True, self.previous)
            self.compose.return_value = self.applied
            ids.return_value = NEW_IDS
            store.return_value = self.store
            self.assertEqual(remote.transaction("apply", PAYLOAD), 0)
            self.assertEqual(readiness.call_args_list, [call(IDS["api"], probe_http=True),
                                                        call(NEW_IDS["api"], probe_http=True)])
        self.create.assert_not_called()
        self.replace.assert_not_called()
        self.recreate.assert_not_called()
        self.verify.assert_not_called()

    def test_noop_https_failure_or_state_change_is_refused_without_mutation(self):
        with patch.object(remote, "readiness", side_effect=remote.host.Refused(remote.HEALTH_REFUSED)):
            with self.assertRaises(remote.host.Refused) as error:
                remote.transaction("rollback", PAYLOAD)
            self.assertEqual(error.exception.code, remote.HEALTH_REFUSED)
        with patch.object(remote, "readiness"), patch.object(remote, "all_ids", return_value=NEW_IDS):
            with self.assertRaises(remote.host.Refused) as error:
                remote.transaction("rollback", PAYLOAD)
            self.assertEqual(error.exception.code, remote.RELEASE_REFUSED)
        self.create.assert_not_called()
        self.replace.assert_not_called()
        self.recreate.assert_not_called()
        self.verify.assert_not_called()


    def test_noop_requires_identical_predecessor_after_https(self):
        with patch.object(remote, "readiness"), patch.object(remote, "all_ids", return_value=IDS), \
             patch.object(remote, "read_store", return_value=None), patch.object(remote, "read_previous", return_value=Mock()):
            with self.assertRaises(remote.host.Refused) as error:
                remote.transaction("rollback", PAYLOAD)
            self.assertEqual(error.exception.code, remote.STORAGE_REFUSED)
        self.replace.assert_not_called()
        self.recreate.assert_not_called()

    def test_automatic_rollback_restores_original_after_failed_recreation(self):
        self.recreate.side_effect = (remote.host.Refused(), None)
        self.assertEqual(remote.transaction("apply", PAYLOAD), remote.host.ROLLED_BACK)
        self.assertEqual(self.compose.return_value.data, self.before.data)
        self.assertEqual(self.recreate.call_count, 2)
        self.assertEqual(self.verify.call_count, 1)

    def test_failed_explicit_rollback_restores_patched_state(self):
        self.pre.return_value = remote.Live(self.applied, NEW_IDS, API_IMAGE, GUARD_IMAGE,
                                           PROTECTED, self.store, True, self.previous)
        self.compose.return_value = self.applied
        self.verify.side_effect = (remote.host.Refused(), None)
        self.assertEqual(remote.transaction("rollback", PAYLOAD), remote.host.ROLLED_BACK)
        self.assertEqual(self.compose.return_value.data, self.applied.data)
        self.assertEqual(self.recreate.call_count, 2)

    def test_drift_during_attempt_is_not_overwritten(self):
        def drift(*_):
            self.compose.return_value = remote.FileState((9, 9), (0, 0), 0o600, self.store.after)
            raise remote.host.Refused()
        self.recreate.side_effect = drift
        self.assertEqual(remote.transaction("apply", PAYLOAD), remote.host.UNCERTAIN)
        self.replace.assert_called_once()
        self.recreate.assert_called_once()

    def test_preflight_failure_no_mutation(self):
        self.pre.side_effect = remote.host.Refused(remote.STORAGE_REFUSED)
        with self.assertRaises(remote.host.Refused):
            remote.transaction("apply", PAYLOAD)
        self.create.assert_not_called()
        self.replace.assert_not_called()
        self.recreate.assert_not_called()


class RecreationTests(unittest.TestCase):
    def setUp(self):
        self.before = before_state()
        self.store = store_for(self.before)
        self.applied = remote.FileState((1, 2), self.before.owner, self.before.mode, self.store.after)
        self.live = remote.Live(self.before, IDS, API_IMAGE, GUARD_IMAGE, PROTECTED, self.store, False, Mock())

    def test_recreate_guard_namespace_owner_only_with_no_pull_or_build(self):
        with patch.object(remote, "unchanged") as unchanged, patch.object(remote.host, "compose") as compose:
            remote.recreate(self.live, self.applied, self.store)
        args = ("up", "-d", "--no-deps", "--force-recreate", "--pull", "never", "--no-build", "--wait")
        self.assertEqual(compose.call_args_list, [
            call("stop", "-t", "12", "guard", timeout=25),
            call("rm", "--force", "guard", timeout=20),
            call(*args, "--wait-timeout", "65", "api", timeout=85),
            call(*args, "--wait-timeout", "25", "guard", timeout=45),
        ])
        self.assertEqual(unchanged.call_count, 3)

    def test_interrupted_probe_propagates_to_recovery_without_retry(self):
        with patch.object(remote, "unchanged"), patch.object(remote, "all_ids", return_value=NEW_IDS), \
             patch.object(remote, "verify_runtime", return_value=(API_IMAGE, GUARD_IMAGE)), \
             patch.object(remote.host, "gateway_ready", side_effect=InterruptedError) as probe, \
             patch.object(remote.time, "sleep") as sleep:
            with self.assertRaises(InterruptedError):
                remote.verify_change(self.live, self.applied, self.store)
            probe.assert_called_once()
            sleep.assert_not_called()

    def test_only_readiness_retry_and_no_drift_retries(self):
        with patch.object(remote, "unchanged") as unchanged, patch.object(remote, "all_ids", return_value=NEW_IDS), \
             patch.object(remote, "verify_runtime", return_value=(API_IMAGE, GUARD_IMAGE)) as runtime, \
             patch.object(remote, "readiness", side_effect=(remote.host.Refused(), None)) as readiness, \
             patch.object(remote.time, "sleep"):
            remote.verify_change(self.live, self.applied, self.store)
            self.assertEqual(readiness.call_count, 2)
            runtime.assert_called_once()
            self.assertEqual(unchanged.call_count, 4)
        changed_peers = dict(NEW_IDS, db="f" * 64)
        with patch.object(remote, "unchanged"), patch.object(remote, "all_ids", return_value=changed_peers), \
             patch.object(remote, "verify_runtime") as runtime, patch.object(remote, "readiness") as readiness:
            with self.assertRaises(remote.host.Refused):
                remote.verify_change(self.live, self.applied, self.store)
            runtime.assert_not_called()
            readiness.assert_not_called()

    def test_predecessor_drift_prevents_any_recreation(self):
        with patch.object(remote, "compose_state", return_value=self.applied), \
             patch.object(remote, "read_store", return_value=self.store), \
             patch.object(remote, "read_previous", return_value=Mock()) as read_previous, \
             patch.object(remote.host, "compose") as compose:
            with self.assertRaises(remote.host.Refused):
                remote.recreate(self.live, self.applied, self.store)
            read_previous.assert_called_once()
            compose.assert_not_called()

    def test_protected_change_prevents_any_recreation(self):
        with patch.object(remote, "unchanged", side_effect=remote.host.Refused()), \
             patch.object(remote.host, "compose") as compose:
            with self.assertRaises(remote.host.Refused):
                remote.recreate(self.live, self.applied, self.store)
            compose.assert_not_called()


class EntryTests(unittest.TestCase):
    def test_entry_rejects_wrong_payload_or_mode_before_lock(self):
        with patch.object(remote.os, "geteuid", return_value=0), patch.object(remote, "lock") as lock:
            self.assertEqual(remote.main("apply", b"wrong"), remote.host.PREFLIGHT)
            self.assertEqual(remote.main("bad-mode", PAYLOAD), remote.host.PREFLIGHT)
            lock.assert_not_called()

    def test_safe_phase_status_survives_entry_point(self):
        with patch.object(remote.os, "geteuid", return_value=0), patch.object(remote, "PATCH_SHA", PAYLOAD_SHA), \
             patch.object(remote.signal, "signal"), patch.object(remote, "lock", return_value=contextlib.nullcontext()), \
             patch.object(remote, "transaction", side_effect=remote.host.Refused(remote.PROTECTED_REFUSED)):
            self.assertEqual(remote.main("inspect", PAYLOAD), remote.PROTECTED_REFUSED)


if __name__ == "__main__":
    unittest.main()
