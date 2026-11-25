# What goes in git, and what must never

**Short answer: commit the code. Never commit a secret.**

## The platform code was in no repository at all

`C:\ecohomely` had no `.git`. That was not a safety decision — nobody ran `git init`. Until
2026-11-18 the API, the packages and the security rules existed **only on one laptop**: no history,
no backup, no review, no way to see who changed what. Losing that folder lost the work.

It now lives in the dashboard repo at `platform/`, where it is versioned like everything else.

## "What is the loophole if we commit and push?"

For **code**: none. Committing code is the point of version control. The risk runs the other way.

For **secrets**: committing one is close to irreversible.

- A pushed secret is in every clone, every fork, and GitHub's own history.
- **Deleting the commit does not help.** The object survives in the repository and in anyone's
  existing checkout.
- The only real remedy is to **rotate the credential**, then rewrite history (`git filter-repo`),
  then have everyone re-clone.

Finding S4 is exactly this: Razorpay keys and Firebase service-account keys are already committed in
this project's history. That is why rotation is a Stage 0 task and why the history purge (step 12.1)
exists.

## What is ignored, and why

| Ignored | Reason |
|---|---|
| `platform/**/node_modules` | Reinstallable from the lockfile; megabytes of noise |
| `platform/**/dist` | Build output; rebuilt by CI |
| `platform/.env`, `.env.*` | **Secrets.** `.env.example` is committed, with no real values |
| `**/admin-reset-links.*.txt` | **Credentials.** A password-reset link is a password |
| `*.log` | Can contain PII and request data |

Everything else under `platform/` is committed on purpose: source, tests, rules, contracts, CI,
Dockerfile, ADRs.

## Two defences, because one is not enough

1. **`.gitignore`** stops the obvious mistake.
2. **gitleaks** (`platform/security/gitleaks/`) catches what `.gitignore` misses — a key pasted into
   a source file, a token in a test fixture. The pre-commit hook warns; the CI job fails the build.

`.gitignore` only knows filenames. gitleaks reads content. A secret hardcoded in `config.js` passes
the first and is caught by the second.

## Before the first push

```bash
cd "dashbord 1/dashbord"
git status --porcelain platform | head -40      # review what is about to be added
gitleaks detect --config platform/security/gitleaks/.gitleaks.toml --no-banner
```

If gitleaks reports anything, **rotate that credential first**, then remove it, then commit.
