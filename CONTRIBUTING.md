# Contributing to FreedomTTV

Create a branch from `main` and keep each pull request focused on one change.

## Run locally

Use Node.js 24 and npm. Load `extension/` unpacked for development.

```sh
npm ci --ignore-scripts
npx playwright-core install chromium
npm test
```

Tests run against local fixtures in temporary browser profiles. Set `FTTV_BROWSER` to the path of a compatible browser executable to test another build. On Windows, `npm run package` creates and verifies the extension ZIP in `dist/`.

## Open a pull request

- Start the title with `fix:`, `feat:`, `docs:`, `test:`, `refactor:` or `chore:`, followed by a short description.
- Fill in the PR template. Explain how to reproduce a bug and how you confirmed the fix.
- When GitHub requests **Test and package** for a pull request, the labeler syncs `popup`, `playback`, `layout`, `updates`, `tests`, `documentation` and `ci` based on the changed files. Add `bug` or `enhancement` manually when appropriate.
- Use synthetic channels for screenshots. Keep credentials, personal paths, live samples, diagnostic reports and research out of Git. Use your GitHub noreply address for commits.

## Maintain automatic labels

Keep the workflow name and path in [labels.yml](.github/workflows/labels.yml) in sync with [check.yml](.github/workflows/check.yml). The labeler uses [the rules on the default branch](.github/labeler.yml) and GitHub's pull request metadata. Keep pull request code, artifacts and caches out of this write-enabled job.

## Publish an update

Maintainers bump the version in `extension/manifest.json`, `package.json` and the lockfile together. After merging and testing, push the matching `vX.Y.Z` tag on the reviewed commit. The workflow tests the ZIP and publishes a GitHub release. A push to `main` alone runs checks only.
