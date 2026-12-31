"""Composite indexes for the buyer streams feed

Revision ID: b8c9d0e1f2a3
Revises: c9d8e7f6a5b4

GET /streams filters/orders by status + scheduled_at/started_at/
created_at; composite indexes keep the buyer list (live+scheduled,
soonest first) off a full-table scan as ended shows accumulate.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'b8c9d0e1f2a3'
down_revision: Union[str, Sequence[str], None] = 'c9d8e7f6a5b4'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_index('ix_streams_status_scheduled_at', 'streams', ['status', 'scheduled_at'])
    op.create_index('ix_streams_status_started_at', 'streams', ['status', 'started_at'])
    op.create_index('ix_streams_status_created_at', 'streams', ['status', 'created_at'])


def downgrade() -> None:
    op.drop_index('ix_streams_status_created_at', table_name='streams')
    op.drop_index('ix_streams_status_started_at', table_name='streams')
    op.drop_index('ix_streams_status_scheduled_at', table_name='streams')
