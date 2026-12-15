# Oliblue Evan's DSH plugin index

Add this URL in DSH under **Plugins → Discover → Index sources**:

```text
https://oliblue-evan.github.io/dsh-plugin-index/index.json
```

The short GitHub Pages URL is served from the `main` branch. The index uses DSH market format 1 and pins each Git source to an exact commit, so a later push to a plugin's default branch cannot silently change the indexed version. `publishTimestamp` values are the Git commit timestamps. Plugin compatibility declarations are included only when the package manifest declares them.

The index declares categories, capability labels and sort keys, and each plugin carries matching `metadata`, so DSH's Discover tab can show category pills, tag filters and additional sorting options.

## Included plugins

- `dsh-liao-models` — Model Menu Organizer
- `dsh-liao-shelf` — Plugin Shelf
- `dsh-liao-peakclock` — DSH Peak Clock
- `dsh-liao-github` — GitHub Authorization
- `dsh-liao-sidebar` — Sidebar Organizer

## Automatic updates

`.github/workflows/sync-index.yml` runs `scripts/sync-index.mjs` approximately every 15 minutes (GitHub may delay scheduled runs) and on manual `workflow_dispatch`. For each plugin, the script reads npm's `dist-tags.latest`, resolves the matching `v<version>` Git tag to its commit, and verifies that npm and the tag's `package.json` agree before updating `index.json`. Mismatched releases are skipped, versions are never automatically downgraded, and metadata can be repaired for an unchanged version.

The workflow commits and pushes `index.json` to `main` only when the file changed and `git diff --check` passes, using the built-in `GITHUB_TOKEN`. To check locally without writing the file:

```sh
GITHUB_TOKEN="$(gh auth token)" node scripts/sync-index.mjs --check
```
