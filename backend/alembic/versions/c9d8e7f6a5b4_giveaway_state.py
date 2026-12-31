"""Persisted giveaway state on products (entry window + draw record)

Revision ID: c9d8e7f6a5b4
Revises: e7a9b1c4d6e8

Giveaways previously lived only in ws.py memory: no entry window saved
at listing time, no recorded winner/draw time, and a restart lost a
running giveaway. These columns make the draw server-authoritative and
exactly-once: giveaway_state idle -> running -> drawn | cancelled.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'c9d8e7f6a5b4'
down_revision: Union[str, Sequence[str], None] = 'e7a9b1c4d6e8'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('products', sa.Column('giveaway_duration_seconds', sa.Integer(), nullable=False, server_default='60'))
    op.add_column('products', sa.Column('giveaway_state', sa.String(length=20), nullable=False, server_default='idle'))
    op.add_column('products', sa.Column('giveaway_ends_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('products', sa.Column('giveaway_winner_user_id', sa.Integer(), nullable=True))
    op.add_column('products', sa.Column('giveaway_drawn_at', sa.DateTime(timezone=True), nullable=True))
    op.create_foreign_key('fk_products_giveaway_winner_user_id', 'products', 'users', ['giveaway_winner_user_id'], ['id'], ondelete='SET NULL')
    op.create_index('ix_products_giveaway_state', 'products', ['giveaway_state'])
    op.create_index('ix_products_giveaway_winner_user_id', 'products', ['giveaway_winner_user_id'])


def downgrade() -> None:
    op.drop_index('ix_products_giveaway_winner_user_id', table_name='products')
    op.drop_index('ix_products_giveaway_state', table_name='products')
    op.drop_constraint('fk_products_giveaway_winner_user_id', 'products', type_='foreignkey')
    op.drop_column('products', 'giveaway_drawn_at')
    op.drop_column('products', 'giveaway_winner_user_id')
    op.drop_column('products', 'giveaway_ends_at')
    op.drop_column('products', 'giveaway_state')
    op.drop_column('products', 'giveaway_duration_seconds')
