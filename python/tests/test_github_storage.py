"""Unit tests for GithubStorage, using an in-memory fake of the PyGithub client."""

from __future__ import annotations

import base64

import pytest
from strands.types.exceptions import StorageError

from strands_github_storage import GithubStorage


class _NotFound(Exception):
    """Stand-in for PyGithub's 404 error (carries a ``status`` attribute)."""

    def __init__(self) -> None:
        super().__init__("Not Found")
        self.status = 404


class _FakeContentFile:
    def __init__(self, path: str, data: bytes) -> None:
        self.path = path
        self.sha = f"sha-{path}"
        self.content = base64.b64encode(data).decode("ascii")


class _FakeTreeElement:
    def __init__(self, path: str) -> None:
        self.path = path
        self.type = "blob"


class _FakeTree:
    def __init__(self, paths: list[str], truncated: bool) -> None:
        self.tree = [_FakeTreeElement(path) for path in paths]
        self.raw_data = {"truncated": truncated}


class _FakeRepo:
    """In-memory repository backing the fake client."""

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.branch_exists = True
        self.truncated = False

    def get_contents(self, path: str, ref: str = "main") -> _FakeContentFile:
        if path not in self.files:
            raise _NotFound()
        return _FakeContentFile(path, self.files[path])

    def create_file(self, path: str, message: str, content: str, branch: str = "main") -> None:
        self.files[path] = base64.b64decode(content)

    def update_file(self, path: str, message: str, content: str, sha: str, branch: str = "main") -> None:
        self.files[path] = base64.b64decode(content)

    def delete_file(self, path: str, message: str, sha: str, branch: str = "main") -> None:
        self.files.pop(path, None)

    def get_git_tree(self, sha: str, recursive: bool = False) -> _FakeTree:
        if not self.branch_exists:
            raise _NotFound()
        return _FakeTree(sorted(self.files), self.truncated)


class _FakeGithub:
    def __init__(self, repo: _FakeRepo) -> None:
        self._repo = repo

    def get_repo(self, full_name: str) -> _FakeRepo:
        return self._repo


@pytest.fixture
def repo() -> _FakeRepo:
    return _FakeRepo()


@pytest.fixture
def storage(repo: _FakeRepo) -> GithubStorage:
    # The `github` param injects a fake client, so no network or token is needed.
    return GithubStorage(owner="me", repo="mem", github=_FakeGithub(repo))


class TestWriteRead:
    async def test_round_trips_bytes_unchanged(self, storage: GithubStorage) -> None:
        await storage.write("facts/note.md", b"hello world")
        assert await storage.read("facts/note.md") == b"hello world"

    async def test_overwrites_existing_key(self, storage: GithubStorage) -> None:
        await storage.write("a.md", b"one")
        await storage.write("a.md", b"two")
        assert await storage.read("a.md") == b"two"


class TestRead:
    async def test_returns_none_for_missing_key(self, storage: GithubStorage) -> None:
        assert await storage.read("missing.md") is None

    async def test_wraps_non_404_failure(self, storage: GithubStorage, repo: _FakeRepo) -> None:
        def boom(path: str, ref: str = "main") -> None:
            raise RuntimeError("boom")

        repo.get_contents = boom  # type: ignore[method-assign]
        with pytest.raises(StorageError):
            await storage.read("x.md")


class TestDelete:
    async def test_removes_existing_key(self, storage: GithubStorage) -> None:
        await storage.write("gone.md", b"bye")
        await storage.delete("gone.md")
        assert await storage.read("gone.md") is None

    async def test_no_op_for_missing_key(self, storage: GithubStorage) -> None:
        await storage.delete("never.md")  # must not raise


class TestList:
    @pytest.fixture(autouse=True)
    async def _seed(self, storage: GithubStorage) -> None:
        await storage.write("facts/b.md", b"b")
        await storage.write("facts/a.md", b"a")
        await storage.write("notes/c.md", b"c")

    async def test_returns_prefix_matches_sorted(self, storage: GithubStorage) -> None:
        assert await storage.list("facts/") == ["facts/a.md", "facts/b.md"]

    async def test_lists_all_for_empty_prefix(self, storage: GithubStorage) -> None:
        assert await storage.list("") == ["facts/a.md", "facts/b.md", "notes/c.md"]

    async def test_returns_empty_when_branch_missing(self, storage: GithubStorage, repo: _FakeRepo) -> None:
        repo.branch_exists = False
        assert await storage.list("") == []

    async def test_raises_when_tree_truncated(self, storage: GithubStorage, repo: _FakeRepo) -> None:
        repo.truncated = True
        with pytest.raises(StorageError):
            await storage.list("")


class TestConfig:
    def test_rejects_both_token_and_github(self) -> None:
        with pytest.raises(StorageError):
            GithubStorage(owner="me", repo="mem", token="t", github=_FakeGithub(_FakeRepo()))
