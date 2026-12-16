"""message read_at for inbox unread counts

Revision ID: a9b0c1d2e3f4
Revises: f8a9b0c1d2e3

Adds direct_messages.read_at (nullable) so the Inbox can show per-
conversation unread counts and mark threads read when opened.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'a9b0c1d2e3f4'
down_revision: Union[str, Sequence[str], None] = 'f8a9b0c1d2e3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('direct_messages', sa.Column('read_at', sa.DateTime(timezone=True), nullable=True))
    op.create_index('ix_direct_messages_read_at', 'direct_messages', ['read_at'], unique=False)


def downgrade() -> None:
    op.drop_index('ix_direct_messages_read_at', table_name='direct_messages')
    op.drop_column('direct_messages', 'read_at')
