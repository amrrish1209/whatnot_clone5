"""streams.planned_lot_count (sequential lots lineup size)

Revision ID: e4c6d8f0a3b5
Revises: e3b5c7d9f0a2

Adds streams.planned_lot_count (1-50, null for instant/legacy shows):
the seller-chosen number of lots in the show lineup. Sequential roll
itself already lives on streams.sequential + products.lot_number.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'e4c6d8f0a3b5'
down_revision: Union[str, Sequence[str], None] = 'e3b5c7d9f0a2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        'streams',
        sa.Column('planned_lot_count', sa.Integer(), nullable=True),
    )


def downgrade() -> None:
    op.drop_column('streams', 'planned_lot_count')
