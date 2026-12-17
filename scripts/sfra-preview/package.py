import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath

CARTRIDGE = "cartridges/plugin_commerce_client/"
WIDGET_BUNDLE = "inline-agent-widget.umd.js"
SHA = re.compile(r"[a-f0-9]{40}")
DIGEST = re.compile(r"[a-f0-9]{64}")
VERSION = re.compile(r"\d+\.\d+\.\d+")
PR = re.compile(r"[1-9]\d{0,8}")
CODE_VERSION = re.compile(r"[A-Za-z0-9_-]{1,50}")
WIDGET_RUNTIME_FILES = frozenset({
    "cartridge/controllers/CommerceClient.js",
    "cartridge/controllers/Product.js",
    "cartridge/controllers/Search.js",
    "cartridge/templates/default/common/layout/page.isml",
    "cartridge/templates/default/cimulate/authState.isml",
    "cartridge/templates/default/cimulate/inlineAgentWidget.isml",
    "cartridge/templates/default/cimulate/inlineAgentWidgetSearch.isml",
    "cartridge/templates/default/cimulate/messagingWidget.isml",
    "cartridge/templates/default/cimulate/messagingWidgetBody.isml",
    "cartridge/scripts/cimulate/configHelper.js",
    "cartridge/scripts/cimulate/cspHelper.js",
    "cartridge/scripts/cimulate/pdpContextHelper.js",
    "cartridge/scripts/cimulate/plpContextHelper.js",
    "cartridge/scripts/cimulate/prechatHelper.js",
    "cartridge/scripts/cimulate/sessionBridgeHelper.js",
    "cartridge/scripts/cimulate/srpContextHelper.js",
    "cartridge/static/default/css/commerceClient.css",
    "cartridge/static/default/css/inlineAgent-gallery.css",
    "cartridge/static/default/css/inlineAgent-search.css",
    "cartridge/static/default/js/cimulate-init.js",
    "cartridge/static/default/jscript/cimulate/bridgeSessionClient.js",
    "cartridge/static/default/jscript/cimulate/logoutCleanupClient.js",
})
WIDGET_ASSETS = "cartridge/static/default/js/inlineAgent/"


def check(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def runtime_path(name):
    path = PurePosixPath(name)
    check(name == path.as_posix() and re.fullmatch(r"[A-Za-z0-9._/-]+", name)
          and ".." not in path.parts and not path.is_absolute(), "Invalid cartridge path")
    return ((name.startswith(("cartridge/", "static/")) and not name.endswith((".test.js", ".spec.js")))
            or name in (".project", "hooks.json", "package.json", "caches.json"))


def widget_runtime_path(name):
    return runtime_path(name) and (name in WIDGET_RUNTIME_FILES or name.startswith(WIDGET_ASSETS))


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args])


def read_blob(repo, revision, name):
    tree = git(repo, "ls-tree", revision, "--", CARTRIDGE + name)
    if not tree:
        return None
    check(tree.split()[0] in (b"100644", b"100755"), "Cartridge paths must be regular files")
    return git(repo, "show", revision + ":" + CARTRIDGE + name)


REPOSITORIES = {
    "sfra": "SalesforceCommerceCloud/plugin_commerce_client",
    "widget": "SalesforceCommerceCloud/inline-agent-widget",
}


def resolve_pull(row, repo, *, allow_merged=False):
    number, head, base = str(row["number"]), row["head"], row["base"]
    usable = row["state"] == "open" or (allow_merged and row.get("merged") is True)
    check(usable and head["repo"]["full_name"] == repo
          and base["repo"]["full_name"] == repo
          and base["ref"] in ("main", "develop") and PR.fullmatch(number)
          and SHA.fullmatch(head["sha"]) and SHA.fullmatch(base["sha"]),
          "Expected an open same-repository PR targeting main or develop")
    return {"pr": number, "head": head["sha"], "base": base["sha"]}


