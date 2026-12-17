"""shipping addresses on users + orders snapshot

Revision ID: e1f2a3b4c5d6
Revises: b0c1d2e3f4a5

Buyers save a delivery address on their profile (required before bidding);
the address is snapshotted onto the order at win time so the seller can ship.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'e1f2a3b4c5d6'
down_revision: Union[str, Sequence[str], None] = 'b0c1d2e3f4a5'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('users', sa.Column('shipping_address', sa.Text(), nullable=True))
    op.add_column('orders', sa.Column('shipping_address', sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column('orders', 'shipping_address')
    op.drop_column('users', 'shipping_address')
