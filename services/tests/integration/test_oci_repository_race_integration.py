"""Concurrent first pushes must share a single, correctly owned repository."""

import asyncio

import pytest
from sqlalchemy import func, select

from terrapod.db.models import OCIRepository
from terrapod.db.session import get_db_session
from terrapod.services.oci.registry_service import ensure_push_repository

pytestmark = pytest.mark.asyncio


async def test_concurrent_creation_preserves_first_owner():
    name = "race/example"
    first_inserted = asyncio.Event()
    release_first = asyncio.Event()
    second_started = asyncio.Event()

    async def first():
        async with get_db_session() as db:
            repo = await ensure_push_repository(db, name, "first@example.com")
            first_inserted.set()
            await release_first.wait()
            return repo.id

    async def second():
        await first_inserted.wait()
        async with get_db_session() as db:
            second_started.set()
            repo = await ensure_push_repository(db, name, "second@example.com")
            return repo.id, repo.owner_email

    winner = asyncio.create_task(first())
    loser = asyncio.create_task(second())
    try:
        await asyncio.wait_for(second_started.wait(), timeout=5)
        # Give the second insert a chance to contend with the uncommitted row.
        await asyncio.sleep(0.1)
        release_first.set()
        first_id, (second_id, owner) = await asyncio.wait_for(
            asyncio.gather(winner, loser), timeout=5
        )
    finally:
        release_first.set()
        for task in (winner, loser):
            if not task.done():
                task.cancel()
        await asyncio.gather(winner, loser, return_exceptions=True)

    assert first_id == second_id
    assert owner == "first@example.com"
    async with get_db_session() as db:
        assert (
            await db.execute(
                select(func.count()).select_from(OCIRepository).where(OCIRepository.name == name)
            )
        ).scalar_one() == 1
