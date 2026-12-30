"""streams.lot_count + streams.current_lot (number-only sequential lots)

Revision ID: e5d7f9a1b4c6
Revises: e4c6d8f0a3b5

Adds lot_count (1-100 lineup size when sequential is ON; backfilled from
planned_lot_count) and current_lot (lot number currently running).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'e5d7f9a1b4c6'
down_revision: Union[str, Sequence[str], None] = 'e4c6d8f0a3b5'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('streams', sa.Column('lot_count', sa.Integer(), nullable=True))
    op.add_column('streams', sa.Column('current_lot', sa.Integer(), nullable=True))
    op.execute("UPDATE streams SET lot_count = planned_lot_count WHERE planned_lot_count IS NOT NULL")


def downgrade() -> None:
    op.drop_column('streams', 'current_lot')
    op.drop_column('streams', 'lot_count')
