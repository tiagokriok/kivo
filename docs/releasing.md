# Releasing

Two packages go to npm, always with the same version: `@tiagokriok/kivo` (`packages/cli`) and `create-kivo` (`packages/create-kivo`), which depends on that exact version of the CLI.

Publish with pnpm, never `npm publish`: pnpm replaces `workspace:*` with the real version.

## Before the first publish

- An npm account with two-factor authentication. The `@tiagokriok` scope only accepts packages from the npm user or organization with that name.
- `npm login`, then `npm whoami`.

## Publish

1. In a PR, set the new version in both `packages/*/package.json`. Skip this for the first publish. Merge it.
2. From an up-to-date `main` with a clean working tree:

   ```bash
   git switch main && git pull
   pnpm install --frozen-lockfile
   pnpm ci:local
   pnpm -r publish --dry-run
   pnpm -r publish
   ```

   Each package is rebuilt from a clean `dist` first, the CLI before `create-kivo`. npm asks for the second factor; pass `--otp <code>` if your terminal does not. If it stops halfway, run `pnpm -r publish` again: versions already on npm are skipped.
3. Check it from an empty directory: `npm create kivo@latest my-api`.
4. Tag it: `git tag v<version> && git push origin v<version>`.

A published version can't be reused, even after unpublishing. Fix problems with a new version.

## After the first publish

The README and docs still say to build from source. Change them to the npm commands only once both packages are on npm.
