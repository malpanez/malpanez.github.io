# CI/CD Guide

One workflow, `.github/workflows/ci.yml`: lint once, build once, test the built artifact, deploy that artifact.

## Triggers

- Push to `main` or `develop`, pull request to `main`, manual `workflow_dispatch`.
- No `schedule`: GitHub disables a workflow with a cron after 60 days without repository activity, which
  would stop PR checks and the deploy.
- A newer run cancels an older one on the same ref, except on `main`.

## Jobs

```text
lint ─────────────────────────────────────────────┐
build ──┬── links ────────────────────────────────┤
        └── lighthouse ───────────────────────────┼── deploy (push to main only)
security-scan ────────────────────────────────────┤
spell-check ──────────────────────────────────────┘
dependency-review (pull requests only)
```

- `lint` (ubuntu-slim): `pre-commit run --all-files`, then gitleaks over the full git history.
- `build` (ubuntu-slim): `npm run build`; checks that `dist/robots.txt` exists and `dist/sitemap.xml` is
  well-formed XML; uploads `dist/` as the `site` artifact.
- `links` (ubuntu-slim): lychee on the `site` artifact and the Markdown files; a broken link fails the job.
- `lighthouse` (ubuntu-latest): serves the `site` artifact with `scripts/serve-csp.mjs` (production CSP and
  security headers) and runs Lighthouse CI against `.github/lighthouserc.json`. On a push to `main` it also
  compares `.github/csp.txt` with the live header and warns on a mismatch.
- `security-scan` (ubuntu-latest): Grype on the checkout; fails on high or critical, SARIF goes to the
  Security tab.
- `spell-check` (ubuntu-latest, Docker action): rojopolis spellcheck with `.github/spellcheck-config.yml`.
- `dependency-review` (ubuntu-slim, PRs only): fails a PR that adds a dependency with a high or critical
  advisory. Not a deploy dependency.
- `deploy` (ubuntu-latest, push to `main` only): needs every job above except `dependency-review`; uploads
  the tested `site` artifact to GitHub Pages, deploys, purges Cloudflare.

The deploy never rebuilds: GitHub Pages receives the same `dist/` that `links` and `lighthouse` tested.

## Lint contract: pre-commit

`.pre-commit-config.yaml` holds every linter; CI runs the same file once.

- pre-commit-hooks: trailing whitespace, end of file, YAML, JSON, merge conflicts, large files.
- markdownlint-cli2 (config `.markdownlint-cli2.jsonc`).
- actionlint and zizmor for the workflows.
- gitleaks: the commit hook scans staged changes; the `gitleaks-history` hook (manual stage) scans the
  whole history and runs in CI.
- Local hooks `npm run lint:html`, `lint:css`, `lint:js`: tool versions come from `package-lock.json`.

Run locally:

```bash
npm ci --ignore-scripts
uvx pre-commit install
uvx pre-commit run --all-files
uvx pre-commit run --hook-stage manual gitleaks-history --all-files
```

## Accessibility and performance gate

Lighthouse is the only accessibility gate: the `categories:accessibility` assertion (minScore 0.93) runs
Lighthouse's axe-core ruleset on every URL in `.github/lighthouserc.json`. The step is blocking; never add
`continue-on-error`. Results are kept as the `lighthouse-results` workflow artifact only; nothing is
uploaded to public storage.

Run it locally (never `autorun`, which uploads):

```bash
npm run build
node scripts/serve-csp.mjs 8080 dist &
CHROME_PATH=/usr/bin/google-chrome npx @lhci/cli@0.15.1 collect --config=.github/lighthouserc.json
npx @lhci/cli@0.15.1 assert --config=.github/lighthouserc.json
```

## Content Security Policy

The production CSP is set by Cloudflare (`homelabforge-terraform/rulesets.tf`), not by the site, and it
allows no inline `<script>`. `.github/csp.txt` holds the same policy on one line and **must match the
`Content-Security-Policy` value in `rulesets.tf`**: change both together.

- `scripts/serve-csp.mjs` (Node built-ins only) serves `dist/` with that CSP plus the other headers
  Cloudflare sends (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`;
  not HSTS). `npm run start:dist` (http-server) sends no CSP: do not use it to test the CSP.
- `errors-in-console` and `inspector-issues` are error assertions (`maxLength` 0, pessimistic over runs), so
  a CSP violation fails the job.
- Lighthouse blocks `https://api.github.com/*` (`blockedUrlPatterns`) so the "Last push" widget's
  unauthenticated API call cannot hit a rate limit and log a network error. Chrome checks the CSP before
  the request is blocked, so a `connect-src` without `api.github.com` still fails the assertions; the
  blocked request itself is ignored by `errors-in-console` (`ERR_BLOCKED_BY_CLIENT.Inspector`).
- On a push to `main`, the lighthouse job warns (never fails) when `csp.txt` differs from the live header,
  because the Cloudflare change is applied separately.

## Deploy

On a push to `main` with every check green, `deploy` publishes to GitHub Pages (`build_type=workflow`) and
purges the Cloudflare cache when the `CLOUDFLARE_API_TOKEN` secret and `CLOUDFLARE_ZONE_ID` variable exist.
Without the purge, HTML cached for an hour points at content-hashed CSS/JS the new build deleted.

## Supply chain

- Every action is pinned by full commit SHA with a `# vX.Y.Z` comment; pre-commit hook revs are SHAs
  with a `# frozen: vX.Y.Z` comment; pre-commit itself is pinned in `ci.yml` (`uvx pre-commit@X.Y.Z`).
- Nothing is adopted until it is 14 days old.
- Top-level `permissions: {}`; each job asks only for what it needs; checkouts do not persist credentials.

## Dependency updates: Renovate

`renovate.json` (repository root). It only runs once this repository is added to the Renovate app's
repository selection; until then dependency bumps (and removing the `.grype.yaml` exceptions) are manual.

- Weekly, before 4am on Monday (Europe/Madrid); `minimumReleaseAge` 14 days.
- Managers: npm, GitHub Actions (digest-pinned, grouped), pre-commit hook revs, and a regex manager for
  the pre-commit version in `ci.yml`.
- Weekly lock file maintenance regenerates `package-lock.json` so transitive fixes land.
- Minor and patch updates automerge once the PR checks pass; majors wait for approval on the Dependency
  Dashboard.
- Validate changes with
  `npx --yes --package renovate@<version> -- renovate-config-validator --strict --no-global renovate.json`.
