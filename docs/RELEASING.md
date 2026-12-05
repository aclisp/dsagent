# Releasing DSCode

DSCode ships standalone executables on GitHub Releases and container images on
Docker Hub. The npm packages remain private.

## Normal release flow

1. Choose the next semver version and apply it to both `package.json`
   and `packages/core/package.json`. For example, for a patch release:

   ```bash
   npm version patch --no-git-tag-version
   npm version patch --no-git-tag-version --prefix packages/core
   pnpm check
   ```

2. Land the version bump on `dev` via a PR, then open the release PR from `dev`
   to `main`. Wait for CI to pass, then merge using the repository's
   [merge-commit ruleset](https://github.com/aclisp/dsagent/rules/28812631).
3. After CI passes on the new `main` commit, the
   [release workflow](../.github/workflows/release.yml) creates the tag and Release
   if the version changed. Let automation create the tag; do not move a release tag.

## Verify the release

- Confirm `vX.Y.Z` and its [GitHub Release](https://github.com/aclisp/dsagent/releases)
  point to the release merge commit.
- Check that the release includes archives for macOS arm64, Linux x64, and
  Windows x64, with a SHA-256 file inside each archive. The Release can appear
  before all three uploads finish.
- Confirm the image workflow published `docker.io/aclisp/dsagent:X.Y.Z` and
  `docker.io/aclisp/dsagent:X.Y.Z-lean`. `latest` and `lean` are moving aliases;
  production deployments should pin a version or image digest.

## Retry failures

- **No GitHub Release:** Check CI on `main` and the **Create GitHub release** run.
  Automatic releases require a version change and only run for the current tip of `main`.
- **Missing executable:** Use **Re-run failed jobs** on the original release run.
  Rerunning the whole workflow after the Release exists skips the asset jobs.
- **Failed image publication:** Run [**Publish Docker images**](../.github/workflows/publish-image.yml)
  manually on `main` with `tag` set to the existing `vX.Y.Z`. Leave `sha` blank to
  use the tag target. If login fails, check the `DOCKERHUB_USERNAME` and
  `DOCKERHUB_TOKEN` repository secrets.

**Do not use the image retry workflow to backfill an old release unless you intend
to move `latest` and `lean` back to it.** A manual run also updates those aliases;
it does not move the Git tag.
