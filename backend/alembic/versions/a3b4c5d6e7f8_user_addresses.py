"""address book (user_addresses)

Revision ID: a3b4c5d6e7f8
Revises: f2a3b4c5d6e7

Multiple saved delivery/return addresses per user. The default shipping
address stays mirrored onto users.shipping_address (JSON) so the bid/buy
gate and order snapshots keep working unchanged.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'a3b4c5d6e7f8'
down_revision: Union[str, Sequence[str], None] = 'f2a3b4c5d6e7'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'user_addresses',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('user_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('full_name', sa.String(length=120), nullable=False, server_default=''),
        sa.Column('line1', sa.String(length=300), nullable=False, server_default=''),
        sa.Column('line2', sa.String(length=300), nullable=False, server_default=''),
        sa.Column('city', sa.String(length=120), nullable=False, server_default=''),
        sa.Column('state', sa.String(length=120), nullable=False, server_default=''),
        sa.Column('postcode', sa.String(length=20), nullable=False, server_default=''),
        sa.Column('country', sa.String(length=80), nullable=False, server_default=''),
        sa.Column('phone', sa.String(length=30), nullable=False, server_default=''),
        sa.Column('is_default_shipping', sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column('is_return_address', sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index('ix_user_addresses_user_id', 'user_addresses', ['user_id'])


def downgrade() -> None:
    op.drop_index('ix_user_addresses_user_id', table_name='user_addresses')
    op.drop_table('user_addresses')
