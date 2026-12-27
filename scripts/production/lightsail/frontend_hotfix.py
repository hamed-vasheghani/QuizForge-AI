"""Atomically replace the live static frontend with the pinned application candidate.

This is a bounded corrective deployment for the already-running permanent
Lightsail host. It changes only /opt/quizforge/frontend and recreates only the
Caddy web container. Backend images, database state, DNS, systemd enablement and
AI policy are not changed. Any failed verification restores the previous
frontend and recreates Caddy against that rollback directory.
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import signal
import subprocess
import tempfile
from typing import Any, Mapping

try:
    import boto3
    from botocore.exceptions import ClientError
except ModuleNotFoundError:
    boto3 = None

    class ClientError(Exception):
        response: dict[str, Any] = {}

from scripts.production.lightsail.manual_dispatch import require_manual_dispatch
from scripts.production.lightsail.host_control import (
    INSTANCE_NAME,
    STATIC_IP_NAME,
    baseline_ports,
    normalized_ports,
    load_pins,
    scan_host,
    runner_ipv4,
    ssh_command,
    scp_command,
)

REGION = "ca-central-1"
RESULT = Path("lightsail-frontend-hotfix-results/summary.json")
TREE_RE = re.compile(r"^[a-f0-9]{64}$")

# Run the identical, isolated check on the synthetic build and on the
# verified release tree. The returned grading chunk is checked over HTTPS.
ASSET_CHECK = r"""import re, sys
from pathlib import Path
root = Path(sys.argv[1])
# Markers must be present in production JavaScript served under /assets,
# never in tests, sourcemaps, a stray text file, or the HTML shell.
required = {b"Sign in or create an account.", b"Sign in with email", b"Already registered? Sign in",
            b"/^([a-z]{4,}?)(s|ing|ion)$/"}
grading = (b"protection of the body", rb"/[a-zA-Z]{3}\.$/")
asset = None
for path in sorted((root / "assets").glob("*.js")):
    if not re.fullmatch(r"[A-Za-z0-9_.-]+\.js", path.name) or path.stat().st_size > 8*1024*1024:
        continue
    code = path.read_bytes()
    required = {marker for marker in required if marker not in code}
    if all(marker in code for marker in grading):
        asset = path.name
if required or not asset:
    raise ValueError("Production authentication or period-grading code missing")
print(asset)
"""

REMOTE_APPLY = r"""set -euo pipefail
archive="$1"
expected="$2"
compose=/opt/quizforge/current/compose.json
live=/opt/quizforge/frontend
stage="/opt/quizforge/.frontend-hotfix-$expected"
backup="/opt/quizforge/.frontend-rollback-$expected"
swap_started=0
candidate_started=0
peer_drift=0
original_target=

absent() {
  [ ! -e "$1" ] && [ ! -L "$1" ]
}

same_directory() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c '%d:%i' -- "$1")" = "$2" ]
}

same_entry() {
  if [ "$2" = "$original_id" ] && [ -n "$original_target" ]; then
    # Check both the promoted link itself and its original canonical target.
    [ -L "$1" ] && [ "$(stat -c '%d:%i' -- "$1")" = "$original_id" ] &&
      [ "$(readlink -- "$1")" = "$original_target" ] &&
      [ "$(readlink -e -- "$1")" = "$original_target" ] &&
      same_directory "$original_target" "$target_id" &&
      [ "$(readlink -e -- "/opt/quizforge/current")" = "$release" ]
  else
    same_directory "$1" "$2"
  fi
}

move_directory() {
  # Never nest or overwrite a directory if another process claimed the target.
  same_entry "$1" "$3" && absent "$2" &&
    mv -nT -- "$1" "$2" && absent "$1" && same_entry "$2" "$3"
}

