"""batch lot numbers: sequential numbered lots (#1..#N) per product

Revision ID: a1b2c3d4e5f6
Revises: f1a2b3c4d5e6

Adds nullable lot_number/lot_total columns so a multi-quantity batch
created as one backend Product per unit can carry its "Lot #i of N"
badge through REST, WS payloads, and orders.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'a1b2c3d4e5f6'
down_revision: Union[str, Sequence[str], None] = 'f1a2b3c4d5e6'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('products', sa.Column('lot_number', sa.Integer(), nullable=True))
    op.add_column('products', sa.Column('lot_total', sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column('products', 'lot_total')
    op.drop_column('products', 'lot_number')