def require_fresh(sfra, widget):
    for kind, raw in (("sfra", sfra), ("widget", widget)):
        if raw:
            reviewed = json.loads(raw)
            repo = REPOSITORIES[kind]
            current = subprocess.check_output(["gh", "api", f"repos/{repo}/pulls/{reviewed['pr']}"])
            check(reviewed == resolve_pull(json.loads(current), repo),
                  f"The {kind} PR changed. Prepare a preview for the current revision.")


def preview_request(file):
    data = json.loads(file.read_bytes())
    fields = {
        "sfra_pr": PR,
        "sfra_head": SHA,
        "expected_active": CODE_VERSION,
        "expected_upload_sha256": DIGEST,
        "commerce_client_version": VERSION,
        "widget_cdn_version": VERSION,
        "attempt": PR,
    }
    check(isinstance(data, dict) and data.keys() == fields.keys(), "Unexpected SFRA pilot request fields")
    for name, pattern in fields.items():
        check(isinstance(data[name], str) and pattern.fullmatch(data[name]), f"Invalid pilot request {name}")
    return data


def prepare(output, sfra_repo, sfra_pr, widget_pr, widget_file, active, main_pin, widget_pin,
            expected_upload=None):
    check(VERSION.fullmatch(main_pin) and VERSION.fullmatch(widget_pin), "Use exact CDN version pins")
    check(sfra_pr or widget_pr, "Provide at least one PR")
    check(expected_upload is None or DIGEST.fullmatch(expected_upload), "Invalid expected upload SHA-256")
    latest = sfra_pr is not None and sfra_pr["pr"] is None
    check(not latest or widget_pr is None, "Latest merged SFRA uses the published widget")
    changes = {}
    output.mkdir()
    if sfra_pr:
        check(git(sfra_repo, "rev-parse", "HEAD").decode().strip() == sfra_pr["head"], "Unexpected SFRA checkout")
        base = git(sfra_repo, "merge-base", sfra_pr["base"], sfra_pr["head"]).decode().strip()
        paths = git(sfra_repo, "diff", "--name-only", "--no-renames", "-z", base, sfra_pr["head"],
                    "--", CARTRIDGE).decode().split("\0")
        cartridge_paths = sorted(path.removeprefix(CARTRIDGE) for path in paths if path)
        runtime = [name for name in cartridge_paths if runtime_path(name)]
        outside = [name for name in runtime if not widget_runtime_path(name)]
        if outside and not latest:
            print("Skipping cartridge preview for runtime paths outside the widget allowlist: "
                  + ", ".join(outside), file=sys.stderr)
            runtime = []
        for name in runtime:
            old = read_blob(sfra_repo, base, name)
            new = read_blob(sfra_repo, sfra_pr["head"], name)
            check(old is not None or new is not None, "Missing both cartridge blobs")
            changes[name] = {"before": digest(old) if old is not None else None,
                             "after": digest(new) if new is not None else None}
            if new is not None:
                dest = output / "overlay" / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(new)
                if old is not None:
                    original = output / "base" / name
                    original.parent.mkdir(parents=True, exist_ok=True)
                    original.write_bytes(old)
        if not changes and not latest:
            sfra_pr = None
        else:
            check(CODE_VERSION.fullmatch(active), "Provide the expected active zyss-001 code version")

    widget_sha = None
    if widget_pr:
        data = widget_file.read_bytes()
        check(0 < len(data) <= 5_000_000, "Widget UMD size is unexpected")
        widget_sha = digest(data)
        (output / WIDGET_BUNDLE).write_bytes(data)
    version = None
    if sfra_pr:
        version = sfra_slot(sfra_pr)
        check(active != version, "Preview version must differ from the active baseline")
    return {
        "sfra": sfra_pr, "widget": widget_pr, "widgetSha256": widget_sha,
        "mode": ("sfra-latest" if latest else "combined" if sfra_pr and widget_pr else "sfra-only" if sfra_pr else
                 "widget-only" if widget_pr else "out-of-scope"),
        "expectedActive": active if sfra_pr else None, "candidate": version,
        "commerceClientVersion": main_pin, "widgetCdnVersion": widget_pin,
        "expectedUploadSha256": expected_upload, "files": changes
    }