case "$expected" in *[!0-9a-f]*|'') exit 31;; esac
test "$(printf %s "$expected" | wc -c)" -eq 64
test -s "$archive"
test -f "$archive"
test ! -L "$archive"
archive_id="$(stat -c '%d:%i' -- "$archive")"
remove_archive() {
  if [ "$(stat -c '%d:%i' -- "$archive")" = "$archive_id" ]; then
    rm -f -- "$archive"
  fi
}
trap remove_archive EXIT
# Share the already provisioned per-host lock with the model gateway and
# credential rotation transactions, including during a possible rollback.
lock=/etc/quizforge/.openai-key-rotation.lock
test -f "$lock" && test ! -L "$lock" || exit 32
test "$(stat -c '%u:%g:%a:%h' -- "$lock")" = "$EUID:$(id -g):600:1" || exit 32
exec 9<"$lock"
flock -n 9 || exit 32
test "$lock" -ef "/proc/$$/fd/9" || exit 32
test -s "$compose"
test -f /etc/quizforge/launch-approved
test -f /etc/quizforge/database-initialized
systemctl is-active --quiet quizforge.service
systemctl is-enabled --quiet quizforge.service
# Pin the already-running release and its rendered Caddy service. The release
# may own a frontend symlink or a separate frontend directory after a hotfix.
current=/opt/quizforge/current
release=/opt/quizforge/releases/84460039f45557c48cec0baf79e9e961ab96af23
test -L "$current"
test "$(readlink -- "$current")" = "$release"
test "$(readlink -e -- "$current")" = "$release"
test ! -L "$compose"
test ! -L "$release/Caddyfile"
test -s "$release/Caddyfile"
test "$(sha256sum -- "$release/Caddyfile" | cut -d' ' -f1)" = "$3" || exit 33
config="$(sha256sum -- "$compose" "$release/Caddyfile")"
web_image="$(python3 - "$compose" <<'PY'
import json, re, sys
from pathlib import Path

