"""share_count on streams + products (share tracking)

Revision ID: e7a9b1c4d6e8
Revises: e6f8a0b2c5d7

Adds share_count (default 0) to streams and products, incremented by
POST /streams/{id}/share and POST /products/{id}/share.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'e7a9b1c4d6e8'
down_revision: Union[str, Sequence[str], None] = 'e6f8a0b2c5d7'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('streams', sa.Column('share_count', sa.Integer(), nullable=False, server_default='0'))
    op.add_column('products', sa.Column('share_count', sa.Integer(), nullable=False, server_default='0'))


def downgrade() -> None:
    op.drop_column('products', 'share_count')
    op.drop_column('streams', 'share_count')
