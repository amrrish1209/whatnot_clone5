"""google sub on users

Revision ID: d5e6f7a8b9c0
Revises: c3d4e5f6a7b8

Adds users.google_sub (Google Sign-In subject id, unique when present)
used by POST /auth/google to recognise returning Google accounts.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'd5e6f7a8b9c0'
down_revision: Union[str, Sequence[str], None] = 'c3d4e5f6a7b8'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('users', sa.Column('google_sub', sa.String(length=255), nullable=True))
    op.create_unique_constraint('uq_users_google_sub', 'users', ['google_sub'])
    op.create_index('ix_users_google_sub', 'users', ['google_sub'], unique=False)


def downgrade() -> None:
    op.drop_index('ix_users_google_sub', table_name='users')
    op.drop_constraint('uq_users_google_sub', 'users', type_='unique')
    op.drop_column('users', 'google_sub')
