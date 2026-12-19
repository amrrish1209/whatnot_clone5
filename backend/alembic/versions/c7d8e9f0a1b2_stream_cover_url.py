"""show cover art (streams.cover_url)

Revision ID: c7d8e9f0a1b2
Revises: a3b4c5d6e7f8
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'c7d8e9f0a1b2'
down_revision: Union[str, Sequence[str], None] = 'a3b4c5d6e7f8'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        'streams',
        sa.Column('cover_url', sa.String(length=500), nullable=False, server_default=''),
    )


def downgrade() -> None:
    op.drop_column('streams', 'cover_url')
