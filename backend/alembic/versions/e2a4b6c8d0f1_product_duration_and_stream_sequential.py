"""product.duration_seconds + streams.sequential (server-authoritative auctions)

Revision ID: e2a4b6c8d0f1
Revises: d9e0f1a2b3c4

Adds products.duration_seconds (per-item auction length, default/backfill
30s — the previous fixed timer) and streams.sequential (show-level
sequential roll flag, default off so existing shows keep manual starts).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'e2a4b6c8d0f1'
down_revision: Union[str, Sequence[str], None] = 'd9e0f1a2b3c4'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        'products',
        sa.Column('duration_seconds', sa.Integer(), nullable=False, server_default='30'),
    )
    op.add_column(
        'streams',
        sa.Column('sequential', sa.Boolean(), nullable=False, server_default=sa.false()),
    )


def downgrade() -> None:
    op.drop_column('streams', 'sequential')
    op.drop_column('products', 'duration_seconds')
