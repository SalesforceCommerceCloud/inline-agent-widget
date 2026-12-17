import base64
import concurrent.futures
import http.client
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from contextlib import closing
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

from package import CODE_VERSION, DIGEST, WIDGET_BUNDLE, check, digest, sfra_slot, verify_package

HOST = "zyss-001.unified.demandware.net"
DAV = "/on/demandware.servlet/webdav/Sites/Cartridges/"
TAG = "{DAV:}"
CARTRIDGE = "plugin_commerce_client"
SLOT_RECEIPT = "zyss-preview-slot.json"


class Sandbox:
    def __init__(self):
        self.username = os.environ["ZYSS_WEBDAV_USER"]
        self.key = os.environ["ZYSS_WEBDAV_KEY"]
        check(self.username and self.key, "Provision the approved realm-scoped WebDAV identity")
        self.auth = "Basic " + base64.b64encode(f"{self.username}:{self.key}".encode()).decode()

    def request(self, method, path, status, *, timeout=210, **headers):
        with closing(http.client.HTTPSConnection(HOST, timeout=timeout)) as conn:
            conn.request(method, quote(path, safe="/"), headers={"Authorization": self.auth, **headers})
            response = conn.getresponse()
            check(response.status == status, f"{method} returned HTTP {response.status}; expected {status}")
            data = response.read(32 * 1024 * 1024 + 1)
            check(len(data) <= 32 * 1024 * 1024, "Unexpected WebDAV response size")
            return data

    def state(self):
        text = self.request("GET", DAV + ".version", 200, timeout=30).decode()
        versions = [m[1] for line in text.splitlines()
                    if (m := re.fullmatch(r"([A-Za-z0-9_-]+)/\d+/\d+", line.strip()))]
        capacity = re.search(r"^maxVersions=(\d+)$", text, flags=re.M)
        check(versions and capacity is not None, "Cannot verify active version or retention")
        return versions[0], int(capacity[1])

    def inventory(self, prefix, depth="infinity"):
        root = ET.fromstring(self.request("PROPFIND", prefix, 207, Depth=depth))
        result = {}
        for item in root.findall(TAG + "response"):
            href = urlsplit(item.findtext(TAG + "href", ""))
            path = unquote(href.path).rstrip("/")
            if path == prefix.rstrip("/"):
                continue
            check(href.hostname in (None, HOST) and path.startswith(prefix), "Unexpected inventory origin")
            name = path.removeprefix(prefix)
            check(all(p not in ("", ".", "..") for p in name.split("/")) and "\\" not in name
                  and "\x00" not in name and name not in result, "Unexpected inventory path")
            props = [row.find(TAG + "prop") for row in item.findall(TAG + "propstat")
                     if " 200 " in row.findtext(TAG + "status", "")]
            check(len(props) == 1 and props[0] is not None, "Missing inventory properties")
            group = props[0].find(f"{TAG}resourcetype/{TAG}collection") is not None
            size = props[0].findtext(TAG + "getcontentlength", "")
            check(group or size.isdigit(), "Inventory file size unavailable")
            result[name] = None if group else int(size)
        return result

    def read_cartridge(self, version):
        prefix = f"{DAV}{version}/{CARTRIDGE}/"
        inventory = self.inventory(prefix)
        files = {name: size for name, size in inventory.items() if size is not None}
        check(files, "Cartridge inventory is empty")
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            data = dict(zip(files, pool.map(lambda name: self.request("GET", prefix + name, 200), files)))
        check(all(len(data[name]) == size for name, size in files.items())
              and self.inventory(prefix) == inventory, "Cartridge changed during readback")
        return data

    def clone(self, active, candidate):
        before, capacity = self.state()
        check(before == active, "Active version changed since approval")
        versions = self.inventory(DAV, depth="1")
        check(candidate not in versions, "Candidate already exists; use a fresh PR revision or inspect the existing version")
        check(not capacity or sum(size is None for size in versions.values()) < capacity,
              "Code-version capacity reached; review retention in Business Manager")
        prefix, target = f"{DAV}{active}/", f"{DAV}{candidate}/"
        inventory = self.inventory(prefix)
        check(inventory, "Empty clone source")
        try:
            self.request("COPY", prefix, 201, Destination="https://" + HOST + target, Depth="infinity", Overwrite="F")
        except TimeoutError:
            for _ in range(12):
                if candidate in self.inventory(DAV, depth="1") and self.inventory(target) == inventory:
                    break
                time.sleep(10)
            else:
                raise ValueError("Clone timed out; inspect the existing destination before taking another action")
        check(self.inventory(target) == inventory and self.inventory(prefix) == inventory
              and self.state()[0] == active, "Clone or active version differs")
        print(f"Verified {len(inventory)} cloned paths by type and file size", flush=True)

    def upload(self, work, version, files, trusted):
        check(self.state()[0] != version, "Upload requires an inactive version")
        local = work / "cartridges" / CARTRIDGE
        local.mkdir(parents=True)
        for name, data in files.items():
            path = local / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        (work / "node_modules").symlink_to(trusted / "node_modules", target_is_directory=True)
        (work / "package.json").write_text(json.dumps({
            "private": True, "scripts": {"uploadCartridge": "sgmf-scripts --uploadCartridge plugin_commerce_client"}
        }))
        config = work / "dw.json"
        config.write_text(json.dumps({
            "hostname": HOST, "username": self.username, "password": self.key, "code-version": version
        }))
        config.chmod(0o600)
        guard = trusted / "webdav-guard.cjs"
        try:
            run(["npm", "run", "uploadCartridge"], cwd=work, env={
                **child_environment(),
                "NODE_OPTIONS": f"--require={guard}",
                "SFRA_PREVIEW_WEBDAV_BASE_URL": f"https://{HOST}{DAV}{version}",
            })
        finally:
            config.unlink(missing_ok=True)
            (work / "cartridges" / "dw.json").unlink(missing_ok=True)


