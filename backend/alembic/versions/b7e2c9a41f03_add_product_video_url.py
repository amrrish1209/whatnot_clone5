"""add product video_url

Revision ID: b7e2c9a41f03
Revises: 6fc3d44d7116

Products gain an optional video (direct MP4/WebM link or an uploaded file
served from /media/...) that plays in the live room while the lot is being
bid on. Server default '' keeps populated tables upgradeable.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'b7e2c9a41f03'
down_revision: Union[str, Sequence[str], None] = '6fc3d44d7116'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        'products',
        sa.Column('video_url', sa.String(length=1000), server_default='', nullable=False),
    )


def downgrade() -> None:
    op.drop_column('products', 'video_url')
