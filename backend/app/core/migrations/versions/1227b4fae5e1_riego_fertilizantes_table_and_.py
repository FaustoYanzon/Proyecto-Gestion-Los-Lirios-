"""riego fertilizantes table and movimiento link

Revision ID: 1227b4fae5e1
Revises: feaa0516172f
Create Date: 2026-12-03 10:26:05.105859

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '1227b4fae5e1'
down_revision: Union[str, None] = 'feaa0516172f'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('riego_fertilizantes',
    sa.Column('id', sa.String(length=36), nullable=False),
    sa.Column('riego_id', sa.String(length=36), nullable=False),
    sa.Column('insumo_id', sa.String(length=36), nullable=False),
    sa.Column('dosis_lt_ha', sa.Numeric(precision=10, scale=2), nullable=False),
    sa.Column('superficie_ha', sa.Numeric(precision=8, scale=4), nullable=False),
    sa.Column('cantidad', sa.Numeric(precision=10, scale=2), nullable=False),
    sa.Column('inicio', sa.DateTime(timezone=True), nullable=False),
    sa.Column('fin', sa.DateTime(timezone=True), nullable=True),
    sa.Column('idempotency_key', sa.String(length=64), nullable=True),
    sa.Column('created_by', sa.String(length=36), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    sa.ForeignKeyConstraint(['created_by'], ['users.id'], ),
    sa.ForeignKeyConstraint(['insumo_id'], ['insumos.id'], ),
    sa.ForeignKeyConstraint(['riego_id'], ['registros_riego.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('ix_riego_fertilizantes_riego_id', 'riego_fertilizantes', ['riego_id'], unique=False)
    op.create_index('uq_riego_fertilizantes_idempotency_key', 'riego_fertilizantes', ['idempotency_key'], unique=True, postgresql_where=sa.text('idempotency_key IS NOT NULL'), sqlite_where=sa.text('idempotency_key IS NOT NULL'))
    op.add_column('movimientos_stock', sa.Column('riego_fertilizante_id', sa.String(length=36), nullable=True))
    op.create_index('uq_movimientos_stock_riego_fertilizante', 'movimientos_stock', ['riego_fertilizante_id'], unique=True, postgresql_where=sa.text('riego_fertilizante_id IS NOT NULL'), sqlite_where=sa.text('riego_fertilizante_id IS NOT NULL'))
    op.create_foreign_key('fk_movimientos_stock_riego_fertilizante_id', 'movimientos_stock', 'riego_fertilizantes', ['riego_fertilizante_id'], ['id'])


def downgrade() -> None:
    op.drop_constraint('fk_movimientos_stock_riego_fertilizante_id', 'movimientos_stock', type_='foreignkey')
    op.drop_index('uq_movimientos_stock_riego_fertilizante', table_name='movimientos_stock', postgresql_where=sa.text('riego_fertilizante_id IS NOT NULL'), sqlite_where=sa.text('riego_fertilizante_id IS NOT NULL'))
    op.drop_column('movimientos_stock', 'riego_fertilizante_id')
    op.drop_index('uq_riego_fertilizantes_idempotency_key', table_name='riego_fertilizantes', postgresql_where=sa.text('idempotency_key IS NOT NULL'), sqlite_where=sa.text('idempotency_key IS NOT NULL'))
    op.drop_index('ix_riego_fertilizantes_riego_id', table_name='riego_fertilizantes')
    op.drop_table('riego_fertilizantes')