def unique(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("Duplicate Compose property")
    return data

stack = json.loads(Path(sys.argv[1]).read_bytes(), object_pairs_hook=unique)
services = stack["services"]
if (set(stack) != {"name", "services"} or stack["name"] != "quizforge-production"
        or set(services) != {"api", "guard", "db", "redis", "identity", "notifier", "web"}):
    raise ValueError("Unexpected production topology")
web = services["web"]
digest = "sha256:ca2cd1d91bcbac3b68e714215eef45f038c2fca07d04822f269b64558749fae4"
if not re.fullmatch(r"[0-9]{12}\.dkr\.ecr\.ca-central-1\.amazonaws\.com/quizforge-api@" + digest, web["image"]):
    raise ValueError("Unrecognized web image")
expected = {
    "image":web["image"], "user":"10001:10001", "read_only":True, "restart":"unless-stopped",
    "init":True, "cap_drop":["ALL"], "security_opt":["no-new-privileges:true"],
    "pids_limit":96, "mem_limit":"64m", "memswap_limit":"64m", "cgroup_parent":"quizforge.slice",
    "tmpfs":["/tmp:size=32m,mode=1777,noexec,nosuid,nodev"],
    "logging":{"driver":"local","options":{"max-size":"5m","max-file":"2"}},
    "ports":["80:8080","443:8443"], "environment":{"XDG_DATA_HOME":"/data","XDG_CONFIG_HOME":"/config"},
    "volumes":["./Caddyfile:/etc/caddy/Caddyfile:ro","/opt/quizforge/frontend:/srv:ro",
               "/var/lib/quizforge/caddy-data:/data","/var/lib/quizforge/caddy-config:/config"],
    "depends_on":{name:{"condition":"service_healthy"} for name in ("api","identity")},
}
if json.dumps(web, sort_keys=True) != json.dumps(expected, sort_keys=True):
    raise ValueError("Unexpected web service configuration")
print(web["image"])
PY
)"
web=quizforge-production-web-1
image_id="$(docker image inspect --format '{{.Id}}' "$web_image")"
[[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]]
check_web() {
  [ "$(docker inspect --format '{{.Config.Image}}' "$web")" = "$web_image" ] &&
    [ "$(docker inspect --format '{{.Image}}' "$web")" = "$image_id" ] &&
    [ "$(docker inspect --format '{{.State.Status}}' "$web")" = running ] &&
    [ "$(docker inspect --format '{{.Config.User}}' "$web")" = 10001:10001 ] &&
    [ "$(docker inspect --format '{{json .Config.Entrypoint}} {{json .Config.Cmd}}' "$web")" = \
      "$(docker image inspect --format '{{json .Config.Entrypoint}} {{json .Config.Cmd}}' "$web_image")" ] &&
    python3 - "$live" "$release/Caddyfile" "$(docker inspect --format '{{json .Mounts}}' "$web")" <<'PY'
import json, sys
from pathlib import Path
items = json.loads(sys.argv[3])
mounts = {m["Destination"]:m for m in items}
if len(mounts) != len(items):
    raise ValueError("Ambiguous web mount")
for destination, source, writable in (
    ("/srv", sys.argv[1], False),
    ("/etc/caddy/Caddyfile", sys.argv[2], False),
    ("/data", "/var/lib/quizforge/caddy-data", True),
    ("/config", "/var/lib/quizforge/caddy-config", True),
):
    mount = mounts[destination]
    if (mount["Type"] != "bind" or mount["RW"] is not writable
            or (writable and not Path(source).is_dir())
            or not Path(mount["Source"]).samefile(source)):
        raise ValueError("Unexpected live web mount")
PY
}
peer_ids() {
  docker compose -f "$compose" ps --status running -q api guard identity db redis | sort -u
}
check_release() {
  [ "$(readlink -e -- "$current")" = "$release" ] && [ ! -L "$compose" ] &&
    [ "$(sha256sum -- "$compose" "$release/Caddyfile")" = "$config" ] &&
    [ "$(docker image inspect --format '{{.Id}}' "$web_image")" = "$image_id" ]
}
# A changed backend stops the candidate. It must not prevent restoration
# of the old UI against the same pinned Caddy configuration and image.
check_peers() {
  local observed
  if ! observed="$(peer_ids)" || [ "$observed" != "$peers" ]; then
    peer_drift=1
    return 34
  fi
}
check_web
previous_web="$(docker inspect --format '{{.Id}}' "$web")"
[[ "$previous_web" =~ ^[0-9a-f]{64}$ ]]
peers="$(peer_ids)"
test "$(printf '%s\n' "$peers" | grep -Ec '^[a-f0-9]{64}$')" -eq 5
test -d "$live"
original_id="$(stat -c '%d:%i' -- "$live")"
if [ -L "$live" ]; then
  # Promotion links both paths to the same release. Never move the snapshot.
  sha="${release##*/}"
  original_target="/opt/quizforge/frontends/$sha"
  target_id="$(stat -c '%d:%i' -- "$original_target")"
  same_entry "$live" "$original_id"
fi
test ! -L "$live/index.html"
test -s "$live/index.html"
absent "$backup"
mkdir -m 0755 -- "$stage"
stage_id="$(stat -c '%d:%i' -- "$stage")"

restart_web() {
  local mode="$1"
  check_release || return 1
  if [ "$mode" = apply ]; then check_peers || return 34; fi
  docker compose -f "$compose" up -d --pull never --no-build --force-recreate --no-deps web >/dev/null || return 1
  for _ in $(seq 1 30); do
    state="$(docker inspect --format '{{.State.Status}}' quizforge-production-web-1 2>/dev/null || true)"
    [ "$state" = running ] && break
    sleep 1
  done
  local new_web
  new_web="$(docker inspect --format '{{.Id}}' "$web")" || return 1
  [[ "$new_web" =~ ^[0-9a-f]{64}$ ]] && [ "$new_web" != "$previous_web" ] &&
    check_web && check_release || return 1
  previous_web="$new_web"
  if [ "$mode" = apply ]; then check_peers || return 34; fi
}

