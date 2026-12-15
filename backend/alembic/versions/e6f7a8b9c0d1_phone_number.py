"""phone number on users

Revision ID: e6f7a8b9c0d1
Revises: d5e6f7a8b9c0

Adds users.phone (optional contact number, '' when not provided) shown
in the admin user detail sheet.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'e6f7a8b9c0d1'
down_revision: Union[str, Sequence[str], None] = 'd5e6f7a8b9c0'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('users', sa.Column('phone', sa.String(length=30), server_default='', nullable=False))


def downgrade() -> None:
    op.drop_column('users', 'phone')
