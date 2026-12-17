# SFRA preview dry run

The **SFRA preview dry run** workflow builds the UMD from the exact widget PR head. Its artifact, **sfra-widget-candidate**, contains the UMD and a manifest with the commit, SHA-256 and byte count. GitHub Actions builds and publishes only public widget artifacts. The SFRA package stays in an authorized private workspace.

## Verify a paired candidate

Use Node 22, Python 3 and Git. Download and extract **sfra-widget-candidate** from the run for the intended widget SHA. To build it locally from a clean checkout, run:

~~~sh
npm ci
node scripts/sfra-preview-candidate.mjs "$widget_sha" "$candidate_dir"
~~~

Use detached SFRA and packager checkouts from the authorized **plugin_commerce_client** repository. Pin the SFRA base and head, the widget base and head, and the reviewed packager revision. The packager checkout must include **scripts/sfra-preview/package.py** from SFRA PR #149. Use a fresh output directory under your private workspace.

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

## Private SFRA pilot draft

[SFRA companion #167](https://github.com/SalesforceCommerceCloud/plugin_commerce_client/pull/167) is the proposed private executor for the sandbox with existing protected credentials. Its manual choices are current merged SFRA `develop` and the exact head of a ready-for-review SFRA PR. Both use published, pinned CDN bundles. Use the local command above to test the unpublished widget artifact separately.

A live SFRA run requires a verified sandbox baseline, a reviewed full-cartridge upload digest, and explicit approval. Link the sanitized test and restoration result on the widget PR. The existing deployed-target diagnostics remain available.
