/**
 * GitHub-repository Storage backend for Strands Agents.
 *
 * Storage backends persist raw bytes under string keys. The SDK uses the {@link Storage} interface
 * for session snapshots, context offloading, memory stores, and any construct that needs durable
 * key-value persistence. This backend maps each key to a file at that path in a GitHub repository,
 * so the store is browsable, diffable, and versioned through GitHub itself.
 *
 * @example
 * ```ts
 * import { GithubStorage } from 'strands-github-storage'
 *
 * const storage = new GithubStorage({ owner: 'myorg', repo: 'agent-memory', token })
 * await storage.write('facts/note.md', new TextEncoder().encode('hello'))
 * ```
 */

import { Octokit } from '@octokit/rest'

import type { Storage } from '@strands-agents/sdk'
import { StorageError } from '@strands-agents/sdk'

/** Configuration for {@link GithubStorage}. */
export interface GithubStorageConfig {
  /** Repository owner (user or organization login). */
  owner: string
  /** Repository name. */
  repo: string
  /** Branch to read from and commit to. Defaults to `main`. */
  branch?: string
  /** GitHub token used to authenticate. Required for writes and private repos. */
  token?: string
  /** Pre-configured Octokit client, as an alternative to `token` (useful for tests or retry plugins). */
  octokit?: Octokit
}

/**
 * A {@link Storage} backend that persists each key as a file in a GitHub repository.
 *
 * Every key maps to a file at that path on `branch`. Each {@link write} and {@link delete} lands as
 * its own commit.
 *
 * Assumes a single writer per branch. Commits advance the branch ref without a compare-and-swap
 * retry, so a concurrent writer that moves the branch head between read and update surfaces GitHub's
 * non-fast-forward rejection as a {@link StorageError} rather than being retried.
 *
 * @example
 * ```ts
 * import { GithubStorage } from 'strands-github-storage'
 *
 * const storage = new GithubStorage({ owner: 'myorg', repo: 'agent-memory', branch: 'main', token })
 * await storage.write('facts/note.md', bytes)
 * const bytes = await storage.read('facts/note.md')
 * ```
 */
export class GithubStorage implements Storage {
  private readonly _owner: string
  private readonly _repo: string
  private readonly _branch: string
  private readonly _client: Octokit

  /**
   * @param config - Repository coordinates and an auth token (or a pre-configured Octokit client)
   */
  constructor(config: GithubStorageConfig) {
    this._owner = config.owner
    this._repo = config.repo
    this._branch = config.branch ?? 'main'
    this._client = config.octokit ?? new Octokit(config.token ? { auth: config.token } : {})
  }

  /**
   * Stores `data` under `key`, overwriting any existing value, as a single commit.
   *
   * @param key - Opaque, `/`-separated key identifying the value
   * @param data - Raw bytes to persist
   * @throws {@link StorageError} if the commit fails
   */
  async write(key: string, data: Uint8Array): Promise<void> {
    try {
      const sha = await this._getSha(key)
      await this._client.repos.createOrUpdateFileContents({
        owner: this._owner,
        repo: this._repo,
        path: key,
        branch: this._branch,
        message: `update ${key}`,
        content: Buffer.from(data).toString('base64'),
        ...(sha ? { sha } : {}),
      })
    } catch (error) {
      throw new StorageError(`Failed to write '${key}' to '${this._owner}/${this._repo}'`, { cause: error })
    }
  }

  /**
   * Retrieves the bytes previously stored under `key`.
   *
   * @param key - The key to read
   * @returns The stored bytes, or `null` if no value exists for `key`
   * @throws {@link StorageError} if the read fails for a reason other than a missing key
   */
  async read(key: string): Promise<Uint8Array | null> {
    try {
      const { data } = await this._client.repos.getContent({
        owner: this._owner,
        repo: this._repo,
        path: key,
        ref: this._branch,
      })
      // getContent returns an array for a directory; a plain file carries base64 `content`.
      if (Array.isArray(data) || data.type !== 'file' || !('content' in data)) return null
      return new Uint8Array(Buffer.from(data.content, 'base64'))
    } catch (error) {
      if (isNotFound(error)) return null
      throw new StorageError(`Failed to read '${key}' from '${this._owner}/${this._repo}'`, { cause: error })
    }
  }

  /**
   * Deletes the value stored under `key`, as a single commit. A no-op if the key does not exist.
   *
   * @param key - The key to delete
   * @throws {@link StorageError} if the commit fails
   */
  async delete(key: string): Promise<void> {
    try {
      const sha = await this._getSha(key)
      if (!sha) return
      await this._client.repos.deleteFile({
        owner: this._owner,
        repo: this._repo,
        path: key,
        branch: this._branch,
        message: `delete ${key}`,
        sha,
      })
    } catch (error) {
      throw new StorageError(`Failed to delete '${key}' from '${this._owner}/${this._repo}'`, { cause: error })
    }
  }

  /**
   * Lists the keys whose names begin with `prefix`, sorted lexicographically. Returns an empty list
   * when the branch does not yet exist (an uninitialized store).
   *
   * @param prefix - Key prefix to match. An empty string matches all keys.
   * @returns The matching keys, sorted ascending
   * @throws {@link StorageError} if the listing fails or GitHub truncates the tree
   */
  async list(prefix: string): Promise<string[]> {
    try {
      const branch = await this._client.repos.getBranch({ owner: this._owner, repo: this._repo, branch: this._branch })
      const tree = await this._client.git.getTree({
        owner: this._owner,
        repo: this._repo,
        tree_sha: branch.data.commit.commit.tree.sha,
        recursive: 'true',
      })
      // The git tree API does not paginate, so a truncated response is a partial key set with no way
      // to fetch the rest. A caller listing over it (e.g. to plan a migration or cleanup) could
      // orphan the omitted files, so fail loud rather than return a silent subset.
      if (tree.data.truncated) {
        throw new StorageError(
          `Listing for '${this._owner}/${this._repo}' was truncated by GitHub — the repository has too many files to list`
        )
      }
      return tree.data.tree
        .filter((item) => item.type === 'blob' && item.path !== undefined && item.path.startsWith(prefix))
        .map((item) => item.path as string)
        .sort()
    } catch (error) {
      if (isNotFound(error)) return []
      if (error instanceof StorageError) throw error
      throw new StorageError(`Failed to list '${this._owner}/${this._repo}' under '${prefix}'`, { cause: error })
    }
  }

  /** Fetches the blob sha for `key`, or `undefined` if the file does not exist. */
  private async _getSha(key: string): Promise<string | undefined> {
    try {
      const { data } = await this._client.repos.getContent({
        owner: this._owner,
        repo: this._repo,
        path: key,
        ref: this._branch,
      })
      if (Array.isArray(data) || data.type !== 'file') return undefined
      return data.sha
    } catch (error) {
      if (isNotFound(error)) return undefined
      throw error
    }
  }
}

/**
 * Returns true when the error is an Octokit 404 (missing file, branch, or repo).
 *
 * @param error - The caught error to inspect
 * @returns Whether the error represents a not-found response
 */
function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 404
}
