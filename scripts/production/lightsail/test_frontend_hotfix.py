from __future__ import annotations
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import Mock, patch

from scripts.production.lightsail import frontend_hotfix as hotfix

from scripts.production.lightsail.frontend_hotfix import REMOTE_APPLY

ORIGIN = "https://quizforge-000000000000.auth.ca-central-1.amazoncognito.com"


class FrontendHotfixTests(unittest.TestCase):
    def test_remote_hotfix_is_frontend_only_with_atomic_rollback(self):
        self.assertIn("/opt/quizforge/frontend", REMOTE_APPLY)
        self.assertIn(".frontend-rollback-", REMOTE_APPLY)
        self.assertIn('move_directory "$live" "$backup" "$original_id"', REMOTE_APPLY)
        self.assertIn('move_directory "$backup" "$live" "$original_id"', REMOTE_APPLY)
        self.assertIn('mv -nT -- "$1" "$2"', REMOTE_APPLY)
        self.assertNotIn('rm -rf /opt/quizforge/frontend', REMOTE_APPLY)
        self.assertIn("--pull never --no-build --force-recreate --no-deps web", REMOTE_APPLY)
        self.assertIn("Sign in or create an account.", REMOTE_APPLY)
        self.assertIn("Sign in with email", REMOTE_APPLY)
        self.assertIn("Already registered? Sign in", REMOTE_APPLY)
        self.assertIn("/^([a-z]{4,}?)(s|ing|ion)$/", REMOTE_APPLY)
        self.assertNotIn('b"Sign in or create account"', REMOTE_APPLY)
        self.assertIn("quizfromnotes.com:443:127.0.0.1", REMOTE_APPLY)
        self.assertIn('verify_https "$asset"', REMOTE_APPLY)
        self.assertIn("for _ in $(seq 1 30)", REMOTE_APPLY)
        self.assertIn('frontend_matches "assets/$asset" "assets/$asset"', REMOTE_APPLY)
        self.assertNotIn("route53", REMOTE_APPLY.lower())
        self.assertNotIn("generation_policy", REMOTE_APPLY)
        self.assertNotIn("OPENAI_API_KEY", REMOTE_APPLY)
        self.assertNotIn("systemctl enable", REMOTE_APPLY)
        self.assertNotIn("systemctl disable", REMOTE_APPLY)


class ControllerTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        folder = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.report = folder / "summary.json"
        archive = folder / "frontend.tar.gz"
        archive.write_bytes(b"synthetic archive")
        stack.enter_context(patch.object(hotfix, "RESULT", self.report))
        public = folder / "public.json"
        public.write_text(json.dumps({"auth_origin":ORIGIN}))
        stack.enter_context(patch.object(sys, "argv", ["frontend_hotfix.py", str(archive), "1"*64, "pins", str(public)]))
        stack.enter_context(patch.dict(os.environ, {
            "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_RUN_ATTEMPT": "1",
            "GITHUB_REF": "refs/heads/main", "GITHUB_REPOSITORY": "hamed-vasheghani/QuizForge-AI",
            "GITHUB_REPOSITORY_ID": "1307099196", "GITHUB_ACTOR_ID": "148009407",
            "GITHUB_ACTOR": "hamed-vasheghani", "GITHUB_TRIGGERING_ACTOR": "hamed-vasheghani",
            "FRONTEND_GRADING_CONFIRMATION": "deploy-period-grading",
            "LIGHTSAIL_ADMIN_IPV4_CIDR": "192.0.2.9/32",
        }, clear=True))
        self.sdk = stack.enter_context(patch.object(hotfix, "boto3"))
        self.client = self.sdk.client.return_value
        self.client.get_instance.return_value = {"instance":{
            "blueprintId":"ubuntu_24_04", "bundleId":"small_3_0", "isStaticIp":True,
            "publicIpAddress":"192.0.2.88", "state":{"name":"running"}}}
        self.client.get_static_ip.return_value = {"staticIp":{
            "attachedTo":hotfix.INSTANCE_NAME, "ipAddress":"192.0.2.88"}}
        self.client.get_instance_access_details.return_value = {"accessDetails":{
            "username":"ubuntu", "privateKey":"synthetic_private", "certKey":"synthetic_cert"}}
        self.ports = self.client.get_instance_port_states
        base = [{"fromPort":p,"toPort":p,"protocol":"tcp","cidrs":[cidr]}
                for p,cidr in ((22, "192.0.2.9/32"), (80, "0.0.0.0/0"), (443, "0.0.0.0/0"))]
        self.baseline = {"portStates":base}
        self.opened = {"portStates":[dict(base[0],cidrs=["192.0.2.9/32","192.0.2.10/32"]), *base[1:]]}
        self.ports.side_effect = [self.baseline, self.opened, self.baseline]
        stack.enter_context(patch.object(hotfix, "load_pins", return_value={"synthetic pin"}))
        self.scan = stack.enter_context(patch.object(hotfix, "scan_host", return_value="synthetic host"))
        self.runner = stack.enter_context(patch.object(hotfix, "runner_ipv4", return_value="192.0.2.10"))
        result = {key:True for key in (
            "frontend_tree_verified", "cognito_ui_marker_verified", "grading_javascript_verified",
            "web_container_recreated", "frontend_https_verified", "api_health_verified", "public_service_remains_active")}
        self.command = stack.enter_context(patch.object(hotfix.subprocess, "run",
                                                        return_value=Mock(stdout="QF_RESULT="+json.dumps(result))))

    def test_owner_and_confirmation_required_before_cloud(self):
        for name, bad in (("GITHUB_EVENT_NAME","pull_request"), ("GITHUB_RUN_ATTEMPT","2"),
                          ("GITHUB_REF","refs/heads/untrusted"), ("GITHUB_REPOSITORY_ID","123"),
                          ("GITHUB_ACTOR","guest"), ("GITHUB_ACTOR_ID","123"), ("GITHUB_TRIGGERING_ACTOR","guest"),
                          ("FRONTEND_GRADING_CONFIRMATION","deploy-function-grading"),
                          ("FRONTEND_GRADING_CONFIRMATION","")):
            with self.subTest(name=name), patch.dict(os.environ, {name:bad}):
                self.assertEqual(hotfix.main(), 1)
        self.sdk.client.assert_not_called()
        self.command.assert_not_called()

    def test_owner_dispatch_has_strict_host_pin_and_restored_firewall(self):
        self.assertEqual(hotfix.main(), 0)
        self.scan.assert_called_once_with("192.0.2.88", {"synthetic pin"})
        opening = self.client.open_instance_public_ports.call_args
        self.assertEqual(opening.kwargs["portInfo"]["cidrs"], ["192.0.2.10/32"])
        self.assertEqual(opening, self.client.close_instance_public_ports.call_args)
        upload, deploy = self.command.call_args_list
        self.assertEqual(upload.args[0][0], "scp")
        self.assertEqual(deploy.args[0][0], "ssh")
        self.assertIn("StrictHostKeyChecking=yes", deploy.args[0])
        self.assertEqual(deploy.args[0][-8:-3], ["sudo", "-n", "bash", "-s", "--"])
        self.assertEqual(deploy.args[0][-1], hotfix.proxy_digest(ORIGIN))
        self.assertEqual(deploy.kwargs["input"], REMOTE_APPLY)
        self.assertFalse(Path(deploy.args[0][2]).exists())
        self.assertTrue(json.loads(self.report.read_text())["baseline_firewall_restored"])
        self.assertNotIn("synthetic_private", self.report.read_text())

    def test_never_close_existing_admin_ssh(self):
        self.runner.return_value = "192.0.2.9"
        self.assertEqual(hotfix.main(), 1)
        self.client.open_instance_public_ports.assert_not_called()
        self.client.close_instance_public_ports.assert_not_called()

    def test_interrupted_upload_closes_temporary_rule(self):
        self.command.side_effect = InterruptedError()
        self.assertEqual(hotfix.main(), 1)
        self.client.close_instance_public_ports.assert_called_once()
        self.assertTrue(json.loads(self.report.read_text())["baseline_firewall_restored"])

    def check_remote_cleanup(self):
        commands = self.command.call_args_list
        uploaded = commands[0].args[0][-1].split(":", 1)[1]
        self.assertRegex(uploaded, r"^/tmp/quizforge-frontend-hotfix-[0-9a-f]{32}\.tar\.gz$")
        cleanup = commands[-1]
        self.assertEqual(cleanup.args[0][0], "ssh")
        self.assertIn("StrictHostKeyChecking=yes", cleanup.args[0])
        self.assertEqual(cleanup.args[0][-5:], ["ubuntu@192.0.2.88", "rm", "-f", "--", uploaded])
        self.assertNotIn("sudo", cleanup.args[0])
        self.assertLessEqual(cleanup.kwargs["timeout"], 20)
        self.assertEqual(cleanup.kwargs["stdin"], subprocess.DEVNULL)
        self.client.close_instance_public_ports.assert_called_once()
        report = json.loads(self.report.read_text())
        self.assertTrue(report["baseline_firewall_restored"])
        self.assertEqual(report["result"], "hotfix_failed")
        return report

    def test_failed_scp_removes_only_the_random_archive(self):
        self.command.side_effect = [subprocess.CalledProcessError(1, "scp"), Mock()]
        self.assertEqual(hotfix.main(), 1)
        report = self.check_remote_cleanup()
        self.assertTrue(report["archive_cleanup_verified"])
        self.assertFalse(report["frontend_replacement_attempted"])
        self.assertEqual(self.command.call_count, 2)

    def test_failed_ssh_and_cleanup_preserve_original_failure_and_close_firewall(self):
        self.command.side_effect = [
            Mock(), subprocess.CalledProcessError(34, "ssh", output="QF_PEER_DRIFT=1\n"),
            subprocess.TimeoutExpired("ssh", 20),
        ]
        self.assertEqual(hotfix.main(), 1)
        report = self.check_remote_cleanup()
        self.assertFalse(report["archive_cleanup_verified"])
        self.assertTrue(report["peer_drift_detected"])
        self.assertEqual(report["error_code"], "REMOTE_FRONTEND_PEER_DRIFT")
        self.assertEqual(self.command.call_count, 3)

    def test_peer_drift_and_rollback_failure_both_reported(self):
        self.command.side_effect = [
            Mock(), subprocess.CalledProcessError(71, "ssh", output="QF_PEER_DRIFT=1\n"), Mock(),
        ]
        self.assertEqual(hotfix.main(), 1)
        report = self.check_remote_cleanup()
        self.assertTrue(report["archive_cleanup_verified"])
        self.assertTrue(report["peer_drift_detected"])
        self.assertEqual(report["error_code"], "REMOTE_FRONTEND_ROLLBACK_FAILED")

    def test_unverified_cleanup_or_unexpected_firewall_fails(self):
        self.ports.side_effect = [self.baseline, self.opened, self.opened]
        self.assertEqual(hotfix.main(), 1)
        self.assertFalse(json.loads(self.report.read_text())["baseline_firewall_restored"])
        self.command.reset_mock()
        self.ports.side_effect = [self.baseline, self.baseline, self.baseline]
        self.assertEqual(hotfix.main(), 1)
        self.command.assert_not_called()


