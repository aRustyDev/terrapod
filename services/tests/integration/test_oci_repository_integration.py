"""Exercise the repository unique index using independent transactions."""

import asyncio
import uuid

import pytest

from terrapod.db.session import get_db_session
from terrapod.services.oci import pullthrough_service, registry_service


@pytest.mark.asyncio
async def test_concurrent_first_pushes_share_repository_and_preserve_owner() -> None:
    name = f"test/concurrent-{uuid.uuid4().hex}"

    async def first_push(owner: str) -> tuple[uuid.UUID, str | None]:
        async with get_db_session() as db:
            repository = await registry_service.ensure_repository(db, name, owner_email=owner)
            return repository.id, repository.owner_email

    pushers = ("first@example.test", "second@example.test")
    first, second = await asyncio.gather(*(first_push(owner) for owner in pushers))
    assert first == second
    assert first[1] in pushers

    async with get_db_session() as db:
        repository = await pullthrough_service.ensure_mirror_repository(
            db, name, "registry.example.test"
        )
        assert (repository.id, repository.owner_email) == first
        assert repository.upstream is None
        assert repository.labels == {}

        mirror = await pullthrough_service.ensure_mirror_repository(
            db, f"{name}-mirror", "registry.example.test"
        )
        assert mirror.upstream == "registry.example.test"
        assert mirror.labels == {"access": "everyone"}