def child_environment():
    return {key: value for key, value in os.environ.items()
            if not key.startswith(("ZYSS_", "SFCC_", "GITHUB_", "ACTIONS_", "INPUT_", "NODE_OPTIONS"))
            and key not in ("GH_TOKEN", "GITHUB_TOKEN", "SFRA_SOURCE_TOKEN")}


def run(command, timeout=240, **options):
    return subprocess.run(command, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          timeout=timeout, **options)


def has_reviewed_change(deployed, archive, name):
    with tempfile.TemporaryDirectory(prefix="zyss-overlay-", dir=archive.parent) as directory:
        current = Path(directory) / "deployed"
        current.write_bytes(deployed)
        result = subprocess.run(
            ["git", "merge-file", "-p", "--quiet", "--", str(current),
             str(archive / "base" / name), str(archive / "overlay" / name)],
            capture_output=True, timeout=15,
        )
    return result.returncode == 0 and result.stdout == deployed


def apply_overlay(baseline, archive, plan):
    files = baseline.copy()
    for name, change in plan["files"].items():
        before, after = change["before"], change["after"]
        deployed = baseline.get(name)
        current = digest(deployed) if deployed is not None else None
        if current == after:
            continue
        if current != before:
            check(current is not None and before is not None and after is not None
                  and has_reviewed_change(deployed, archive, name),
                  f"Deployed cartridge has a conflicting change in {name}")
            continue
        if after is None:
            del files[name]
        else:
            files[name] = (archive / "overlay" / name).read_bytes()
    if plan["mode"] == "combined":
        name = f"cartridge/static/default/js/inlineAgent/{WIDGET_BUNDLE}"
        asset = (archive / WIDGET_BUNDLE).read_bytes()
        check(name not in plan["files"] or files.get(name) == asset,
              "The SFRA change and widget artifact supply different static bundle bytes")
        files[name] = asset
    return files


def file_digests(files):
    return {name: digest(data) for name, data in files.items()}


def cartridge_digest(files):
    return digest(json.dumps(file_digests(files), sort_keys=True, separators=(",", ":")).encode())


def upload_payload(baseline, archive, plan):
    check(SLOT_RECEIPT not in baseline, "Select a non-preview active baseline")
    payload = apply_overlay(baseline, archive, plan)
    check(SLOT_RECEIPT not in payload, "A PR may not supply the workflow slot receipt")
    ownership = {"pr": plan["sfra"]["pr"], "baseline": plan["expectedActive"]}
    if plan["mode"] == "sfra-latest":
        ownership["revision"] = plan["sfra"]["head"]
    upload = {**payload, SLOT_RECEIPT: json.dumps({
        "owner": ownership, "files": file_digests(payload)
    }, sort_keys=True).encode()}
    if plan["expectedUploadSha256"]:
        check(cartridge_digest(upload) == plan["expectedUploadSha256"],
              "Full cartridge upload differs from the approved file hashes")
    return payload, upload, ownership


def managed_upload(sandbox, archive, plan, trusted):
    active, candidate = plan["expectedActive"], plan["candidate"]
    check(sandbox.state()[0] == active, "Active version differs from approval summary")
    baseline = sandbox.read_cartridge(active)
    payload, upload, ownership = upload_payload(baseline, archive, plan)

    if candidate in sandbox.inventory(DAV, depth="1"):
        previous = sandbox.read_cartridge(candidate)
        try:
            receipt = json.loads(previous.pop(SLOT_RECEIPT))
        except (KeyError, ValueError, TypeError) as error:
            raise ValueError("Existing version has no valid workflow slot receipt; inspect it in Business Manager") from error
        check(isinstance(receipt, dict) and receipt.get("owner") == ownership
              and receipt.get("files") == file_digests(previous),
              "Existing PR slot is unmanaged, drifted or has a different baseline")
        def other_cartridges(version):
            return {name: size for name, size in sandbox.inventory(f"{DAV}{version}/").items()
                    if name != CARTRIDGE and not name.startswith(CARTRIDGE + "/")}
        check(other_cartridges(active) == other_cartridges(candidate),
              "The PR slot differs from the active version outside Commerce Client")
        if previous == payload:
            print("PR slot contains the exact runtime bytes; skipping upload", flush=True)
            return baseline
    else:
        sandbox.clone(active, candidate)
        check(sandbox.read_cartridge(candidate) == baseline, "Cloned cartridge differs from baseline")

    with tempfile.TemporaryDirectory(prefix="zyss-preview-") as work:
        sandbox.upload(Path(work), candidate, upload, trusted)
    check(sandbox.read_cartridge(candidate) == upload and sandbox.state()[0] == active,
          "Inactive upload readback differs from approved package")
    print(f"Verified {len(upload)} candidate files including the slot receipt", flush=True)
    return baseline


