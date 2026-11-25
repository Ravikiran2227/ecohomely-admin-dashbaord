# ADR-0001 — Three repositories, no fourth

**Amended 2026-11-18.** The first version of this ADR created a separate platform repository.
That is no longer the plan either: **there are exactly three repositories**, and the platform
lives inside the admin dashboard's repo at `platform/`, beside the `functions/` backend that
already lives there.

**Date:** 2026-11-18 · **Status:** Accepted · **Supersedes:** plan.md D1 and §3.2

---

## Decision

The three apps **stay in their own git repositories**. No merge, no `apps/` directory.

`ecohomely/` becomes the **platform repository** — shared packages and the API. Apps consume the
shared code as **published, versioned npm packages**, not as workspace siblings.

```
dashbord 1/dashbord/          REPO 1 — admin dashboard + the platform
├─ src/                       the dashboard UI (unchanged)
├─ functions/                 existing Cloud Functions (unchanged)
└─ platform/                  ← everything new lives here
   ├─ packages/               published to GitHub Packages as @eco/*
   ├─ services/api/           Fastify API → Cloud Run
   ├─ security/               firestore/storage rules + tests
   └─ cloudbuild.yaml

ecohomely-tolet/              REPO 2 — customer app     ─┐
ecohomely-partner/            REPO 3 — partner app      ─┴─ "@eco/sdk": "^1.2.0"
```

**Why the dashboard repo.** It already contains the backend (`functions/` — the 40-route Express
API). Putting the replacement API beside the thing it replaces keeps the migration in one place and
one review. The two mobile apps stay untouched.

## Why the original plan said merge

plan.md D1 argued for a monorepo because **16 util modules are duplicated across the two apps and
have all drifted** — `buildPartnerServiceTree.js` differs by 244 lines, `fcmTokenManager.js` by 210.
That problem is real and does not go away.

## Why it is still solvable without merging

The monorepo was one way to get **one copy of shared code**. A published package is another. The
deduplication still happens; it arrives by version bump instead of by import path.

What is genuinely lost:

| | Monorepo | Published packages |
|---|---|---|
| One copy of shared code | ✅ | ✅ |
| Atomic change across API + apps | ✅ | ❌ — two PRs, two releases |
| Instant contract break detection | ✅ compile error | ⚠️ when the app upgrades |
| Independent release cadence | ❌ | ✅ |
| Separate access control per repo | ❌ | ✅ |
| Existing git history and CI | rewritten | **untouched** |

**The real cost is version lag.** Change a contract in the platform repo and the apps keep building
against the old one until someone upgrades. The mitigation is below, and it is not free — but it is
smaller than rewriting the history of eight repositories, which plan.md §14.4 itself listed as an
unresolved decision needing a canonical remote.

## How the lag is contained

1. **Semver, enforced by CI.** A breaking change to `@eco/contracts` requires a major bump. The API
   serves `/v1` for six months past a `/v2` (plan.md §3.3), so a lagging app keeps working.
2. **One generated SDK.** Apps never hand-write a request. `@eco/sdk` is generated from the OpenAPI
   document, so a contract change becomes a typed break at upgrade time rather than a runtime 400.
3. **Version telemetry.** Apps already send `X-App-Version` (§3.3). The API can report which versions
   are live, so "who is behind" is a number, not a guess.
4. **A contract test in each app's CI** against the published OpenAPI — catches drift without needing
   one repository.

## Cost

**Zero.** GitHub Packages is free for private packages on a private repository. No registry to run.

## What this changes in work already done

**Almost nothing.** The packages were built as workspace packages, which publish unchanged. No app
has been moved. `pnpm-workspace.yaml` keeps covering `packages/*` and `services/*` inside this repo
only.

Two mechanical changes: each package gets a `publishConfig` and a real version, and a publish
workflow is added.

## What stays from plan.md

Everything except D1 and §3.2. The API design, the 14 modules, security, caching, rate limiting, the
phased rollout and the strangler migration are all independent of repository layout.