# Compare served bytes as well as status. Caddy can return index.html with
# status 200 for a missing asset. Only request a validated local asset path.
frontend_matches() {
  curl --noproxy '*' --silent --fail --max-time 4 \
    --resolve quizfromnotes.com:443:127.0.0.1 "https://quizfromnotes.com/$1" |
    cmp -s - "$live/$2"
}

verify_https() {
  local asset="$1" deadline=$((SECONDS+60))
  for _ in $(seq 1 30); do
    [ "$SECONDS" -lt "$deadline" ] || break
    if [ -n "$asset" ]; then check_peers || return 34; fi
    if frontend_matches "" index.html; then
      # Rollback must verify the original UI even during an API outage.
      if [ -z "$asset" ]; then
        check_web && check_release
        return $?
      fi
      if frontend_matches "assets/$asset" "assets/$asset" &&
        [ "$(curl --noproxy '*' --silent --fail --max-time 4 --output /dev/null --write-out '%{http_code}' \
            --resolve api.quizfromnotes.com:443:127.0.0.1 https://api.quizfromnotes.com/api/health)" = 200 ]; then
        check_web && check_release || return 1
        check_peers || return 34
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

restore_frontend() {
  # Failure of the first move may have left the original in place.
  same_entry "$live" "$original_id" && return 0
  same_entry "$backup" "$original_id" || return 1
  if ! absent "$live"; then
    move_directory "$live" "$stage" "$stage_id" || return 1
  fi
  move_directory "$backup" "$live" "$original_id" &&
    test -s "$live/index.html" && restart_web rollback && verify_https ""
}

cleanup() {
  status=$?
  if [ "$status" -ne 0 ] && [ "$swap_started" -eq 1 ]; then
    restore_frontend || status=71
    check_peers || { [ "$status" -eq 71 ] || status=34; }
  fi
  if [ "$peer_drift" -eq 1 ]; then echo QF_PEER_DRIFT=1; fi
  # A failed rollback may leave Caddy serving the candidate via a bind mount.
  if { [ "$status" -ne 71 ] || [ "$candidate_started" -eq 0 ]; } && same_directory "$stage" "$stage_id"; then
    rm -rf -- "$stage" || { [ "$status" -ne 0 ] || status=1; }
  fi
  if [ "$status" -eq 0 ] && same_entry "$backup" "$original_id"; then
    if [ -L "$backup" ]; then
      unlink -- "$backup"
    else
      rm -rf -- "$backup"
    fi
  fi
  remove_archive || { [ "$status" -ne 0 ] || status=1; }
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT HUP TERM

python3 - "$archive" "$stage" "$expected" <<'PY'
import hashlib
from pathlib import Path, PurePosixPath
import sys, tarfile

archive=Path(sys.argv[1])
root=Path(sys.argv[2])
expected=sys.argv[3]

with tarfile.open(archive,"r:gz") as handle:
    members=handle.getmembers()
    if not members:
        raise ValueError("empty frontend archive")
    for member in members:
        path=PurePosixPath(member.name)
        if path.is_absolute() or ".." in path.parts or not (member.isfile() or member.isdir()):
            raise ValueError("unsafe frontend archive member")
    handle.extractall(root,filter="data")

index=root/"index.html"
if not index.is_file() or index.stat().st_size <= 0:
    raise ValueError("frontend index missing")

h=hashlib.sha256()
for path in sorted(p for p in root.rglob("*") if p.is_file()):
    rel=path.relative_to(root).as_posix().encode()
    h.update(rel+b"\0")
    h.update(hashlib.sha256(path.read_bytes()).digest())
if h.hexdigest()!=expected:
    raise ValueError("frontend tree digest mismatch")

PY

asset="$(python3 - "$stage" <<'PY'
""" + ASSET_CHECK + r"""PY
)"

chown -R root:root "$stage"
find "$stage" -type d -exec chmod 0755 {} +
find "$stage" -type f -exec chmod 0644 {} +

check_release
check_peers
check_web
test "$(docker inspect --format '{{.Id}}' "$web")" = "$previous_web"
swap_started=1
move_directory "$live" "$backup" "$original_id"
move_directory "$stage" "$live" "$stage_id"
candidate_started=1
restart_web apply

verify_https "$asset"

python3 - <<'PY'
import json
print("QF_RESULT="+json.dumps({
  "frontend_tree_verified":True,
  "cognito_ui_marker_verified":True,
  "grading_javascript_verified":True,
  "web_container_recreated":True,
  "frontend_https_verified":True,
  "api_health_verified":True,
  "public_service_remains_active":True,
},sort_keys=True))
PY
"""


def safe_code(value: Any, fallback: str = "UNKNOWN") -> str:
    text = str(value or "")
    return text if re.fullmatch(r"[A-Za-z0-9._:+~-]{1,120}", text) else fallback


def write_report(report: Mapping[str, Any], forbidden: list[str]) -> None:
    raw = json.dumps(report, indent=2, sort_keys=True) + "\n"
    for value in forbidden:
        if value and value in raw:
            raise ValueError("private value reached frontend-hotfix summary")
    if re.search(r"\b(?:\d{1,3}\.){3}\d{1,3}\b", raw):
        raise ValueError("IP reached frontend-hotfix summary")
    RESULT.parent.mkdir(parents=True, exist_ok=True)
    RESULT.write_text(raw, encoding="utf-8")


def require_frontend_dispatch() -> None:
    require_manual_dispatch()
    if (os.environ.get("GITHUB_ACTOR_ID") != "148009407"
            or os.environ.get("GITHUB_ACTOR") != "hamed-vasheghani"
            or os.environ.get("GITHUB_TRIGGERING_ACTOR") != "hamed-vasheghani"
            or os.environ.get("FRONTEND_GRADING_CONFIRMATION") != "deploy-period-grading"):
        raise ValueError("Owner dispatch and explicit frontend confirmation required")


def proxy_digest(origin: str) -> str:
    if not re.fullmatch(r"https://quizforge-[0-9]{12}\.auth\.ca-central-1\.amazoncognito\.com", origin):
        raise ValueError("Unexpected production authentication origin")
    template = Path(__file__).with_name("Caddyfile").read_text()
    return hashlib.sha256(template.replace("__AUTH_ORIGIN__", origin).encode()).hexdigest()


def main() -> int:
    if len(os.sys.argv) != 5:
        print("usage: frontend_hotfix.py FRONTEND_TAR TREE_SHA256 PINS PUBLIC_CONFIG", file=os.sys.stderr)
        return 2

    archive = Path(os.sys.argv[1])
    tree = os.sys.argv[2]
    pins_path = Path(os.sys.argv[3])
    report: dict[str, Any] = {
        "schema": 1,
        "operation": "lightsail_cognito_frontend_hotfix",
        "result": "hotfix_failed",
        "frontend_replacement_attempted": False,
        "backend_changed": False,
        "database_changed": False,
        "dns_changed": False,
        "ai_policy_changed": False,
        "temporary_ssh_rule_opened": False,
        "temporary_ssh_rule_closed": False,
        "baseline_firewall_restored": False,
    }
    forbidden: list[str] = []
    lightsail = None
    runner = None
    temp = None
    remote_archive = None
    try:
        require_frontend_dispatch()
        caddy = proxy_digest(json.loads(Path(os.sys.argv[4]).read_text())["auth_origin"])
        if boto3 is None:
            raise RuntimeError("AWS SDK missing")
        if not archive.is_file() or archive.stat().st_size <= 0 or not TREE_RE.fullmatch(tree):
            raise ValueError("frontend hotfix input invalid")
        pins = load_pins(pins_path)
        admin = os.environ["LIGHTSAIL_ADMIN_IPV4_CIDR"]
        if ipaddress.IPv4Network(admin).prefixlen != 32:
            raise ValueError("Expected one administrator IPv4 address")

        lightsail = boto3.client("lightsail", region_name=REGION)
        instance = lightsail.get_instance(instanceName=INSTANCE_NAME)["instance"]
        static = lightsail.get_static_ip(staticIpName=STATIC_IP_NAME)["staticIp"]
        ip = str(ipaddress.IPv4Address(static["ipAddress"]))
        if (
            instance.get("blueprintId") != "ubuntu_24_04"
            or instance.get("bundleId") != "small_3_0"
            or instance.get("isStaticIp") is not True
            or static.get("attachedTo") != INSTANCE_NAME
            or instance.get("publicIpAddress") != ip
            or instance.get("state", {}).get("name") != "running"
        ):
            raise ValueError("live instance contract mismatch")
        forbidden.extend([ip, admin])

        before = lightsail.get_instance_port_states(instanceName=INSTANCE_NAME).get("portStates", [])
        if normalized_ports(before) != baseline_ports(admin):
            raise ValueError("baseline firewall mismatch")

        candidate = runner_ipv4()
        if candidate + "/32" == admin:
            raise ValueError("Runner matches existing admin access")
        runner = candidate
        forbidden.append(runner)
        lightsail.open_instance_public_ports(
            instanceName=INSTANCE_NAME,
            portInfo={
                "fromPort": 22,
                "toPort": 22,
                "protocol": "tcp",
                "cidrs": [runner + "/32"],
                "ipv6Cidrs": [],
                "cidrListAliases": [],
            },
        )
        report["temporary_ssh_rule_opened"] = True

        temporary = runner + "/32"
        separate = baseline_ports(admin) | {(22, 22, "tcp", (temporary,), (), ())}
        combined = baseline_ports(admin) - {(22, 22, "tcp", (admin,), (), ())}
        combined.add((22, 22, "tcp", tuple(sorted((admin, temporary))), (), ()))
        opened = lightsail.get_instance_port_states(instanceName=INSTANCE_NAME)["portStates"]
        if normalized_ports(opened) not in (separate, combined):
            raise ValueError("Unexpected temporary firewall rules")
        known = scan_host(ip, pins)
        access = lightsail.get_instance_access_details(instanceName=INSTANCE_NAME, protocol="ssh")["accessDetails"]
        private_key = access.get("privateKey")
        cert_key = access.get("certKey")
        username = access.get("username")
        if username != "ubuntu" or not all(isinstance(v, str) and v for v in (private_key, cert_key)):
            raise ValueError("temporary SSH access incomplete")
        forbidden.extend([private_key, cert_key])

        temp = Path(tempfile.mkdtemp(prefix="quizforge-frontend-hotfix-"))
        temp.chmod(0o700)
        key = temp / "key"
        cert = temp / "key-cert.pub"
        hosts = temp / "known_hosts"
        key.write_text(private_key)
        key.chmod(0o600)
        cert.write_text(cert_key + ("" if cert_key.endswith("\n") else "\n"))
        cert.chmod(0o600)
        hosts.write_text(known)
        hosts.chmod(0o600)

        remote_archive = f"/tmp/quizforge-frontend-hotfix-{secrets.token_hex(16)}.tar.gz"
        subprocess.run(
            scp_command(key, cert, hosts, username, ip, archive, remote_archive),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=120,
            env={"PATH": os.defpath},
            check=True,
        )
        report["frontend_replacement_attempted"] = True
        completed = subprocess.run(
            ssh_command(
                key, cert, hosts, username, ip,
                "sudo", "-n", "bash", "-s", "--", remote_archive, tree, caddy,
            ),
            input=REMOTE_APPLY,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=420,
            env={"PATH": os.defpath},
            check=True,
        )
        values = [
            line.removeprefix("QF_RESULT=")
            for line in completed.stdout.splitlines()
            if line.startswith("QF_RESULT=")
        ]
        if len(values) != 1:
            raise ValueError("unexpected frontend hotfix result")
        state = json.loads(values[0])
        required = (
            "frontend_tree_verified",
            "cognito_ui_marker_verified",
            "grading_javascript_verified",
            "web_container_recreated",
            "frontend_https_verified",
            "api_health_verified",
            "public_service_remains_active",
        )
        if not isinstance(state, dict) or set(state) != set(required) or not all(state[name] is True for name in required):
            raise ValueError("frontend hotfix acceptance incomplete")
        report["acceptance"] = state
        report["result"] = "cognito_frontend_hotfix_verified"
    except ClientError as error:
        report["error_code"] = "AWS_FRONTEND_HOTFIX_FAILED"
        report["aws_error_code"] = safe_code(error.response.get("Error", {}).get("Code"))
    except subprocess.CalledProcessError as error:
        report["error_code"] = "REMOTE_FRONTEND_HOTFIX_FAILED"
        if report["frontend_replacement_attempted"]:
            report["peer_drift_detected"] = error.returncode == 34 or (
                isinstance(error.stdout, str) and "QF_PEER_DRIFT=1" in error.stdout.splitlines()
            )
            if error.returncode == 71:
                report["error_code"] = "REMOTE_FRONTEND_ROLLBACK_FAILED"
            elif report["peer_drift_detected"]:
                report["error_code"] = "REMOTE_FRONTEND_PEER_DRIFT"
        report["remote_return_code"] = error.returncode
    except subprocess.TimeoutExpired:
        report["error_code"] = "FRONTEND_HOTFIX_TIMEOUT"
    except Exception as error:
        report["error_code"] = safe_code(type(error).__name__, "PRIVATE_FRONTEND_HOTFIX_FAILED")
    finally:
        # SCP may leave a partial file, and a failed SSH invocation may never
        # reach trap installation. Use the pinned, unprivileged session only.
        if remote_archive is not None and report["result"] != "cognito_frontend_hotfix_verified":
            try:
                subprocess.run(
                    ssh_command(key, cert, hosts, username, ip, "rm", "-f", "--", remote_archive),
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    timeout=20, env={"PATH": os.defpath}, check=True,
                )
                report["archive_cleanup_verified"] = True
            except BaseException:
                # Keep the original failure and still close the exact SSH rule.
                report["archive_cleanup_verified"] = False
        if lightsail is not None and runner:
            try:
                lightsail.close_instance_public_ports(
                    instanceName=INSTANCE_NAME,
                    portInfo={
                        "fromPort": 22,
                        "toPort": 22,
                        "protocol": "tcp",
                        "cidrs": [runner + "/32"],
                        "ipv6Cidrs": [],
                        "cidrListAliases": [],
                    },
                )
                report["temporary_ssh_rule_closed"] = True
                after = lightsail.get_instance_port_states(instanceName=INSTANCE_NAME).get("portStates", [])
                report["baseline_firewall_restored"] = normalized_ports(after) == baseline_ports(admin)
            except Exception as error:
                report["cleanup_error_code"] = safe_code(type(error).__name__, "PRIVATE_CLEANUP_FAILED")
        if temp:
            for child in temp.iterdir():
                child.unlink(missing_ok=True)
            try:
                temp.rmdir()
            except OSError:
                pass
        if report.get("result") == "cognito_frontend_hotfix_verified" and not report.get("baseline_firewall_restored"):
            report["result"] = "cognito_frontend_hotfix_firewall_cleanup_unverified"
        try:
            write_report(report, forbidden)
            print("Frontend result:", report["result"], "firewall restored:", report["baseline_firewall_restored"],
                  "remote status:", report.get("remote_return_code", "-"))
        except Exception:
            RESULT.unlink(missing_ok=True)

    return 0 if report.get("result") == "cognito_frontend_hotfix_verified" else 1


def stop(_signum, _frame):
    raise InterruptedError()


if __name__ == "__main__":
    for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, stop)
    raise SystemExit(main())