def approved_versions(archive, approved_hash):
    plan = verify_package(Path(archive), approved_hash)
    check(plan["mode"] in ("sfra-latest", "sfra-only", "combined"), "The protected job is for SFRA previews")
    active, candidate = plan["expectedActive"], plan["candidate"]
    check(CODE_VERSION.fullmatch(active) and candidate == sfra_slot(plan["sfra"]) and active != candidate,
          "Unexpected activation plan")
    return plan, active, candidate


def inspect(args):
    archive, approved_hash = args
    plan, active, candidate = approved_versions(archive, approved_hash)
    sandbox = Sandbox()
    check(sandbox.state()[0] == active, "Active version differs from the proposed baseline")
    baseline = sandbox.read_cartridge(active)
    check(sandbox.state()[0] == active, "Active version changed during readback")
    _, upload, _ = upload_payload(baseline, Path(archive), plan)
    print(json.dumps({
        "active": active, "candidate": candidate, "files": len(upload),
        "baselineSha256": cartridge_digest(baseline), "expectedUploadSha256": cartridge_digest(upload),
    }, indent=2))


def code_environment():
    env = {
        **child_environment(),
        "SFCC_ACCOUNT_MANAGER_HOST": "account-pod5.demandware.net",
        "SFCC_CLIENT_ID": os.environ["ZYSS_CODE_CLIENT_ID"],
        "SFCC_CLIENT_SECRET": os.environ["ZYSS_CODE_CLIENT_SECRET"],
    }
    check(env["SFCC_CLIENT_ID"] and env["SFCC_CLIENT_SECRET"], "Provision the sandbox code-version API client")
    return env


def activate_version(version, env):
    run(["b2c", "code", "activate", version, "--server", HOST, "--json"], env=env, timeout=90)


def preview(args):
    archive, approved_hash, profile, report, intent = args
    plan, active, candidate = approved_versions(archive, approved_hash)
    check(DIGEST.fullmatch(plan["expectedUploadSha256"] or ""),
          "Deployment requires an approved full-cartridge digest")
    trusted = Path(__file__).resolve().parents[2]
    env = code_environment()
    run(["b2c", "code", "list", "--server", HOST, "--json"], env=env, timeout=90)
    sandbox = Sandbox()
    baseline = managed_upload(sandbox, Path(archive), plan, Path(__file__).resolve().parent)
    check(sandbox.read_cartridge(active) == baseline and sandbox.state()[0] == active,
          "Active cartridge changed after candidate assembly")
    with Path(intent).open("x") as file:
        file.write(approved_hash)
    activate_version(candidate, env)
    check(sandbox.state()[0] == candidate, "Candidate activation readback failed")
    run(["node", str(trusted / "scripts/sfra-preview/check.mjs"), archive, profile, report],
        env=child_environment(), timeout=150)


def restore(args):
    archive, approved_hash, path = args
    intent = Path(path)
    if not intent.exists():
        return
    check(intent.read_text() == approved_hash, "Activation intent differs from the approved manifest")
    _, active, candidate = approved_versions(archive, approved_hash)
    sandbox = Sandbox()
    current = sandbox.state()[0]
    if current == candidate:
        try:
            activate_version(active, code_environment())
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            check(sandbox.state()[0] == active, "Rollback unverified; inspect the active version in Business Manager")
    check(sandbox.state()[0] == active, "Rollback unverified; inspect the active version in Business Manager")
    print(f"Verified active baseline: {active}", flush=True)


if __name__ == "__main__":
    try:
        if sys.argv[1] == "verify":
            verify_package(Path(sys.argv[2]), sys.argv[3])
        elif sys.argv[1] == "inspect":
            inspect(sys.argv[2:])
        elif sys.argv[1] == "preview":
            preview(sys.argv[2:])
        elif sys.argv[1] == "restore":
            restore(sys.argv[2:])
        else:
            raise ValueError("Expected verify, inspect, preview, or restore")
    except subprocess.CalledProcessError as error:
        raise SystemExit(f"{Path(error.cmd[0]).name} exited with status {error.returncode}") from None
    except subprocess.TimeoutExpired:
        raise SystemExit("A preview command timed out; inspect the code-version state before another run") from None
    except (ValueError, TimeoutError) as error:
        raise SystemExit(str(error)) from None
