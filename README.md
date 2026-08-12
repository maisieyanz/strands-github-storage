<div align="center">
  <h1>strands-github-storage</h1>
  <p>A GitHub-repository <code>Storage</code> backend for <a href="https://strandsagents.com">Strands Agents</a>.</p>
</div>

Persists each key as a file in a GitHub repository, at the key's path on a branch. Because the store
*is* a git repo, its contents are browsable in the GitHub UI, diffable per change, and versioned in
history. It implements the SDK's `Storage` interface, so it works anywhere a `Storage` is accepted —
session snapshots, context offloading, and file-backed memory stores.

This repository ships the backend for both Strands SDKs:

| Language | Package | Directory |
|----------|---------|-----------|
| TypeScript | [`strands-github-storage`](https://www.npmjs.com/package/strands-github-storage) (npm) | [`typescript/`](./typescript) |
| Python | [`strands-github-storage`](https://pypi.org/project/strands-github-storage/) (PyPI) | [`python/`](./python) |

Both implement the same four-method `Storage` interface (`write`, `read`, `delete`, `list`) and behave
identically: one commit per write/delete, `list` via the git-tree API with a truncation guard, and a
single-writer-per-branch assumption. See each directory's README for install and usage.

## Releasing

Releases are tag-driven and split by language, so the two packages ship independently:

- Pushing a tag matching `typescript-v*` publishes the npm package from `typescript/`.
- Pushing a tag matching `python-v*` publishes the PyPI package from `python/`.

## License

Apache-2.0
