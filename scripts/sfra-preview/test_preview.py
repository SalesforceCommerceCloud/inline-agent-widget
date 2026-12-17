import json
import multiprocessing
import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from cdn_pilot import assemble as assemble_cdn
from deploy import (
    SLOT_RECEIPT, Sandbox, apply_overlay, cartridge_digest, managed_upload, preview, restore, upload_payload,
)
from package import CARTRIDGE, WIDGET_BUNDLE, digest, linked_widget, prepare, preview_request, resolve_pull, verify_package


class PreviewTest(unittest.TestCase):
    def setUp(self):
        workdir = tempfile.TemporaryDirectory()
        self.addCleanup(workdir.cleanup)
        self.root = Path(workdir.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.file = "cartridge/templates/default/cimulate/inlineAgentWidget.isml"
        file = self.repo / (CARTRIDGE + self.file)
        file.parent.mkdir(parents=True)
        self.git("init", "--quiet")
        file.write_text("original")
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "base")
        base = self.git("rev-parse", "HEAD").strip()
        file.write_text("candidate")
        (file.parent / "test.test.js").write_text("fixture")
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "candidate")
        self.sfra = {"pr": "137", "base": base, "head": self.git("rev-parse", "HEAD").strip()}
        self.widget = {"pr": "39", "base": "b" * 40, "head": "a" * 40}
        self.bundle = self.root / "source.umd.js"
        self.bundle.write_bytes(b"reviewed UMD fixture")

    def git(self, *args):
        return subprocess.check_output(
            ["git", "-C", str(self.repo), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", *args],
            text=True
        )

    def plan(self, name, sfra, widget, *, approved=False):
        archive = self.root / name
        plan = prepare(archive, self.repo, sfra, widget, self.bundle, "baseline", "1.63.0", "0.5.2")
        if approved:
            _, upload, _ = upload_payload({self.file: b"original"}, archive, plan)
            plan["expectedUploadSha256"] = cartridge_digest(upload)
        raw = json.dumps(plan).encode()
        (archive / "manifest.json").write_bytes(raw)
        check = verify_package(archive, digest(raw))
        self.assertEqual(check, plan)
        return archive, plan, digest(raw)

    def test_all_three_workflow_modes(self):
        for expected, sfra, widget in (
            ("sfra-only", self.sfra, None),
            ("combined", self.sfra, self.widget),
            ("widget-only", None, self.widget),
        ):
            with self.subTest(mode=expected):
                _, plan, _ = self.plan(expected, sfra, widget)
                self.assertEqual(plan["mode"], expected)
                self.assertEqual(list(plan["files"]), [self.file] if sfra else [])
                if sfra:
                    self.assertEqual(plan["candidate"], "nto-widget-pr137")
                else:
                    self.assertIsNone(plan["candidate"])
                self.assertEqual(plan["widgetSha256"], digest(self.bundle.read_bytes()) if widget else None)

    def test_replace_existing_umd_at_the_cartridge_static_path(self):
        archive, plan, _ = self.plan("combined", self.sfra, self.widget)
        name = f"cartridge/static/default/js/inlineAgent/{WIDGET_BUNDLE}"
        baseline = {self.file: b"original", name: b"old static widget"}
        files = apply_overlay(baseline, archive, plan)
        self.assertEqual(files[name], self.bundle.read_bytes())
        self.assertEqual(set(files), set(baseline))

    def test_dry_run_cannot_reach_the_storefront(self):
        archive, _, manifest = self.plan("dry", self.sfra, self.widget)
        with patch("deploy.Sandbox") as sandbox, patch("deploy.run") as run:
            with self.assertRaisesRegex(ValueError, "approved full-cartridge digest"):
                preview([str(archive), manifest, "target.json", "report.json", "intent"])
            sandbox.assert_not_called()
            run.assert_not_called()

    def test_cdn_preview_builds_exact_cartridge_in_both_modes(self):
        cdn = {"commerceClientVersion": "1.72.3", "widgetCdnVersion": "0.5.6",
               "cdnSha256": {"commerceClient": "a" * 64, "widget": "b" * 64}}
        for name, number, mode in (("latest", None, "sfra-latest"), ("pr", "137", "sfra-only")):
            with self.subTest(mode=mode):
                output = self.root / name
                resolved = {"sfra": {**self.sfra, "pr": number}, "expected_active": "dry-run-baseline",
                            "expected_upload_sha256": None, **cdn}
                receipt = assemble_cdn(resolved, self.repo, output)
                plan = verify_package(output, receipt["manifest_sha256"])
                self.assertEqual(plan["mode"], mode)
                self.assertEqual(plan["cdnSha256"], cdn["cdnSha256"])
                self.assertFalse(receipt["live_requested"])
                self.assertEqual(receipt["local_files"], 2)
                self.assertFalse((output / WIDGET_BUNDLE).exists())

    def test_new_commit_reuses_the_same_pr_slot(self):
        _, previous, _ = self.plan("before", self.sfra, None)
        (self.repo / (CARTRIDGE + self.file)).write_text("next PR revision")
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "next revision")
        latest = {**self.sfra, "head": self.git("rev-parse", "HEAD").strip()}
        _, current, _ = self.plan("after", latest, None)
        self.assertEqual(previous["candidate"], current["candidate"])
        self.assertNotEqual(previous["files"], current["files"])

    def test_linked_widget_and_out_of_scope(self):
        row = self.root / "pr.json"
        row.write_text(json.dumps({"body": "PR context\n<!-- zyss-widget-pr: 39 -->"}))
        self.assertEqual(linked_widget(row), "39")
        row.write_text(json.dumps({"body": "<!-- zyss-widget-pr: 39 -->\n<!-- zyss-widget-pr: 40 -->"}))
        with self.assertRaisesRegex(ValueError, "single linked widget"):
            linked_widget(row)
        no_runtime = {**self.sfra, "base": self.sfra["head"]}
        _, plan, _ = self.plan("no-runtime", no_runtime, None)
        self.assertEqual(plan["mode"], "out-of-scope")
        self.assertIsNone(plan["candidate"])

    def test_deployment_scope_rejects_cart_only_and_mixed_runtime_diffs(self):
        outside = self.repo / (CARTRIDGE + "cartridge/controllers/Cart.js")
        outside.parent.mkdir(parents=True)
        outside.write_text("cart feature")
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "unrelated runtime change")
        head = self.git("rev-parse", "HEAD").strip()

        for name, base in (("cart-only", self.sfra["head"]), ("mixed", self.sfra["base"])):
            with self.subTest(name=name):
                _, plan, _ = self.plan(name, {**self.sfra, "base": base, "head": head}, None)
                self.assertEqual(plan["mode"], "out-of-scope")
                self.assertIsNone(plan["candidate"])
                self.assertEqual(plan["files"], {})

    def test_deployment_scope_allows_search_widget_without_packaging_test_files(self):
        search = "cartridge/templates/default/cimulate/inlineAgentWidgetSearch.isml"
        (self.repo / (CARTRIDGE + search)).write_text("search widget")
        docs = self.repo / "e2e"
        docs.mkdir()
        (docs / "README.md").write_text("test setup")
        self.git("add", ".")
        self.git("commit", "--quiet", "-m", "search integration")
        head = self.git("rev-parse", "HEAD").strip()
        _, plan, _ = self.plan("search-only", {**self.sfra, "base": self.sfra["head"], "head": head}, None)
        self.assertEqual(plan["mode"], "sfra-only")
        self.assertEqual(list(plan["files"]), [search])

    def test_preserve_deployed_files_and_reject_conflict_or_tampering(self):
        archive, plan, manifest = self.plan("combined", self.sfra, self.widget)
        live = {self.file: b"original", "cartridge/templates/default/custom.isml": b"NTO customization"}
        payload = apply_overlay(live, archive, plan)
        self.assertEqual(payload[self.file], b"candidate")
        self.assertEqual(payload["cartridge/templates/default/custom.isml"], b"NTO customization")
        self.assertEqual([data for name, data in payload.items() if name.endswith(WIDGET_BUNDLE)], [self.bundle.read_bytes()])
        with self.assertRaisesRegex(ValueError, "conflicting change"):
            apply_overlay({**live, self.file: b"realm edit"}, archive, plan)
        (archive / "overlay" / self.file).write_bytes(b"tampering")
        with self.assertRaisesRegex(ValueError, "differ"):
            verify_package(archive, manifest)

    def test_preserve_customizations_only_if_reviewed_change_is_already_present(self):
        archive, plan, _ = self.plan("sfra", self.sfra, None)
        base = b"first\noriginal\nthird\nfourth\n"
        reviewed = b"first\ncandidate\nthird\nfourth\n"
        deployed = reviewed + b"customization\n"
        (archive / "base" / self.file).write_bytes(base)
        (archive / "overlay" / self.file).write_bytes(reviewed)
        plan["files"][self.file] = {"before": digest(base), "after": digest(reviewed)}

        self.assertEqual(apply_overlay({self.file: deployed}, archive, plan), {self.file: deployed})
        for unexpected in (base + b"customization\n", deployed.replace(b"candidate", b"conflict")):
            with self.subTest(deployed=unexpected):
                with self.assertRaisesRegex(ValueError, "conflicting change"):
                    apply_overlay({self.file: unexpected}, archive, plan)

    def test_base_bytes_are_bound_to_the_manifest(self):
        archive, _, manifest = self.plan("sfra", self.sfra, None)
        (archive / "base" / self.file).write_bytes(b"unreviewed ancestor")
        with self.assertRaisesRegex(ValueError, "Package contents differ"):
            verify_package(archive, manifest)

    def test_pilot_request_pins_the_runtime_revision_and_upload(self):
        path = self.root / "request.json"
        request = {
            "sfra_pr": "147",
            "sfra_head": "a" * 40,
            "expected_active": "baseline",
            "expected_upload_sha256": "b" * 64,
            "commerce_client_version": "1.63.0",
            "widget_cdn_version": "0.5.2",
            "attempt": "1",
        }
        path.write_text(json.dumps(request))
        self.assertEqual(preview_request(path), request)
        for field, invalid in (("sfra_head", "develop"), ("expected_upload_sha256", "")):
            with self.subTest(field=field):
                path.write_text(json.dumps({**request, field: invalid}))
                with self.assertRaisesRegex(ValueError, field):
                    preview_request(path)
        path.write_text(json.dumps({**request, "widget_pr": "39"}))
        with self.assertRaisesRegex(ValueError, "Unexpected SFRA pilot request fields"):
            preview_request(path)

    def test_fork_head_rejected(self):
        row = self.root / "pr.json"
        repo = "SalesforceCommerceCloud/plugin_commerce_client"
        row.write_text(json.dumps({
            "number": 137, "state": "open",
            "head": {"repo": {"full_name": "fork/plugin_commerce_client"}, "sha": "a" * 40},
            "base": {"repo": {"full_name": repo}, "sha": "b" * 40, "ref": "develop"}
        }))
        with self.assertRaisesRegex(ValueError, "same-repository"):
            resolve_pull(json.loads(row.read_text()), repo)

    def test_full_capacity_stops_before_copy(self):
        with patch.dict(os.environ, {"ZYSS_WEBDAV_USER": "fixture", "ZYSS_WEBDAV_KEY": "fixture"}):
            sandbox = Sandbox()
        with patch.object(sandbox, "state", return_value=("baseline", 2)),                 patch.object(sandbox, "inventory", return_value={"baseline": None, "other": None}),                 patch.object(sandbox, "request") as request:
            with self.assertRaisesRegex(ValueError, "capacity reached"):
                sandbox.clone("baseline", "nto-widget-pr137")
            request.assert_not_called()

    def test_reuse_managed_slot_and_skip_identical_upload(self):
        archive, plan, _ = self.plan("sfra", self.sfra, None)
        sandbox = Mock()
        baseline = {self.file: b"original"}
        expected = {self.file: b"candidate"}
        owner = {"pr": "137", "baseline": "baseline"}
        receipt = json.dumps({"owner": owner, "files": {self.file: digest(b"candidate")}}).encode()
        sandbox.state.return_value = ("baseline", 10)
        sandbox.inventory.side_effect = [{"nto-widget-pr137": None}, {"base": None}, {"base": None}]
        sandbox.read_cartridge.side_effect = [baseline, {**expected, SLOT_RECEIPT: receipt}]
        self.assertEqual(managed_upload(sandbox, archive, plan, self.root), baseline)
        sandbox.upload.assert_not_called()
        sandbox.clone.assert_not_called()

    def test_do_not_overwrite_unmanaged_slot(self):
        archive, plan, _ = self.plan("sfra", self.sfra, None)
        sandbox = Mock()
        sandbox.state.return_value = ("baseline", 10)
        sandbox.inventory.return_value = {"nto-widget-pr137": None}
        sandbox.read_cartridge.return_value = {self.file: b"original"}
        with self.assertRaisesRegex(ValueError, "no valid workflow slot receipt"):
            managed_upload(sandbox, archive, plan, self.root)
        sandbox.upload.assert_not_called()
        sandbox.clone.assert_not_called()

    def test_approved_upload_hash_is_checked_before_clone(self):
        archive, plan, _ = self.plan("sfra", self.sfra, None)
        plan["expectedUploadSha256"] = "f" * 64
        sandbox = Mock()
        sandbox.state.return_value = ("baseline", 10)
        sandbox.read_cartridge.return_value = {self.file: b"original"}
        with self.assertRaisesRegex(ValueError, "differs from the approved file hashes"):
            managed_upload(sandbox, archive, plan, self.root)
        sandbox.clone.assert_not_called()
        sandbox.upload.assert_not_called()

    def test_restore_previous_active_version_after_browser_failure(self):
        archive, plan, manifest = self.plan("sfra", self.sfra, None, approved=True)
        baseline = {self.file: b"original"}
        current = "baseline"
        target = plan["candidate"]
        activation = []

        def invoke(command, **options):
            nonlocal current
            if command[:2] == ["b2c", "code"]:
                self.assertEqual(options["env"]["SFCC_ACCOUNT_MANAGER_HOST"], "account-pod5.demandware.net")
            if command[:3] == ["b2c", "code", "activate"]:
                current = command[3]
                activation.append(current)
            if command[0] == "node":
                self.assertNotIn("ZYSS_CODE_CLIENT_SECRET", options["env"])
                raise subprocess.CalledProcessError(1, command)

        with patch.dict(os.environ, {"ZYSS_CODE_CLIENT_ID": "fixture", "ZYSS_CODE_CLIENT_SECRET": "fixture"}),                 patch("deploy.Sandbox") as make_sandbox, patch("deploy.run", side_effect=invoke):
            sandbox = make_sandbox.return_value
            sandbox.state.side_effect = lambda: (current, 10)
            sandbox.read_cartridge.return_value = baseline
            intent = str(self.root / "intent")
            with patch("deploy.managed_upload", return_value=baseline):
                with self.assertRaises(subprocess.CalledProcessError):
                    preview([str(archive), manifest, "target.json", "report.json", intent])
            restore([str(archive), manifest, intent])
        self.assertEqual(activation, [target, "baseline"])

    def test_restore_after_preview_process_is_killed(self):
        archive, plan, manifest = self.plan("sfra", self.sfra, None, approved=True)
        baseline = {self.file: b"original"}
        active = self.root / "active"
        active.write_text("baseline")
        intent = str(self.root / "intent")
        target = plan["candidate"]
        browser_started = multiprocessing.get_context("fork").Event()

        def invoke(command, **options):
            if command[:3] == ["b2c", "code", "activate"]:
                active.write_text(command[3])
            if command[0] == "node":
                browser_started.set()
                time.sleep(60)

        with patch.dict(os.environ, {"ZYSS_CODE_CLIENT_ID": "fixture", "ZYSS_CODE_CLIENT_SECRET": "fixture"}), \
                patch("deploy.Sandbox") as make_sandbox, patch("deploy.run", side_effect=invoke), \
                patch("deploy.managed_upload", return_value=baseline):
            sandbox = make_sandbox.return_value
            sandbox.state.side_effect = lambda: (active.read_text(), 10)
            sandbox.read_cartridge.return_value = baseline
            worker = multiprocessing.get_context("fork").Process(
                target=preview, args=([str(archive), manifest, "target.json", "report.json", intent],)
            )
            worker.start()
            try:
                self.assertTrue(browser_started.wait(5))
                self.assertEqual(active.read_text(), target)
            finally:
                worker.kill()
                worker.join(5)
            self.assertLess(worker.exitcode, 0)
            restore([str(archive), manifest, intent])
        self.assertEqual(active.read_text(), "baseline")

    def test_restore_respects_a_different_active_version(self):
        archive, _, manifest = self.plan("sfra", self.sfra, None)
        intent = self.root / "intent"
        intent.write_text(manifest)
        with patch("deploy.Sandbox") as make_sandbox, patch("deploy.run") as run_command:
            make_sandbox.return_value.state.return_value = ("other", 10)
            with self.assertRaisesRegex(ValueError, "Rollback unverified"):
                restore([str(archive), manifest, str(intent)])
        run_command.assert_not_called()


if __name__ == "__main__":
    unittest.main()
