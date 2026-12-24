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
    return {
        "name": "quizforge-production",
        "services": {
            "api": {"image": API_REF, "command": remote.API_COMMAND,
                    "environment": {"OPENAI_API_KEY": "production-budget-guard",
                                    "OPENAI_BASE_URL": "http://127.0.0.1:8002/v1"},
                    "env_file": [{"path": str(path), "format": "raw"} for path in remote.API_FILES],
                    "volumes": list(remote.API_VOLUMES)},
            "guard": {"image": GUARD_REF, "network_mode": "service:api",
                      "volumes": list(remote.GUARD_VOLUMES)},
            "identity": {"image": API_REF}, "web": {"image": "web"}, "redis": {"image": "redis"},
            "db": {"image": "db"}, "notifier": {"image": GUARD_REF},
        },
    }


def before_bytes():
    return (json.dumps(original(), indent=4) + "\n").encode()


def before_state(owner=(0, 0)):
    return remote.FileState((1, 1), owner, 0o600, before_bytes())


def store_for(before):
    return remote.Store(before.data, remote.patched_compose(before.data), before.owner, before.mode, ())


class ConfigurationTests(unittest.TestCase):
    def test_only_one_read_only_api_bind_changes(self):
        raw = before_bytes()
        actual = json.loads(remote.patched_compose(raw))
        expected = original()
        expected["services"]["api"]["volumes"].append(remote.bind())
        self.assertEqual(actual, expected)
        self.assertEqual(json.loads(raw), original())
        self.assertTrue(remote.bind().endswith(":/app/quiz_service.py:ro"))

    def test_refuses_stale_image_release_bind_and_ambiguous_compose(self):
        for change in (
            lambda value: value["services"]["api"].update(image=GUARD_REF),
            lambda value: value["services"]["guard"].update(volumes=remote.GUARD_VOLUMES[:1]),
            lambda value: value["services"]["api"]["volumes"].append(remote.bind()),
            lambda value: value["services"]["identity"].update(volumes=[remote.bind()]),
            lambda value: value["services"]["api"].update(command=["python", "bad.py"]),
        ):
            value = original()
            change(value)
            with self.assertRaises(remote.host.Refused):
                remote.patched_compose(json.dumps(value).encode())
        with self.assertRaises(remote.host.Refused):
            remote.patched_compose(b'{"name":"wrong","name":"quizforge-production"}')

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
    def test_prepare_complete_private_store_preserves_exact_backup(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            before = before_state((os.getuid(), os.getgid()))
            patch_dir = base / "patch"
            with patch.object(remote, "PATCH_DIR", patch_dir), \
                 patch.object(remote, "ROOT_OWNER", before.owner), \
                 patch.object(remote, "PATCH_SHA", PAYLOAD_SHA), \
                 patch.object(remote, "compose_state", return_value=before):
                store = remote.create_store(before, PAYLOAD)
                self.assertEqual(store.before, before.data)
                self.assertEqual(store.after, remote.patched_compose(before.data))
                self.assertEqual(remote.read_store(), store)
                self.assertEqual(patch_dir.stat().st_mode & 0o777, 0o700)
                self.assertEqual((patch_dir / "quiz_service.py").stat().st_mode & 0o777, 0o444)
                self.assertEqual((patch_dir / "compose.before.json").stat().st_mode & 0o777, 0o600)
                self.assertEqual((patch_dir / "manifest.json").stat().st_mode & 0o777, 0o600)
                with self.assertRaises(remote.host.Refused):
                    remote.create_store(before, PAYLOAD)
                (patch_dir / "quiz_service.py").chmod(0o644)
                with self.assertRaises(remote.host.Refused):
                    remote.read_store()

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
        self.live = remote.Live(self.before, IDS, API_IMAGE, GUARD_IMAGE, PROTECTED, None, False)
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
        self.create.assert_called_once_with(self.before, PAYLOAD)
        self.recreate.assert_called_once_with(self.live, self.applied, self.store)
        self.verify.assert_called_once_with(self.live, self.applied, self.store)
        self.assertEqual(self.compose.return_value, self.applied)
        self.pre.return_value = remote.Live(self.applied, NEW_IDS, API_IMAGE, GUARD_IMAGE,
                                           PROTECTED, self.store, True)
        self.assertEqual(remote.transaction("rollback", PAYLOAD), 0)
        self.assertEqual(self.create.call_count, 1)
        self.assertEqual(self.compose.return_value.data, self.before.data)
        self.assertEqual(self.replace.call_count, 2)

    def test_inspect_and_idempotent_noops_never_mutate(self):
        self.assertEqual(remote.transaction("inspect", PAYLOAD), 0)
        self.assertEqual(remote.transaction("rollback", PAYLOAD), 0)
        self.pre.return_value = remote.Live(self.applied, NEW_IDS, API_IMAGE, GUARD_IMAGE,
                                           PROTECTED, self.store, True)
        self.assertEqual(remote.transaction("apply", PAYLOAD), 0)
        self.create.assert_not_called()
        self.replace.assert_not_called()
        self.recreate.assert_not_called()
        self.verify.assert_not_called()

    def test_automatic_rollback_restores_original_after_failed_recreation(self):
        self.recreate.side_effect = (remote.host.Refused(), None)
        self.assertEqual(remote.transaction("apply", PAYLOAD), remote.host.ROLLED_BACK)
        self.assertEqual(self.compose.return_value.data, self.before.data)
        self.assertEqual(self.recreate.call_count, 2)
        self.assertEqual(self.verify.call_count, 1)

    def test_failed_explicit_rollback_restores_patched_state(self):
        self.pre.return_value = remote.Live(self.applied, NEW_IDS, API_IMAGE, GUARD_IMAGE,
                                           PROTECTED, self.store, True)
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
        self.live = remote.Live(self.before, IDS, API_IMAGE, GUARD_IMAGE, PROTECTED, self.store, False)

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
