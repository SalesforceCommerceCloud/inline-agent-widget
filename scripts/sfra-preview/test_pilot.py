import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from cdn_pilot import resolve_pr
from package import REPOSITORIES, WIDGET_BUNDLE, digest
from pilot import ARTIFACT, WORKFLOW, download_widget, parse_request


class PilotArtifactTest(unittest.TestCase):
    def setUp(self):
        self.bundle = b"exact public widget bundle"
        self.request = {
            "sfra_pr": "147", "sfra_sha": "a" * 40, "widget_pr": "46", "widget_sha": "b" * 40,
            "widget_run": "123", "widget_digest": digest(self.bundle),
            "drawer_version": "1.63.0", "widget_cdn_version": "0.5.2",
        }
        self.run = {
            "path": WORKFLOW, "event": "pull_request", "conclusion": "success", "head_sha": self.request["widget_sha"],
            "head_repository": {"full_name": "SalesforceCommerceCloud/inline-agent-widget"},
            "pull_requests": [{"number": 46}],
        }
        archive = io.BytesIO()
        with ZipFile(archive, "w") as zipped:
            zipped.writestr(WIDGET_BUNDLE, self.bundle)
            zipped.writestr("candidate.json", json.dumps({
                "widgetSha": self.request["widget_sha"], "sha256": digest(self.bundle), "bytes": len(self.bundle)
            }))
        self.archive = archive.getvalue()
        self.metadata = {"artifacts": [{
            "id": 456, "name": ARTIFACT, "expired": False, "size_in_bytes": len(self.archive),
            "digest": "sha256:" + digest(self.archive),
        }]}
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.directory = Path(work.name) / "candidate"

    def test_accept_reviewed_widget_artifact(self):
        with patch("pilot.api", side_effect=[json.dumps(self.run), json.dumps(self.metadata), self.archive]):
            file = download_widget(self.request, self.directory)
        self.assertEqual(file.read_bytes(), self.bundle)

    def test_reject_run_from_another_pr(self):
        self.run["pull_requests"] = [{"number": 42}]
        with patch("pilot.api", return_value=json.dumps(self.run)) as api:
            with self.assertRaisesRegex(ValueError, "exact widget PR"):
                download_widget(self.request, self.directory)
        api.assert_called_once()
        self.assertFalse(self.directory.exists())

    def test_reject_altered_archive_or_unreviewed_digest(self):
        for message, raw, expected in (
            ("ZIP checksum", b"changed archive", self.request["widget_digest"]),
            ("reviewed artifact", self.archive, "0" * 64),
        ):
            with self.subTest(message=message):
                with patch("pilot.api", side_effect=[json.dumps(self.run), json.dumps(self.metadata), raw]):
                    with self.assertRaisesRegex(ValueError, message):
                        download_widget({**self.request, "widget_digest": expected}, self.directory)
                self.assertFalse(self.directory.exists())

    def test_live_requires_both_approval_inputs(self):
        self.assertEqual(parse_request(json.dumps(self.request)), self.request)
        preflight = {**self.request, "expected_active": "baseline"}
        self.assertEqual(parse_request(json.dumps(preflight)), preflight)
        with self.assertRaisesRegex(ValueError, "requires the expected active version"):
            parse_request(json.dumps({**self.request, "expected_upload_sha256": "c" * 64}))


class CdnPilotSourceTest(unittest.TestCase):
    def test_url_and_head_sha_select_the_same_open_pr(self):
        repo = REPOSITORIES["sfra"]
        sha = "b" * 40
        row = {
            "number": 158, "draft": False, "state": "open",
            "head": {"sha": sha, "repo": {"full_name": repo}},
            "base": {"sha": "a" * 40, "ref": "develop", "repo": {"full_name": repo}},
        }
        with patch("cdn_pilot.api", side_effect=[json.dumps(row), json.dumps([row]), json.dumps(row)]):
            by_url = resolve_pr(f"https://github.com/{repo}/pull/158")
            self.assertEqual(resolve_pr(sha), by_url)
        with patch("cdn_pilot.api", return_value=json.dumps({**row, "draft": True})):
            with self.assertRaisesRegex(ValueError, "ready-for-review"):
                resolve_pr(f"https://github.com/{repo}/pull/158")
