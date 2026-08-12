import { beforeEach, describe, expect, it, vi } from 'vitest'

import { StorageError } from '@strands-agents/sdk'

import { GithubStorage } from '../src/github-storage.js'

/**
 * A minimal in-memory fake of the Octokit surface {@link GithubStorage} uses. Keys map to raw
 * bytes; the fake renders the git-tree, getContent, and file-mutation endpoints over that map so
 * the backend can be exercised without a network or a real repository.
 */
function fakeOctokit(initial: Record<string, Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>(Object.entries(initial))
  let branchExists = true
  let truncated = false

  const shaFor = (path: string): string => `sha-${path}`
  const notFound = (): never => {
    throw Object.assign(new Error('Not Found'), { status: 404 })
  }

  const octokit = {
    repos: {
      getContent: vi.fn(async ({ path }: { path: string }) => {
        const bytes = files.get(path)
        if (bytes === undefined) return notFound()
        return { data: { type: 'file', sha: shaFor(path), content: Buffer.from(bytes).toString('base64') } }
      }),
      createOrUpdateFileContents: vi.fn(async ({ path, content }: { path: string; content: string }) => {
        files.set(path, new Uint8Array(Buffer.from(content, 'base64')))
        return { data: {} }
      }),
      deleteFile: vi.fn(async ({ path }: { path: string }) => {
        files.delete(path)
        return { data: {} }
      }),
      getBranch: vi.fn(async () => {
        if (!branchExists) return notFound()
        return { data: { commit: { commit: { tree: { sha: 'tree-sha' } } } } }
      }),
    },
    git: {
      getTree: vi.fn(async () => ({
        data: {
          truncated,
          tree: [...files.keys()].map((path) => ({ type: 'blob', path })),
        },
      })),
    },
  }

  return {
    octokit,
    files,
    setBranchExists: (value: boolean) => (branchExists = value),
    setTruncated: (value: boolean) => (truncated = value),
  }
}

describe('GithubStorage', () => {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  let fake: ReturnType<typeof fakeOctokit>
  let storage: GithubStorage

  beforeEach(() => {
    fake = fakeOctokit()
    // The `octokit` config field lets a test inject a fake client with no network or token.
    storage = new GithubStorage({ owner: 'me', repo: 'mem', octokit: fake.octokit as never })
  })

  describe('write then read', () => {
    it('round-trips bytes unchanged', async () => {
      await storage.write('facts/note.md', encoder.encode('hello world'))
      const bytes = await storage.read('facts/note.md')
      expect(bytes).not.toBeNull()
      expect(decoder.decode(bytes!)).toBe('hello world')
    })

    it('overwrites an existing key, passing its sha', async () => {
      await storage.write('a.md', encoder.encode('one'))
      await storage.write('a.md', encoder.encode('two'))
      expect(decoder.decode((await storage.read('a.md'))!)).toBe('two')
      const lastCall = fake.octokit.repos.createOrUpdateFileContents.mock.calls.at(-1)![0]
      expect(lastCall.sha).toBe('sha-a.md')
    })
  })

  describe('read', () => {
    it('returns null for a missing key', async () => {
      expect(await storage.read('missing.md')).toBeNull()
    })

    it('wraps a non-404 failure in a StorageError', async () => {
      fake.octokit.repos.getContent.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }))
      await expect(storage.read('x.md')).rejects.toThrow(StorageError)
    })
  })

  describe('delete', () => {
    it('removes an existing key', async () => {
      await storage.write('gone.md', encoder.encode('bye'))
      await storage.delete('gone.md')
      expect(await storage.read('gone.md')).toBeNull()
    })

    it('is a no-op for a missing key', async () => {
      await storage.delete('never.md')
      expect(fake.octokit.repos.deleteFile).not.toHaveBeenCalled()
    })
  })

  describe('list', () => {
    beforeEach(async () => {
      await storage.write('facts/b.md', encoder.encode('b'))
      await storage.write('facts/a.md', encoder.encode('a'))
      await storage.write('notes/c.md', encoder.encode('c'))
    })

    it('returns keys matching the prefix, sorted ascending', async () => {
      expect(await storage.list('facts/')).toEqual(['facts/a.md', 'facts/b.md'])
    })

    it('lists every key for an empty prefix', async () => {
      expect(await storage.list('')).toEqual(['facts/a.md', 'facts/b.md', 'notes/c.md'])
    })

    it('returns an empty list when the branch does not exist', async () => {
      fake.setBranchExists(false)
      expect(await storage.list('')).toEqual([])
    })

    it('throws a StorageError when GitHub truncates the tree', async () => {
      fake.setTruncated(true)
      await expect(storage.list('')).rejects.toThrow(StorageError)
    })
  })
})
