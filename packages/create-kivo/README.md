# create-kivo

Scaffolds a Hono + TypeScript project (Cloudflare Workers by default, Node with `--runtime node`) ready for the `kivo` CLI.

Not on npm yet. Build the repository from source and set the `kivo` alias as in the [Quick start](../../README.md#quick-start). `kivo create` does the same thing as this package:

```bash
kivo create my-api
```

Options: `--package-manager <npm|pnpm|yarn|bun>`, `--validation <zod|none>`, `--runtime <cloudflare-workers|node>`, `--yes`, `--skip-install`, `--skip-git`, `--help`.

Requires Node >= 22.

Docs: [create-kivo](../../docs/cli/create-kivo.md), [Getting started](../../docs/cli/getting-started.md), [repository README](../../README.md).

## License

[MIT](../../LICENSE)
