"""convert products.status from PG enum type to varchar

Revision ID: e8f9a0b1c2d3
Revises: d4e5f6a7b8c9

The sequential-auction migration (d4e5f6a7b8c9) was already applied on the
production database, so editing it cannot fix the missing 'pinned' enum
value there (Alembic never re-runs applied revisions). This follow-up
migration converts products.status from the native Postgres enum type to
VARCHAR(20): the Python ProductStatus enum still validates/coerces values
in the app, and 'pinned' (or any future status) then needs no DDL.
On SQLite the column is already VARCHAR, so this is a no-op there.
Downgrade intentionally leaves the column as VARCHAR (converting back to
the enum type would fail while 'pinned' rows exist).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'e8f9a0b1c2d3'
down_revision: Union[str, Sequence[str], None] = 'd4e5f6a7b8c9'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == 'postgresql':
        # Idempotent: also fine if the column is already varchar.
        op.execute(
            "ALTER TABLE products ALTER COLUMN status TYPE VARCHAR(20) USING status::text"
        )
        # If the original d4e5 migration never got to drop the unique
        # index (partial/failed first attempt), drop it now by inspection.
        inspector = sa.inspect(bind)
        for idx in inspector.get_indexes('orders'):
            if idx.get('unique') and list(idx.get('column_names') or []) == ['product_id']:
                op.drop_index(idx['name'], table_name='orders')
        for uc in inspector.get_unique_constraints('orders'):
            if list(uc.get('column_names') or []) == ['product_id']:
                op.drop_constraint(uc['name'], 'orders', type_='unique')


def downgrade() -> None:
    # Status column intentionally stays VARCHAR (see module docstring).
    pass
