"""direct messages table

Revision ID: f8a9b0c1d2e3
Revises: f7a8b9c0d1e2

Creates direct_messages (1:1 buyer<->seller DMs from the seller
profile sheet's Message action).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'f8a9b0c1d2e3'
down_revision: Union[str, Sequence[str], None] = 'f7a8b9c0d1e2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'direct_messages',
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('sender_id', sa.Integer(), nullable=False),
        sa.Column('recipient_id', sa.Integer(), nullable=False),
        sa.Column('body', sa.String(length=2000), nullable=False, server_default=''),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(['sender_id'], ['users.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['recipient_id'], ['users.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index('ix_direct_messages_sender_id', 'direct_messages', ['sender_id'], unique=False)
    op.create_index('ix_direct_messages_recipient_id', 'direct_messages', ['recipient_id'], unique=False)
    op.create_index('ix_direct_messages_created_at', 'direct_messages', ['created_at'], unique=False)


def downgrade() -> None:
    op.drop_index('ix_direct_messages_created_at', table_name='direct_messages')
    op.drop_index('ix_direct_messages_recipient_id', table_name='direct_messages')
    op.drop_index('ix_direct_messages_sender_id', table_name='direct_messages')
    op.drop_table('direct_messages')
