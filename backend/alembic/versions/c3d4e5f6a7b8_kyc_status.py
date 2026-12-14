"""kyc status on users

Revision ID: c3d4e5f6a7b8
Revises: b2c3d4e5f6a7

Adds users.kyc_status (seller KYC review: 'pending' until an admin
approves via POST /admin/users/{id}/kyc).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'c3d4e5f6a7b8'
down_revision: Union[str, Sequence[str], None] = 'b2c3d4e5f6a7'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('users', sa.Column('kyc_status', sa.String(length=20), server_default='pending', nullable=False))


def downgrade() -> None:
    op.drop_column('users', 'kyc_status')
