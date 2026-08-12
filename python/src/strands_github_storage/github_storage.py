"""GitHub-repository storage backend for Strands Agents.

Storage backends persist raw bytes under string keys. The SDK uses the ``Storage``
interface for session snapshots, context offloading, and any construct that needs
durable key-value persistence. This backend maps each key to a file at that path in
a GitHub repository, so the store is browsable, diffable, and versioned through
GitHub itself.
"""

from __future__ import annotations

import asyncio
import base64
import builtins
from typing import Any

from strands.types.exceptions import StorageError

_NOT_FOUND = 404


class GithubStorage:
    """A storage backend that persists each key as a file in a GitHub repository.

    Every key maps to a file at that path on ``branch``. Each :meth:`write` and
    :meth:`delete` lands as its own commit.

    Assumes a single writer per branch. Commits advance the branch ref without a
    compare-and-swap retry, so a concurrent writer that moves the branch head between
    read and update surfaces GitHub's non-fast-forward rejection as a ``StorageError``
    rather than being retried.

    PyGithub is imported lazily on first use so applications that never construct a
    ``GithubStorage`` don't pay the import cost.

    Example:
        ```python
        from strands_github_storage import GithubStorage

        storage = GithubStorage(owner="myorg", repo="agent-memory", token=token)
        await storage.write("facts/note.md", b"remember this")
        data = await storage.read("facts/note.md")
        ```
    """

    def __init__(
        self,
        owner: str,
        repo: str,
        *,
        branch: str = "main",
        token: str | None = None,
        github: Any = None,
    ) -> None:
        """Initialize GitHub storage.

        Args:
            owner: Repository owner (user or organization login).
            repo: Repository name.
            branch: Branch to read from and commit to. Defaults to ``main``.
            token: GitHub token. Required for writes and for reading private repos.
            github: Pre-configured PyGithub ``Github`` client, as an alternative to
                ``token`` (e.g. for testing or custom retry configuration). Cannot be
                combined with ``token``.

        Raises:
            StorageError: If both ``token`` and ``github`` are provided.
        """
        if token is not None and github is not None:
            raise StorageError("Cannot specify both token and github; configure auth on the client instead")
        self._owner = owner
        self._repo_name = repo
        self._branch = branch
        self._token = token
        self._client = github
        self._repo: Any = None

    async def write(self, key: str, data: bytes) -> None:
        """Store data under key as a single commit, overwriting any existing value.

        Args:
            key: Opaque, '/'-separated key identifying the value.
            data: Raw bytes to persist.

        Raises:
            StorageError: If the commit fails.
        """
        try:
            await asyncio.to_thread(self._write_sync, key, data)
        except Exception as error:
            raise StorageError(f"Failed to write '{key}' to '{self._owner}/{self._repo_name}'") from error

    async def read(self, key: str) -> bytes | None:
        """Retrieve the bytes previously stored under key.

        Args:
            key: The key to read.

        Returns:
            The stored bytes, or None if no value exists for key.

        Raises:
            StorageError: If the read fails for a reason other than a missing key.
        """
        try:
            return await asyncio.to_thread(self._read_sync, key)
        except Exception as error:
            if _is_not_found(error):
                return None
            raise StorageError(f"Failed to read '{key}' from '{self._owner}/{self._repo_name}'") from error

    async def delete(self, key: str) -> None:
        """Delete the value stored under key as a single commit. No-op if absent.

        Args:
            key: The key to delete.

        Raises:
            StorageError: If the commit fails.
        """
        try:
            await asyncio.to_thread(self._delete_sync, key)
        except Exception as error:
            raise StorageError(f"Failed to delete '{key}' from '{self._owner}/{self._repo_name}'") from error

    async def list(self, query: str = "") -> builtins.list[str]:
        """List keys whose names begin with the prefix, sorted lexicographically.

        Returns an empty list when the branch does not yet exist (an uninitialized
        store).

        Args:
            query: A prefix string to filter keys. Empty string matches all.

        Returns:
            The matching keys, sorted ascending.

        Raises:
            StorageError: If the listing fails or GitHub truncates the tree.
        """
        try:
            return await asyncio.to_thread(self._list_sync, query)
        except StorageError:
            raise
        except Exception as error:
            if _is_not_found(error):
                return []
            raise StorageError(f"Failed to list '{self._owner}/{self._repo_name}' under '{query}'") from error

    def _write_sync(self, key: str, data: bytes) -> None:
        """Create or update the file at ``key`` (called via to_thread)."""
        repo = self._get_repo()
        content = base64.b64encode(data).decode("ascii")
        existing = self._get_sha(key)
        if existing is not None:
            repo.update_file(key, f"update {key}", content, existing, branch=self._branch)
        else:
            repo.create_file(key, f"update {key}", content, branch=self._branch)

    def _read_sync(self, key: str) -> bytes:
        """Fetch and decode the file at ``key`` (called via to_thread)."""
        repo = self._get_repo()
        contents = repo.get_contents(key, ref=self._branch)
        if isinstance(contents, list):
            # A directory path yields a list; there is no single blob to return.
            raise StorageError(f"'{key}' is a directory, not a file")
        # PyGithub returns the blob base64-encoded; decode to the original bytes.
        return base64.b64decode(contents.content)

    def _delete_sync(self, key: str) -> None:
        """Delete the file at ``key`` if it exists (called via to_thread)."""
        sha = self._get_sha(key)
        if sha is None:
            return
        repo = self._get_repo()
        repo.delete_file(key, f"delete {key}", sha, branch=self._branch)

    def _list_sync(self, query: str) -> builtins.list[str]:
        """Walk the branch's git tree and collect blob paths (called via to_thread)."""
        repo = self._get_repo()
        tree = repo.get_git_tree(self._branch, recursive=True)
        if tree.raw_data.get("truncated"):
            # GitHub's git-tree API does not paginate, so a truncated response is a
            # partial key set with no way to fetch the rest. A caller listing over it
            # could orphan the omitted files, so fail loud instead of returning a subset.
            raise StorageError(
                f"Listing for '{self._owner}/{self._repo_name}' was truncated by GitHub — "
                "the repository has too many files to list"
            )
        keys = [element.path for element in tree.tree if element.type == "blob" and element.path.startswith(query)]
        return sorted(keys)

    def _get_sha(self, key: str) -> str | None:
        """Return the blob sha for ``key``, or None if the file does not exist."""
        repo = self._get_repo()
        try:
            contents = repo.get_contents(key, ref=self._branch)
        except Exception as error:
            if _is_not_found(error):
                return None
            raise
        if isinstance(contents, list):
            return None
        return str(contents.sha)

    def _get_repo(self) -> Any:
        """Lazily import PyGithub, build the client, and cache the repository handle."""
        if self._repo is not None:
            return self._repo
        if self._client is None:
            from github import Auth, Github

            self._client = Github(auth=Auth.Token(self._token)) if self._token else Github()
        self._repo = self._client.get_repo(f"{self._owner}/{self._repo_name}")
        return self._repo


def _is_not_found(error: Exception) -> bool:
    """Return True when the error is a PyGithub 404 (missing file, branch, or repo)."""
    return getattr(error, "status", None) == _NOT_FOUND
