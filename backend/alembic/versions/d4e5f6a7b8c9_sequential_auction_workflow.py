"""sequential live auction workflow fields on products

Revision ID: d4e5f6a7b8c9
Revises: b7e2c9a41f03

Adds the fields behind the Pin -> Showcase -> Start Timer -> Bid -> Sold
-> Next Item loop: listing_type (auction | buy_now) and stock for fixed
price items, an optional seller-set min_increment, the server-authoritative
auction_ends_at timestamp (null unless a timer is running), and the
sudden_death flag (no anti-sniping extension when true). Server defaults
keep populated tables upgradeable; the new 'pinned' product status is a
plain enum value stored as a string.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'd4e5f6a7b8c9'
down_revision: Union[str, Sequence[str], None] = 'b7e2c9a41f03'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Postgres stores product status as a real ENUM type. Adding a value
    # (ALTER TYPE ... ADD VALUE) cannot run reliably inside Alembic's
    # transaction, so convert the column to VARCHAR(20) instead — the app
    # still validates values through the Python ProductStatus enum, and
    # 'pinned' (and any future status) then needs no DDL. SQLite stores
    # enums as VARCHAR already, hence the dialect guard.
    bind = op.get_bind()
    if bind.dialect.name == 'postgresql':
        op.execute(
            "ALTER TABLE products ALTER COLUMN status TYPE VARCHAR(20) USING status::text"
        )
    # Buy It Now items create one order per purchase (against stock), so
    # orders.product_id is no longer unique (auctions still create one).
    # The original schema enforces that uniqueness with a unique INDEX
    # (ix_orders_product_id), not a named constraint — find and drop
    # whichever unique index/constraint covers exactly product_id.
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    for idx in inspector.get_indexes('orders'):
        if idx.get('unique') and list(idx.get('column_names') or []) == ['product_id']:
            op.drop_index(idx['name'], table_name='orders')
    for uc in inspector.get_unique_constraints('orders'):
        if list(uc.get('column_names') or []) == ['product_id']:
            op.drop_constraint(uc['name'], 'orders', type_='unique')
    op.add_column(
        'products',
        sa.Column('listing_type', sa.String(length=20), server_default='auction', nullable=False),
    )
    op.add_column(
        'products',
        sa.Column('stock', sa.Integer(), server_default='1', nullable=False),
    )
    op.add_column(
        'products',
        sa.Column('min_increment', sa.Numeric(12, 2), nullable=True),
    )
    op.add_column(
        'products',
        sa.Column('auction_ends_at', sa.DateTime(timezone=True), nullable=True),
    )
    op.add_column(
        'products',
        sa.Column('sudden_death', sa.Boolean(), server_default=sa.false(), nullable=False),
    )


def downgrade() -> None:
    op.drop_column('products', 'sudden_death')
    op.drop_column('products', 'auction_ends_at')
    op.drop_column('products', 'min_increment')
    op.drop_column('products', 'stock')
    op.drop_column('products', 'listing_type')
    # NOTE: the status column stays VARCHAR on downgrade (converting back
    # to the PG enum type would fail while 'pinned' rows exist).
    # Restore the original one-order-per-product unique index.
    op.create_index(op.f('ix_orders_product_id'), 'orders', ['product_id'], unique=True)
