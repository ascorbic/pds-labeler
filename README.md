# worker-template

Template for standalone Cloudflare Workers.

## Stack

- [Vite+](https://viteplus.dev/) (`vp`) — dev server, build, test, lint, format, and type checking in one toolchain
- [`cf`](https://www.npmjs.com/package/cf) — the Cloudflare CLI (1.0 release candidate), for dev, build, deploy and everything Cloudflare
- [`@cloudflare/vite-plugin`](https://developers.cloudflare.com/workers/vite-plugin/) 2.0, with `cloudflare.config.ts` from `cf/config`
- Vitest with [`@cloudflare/vitest-plugin`](https://www.npmjs.com/package/@cloudflare/vitest-plugin), running tests inside workerd against the config in `cloudflare.config.ts`. No Wrangler
- TypeScript, pnpm

## Commands

```sh
pnpm dev      # dev server (with the Cloudflare local explorer at /cdn-cgi/local/explorer)
pnpm test     # test the Worker in workerd
pnpm check    # format, lint, and type check
pnpm fix      # same, but auto-fix
pnpm build    # production build
pnpm types    # regenerate Env and runtime types
pnpm deploy   # build and deploy via cf
```

## Configuration

- [cloudflare.config.ts](cloudflare.config.ts) — the Worker itself: name, entrypoint, compatibility, bindings. `Env` types are inferred from the bindings you declare here and generated into `.cloudflare/types/` by `cf workers types` (run on install, or with `pnpm types`).
- [vite.config.ts](vite.config.ts) — Vite, oxlint, and oxfmt.
- [vitest.config.ts](vitest.config.ts) — tests, via `cloudflareTest({ config: true })`, which reads `cloudflare.config.ts`.

## Template setup

This is a template repository. After creating a repo from it, follow the setup steps in [AGENTS.md](AGENTS.md) — or just ask Claude to do it.