@unittest.skipUnless(sys.platform == "linux", "Exercises the Linux host script in a temporary directory")
class FrontendSwapTests(unittest.TestCase):
    # Only filesystem operations inside the fixture run for real. Replace all
    # service, ownership, network and delay commands before sourcing the script.
    STUBS = r"""
    systemctl() { :; }
    chown() { :; }
    sleep() { :; }
    curl() {
      [ "$fault" != https-rollback ] || return 1
      case "${!#}" in
        https://api.quizfromnotes.com/api/health)
          if [ "$fault" = api-outage ]; then return 1; fi
          if [ "$fault" = peer-drift ]; then touch drifted; fi
          printf 200 ;;
        https://quizfromnotes.com/)
          if [ "$(cat "$live/index.html")" = original ]; then touch original-verified; fi
          cat "$live/index.html" ;;
        https://quizfromnotes.com/assets/grading-123.js)
          if [ "$fault" = stale-asset ]; then cat "$live/index.html"; else cat "$live/assets/grading-123.js"; fi ;;
        *) return 1 ;;
      esac
    }
    docker() {
      if [ "$1" = image ]; then
        printf 'sha256:%064d\n' 8
      elif [ "$1" = inspect ]; then
        case "$3" in
          '{{.Config.Image}}') echo "$web_image" ;;
          '{{.Config.User}}') echo "10001:10001" ;;
          '{{json .Config.Entrypoint}} {{json .Config.Cmd}}') printf 'sha256:%064d\n' 8 ;;
          '{{json .Mounts}}')
            local data="$PWD/caddy-data" config_dir="$PWD/caddy-config" data_rw=true config_rw=true
            if [ "$fault" = data-ro ]; then data_rw=false; fi
            if [ "$fault" = config-ro ]; then config_rw=false; fi
            if [ "$fault" = data-drift ]; then data="$PWD/caddy-config"; fi
            if [ "$fault" = config-drift ]; then config_dir="$PWD/caddy-data"; fi
            printf '[{"Type":"bind","Source":"%s","Destination":"/srv","RW":%s},{"Type":"bind","Source":"%s","Destination":"/etc/caddy/Caddyfile","RW":false},{"Type":"bind","Source":"%s","Destination":"/data","RW":%s},{"Type":"bind","Source":"%s","Destination":"/config","RW":%s}]\n' \
              "$live" "$([ "$fault" = writable ] && echo true || echo false)" "$release/Caddyfile" \
              "$(readlink -e "$data")" "$data_rw" "$(readlink -e "$config_dir")" "$config_rw" ;;
          '{{.Image}}') printf 'sha256:%064d\n' 8 ;;
          '{{.Id}}') if [ -e restarted ]; then sha256sum restarted | cut -d' ' -f1; else printf '%064d\n' 1; fi ;;
          '{{.State.Status}}') echo running ;;
          *) return 1 ;;
        esac
      elif [ "$1" = compose ] && [ "$4" = ps ]; then
        if [ -e drifted ]; then printf '%064d\n' 1 2 3 4 6; else printf '%064d\n' 1 2 3 4 5; fi
      elif [ "$1" = compose ] && [ "$4" = up ]; then
        [ "$*" = "compose -f $compose up -d --pull never --no-build --force-recreate --no-deps web" ] || return 1
        cat "$live/index.html" >> restarted
        [ "$fault" != restart ] || return 1
        if [ "$fault" = https-rollback ]; then
          same_directory "$live" "$stage_id" || return 1
          stat -c '%d:%i' -- "$live" > mounted
        fi
        if [ "$fault" = candidate-start ] && same_directory "$live" "$stage_id"; then
          return 1
        fi
      else
        return 1
      fi
    }
    mv() {
      if [ "$3" = "$stage" ] && [ "$fault" != success ] &&
          [ "$fault" != candidate-start ] && [ "$fault" != https-rollback ] && [ "$fault" != stale-asset ] &&
          [ "$fault" != peer-drift ] && [ "$fault" != api-outage ]; then
        if [ "$fault" = conflict ]; then
          mkdir "$live"
          echo unrelated > "$live/index.html"
        fi
        return 42
      fi
      if [ "$3" = "$backup" ] && [ "$fault" = no-restore ]; then
        return 0  # A no-clobber move can report success without restoring.
      fi
      command mv "$@"
    }
    fault="$4"
    """

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.live = self.root / "frontend"
        self.live.mkdir()
        (self.root / "caddy-data").mkdir()
        (self.root / "caddy-config").mkdir()
        (self.live / "index.html").write_text("original\n")
        self.original = self.live.stat().st_ino
        self.sha = "84460039f45557c48cec0baf79e9e961ab96af23"
        release = self.root / "releases" / self.sha
        release.mkdir(parents=True)
        (self.root / "current").symlink_to(release)
        template = Path(__file__).with_name("Caddyfile").read_text()
        (release / "Caddyfile").write_text(template.replace("__AUTH_ORIGIN__", ORIGIN))
        self.lock = self.root / ".openai-key-rotation.lock"
        self.lock.touch(mode=0o600)
        self.compose = release / "compose.json"
        # Synthetic render fixture with deployment-specific IDs excluded.
        services = {name: {} for name in ("api", "identity", "db", "guard", "redis", "notifier")}
        services["web"] = {
            "image": "123456789012.dkr.ecr.ca-central-1.amazonaws.com/quizforge-api@"
                     "sha256:ca2cd1d91bcbac3b68e714215eef45f038c2fca07d04822f269b64558749fae4",
            "user": "10001:10001", "read_only": True, "restart": "unless-stopped",
            "init": True, "cap_drop": ["ALL"], "security_opt": ["no-new-privileges:true"],
            "pids_limit": 96, "mem_limit": "64m", "memswap_limit": "64m", "cgroup_parent": "quizforge.slice",
            "tmpfs": ["/tmp:size=32m,mode=1777,noexec,nosuid,nodev"],
            "logging": {"driver": "local", "options": {"max-size": "5m", "max-file": "2"}},
            "ports": ["80:8080", "443:8443"], "environment": {"XDG_DATA_HOME": "/data", "XDG_CONFIG_HOME": "/config"},
            "volumes": ["./Caddyfile:/etc/caddy/Caddyfile:ro", f"{self.live}:/srv:ro",
                        f"{self.root}/caddy-data:/data", f"{self.root}/caddy-config:/config"],
            "depends_on": {name: {"condition":"service_healthy"} for name in ("api", "identity")},
        }
        self.compose.write_text(json.dumps({"name":"quizforge-production", "services":services}))
        for name in ("launch-approved", "database-initialized"):
            (self.root / name).touch()
        (self.root / "assets").mkdir()
        (self.root / "index.html").write_text('<script src="/assets/grading-123.js"></script>\n')
        self.auth = self.root / "assets/auth-123.js"
        self.auth.write_text('["Sign in or create an account.", "Sign in with email", "Already registered? Sign in"]')
        self.grading = self.root / "assets/grading-123.js"
        self.previous_grader = "const form = /^([a-z]{4,}?)(s|ing|ion)$/; const alias = 'protection of the body'"
        self.grading.write_text(self.previous_grader + r"; const period = /[a-zA-Z]{3}\.$/")
        self.package()

    def package(self):
        tree = hashlib.sha256()
        files = sorted([self.root / "index.html", *self.root.glob("assets/*")])
        with tarfile.open(self.root / "candidate.tar.gz", "w:gz") as archive:
            for candidate in files:
                rel = candidate.relative_to(self.root).as_posix()
                tree.update(rel.encode() + b"\0")
                tree.update(hashlib.sha256(candidate.read_bytes()).digest())
                archive.add(candidate, arcname=rel)
        self.tree = tree.hexdigest()
        self.backup = self.root / f".frontend-rollback-{self.tree}"

    def promoted_layout(self):
        sha = self.sha
        snapshot = self.root / "frontends" / sha
        snapshot.parent.mkdir()
        self.live.rename(snapshot)
        self.live.symlink_to(snapshot)
        return snapshot

    def apply(self, fault, expected_code):
        script = REMOTE_APPLY.replace("/opt/quizforge/", f"{self.root}/").replace("/etc/quizforge/", "./")
        script = script.replace("/var/lib/quizforge/", f"{self.root}/")
        self.assertNotIn("/opt/", script)
        self.assertNotIn("/etc/quizforge/", script)
        result = subprocess.run(
            ["bash", "-s", "--", "candidate.tar.gz", self.tree, hotfix.proxy_digest(ORIGIN), fault],
            input=self.STUBS + script, text=True, cwd=self.root, env={"PATH": os.environ["PATH"]},
            capture_output=True, timeout=15,
        )
        self.assertEqual(result.returncode, expected_code, result.stderr)
        self.assertEqual("QF_RESULT=" in result.stdout, expected_code == 0)
        self.assertEqual("QF_PEER_DRIFT=1" in result.stdout, fault == "peer-drift")
        stage = self.root / f".frontend-hotfix-{self.tree}"
        if fault == "https-rollback":
            mounted = (self.root / "mounted").read_text().strip()
            self.assertEqual(f"{stage.stat().st_dev}:{stage.stat().st_ino}", mounted)
            self.assertEqual((stage / "index.html").read_bytes(), (self.root / "index.html").read_bytes())
        else:
            self.assertFalse(stage.exists())

    def test_shared_host_lock_rejects_overlapping_operations(self):
        with self.lock.open("rb") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            self.apply("success", 32)
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertFalse((self.root / "restarted").exists())

    def test_proxy_drift_stops_before_switching_frontend(self):
        (self.compose.parent / "Caddyfile").write_text("different route")
        self.apply("success", 33)
        self.assertFalse((self.root / "restarted").exists())

    def test_writable_live_mount_stops_before_restart(self):
        self.apply("writable", 1)
        self.assertFalse((self.root / "restarted").exists())

    def test_promoted_link_becomes_directory_without_mutating_snapshot(self):
        snapshot = self.promoted_layout()
        self.apply("success", 0)
        self.assertFalse(self.live.is_symlink())
        self.assertEqual((self.live / "index.html").read_bytes(), (self.root / "index.html").read_bytes())
        self.assertEqual((snapshot / "index.html").read_text(), "original\n")
        self.assertFalse(self.backup.is_symlink())

    def test_failure_restores_exact_promoted_link(self):
        snapshot = self.promoted_layout()
        inode = self.live.lstat().st_ino
        self.apply("second-move", 42)
        self.assertEqual(self.live.lstat().st_ino, inode)
        self.assertEqual(self.live.readlink(), snapshot)
        self.assertEqual((snapshot / "index.html").read_text(), "original\n")
        self.assertEqual((self.root / "restarted").read_text(), "original\n")

    def test_invalid_promoted_links_are_rejected_before_swap(self):
        snapshot = self.promoted_layout()
        unrelated = self.root / "frontends" / ("b" * 40)
        unrelated.mkdir()
        (unrelated / "index.html").write_text("unrelated\n")
        for target in (unrelated, self.root / "missing", snapshot.relative_to(self.root)):
            with self.subTest(target=target):
                self.live.unlink()
                self.live.symlink_to(target)
                self.apply("success", 1)
                self.assertEqual(self.live.readlink(), target)
                self.assertFalse((self.root / "restarted").exists())
                self.assertEqual((unrelated / "index.html").read_text(), "unrelated\n")

    def test_failed_https_and_rollback_restart_preserve_mounted_candidate(self):
        snapshot = self.promoted_layout()
        self.apply("https-rollback", 71)
        self.assertEqual(self.live.readlink(), snapshot)
        self.assertEqual((self.root / "restarted").read_text(),
                         (self.root / "index.html").read_text() + "original\n")

    def test_second_move_failure_restores_original_before_restart(self):
        self.apply("second-move", 42)
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertEqual((self.root / "restarted").read_text(), "original\n")
        self.assertFalse(self.backup.exists())

    def test_unrelated_directory_is_preserved_alongside_backup(self):
        self.apply("conflict", 71)
        self.assertEqual((self.live / "index.html").read_text(), "unrelated\n")
        self.assertEqual(self.backup.stat().st_ino, self.original)
        self.assertFalse((self.root / "restarted").exists())

    def test_rollback_checks_that_the_original_really_moved(self):
        self.apply("no-restore", 71)
        self.assertFalse(self.live.exists())
        self.assertEqual(self.backup.stat().st_ino, self.original)
        self.assertFalse((self.root / "restarted").exists())

    def test_rollback_restart_failure_is_reported(self):
        self.apply("restart", 71)
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertEqual((self.root / "restarted").read_text(), "original\n")

    def test_candidate_restart_failure_also_restores_original(self):
        self.apply("candidate-start", 1)
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertEqual((self.root / "restarted").read_text(),
                         (self.root / "index.html").read_text() + "original\n")

    def test_obsolete_auth_build_rejected_before_swap(self):
        self.auth.write_text("Continue to your existing account\nNew here? Start with a fresh account")
        self.package()
        self.apply("success", 1)
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertFalse((self.root / "restarted").exists())

    def test_previous_function_grader_rejected_in_rehearsal_and_before_swap(self):
        self.grading.with_suffix(".js.map").write_text(self.grading.read_text())
        self.grading.write_text(self.previous_grader)
        self.package()
        rehearsal = subprocess.run([sys.executable, "-I", "-c", hotfix.ASSET_CHECK, str(self.root)],
                                   capture_output=True, timeout=5)
        self.assertNotEqual(rehearsal.returncode, 0)
        self.assertIn(b"period-grading code missing", rehearsal.stderr)
        self.apply("success", 1)
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertFalse((self.root / "restarted").exists())

    def test_grading_marker_in_html_or_map_only_rejected_before_swap(self):
        (self.root / "index.html").write_text(self.grading.read_text())
        self.grading.rename(self.grading.with_suffix(".js.map"))
        self.package()
        self.apply("success", 1)
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertFalse((self.root / "restarted").exists())

    def test_missing_or_unsafe_web_bind_is_rejected(self):
        stack = json.loads(self.compose.read_text())
        stack["services"]["web"]["volumes"][1] = f"{self.live}:/srv:rw"
        self.compose.write_text(json.dumps(stack))
        self.apply("success", 1)
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertFalse((self.root / "restarted").exists())

    def test_stale_served_javascript_forces_checked_rollback(self):
        self.apply("stale-asset", 1)
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertEqual((self.root / "restarted").read_text(),
                         (self.root / "index.html").read_text() + "original\n")

    def test_drift_in_either_writable_mount_stops_before_swap(self):
        for fault in ("data-ro", "config-ro", "data-drift", "config-drift"):
            with self.subTest(fault=fault):
                self.package()
                self.apply(fault, 1)
                self.assertEqual(self.live.stat().st_ino, self.original)
                self.assertFalse((self.root / "restarted").exists())

    def test_canonical_mount_source_may_resolve_through_symlink(self):
        data = self.root / "caddy-data"
        data.rename(self.root / "real-data")
        data.symlink_to(self.root / "real-data")
        self.apply("success", 0)

    def test_peer_change_during_candidate_verification_allows_ui_recovery(self):
        self.apply("peer-drift", 34)
        self.assertTrue((self.root / "drifted").exists())
        self.assertTrue((self.root / "original-verified").exists())
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertEqual((self.root / "restarted").read_text(),
                         (self.root / "index.html").read_text() + "original\n")

    def test_api_outage_fails_apply_but_still_verifies_restored_ui(self):
        self.apply("api-outage", 1)
        self.assertTrue((self.root / "original-verified").exists())
        self.assertEqual(self.live.stat().st_ino, self.original)
        self.assertEqual((self.root / "restarted").read_text(),
                         (self.root / "index.html").read_text() + "original\n")

    def test_success_restarts_only_the_candidate(self):
        self.apply("success", 0)
        self.assertEqual((self.root / "restarted").read_text(), (self.root / "index.html").read_text())
        self.assertFalse(self.backup.exists())


if __name__ == "__main__":
    unittest.main()
