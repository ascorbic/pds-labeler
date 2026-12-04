This file provides guidance to agentic coding tools when working with code in this repository.

## ⚠️ Template Setup Required

**This is currently a template repository.** If you see this message, check if this is a new repo based on the template, by seeing if the git remote is ascorbic/worker-template. If not, you need to set up a new project by updating the following:

1. **Worker name**: Update `worker.name` in `cloudflare.config.ts` and `name` in `package.json` to your new Worker name
2. **README**: Update README.md with your project information
3. **Test files**: Update the `GREETING` binding in `cloudflare.config.ts` and the matching assertion in `test/index.test.ts`, and rename the test file if appropriate
4. **Workers Builds**: Deploys run on Cloudflare's [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/), not GitHub Actions. Tell the user to connect the repository in the Cloudflare dashboard (Worker → **Settings** → **Build**), leaving the build command empty and setting the deploy command to `pnpm run deploy` (`cf deploy`, which builds first).

5. **GitHub Secrets**: For `CLAUDE_CODE_OAUTH_TOKEN` (used by claude.yml): Tell the user to open Claude Code and run the `/install-github-app` command, which will guide them through setting up the GitHub app and automatically add the secret to their repository. Note: The user must be a repository admin to install the GitHub app and add secrets.

6. **Repository Settings and Branch Protection**: Configure repository settings and branch protection rules using the GitHub CLI. Get the current repository name first:

   ```bash
   # Get repository name (format: owner/repo)
   REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner)

   # Configure repository settings
   gh api repos/$REPO --method PATCH \
     -f allow_squash_merge=true \
     -f allow_merge_commit=false \
     -f allow_rebase_merge=false \
     -f delete_branch_on_merge=true \
     -f allow_auto_merge=true \
     -f allow_update_branch=true \
     -f squash_merge_commit_message=COMMIT_MESSAGES \
     -f squash_merge_commit_title=COMMIT_OR_PR_TITLE \
     -f has_wiki=false

   # Create branch protection ruleset for main branch
   gh api repos/$REPO/rulesets --method POST --input - <<'EOF'
   {
     "name": "main",
     "target": "branch",
     "enforcement": "active",
     "conditions": {
       "ref_name": {
         "include": ["~DEFAULT_BRANCH"],
         "exclude": []
       }
     },
     "rules": [
       {"type": "deletion"},
       {"type": "non_fast_forward"},
       {"type": "required_linear_history"},
       {
         "type": "pull_request",
         "parameters": {
           "required_approving_review_count": 0,
           "dismiss_stale_reviews_on_push": false,
           "require_code_owner_review": false,
           "require_last_push_approval": false,
           "required_review_thread_resolution": false,
           "allowed_merge_methods": ["merge", "squash", "rebase"]
         }
       },
       {
         "type": "required_status_checks",
         "parameters": {
           "strict_required_status_checks_policy": true,
           "do_not_enforce_on_create": true,
           "required_status_checks": [
             {"context": "test"},
             {"context": "Validate PR title"}
           ]
         }
       }
     ],
     "bypass_actors": [
       {"actor_type": "RepositoryRole", "actor_id": 5, "bypass_mode": "always"}
     ]
   }
   EOF
   ```

After setup, remove this section from AGENTS.md.

## Repository Structure

A standalone Cloudflare Worker built with the `cf` CLI, Vite+ and the Cloudflare Vite plugin.

- `src/index.ts` — the Worker entrypoint
- `test/` — Vitest tests that run inside workerd via `@cloudflare/vitest-plugin`, using the Worker and bindings from `cloudflare.config.ts`
- `cloudflare.config.ts` — Worker configuration, via `defineConfig` from `cf/config` (there is no wrangler.jsonc, and no Wrangler dependency at all)
- `vite.config.ts` — Vite+ config: the Cloudflare Vite plugin, oxlint, and oxfmt
- `vitest.config.ts` — test config: `cloudflareTest({ config: true })`, which loads `cloudflare.config.ts`
- `.cloudflare/types/` — generated `Env` and runtime types; not committed. `cf workers types` regenerates them (runs on `postinstall`, or `pnpm types`)

## Commands

- `pnpm dev` — start the dev server (`cf dev`, which delegates to `vp dev`). The local explorer is at `/cdn-cgi/local/explorer`
- `pnpm test` — run the tests in workerd (`vp test`)
- `pnpm check` — format check, lint, and type check in one pass (`vp check`)
- `pnpm fix` — apply formatting and safe lint fixes
- `pnpm build` — production build (`cf build`, which delegates to `vp build`) into `.cloudflare/output/`
- `pnpm types` — regenerate the types in `.cloudflare/types/` (`cf workers types`)
- `pnpm deploy` — `cf deploy`, which builds and then deploys (requires `cf auth login` or `CLOUDFLARE_API_TOKEN`). Pass `--prebuilt` to reuse an existing build. Production deploys normally happen via Workers Builds on push to main, not from CI or local machines

## Configuration Architecture

- **`cloudflare.config.ts` is the source of truth for the Worker**: name, entrypoint, compatibility date and flags, bindings, observability. It uses `defineConfig({ worker: { ... } })` from `cf/config`, which the `cf` CLI, the Vite plugin and the Vitest plugin all read. Its exports are schema-validated, so don't add extra exports.
- The entrypoint uses the `with { type: "cf-worker" }` import attribute. This is what makes `Env` and `exports` inference work — keep that form when changing the entrypoint.
- **Bindings**: declare them in `cloudflare.config.ts` under `env` (e.g. `MY_KV: bindings.kv()`, `GREETING: bindings.text("...")`, with `bindings` from `cf/config`). The `Env` type is inferred from them — run `pnpm types` after config changes. Read them in the Worker with `import { env } from "cloudflare:workers"`. Tests pick them up automatically.
- **Version pins that must move together**: `vite` and `vitest` are dev dependencies _and_ `pnpm-workspace.yaml` overrides, pinned to exactly what the installed `vite-plus` depends on (`pnpm view vite-plus@<version> dependencies`: `vite` is `npm:@voidzero-dev/vite-plus-core@<version>`). Update all four whenever `vite-plus` changes, so plugins share Vite+'s Vite and Vitest. Import test APIs from `vite-plus/test`.
- `pnpm-workspace.yaml` also has `minimumReleaseAgeExclude` entries for releases that were less than a day old when the lockfile was updated (pnpm holds those back by default). Remove them once they've aged.

## Testing

- Tests run inside workerd through `@cloudflare/vitest-plugin`. Use `SELF.fetch()` from `cloudflare:test` for integration tests against the Worker's default export; `env` from `cloudflare:workers` gives the configured bindings. Unit tests can import modules from `src/` directly.
- The root `tsconfig.json` covers `test/` too, with `@cloudflare/vitest-plugin/types` for the `cloudflare:test` module.

## Development Workflow

- Uses **pnpm**, wrapped by **Vite+** (`vp`), with **`cf`** for Cloudflare-specific commands. Format and lint are oxfmt/oxlint via `vp check` — there is no prettier or eslint. Type checking runs inside `vp check` (tsgolint with `typeAware`/`typeCheck` enabled).
- Formatting uses tabs (configured in `vite.config.ts` under `fmt`).
- CI (test.yml) runs `vp check`, `vp test`, and `vp build` via the `voidzero-dev/setup-vp` action.
