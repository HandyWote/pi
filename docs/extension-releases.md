# Extension Releases

This repository develops and publishes the independently versioned Pi extensions under `extensions/*`. Pi itself is consumed from published `@earendil-works` packages.

## Package Contract

Every publishable extension must:

- use a directory slug matching the final segment of its npm package name;
- use a stable `x.y.z` version independent of other extensions;
- declare at least one `pi.extensions` entry;
- provide `build`, `check`, and `test` scripts;
- include its build output and documentation in the packed package.

## Prepare Versions

Bump every publishable extension independently from its current version:

```bash
npm run version:extensions -- patch
```

Bump only selected extensions in one operation:

```bash
npm run version:extensions -- minor pi-todo pi-foo
```

The command updates each selected manifest and CHANGELOG, then refreshes `package-lock.json`. Commit the extension source, manifest, CHANGELOG, and lockfile together.

## Automatic Publish

On a push to `main`, `.github/workflows/publish-extensions.yml` compares changed extension manifests with the previous commit. A package is selected only when its `version` changed.

The workflow installs published Pi dependencies, then builds, checks, tests, and dry-run packs every selected extension. It publishes each unpublished version with npm provenance, then creates one lightweight tag for that successfully published package:

```text
pi-todo@0.1.1
pi-foo@0.3.0
```

A rerun accepts tags already pointing at the release commit and skips versions already present on npm. A failed publish cannot leave a new release tag ahead of its npm package.

Each new npm package must be bootstrapped once (a first manual publish) and given a credential for the `npm-publish` environment.

The workflow authenticates with a granular npm access token stored as the `NPM_TOKEN` environment secret. It cannot use OIDC trusted publishing yet: npm's token exchange rejects GitHub repositories that use immutable subject claims (`repo:owner@id/repo@id:ref:...`), which are mandatory for repositories created after 2026-07-15 and cannot be disabled (`PUT /repos/{owner}/{repo}/actions/oidc/customization/sub` with `use_immutable_subject: false` reports success but leaves the setting on). The registry answers `package not found` and npm falls back to whatever credential it has. See npm/cli#9969; once that is fixed, remove `registry-url` and `NODE_AUTH_TOKEN` from the workflow and reinstate the trusted publisher.
