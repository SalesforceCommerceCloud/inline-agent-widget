import argparse
import hashlib
import json
from pathlib import Path
import re
import runpy
import subprocess
import tempfile


BUNDLE = "inline-agent-widget.umd.js"
PACKAGER = "scripts/sfra-preview/package.py"


def matching(pattern, name):
    def parse(value):
        if re.fullmatch(pattern, value) is None:
            raise argparse.ArgumentTypeError(f"Expected {name}")
        return value

    return parse


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args], text=True).strip()


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def run(args):
    bundle = args.candidate / BUNDLE
    data = bundle.read_bytes()
    candidate = json.loads((args.candidate / "candidate.json").read_bytes())
    expected = {"widgetSha": args.widget_sha, "sha256": sha256(data), "bytes": len(data)}
    if candidate != expected:
        raise ValueError("The bundle or widget SHA differs from the candidate manifest")
    if git(args.sfra_checkout, "rev-parse", "HEAD") != args.sfra_sha:
        raise ValueError("SFRA checkout does not match the requested SHA")
    if git(args.packager_checkout, "rev-parse", "HEAD") != args.packager_sha:
        raise ValueError("Packager checkout does not match the reviewed SHA")
    if git(args.packager_checkout, "diff", "HEAD", "--", PACKAGER):
        raise ValueError("Use a clean copy of the reviewed SFRA packager")
    if args.output.exists():
        raise ValueError("Use a new directory for the paired dry-run output")

    packager = runpy.run_path(str((args.packager_checkout / PACKAGER).resolve()))
    sfra = {"pr": args.sfra_pr, "head": args.sfra_sha, "base": args.sfra_base}
    widget = {"pr": args.widget_pr, "head": args.widget_sha, "base": args.widget_base}
    with tempfile.TemporaryDirectory(dir=args.output.parent) as scratch:
        package = Path(scratch) / "package"
        manifest = packager["prepare"](
            package, args.sfra_checkout, sfra, widget, bundle, "dry-run-baseline",
            args.drawer_version, args.widget_cdn_version,
        )
        if manifest["mode"] != "combined":
            raise ValueError("The SFRA revision has no eligible widget runtime overlay")
        raw = json.dumps(manifest, sort_keys=True, indent=2).encode()
        (package / "manifest.json").write_bytes(raw)
        verified = packager["verify_package"](package, sha256(raw))
        if verified["widgetSha256"] != expected["sha256"]:
            raise ValueError("The paired package does not contain the exact widget artifact")
        package.rename(args.output)

    print(json.dumps({
        "mode": "dry-run",
        "widgetSha": args.widget_sha,
        "sfraSha": args.sfra_sha,
        "packagerSha": args.packager_sha,
        "widgetSha256": expected["sha256"],
        "manifestSha256": sha256(raw),
        "overlayFiles": len(verified["files"]),
    }, indent=2))


def main():
    parser = argparse.ArgumentParser(description="Verify an SFRA preview package locally using a reviewed packager.")
    sha = matching(r"[a-f0-9]{40}", "a full lowercase commit SHA")
    pr = matching(r"[1-9][0-9]{0,8}", "a PR number")
    version = matching(r"[0-9]+\.[0-9]+\.[0-9]+", "an exact CDN version")
    parser.add_argument("--candidate", type=Path, required=True)
    parser.add_argument("--widget-sha", type=sha, required=True)
    parser.add_argument("--widget-base", type=sha, required=True)
    parser.add_argument("--widget-pr", type=pr, required=True)
    parser.add_argument("--sfra-checkout", type=Path, required=True)
    parser.add_argument("--sfra-sha", type=sha, required=True)
    parser.add_argument("--sfra-base", type=sha, required=True)
    parser.add_argument("--sfra-pr", type=pr, required=True)
    parser.add_argument("--packager-checkout", type=Path, required=True)
    parser.add_argument("--packager-sha", type=sha, required=True)
    parser.add_argument("--drawer-version", type=version, required=True)
    parser.add_argument("--widget-cdn-version", type=version, required=True)
    parser.add_argument("--output", type=Path, required=True)
    try:
        run(parser.parse_args())
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Dry run failed: {error}\n")


if __name__ == "__main__":
    main()
