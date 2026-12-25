"""stream seller heartbeat (streams.last_seen_at)

Revision ID: d9e0f1a2b3c4
Revises: c7d8e9f0a1b2

Adds streams.last_seen_at so stale "live" shows (seller app killed / network
lost without End Show) can be expired automatically. Existing live rows are
backfilled from started_at; the runtime expiry then also applies the 6-hour
legacy rule to rows that never heartbeat.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'd9e0f1a2b3c4'
down_revision: Union[str, Sequence[str], None] = 'c7d8e9f0a1b2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        'streams',
        sa.Column('last_seen_at', sa.DateTime(timezone=True), nullable=True),
    )
    # Backfill only; last_seen_at is consulted solely for live streams.
    # (No status literal here: streams.status is a native PG enum whose
    # labels are uppercase, unlike products.status which is varchar.)
    op.execute(
        "UPDATE streams SET last_seen_at = started_at "
        "WHERE started_at IS NOT NULL"
    )


def downgrade() -> None:
    op.drop_column('streams', 'last_seen_at')
