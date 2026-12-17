import argparse
import json
import re
import subprocess
from pathlib import Path
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, build_opener

from deploy import cartridge_digest, upload_payload
from package import CODE_VERSION, DIGEST, REPOSITORIES, SHA, VERSION, check, digest, git, prepare, resolve_pull, verify_package
from pilot import api, reference_baseline

CDN = "https://cdn.search.cimulate.ai"
PR_URL = re.compile(r"https://github\.com/SalesforceCommerceCloud/plugin_commerce_client/pull/([1-9][0-9]{0,8})/?")
MAX_PUBLIC_BYTES = 5_000_000


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def public_bytes(url):
    try:
        with build_opener(NoRedirect()).open(url, timeout=30) as response:
            data = response.read(MAX_PUBLIC_BYTES + 1)
            check(response.status == 200 and 0 < len(data) <= MAX_PUBLIC_BYTES, "Unexpected public release response")
            return data
    except URLError as error:
        raise ValueError(f"Published release could not be verified at {url}: {error.reason}") from None


def published_assets():
    drawer = json.loads(public_bytes("https://registry.npmjs.org/@cimulate%2Fcopilot-widget/latest"))["version"]
    widget = json.loads(public_bytes(
        "https://raw.githubusercontent.com/SalesforceCommerceCloud/inline-agent-widget/main/package.json"
    ))["version"]
    check(VERSION.fullmatch(drawer) and VERSION.fullmatch(widget), "Expected stable, versioned CDN releases")
    return {
        "commerceClientVersion": drawer,
        "widgetCdnVersion": widget,
        "cdnSha256": {
            "commerceClient": digest(public_bytes(f"{CDN}/copilot-widget/{drawer}/messaging.umd.js")),
            "widget": digest(public_bytes(f"{CDN}/inline-agent-widget/{widget}/inline-agent-widget.umd.js")),
        },
    }


def resolve_pr(ref):
    repo = REPOSITORIES["sfra"]
    url = PR_URL.fullmatch(ref)
    if url:
        number = url[1]
    else:
        check(SHA.fullmatch(ref), "Provide a full SFRA PR URL or an exact 40-character PR head SHA")
        rows = json.loads(api(f"repos/{repo}/commits/{ref}/pulls?per_page=100"))
        heads = [row for row in rows if row["state"] == "open" and row["head"]["sha"] == ref
                 and not row["draft"] and row["base"]["ref"] == "develop"
                 and (row["head"]["repo"] or {}).get("full_name") == repo]
        check(len(heads) == 1, "The SHA must identify one open same-repository SFRA PR head against develop")
        number = heads[0]["number"]
    row = json.loads(api(f"repos/{repo}/pulls/{number}"))
    check(not row["draft"] and row["base"]["ref"] == "develop", "Select a ready-for-review SFRA PR against develop")
    selected = resolve_pull(row, repo)
    check(url or selected["head"] == ref, "The selected PR head moved")
    return selected


def request(mode, ref, deployed_source, active, upload):
    check(not active or CODE_VERSION.fullmatch(active), "Provide the expected active zyss-001 code version")
    check(not upload or (active and DIGEST.fullmatch(upload)), "A live request requires the active version and reviewed SHA-256")
    if mode == "latest":
        check(not ref, "Leave the SFRA PR input empty for latest merged")
        check(not deployed_source or SHA.fullmatch(deployed_source), "Use the full deployed source SHA")
        check(not upload or deployed_source, "Latest merged deployment requires the verified deployed source SHA")
        head = json.loads(api(f"repos/{REPOSITORIES['sfra']}/branches/develop"))["commit"]["sha"]
        check(SHA.fullmatch(head), "Invalid develop revision")
        sfra = {"pr": None, "head": head, "base": deployed_source or head}
    else:
        check(mode == "pr" and not deployed_source, "Use the selected PR's merge base")
        sfra = resolve_pr(ref)
    return {"sfra": sfra, "expected_active": active or "dry-run-baseline",
            "expected_upload_sha256": upload or None, **published_assets()}


def assemble(resolved, repo, output):
    sfra = resolved["sfra"]
    if sfra["pr"] is None:
        check(git(repo, "merge-base", sfra["base"], sfra["head"]).decode().strip() == sfra["base"],
              "The deployed source must be an ancestor of the selected develop revision")
    upload = resolved["expected_upload_sha256"]
    plan = prepare(output, repo, sfra, None, None, resolved["expected_active"], resolved["commerceClientVersion"],
                   resolved["widgetCdnVersion"], upload)
    check(plan["mode"] in ("sfra-latest", "sfra-only"), "Select a PR that changes supported widget runtime files")
    plan["cdnSha256"] = resolved["cdnSha256"]
    raw = json.dumps(plan, sort_keys=True, indent=2).encode()
    (output / "manifest.json").write_bytes(raw)
    manifest_hash = digest(raw)
    verify_package(output, manifest_hash)
    receipt = {"manifest_sha256": manifest_hash, "live_requested": bool(upload)}
    if not upload:
        base = git(repo, "merge-base", sfra["base"], sfra["head"]).decode().strip()
        baseline = reference_baseline(repo, base)
        payload, full, _ = upload_payload(baseline, output, plan)
        check(payload == reference_baseline(repo, sfra["head"]), "Dry-run payload differs from the exact Git cartridge")
        receipt.update(local_files=len(full), local_upload_sha256=cartridge_digest(full))
    return receipt


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="operation", required=True)
    resolve = commands.add_parser("resolve")
    resolve.add_argument("output", type=Path)
    resolve.add_argument("--mode", choices=["latest", "pr"], required=True)
    for field in ("ref", "deployed-source", "active", "upload"):
        resolve.add_argument("--" + field, default="")
    package = commands.add_parser("assemble")
    package.add_argument("request", type=Path)
    package.add_argument("checkout", type=Path)
    package.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.operation == "resolve":
        resolved = request(args.mode, args.ref, args.deployed_source, args.active, args.upload)
        args.output.write_text(json.dumps(resolved, sort_keys=True) + "\n")
    else:
        print(json.dumps(assemble(json.loads(args.request.read_text()), args.checkout, args.output)))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        raise SystemExit(str(error)) from None
