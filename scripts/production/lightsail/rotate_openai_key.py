"""Trusted manual Lightsail OpenAI credential rotation controller.

Reuses existing temporary SSH access, host-key pins and exact firewall baseline.
The only provider credential is sent on SSH stdin to the standalone root
transaction. All stdout/stderr from remote and cloud operations are suppressed
or reduced to fixed messages; no artifact contains private data.
"""
from __future__ import annotations

import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import sys
import tempfile

try:
    import boto3
except ModuleNotFoundError:
    boto3 = None

from scripts.production.lightsail.host_control import (
    INSTANCE_NAME, STATIC_IP_NAME, baseline_ports, normalized_ports,
    load_pins, runner_ipv4, scan_host, ssh_command,
)
from scripts.production.lightsail.manual_dispatch import require_manual_dispatch
from scripts.production.lightsail.rotate_openai_key_remote import (
    KEY_RE, PREFLIGHT, AUTH_REFUSED, AUTH_UNAVAILABLE, ROLLED_BACK, UNCERTAIN,
)

REGION = "ca-central-1"
CONFIRMATION = "rotate-production-openai-key"
REMOTE = Path(__file__).with_name("rotate_openai_key_remote.py")
RESULTS = {
    0: "Rotation verified: model metadata access and running guard credential match; no model call made.",
    PREFLIGHT: "Rotation refused: unexpected live host, file, or container contract; no confirmed credential change.",
    AUTH_REFUSED: "Replacement key was refused by model metadata endpoint (401, 403, or 404); no credential change.",
    AUTH_UNAVAILABLE: "Model metadata verification unavailable; no credential change.",
    ROLLED_BACK: "Rotation failed; previous credential and running guard were restored.",
    UNCERTAIN: "Rotation or rollback state could not be verified; stop and inspect the production host.",
}


def rotate(key: bytes, pins_path: Path) -> bool:
    if boto3 is None:
        raise RuntimeError("AWS SDK unavailable")
    admin = os.environ["LIGHTSAIL_ADMIN_IPV4_CIDR"]
    pins = load_pins(pins_path)
    script = REMOTE.read_text(encoding="utf-8")
    lightsail = boto3.client("lightsail", region_name=REGION)
    instance = lightsail.get_instance(instanceName=INSTANCE_NAME)["instance"]
    static = lightsail.get_static_ip(staticIpName=STATIC_IP_NAME)["staticIp"]
    ip = static.get("ipAddress")
    if (instance.get("blueprintId") != "ubuntu_24_04"
            or instance.get("bundleId") != "small_3_0"
            or instance.get("isStaticIp") is not True
            or static.get("attachedTo") != INSTANCE_NAME
            or instance.get("publicIpAddress") != ip
            or instance.get("state", {}).get("name") != "running"
            or not isinstance(ip, str)):
        raise ValueError("Instance contract mismatch")
    before = lightsail.get_instance_port_states(instanceName=INSTANCE_NAME).get("portStates", [])
    if normalized_ports(before) != baseline_ports(admin):
        print("Rotation refused: production firewall does not match the pinned admin-only SSH baseline.")
        return False
    runner = runner_ipv4()
    # Do not open/close an already-authorized admin rule.
    if runner + "/32" == admin:
        raise ValueError("Runner matches existing admin rule")
    rule = {"fromPort": 22, "toPort": 22, "protocol": "tcp",
            "cidrs": [runner + "/32"], "ipv6Cidrs": [], "cidrListAliases": []}
    success = False
    cleanup = False
    remote_started = False
    try:
        lightsail.open_instance_public_ports(instanceName=INSTANCE_NAME, portInfo=rule)
        expected = baseline_ports(admin) | {(22, 22, "tcp", (runner + "/32",), (), ())}
        # Lightsail may consolidate sources into a single entry for TCP 22.
        combined = baseline_ports(admin) - {(22, 22, "tcp", (admin,), (), ())}
        combined.add((22, 22, "tcp", tuple(sorted((admin, runner + "/32"))), (), ()))
        actual = normalized_ports(lightsail.get_instance_port_states(instanceName=INSTANCE_NAME).get("portStates", []))
        if actual not in (expected, combined):
            raise ValueError("Temporary firewall rule mismatch")
        known = scan_host(ip, pins)
        access = lightsail.get_instance_access_details(instanceName=INSTANCE_NAME, protocol="ssh")["accessDetails"]
        private_key, cert_key, username = (access.get(name) for name in ("privateKey", "certKey", "username"))
        if not all(isinstance(v, str) and v for v in (private_key, cert_key)) or username != "ubuntu":
            raise ValueError("Temporary SSH access incomplete")
        with tempfile.TemporaryDirectory(prefix="quizforge-key-rotation-") as directory:
            temp = Path(directory)
            temp.chmod(0o700)
            identity, cert, hosts = (temp / name for name in ("key", "key-cert.pub", "known_hosts"))
            for path, data in ((identity, private_key), (cert, cert_key.rstrip("\n") + "\n"), (hosts, known)):
                fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as stream:
                    stream.write(data)
            command = ssh_command(identity, cert, hosts, username, ip,
                                  "sudo", "-n", "python3", "-c", shlex.quote(script))
            # ssh joins remote arguments with spaces, so quote only the public
            # source text. The secret is not an argument, a source fragment,
            # a file on the runner, or a workflow output.
            remote_started = True
            completed = subprocess.run(command, input=key, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, timeout=300, check=False)
            print(RESULTS.get(completed.returncode, RESULTS[UNCERTAIN]))
            success = completed.returncode == 0
    except BaseException:
        print(RESULTS[UNCERTAIN] if remote_started else "Rotation failed before remote transaction.")
    finally:
        # Attempt exact cleanup even if the AWS open response was interrupted.
        try:
            lightsail.close_instance_public_ports(instanceName=INSTANCE_NAME, portInfo=rule)
            after = lightsail.get_instance_port_states(instanceName=INSTANCE_NAME).get("portStates", [])
            cleanup = normalized_ports(after) == baseline_ports(admin)
        except BaseException:
            pass
        print("Production firewall baseline verified." if cleanup else
              "Firewall restoration unverified; inspect the production firewall before retrying.")
    return success and cleanup


def main() -> int:
    try:
        require_manual_dispatch()
        if os.environ.get("ROTATION_CONFIRMATION") != CONFIRMATION or len(sys.argv) != 2:
            raise ValueError("Explicit confirmation required")
        # Unset the environment value before invoking any subprocess.
        key = os.environ.pop("PRODUCTION_OPENAI_API_KEY", "").encode("ascii")
        if not KEY_RE.fullmatch(key):
            print("Missing or malformed PRODUCTION_OPENAI_API_KEY repository secret.")
            return 1
        return 0 if rotate(key, Path(sys.argv[1])) else 1
    except BaseException:
        print("Rotation refused before remote transaction (dispatch or host preparation did not meet requirements).")
        return 1


def stop(_signum, _frame):
    raise InterruptedError()


if __name__ == "__main__":
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, stop)
    raise SystemExit(main())