def sfra_slot(sfra):
    if sfra["pr"] is None:
        check(SHA.fullmatch(sfra["head"]), "Invalid merged SFRA commit")
        return f"nto-widget-develop-{sfra['head'][:12]}"
    check(PR.fullmatch(sfra["pr"]), "Invalid SFRA PR number")
    return f"nto-widget-pr{sfra['pr']}"


def verify_package(root, expected_hash):
    check(bool(DIGEST.fullmatch(expected_hash)), "Invalid approved manifest SHA-256")
    raw = (root / "manifest.json").read_bytes()
    check(digest(raw) == expected_hash, "Package manifest differs from the approval summary")
    data = json.loads(raw)
    expected = {"manifest.json": expected_hash}
    allowed_path = runtime_path if data["mode"] == "sfra-latest" else widget_runtime_path
    for name, change in data["files"].items():
        check(allowed_path(name), "Overlay file outside the preview runtime scope")
        before, after = change["before"], change["after"]
        check(before is None or DIGEST.fullmatch(before), "Invalid base file digest")
        check(after is None or DIGEST.fullmatch(after), "Invalid overlay file digest")
        if after is not None:
            expected["overlay/" + name] = after
            if before is not None:
                expected["base/" + name] = before
    if data["widgetSha256"] is not None:
        expected[WIDGET_BUNDLE] = data["widgetSha256"]
    entries = list(root.rglob("*"))
    check(all(path.is_dir() or path.is_file() for path in entries)
          and all(not path.is_symlink() for path in entries), "Unexpected package entry")
    actual = {path.relative_to(root).as_posix(): digest(path.read_bytes()) for path in entries if path.is_file()}
    check(actual == expected, "Package contents differ from the approved manifest")
    return data


def linked_widget(file):
    body = json.loads(file.read_bytes()).get("body") or ""
    references = re.findall(r"(?m)^<!-- zyss-widget-pr: ([1-9]\d{0,8}) -->[ \t]*$", body)
    check(len(references) <= 1, "Specify a single linked widget PR")
    return references[0] if references else ""


def cli():
    mode, *args = sys.argv[1:]
    if mode == "resolve":
        kind, file = args
        print(json.dumps(resolve_pull(json.loads(Path(file).read_bytes()), REPOSITORIES[kind])))
    elif mode == "require-fresh":
        require_fresh(*args)
    elif mode == "linked-widget":
        print(linked_widget(Path(args[0])))
    elif mode == "preview-request":
        print(json.dumps(preview_request(Path(args[0]))))
    elif mode == "assemble":
        root, sfra, widget, active, main_pin, widget_pin, expected_upload, event = args
        output = Path(root)
        sfra_pr = json.loads(sfra) if sfra else None
        widget_pr = json.loads(widget) if widget else None
        data = prepare(output, Path("sfra"), sfra_pr, widget_pr, Path("widget-bundle") / WIDGET_BUNDLE,
                       active, main_pin, widget_pin, expected_upload or None)
        check(event not in ("workflow_dispatch", "push", "pull_request") or
              not data["candidate"] or data["expectedUploadSha256"],
              "For a requested SFRA preview supply the verified full-cartridge upload SHA-256")
        manifest = json.dumps(data, sort_keys=True, indent=2).encode()
        (output / "manifest.json").write_bytes(manifest)
        print(f"sha256={digest(manifest)}")
        print(f"candidate={data['candidate'] or ''}")
    else:
        raise SystemExit("Expected resolve, require-fresh, linked-widget, preview-request, or assemble")


if __name__ == "__main__":
    cli()
