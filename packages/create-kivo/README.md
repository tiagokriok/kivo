# create-kivo

Scaffolds a Hono + TypeScript project (Cloudflare Workers by default, Node with `--runtime node`) ready for the `kivo` CLI.

```bash
npm create kivo@latest my-api
pnpm create kivo my-api
yarn create kivo my-api
bun create kivo my-api
```

Options: `--package-manager <npm|pnpm|yarn|bun>`, `--validation <zod|none>`, `--runtime <cloudflare-workers|node>`, `--yes`, `--skip-install`, `--skip-git`, `--help`.

Requires Node >= 22.

Docs: [create-kivo](../../docs/cli/create-kivo.md), [Getting started](../../docs/cli/getting-started.md), [repository README](../../README.md).

## License

[MIT](../../LICENSE)
