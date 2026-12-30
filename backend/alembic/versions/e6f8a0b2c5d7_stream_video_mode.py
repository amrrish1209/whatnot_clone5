"""streams video_mode + recorded video fields (camera vs recorded shows)

Revision ID: e6f8a0b2c5d7
Revises: e5d7f9a1b4c6

Adds video_mode ('camera' default / 'recorded'), recorded_video_url,
video_duration_seconds, video_thumbnail_url and pause-sync fields
(video_paused, video_pause_started_at, video_total_paused_seconds).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'e6f8a0b2c5d7'
down_revision: Union[str, Sequence[str], None] = 'e5d7f9a1b4c6'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('streams', sa.Column('video_mode', sa.String(length=20), nullable=False, server_default='camera'))
    op.add_column('streams', sa.Column('recorded_video_url', sa.String(length=500), nullable=False, server_default=''))
    op.add_column('streams', sa.Column('video_duration_seconds', sa.Integer(), nullable=True))
    op.add_column('streams', sa.Column('video_thumbnail_url', sa.String(length=500), nullable=False, server_default=''))
    op.add_column('streams', sa.Column('video_paused', sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column('streams', sa.Column('video_pause_started_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('streams', sa.Column('video_total_paused_seconds', sa.Float(), nullable=False, server_default='0'))


def downgrade() -> None:
    op.drop_column('streams', 'video_total_paused_seconds')
    op.drop_column('streams', 'video_pause_started_at')
    op.drop_column('streams', 'video_paused')
    op.drop_column('streams', 'video_thumbnail_url')
    op.drop_column('streams', 'video_duration_seconds')
    op.drop_column('streams', 'recorded_video_url')
    op.drop_column('streams', 'video_mode')
