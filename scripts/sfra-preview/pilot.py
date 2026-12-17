import argparse
import io
import json
import os
import re
import subprocess
from pathlib import Path
from zipfile import ZipFile

from deploy import upload_payload, cartridge_digest
from package import (
    CARTRIDGE, CODE_VERSION, DIGEST, PR, REPOSITORIES, SHA, VERSION, WIDGET_BUNDLE,
    check, digest, prepare, read_blob, resolve_pull, runtime_path, verify_package,
)

WORKFLOW = ".github/workflows/sfra-preview-dry-run.yml"
ARTIFACT = "sfra-widget-candidate"
MAX_BUNDLE_BYTES = 5_000_000


def api(path, token=None):
    env = {**os.environ, "GH_TOKEN": token} if token else os.environ
    return subprocess.check_output(["gh", "api", path], env=env, timeout=45)


def parse_request(raw):
    request = json.loads(raw)
    required = {
        "sfra_pr": PR, "sfra_sha": SHA, "widget_pr": PR, "widget_sha": SHA,
        "widget_run": re.compile(r"[1-9][0-9]{0,19}"), "widget_digest": DIGEST,
        "drawer_version": VERSION, "widget_cdn_version": VERSION,
    }
    live = {"expected_active": CODE_VERSION, "expected_upload_sha256": DIGEST}
    check(isinstance(request, dict) and required.keys() <= request.keys() <= required.keys() | live.keys(),
          "Supply only the documented pins and approval fields")
    check("expected_upload_sha256" not in request or "expected_active" in request,
          "A reviewed full upload digest requires the expected active version")
    for field, pattern in {**required, **live}.items():
        if field in request:
            check(isinstance(request[field], str) and pattern.fullmatch(request[field]), f"Invalid {field}")
    return request


def resolve(request, widget_token=None):
    sfra_repo, widget_repo = REPOSITORIES["sfra"], REPOSITORIES["widget"]
    sfra_row = json.loads(api(f"repos/{sfra_repo}/pulls/{request['sfra_pr']}"))
    sfra = resolve_pull(sfra_row, sfra_repo, allow_merged="expected_upload_sha256" not in request)
    widget_row = json.loads(api(f"repos/{widget_repo}/pulls/{request['widget_pr']}", widget_token))
    widget = resolve_pull(widget_row, widget_repo)
    check(sfra["head"] == request["sfra_sha"] and widget["head"] == request["widget_sha"],
          "The PR head differs from the reviewed SHA")
    check(sfra_row["base"]["ref"] == "develop", "Use an SFRA PR against develop")
    check(widget_row["base"]["ref"] == "main",
          "Use a widget PR against main")
    return sfra, widget


def download_widget(request, directory, widget_token=None):
    repo = REPOSITORIES["widget"]
    run_path = f"repos/{repo}/actions/runs/{request['widget_run']}"
    run = json.loads(api(run_path, widget_token))
    check(run["path"] == WORKFLOW and run["event"] == "pull_request" and run["conclusion"] == "success"
          and run["head_sha"] == request["widget_sha"] and run["head_repository"]["full_name"] == repo
          and any(str(pr["number"]) == request["widget_pr"] for pr in run["pull_requests"]),
          "Select a successful same-repository candidate build for the exact widget PR and SHA")
    response = json.loads(api(f"{run_path}/artifacts", widget_token))
    matches = [row for row in response["artifacts"] if row["name"] == ARTIFACT and not row["expired"]]
    check(len(matches) == 1 and matches[0]["size_in_bytes"] <= MAX_BUNDLE_BYTES, "Missing or oversized widget artifact")
    artifact = matches[0]
    raw = api(f"repos/{repo}/actions/artifacts/{artifact['id']}/zip", widget_token)
    check(artifact["digest"] == "sha256:" + digest(raw), "Widget artifact ZIP checksum differs from Actions metadata")
    with ZipFile(io.BytesIO(raw)) as archive:
        entries = archive.infolist()
        check(len(entries) == 2 and {entry.filename for entry in entries} == {"candidate.json", WIDGET_BUNDLE}
              and all(not entry.is_dir() for entry in entries)
              and archive.getinfo("candidate.json").file_size <= 1024
              and 0 < archive.getinfo(WIDGET_BUNDLE).file_size <= MAX_BUNDLE_BYTES, "Invalid widget artifact contents")
        manifest = json.loads(archive.read("candidate.json"))
        bundle = archive.read(WIDGET_BUNDLE)
    check(manifest == {"widgetSha": request["widget_sha"], "sha256": request["widget_digest"], "bytes": len(bundle)}
          and digest(bundle) == request["widget_digest"], "Widget UMD differs from the reviewed artifact")
    directory.mkdir()
    file = directory / WIDGET_BUNDLE
    file.write_bytes(bundle)
    return file


def reference_baseline(repo, base):
    paths = subprocess.check_output(["git", "-C", str(repo), "ls-tree", "-r", "-z", "--name-only", base, "--", CARTRIDGE])
    names = (path.decode().removeprefix(CARTRIDGE) for path in paths.split(b"\0") if path)
    return {name: read_blob(repo, base, name) for name in names if runtime_path(name)}


def assemble(request, sfra, widget, sfra_repo, artifact, output):
    active = request.get("expected_active", "dry-run-baseline")
    upload_digest = request.get("expected_upload_sha256")
    plan = prepare(output, sfra_repo, sfra, widget, artifact, active,
                   request["drawer_version"], request["widget_cdn_version"], upload_digest)
    check(plan["mode"] == "combined" and plan["widgetSha256"] == request["widget_digest"],
          "Select a runtime SFRA change and matching widget artifact")
    manifest = json.dumps(plan, sort_keys=True, indent=2).encode()
    (output / "manifest.json").write_bytes(manifest)
    manifest_digest = digest(manifest)
    verify_package(output, manifest_digest)
    result = {"manifest_sha256": manifest_digest, "live_requested": bool(upload_digest)}
    if not upload_digest:
        base = subprocess.check_output(["git", "-C", str(sfra_repo), "merge-base", sfra["base"], sfra["head"]],
                                       text=True).strip()
        baseline = reference_baseline(sfra_repo, base)
        payload, upload, _ = upload_payload(baseline, output, plan)
        static_path = f"cartridge/static/default/js/inlineAgent/{WIDGET_BUNDLE}"
        check(digest(payload[static_path]) == request["widget_digest"], "Static cartridge bundle digest differs")
        result.update({"local_files": len(upload), "local_upload_sha256": cartridge_digest(upload)})
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("operation", choices=["resolve", "assemble"])
    parser.add_argument("request", type=Path)
    parser.add_argument("revisions", type=Path)
    parser.add_argument("--sfra", type=Path)
    parser.add_argument("--candidate", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    request = parse_request(args.request.read_text())
    token = os.environ.get("WIDGET_ARTIFACT_TOKEN")
    if args.operation == "resolve":
        sfra, widget = resolve(request, token)
        args.revisions.write_text(json.dumps({"sfra": sfra, "widget": widget}))
    else:
        revisions = json.loads(args.revisions.read_text())
        bundle = download_widget(request, args.candidate, token)
        result = assemble(request, revisions["sfra"], revisions["widget"], args.sfra, bundle, args.output)
        print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        raise SystemExit(str(error)) from None
