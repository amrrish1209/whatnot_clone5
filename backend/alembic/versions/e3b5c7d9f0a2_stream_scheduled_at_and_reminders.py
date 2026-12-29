"""streams.scheduled_at + show_reminders (scheduled shows)

Revision ID: e3b5c7d9f0a2
Revises: e2a4b6c8d0f1

Adds streams.scheduled_at (planned UTC start for scheduled shows; null
for instant/legacy shows) and show_reminders (buyer "Remind me" on an
upcoming show; pushes at go-live alongside follower alerts).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'e3b5c7d9f0a2'
down_revision: Union[str, Sequence[str], None] = 'e2a4b6c8d0f1'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        'streams',
        sa.Column('scheduled_at', sa.DateTime(timezone=True), nullable=True),
    )
    op.create_table(
        'show_reminders',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('user_id', sa.Integer(), sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('stream_id', sa.Integer(), sa.ForeignKey('streams.id', ondelete='CASCADE'), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint('user_id', 'stream_id', name='uq_show_reminders_pair'),
    )
    op.create_index('ix_show_reminders_user_id', 'show_reminders', ['user_id'])
    op.create_index('ix_show_reminders_stream_id', 'show_reminders', ['stream_id'])


def downgrade() -> None:
    op.drop_table('show_reminders')
    op.drop_column('streams', 'scheduled_at')
