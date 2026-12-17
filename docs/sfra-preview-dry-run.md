# SFRA preview dry run

The **SFRA preview dry run** workflow builds the UMD from the exact widget PR head. Its artifact, **sfra-widget-candidate**, contains the UMD and a manifest with the commit, SHA-256 and byte count. GitHub Actions builds and publishes only public widget artifacts. The SFRA package stays in an authorized private workspace.

## Verify a paired candidate

Use Node 22, Python 3 and Git. Download and extract **sfra-widget-candidate** from the run for the intended widget SHA. To build it locally from a clean checkout, run:

~~~sh
npm ci
node scripts/sfra-preview-candidate.mjs "$widget_sha" "$candidate_dir"
~~~

Use detached SFRA and packager checkouts from the authorized **plugin_commerce_client** repository. Pin the SFRA base and head, the widget base and head, and the reviewed packager revision. Use a detached checkout of this widget PR for **scripts/sfra-preview/package.py**. Use a fresh output directory under your private workspace.

~~~sh
python3 scripts/sfra-preview-dry-run.py \
  --candidate "$candidate_dir" \
  --widget-sha "$widget_sha" --widget-base "$widget_base" --widget-pr "$widget_pr" \
  --sfra-checkout "$sfra_checkout" \
  --sfra-sha "$sfra_sha" --sfra-base "$sfra_base" --sfra-pr "$sfra_pr" \
  --packager-checkout "$packager_checkout" --packager-sha "$packager_sha" \
  --drawer-version "$drawer_version" --widget-cdn-version "$widget_cdn_version" \
  --output "$private_package_dir"
~~~

The script verifies the artifact digest, checks both local checkouts against their pins, and calls the existing SFRA packager to assemble and verify the runtime overlay and UMD. The output package records a synthetic baseline and lacks a reviewed full-cartridge upload digest. Its manifest hash is dry-run evidence only.

## Manual SFRA preview

The manual workflow runs in `inline-agent-widget` on protected `main` with the `zyss-001-preview` environment. The Run workflow menu is available after the workflow lands on the default branch.

| Mode | SFRA source |
| --- | --- |
| `latest` | Current merged SFRA `develop`, pinned at the start of the run |
| `pr` | The exact head of an open, ready-for-review SFRA PR targeting `develop`, selected by PR URL or full head SHA |

Both modes resolve the stable Commerce Client version and the widget version on `main`, verify the published CDN bytes, and record both SHA-256 hashes in the plan. Source selection treats the private SFRA checkout as data. GitHub Actions uses the environment secret `SFRA_PREVIEW_SOURCE_TOKEN` for read-only **Contents** and **Pull requests** access to `plugin_commerce_client`. Salesforce credentials stay in the same protected environment and are scoped to the upload and restore steps. The workflow keeps private cartridge files and detailed logs on the runner.

### Dry run

Leave `expected_upload_sha256` and `expected_manifest_sha256` empty. The dry run reads Git and the CDN and compares the assembled cartridge to the exact selected Git tree. It makes no Salesforce requests. The same entry point also supports local dry runs using your existing GitHub access. Keep the files in a private directory and use a detached SFRA checkout matching `sfra.head` in `resolved.json`.

~~~sh
python3 -B scripts/sfra-preview/cdn_pilot.py resolve "$private_dir/resolved.json" --mode latest
python3 -B scripts/sfra-preview/cdn_pilot.py assemble "$private_dir/resolved.json" "$sfra_checkout" "$private_dir/package"
~~~

For PR mode, replace `--mode latest` with `--mode pr --ref "$sfra_pr_url_or_head_sha"`. To exercise a merged delta, pass the earlier Git SHA as `--deployed-source` in latest mode.

### Approved live preview

A live run requires a separate read-only sandbox baseline inspection, the expected active code version, and explicit approval for the upload, temporary activation and restoration. Latest mode also requires the Git source SHA verified for the active realm cartridge. Local `deploy.py inspect` computes the upload digest from the actual realm baseline. Reassemble locally with that digest to get the exact manifest hash that binds the source and CDN pins. Supply both reviewed hashes to the manual run. A moving PR or CDN pin invalidates the manifest.

The approved job installs the locked uploader from the widget checkout, uploads a complete cartridge to an inactive version, verifies the readback, then checks PDP, PLP, and SRP in Chromium. It restores the prior active version and requires the storefront to serve the reviewed CDN releases. The run makes no preference changes and sends zero shopper questions. The existing deployed-target opt-ins keep their own workflows.
