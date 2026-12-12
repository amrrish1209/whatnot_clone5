"""phase 3 live extras: pre-bids, offers, flash sale, giveaway entries

Revision ID: f1a2b3c4d5e6
Revises: e8f9a0b1c2d3

Adds product columns for allow_pre_bids / accept_offers / flash_sale and
the runtime flash_price/flash_ends_at pair, plus the offers and
giveaway_entries tables used by the live room.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'f1a2b3c4d5e6'
down_revision: Union[str, Sequence[str], None] = 'e8f9a0b1c2d3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('products', sa.Column('allow_pre_bids', sa.Boolean(), server_default=sa.false(), nullable=False))
    op.add_column('products', sa.Column('accept_offers', sa.Boolean(), server_default=sa.false(), nullable=False))
    op.add_column('products', sa.Column('flash_sale', sa.Boolean(), server_default=sa.false(), nullable=False))
    op.add_column('products', sa.Column('flash_price', sa.Numeric(12, 2), nullable=True))
    op.add_column('products', sa.Column('flash_ends_at', sa.DateTime(timezone=True), nullable=True))
    op.create_table(
        'offers',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('product_id', sa.Integer(), sa.ForeignKey('products.id', ondelete='CASCADE'), nullable=False),
        sa.Column('stream_id', sa.Integer(), sa.ForeignKey('streams.id', ondelete='CASCADE'), nullable=False),
        sa.Column('buyer_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('seller_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('amount', sa.Numeric(12, 2), nullable=False),
        sa.Column('status', sa.String(length=20), server_default='pending', nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index('ix_offers_product_id', 'offers', ['product_id'])
    op.create_index('ix_offers_stream_id', 'offers', ['stream_id'])
    op.create_index('ix_offers_buyer_id', 'offers', ['buyer_id'])
    op.create_index('ix_offers_seller_id', 'offers', ['seller_id'])
    op.create_index('ix_offers_status', 'offers', ['status'])
    op.create_table(
        'giveaway_entries',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('product_id', sa.Integer(), sa.ForeignKey('products.id', ondelete='CASCADE'), nullable=False),
        sa.Column('stream_id', sa.Integer(), sa.ForeignKey('streams.id', ondelete='CASCADE'), nullable=False),
        sa.Column('user_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint('product_id', 'user_id', name='uq_giveaway_entry_user'),
    )
    op.create_index('ix_giveaway_entries_product_id', 'giveaway_entries', ['product_id'])
    op.create_index('ix_giveaway_entries_stream_id', 'giveaway_entries', ['stream_id'])
    op.create_index('ix_giveaway_entries_user_id', 'giveaway_entries', ['user_id'])


def downgrade() -> None:
    op.drop_table('giveaway_entries')
    op.drop_table('offers')
    op.drop_column('products', 'flash_ends_at')
    op.drop_column('products', 'flash_price')
    op.drop_column('products', 'flash_sale')
    op.drop_column('products', 'accept_offers')
    op.drop_column('products', 'allow_pre_bids')
