"""payment methods and order payment fields

Revision ID: 6fc3d44d7116
Revises: 4bc3938ca24b

Hand-adjusted from autogenerate: server defaults for the new
non-nullable columns (so populated tables upgrade cleanly) and a
named FK created via batch mode (SQLite-safe; native ALTER on PG).
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '6fc3d44d7116'
down_revision: Union[str, Sequence[str], None] = '4bc3938ca24b'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('payment_methods',
    sa.Column('id', sa.Integer(), nullable=False),
    sa.Column('user_id', sa.Integer(), nullable=False),
    sa.Column('provider', sa.String(length=30), nullable=False),
    sa.Column('provider_payment_method_id', sa.String(length=255), nullable=False),
    sa.Column('provider_customer_id', sa.String(length=255), nullable=False),
    sa.Column('brand', sa.String(length=40), nullable=False),
    sa.Column('last4', sa.String(length=4), nullable=False),
    sa.Column('exp_month', sa.Integer(), nullable=True),
    sa.Column('exp_year', sa.Integer(), nullable=True),
    sa.Column('is_default', sa.Boolean(), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    sa.ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('user_id', 'provider_payment_method_id', name='uq_pm_user_provider_id')
    )
    op.create_index(op.f('ix_payment_methods_provider_payment_method_id'), 'payment_methods', ['provider_payment_method_id'], unique=False)
    op.create_index(op.f('ix_payment_methods_user_id'), 'payment_methods', ['user_id'], unique=False)

    with op.batch_alter_table('orders') as batch_op:
        batch_op.add_column(sa.Column('payment_provider', sa.String(length=30), server_default='', nullable=False))
        batch_op.add_column(sa.Column('payment_intent_id', sa.String(length=255), nullable=True))
        batch_op.add_column(sa.Column('payment_status', sa.String(length=40), server_default='', nullable=False))
        batch_op.add_column(sa.Column('payment_error', sa.String(length=500), server_default='', nullable=False))
        batch_op.add_column(sa.Column('payment_method_id', sa.Integer(), nullable=True))
        batch_op.create_foreign_key(
            'fk_orders_payment_method_id', 'payment_methods',
            ['payment_method_id'], ['id'], ondelete='SET NULL',
        )
    op.create_index(op.f('ix_orders_payment_intent_id'), 'orders', ['payment_intent_id'], unique=True)

    op.add_column('users', sa.Column('stripe_customer_id', sa.String(length=255), server_default='', nullable=False))
    op.create_index(op.f('ix_users_stripe_customer_id'), 'users', ['stripe_customer_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_users_stripe_customer_id'), table_name='users')
    op.drop_column('users', 'stripe_customer_id')

    op.drop_index(op.f('ix_orders_payment_intent_id'), table_name='orders')
    with op.batch_alter_table('orders') as batch_op:
        batch_op.drop_constraint('fk_orders_payment_method_id', type_='foreignkey')
        batch_op.drop_column('payment_method_id')
        batch_op.drop_column('payment_error')
        batch_op.drop_column('payment_status')
        batch_op.drop_column('payment_intent_id')
        batch_op.drop_column('payment_provider')

    op.drop_index(op.f('ix_payment_methods_user_id'), table_name='payment_methods')
    op.drop_index(op.f('ix_payment_methods_provider_payment_method_id'), table_name='payment_methods')
    op.drop_table('payment_methods')
