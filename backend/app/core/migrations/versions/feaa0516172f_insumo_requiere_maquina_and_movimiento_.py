"""insumo requiere_maquina and movimiento maquina_id

Revision ID: feaa0516172f
Revises: b3e9a1d4c7f2
Create Date: 2026-12-02 16:40:56.701745

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'feaa0516172f'
down_revision: Union[str, None] = 'b3e9a1d4c7f2'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column('insumos', sa.Column('requiere_maquina', sa.Boolean(), server_default=sa.text('false'), nullable=False))
    op.add_column('movimientos_stock', sa.Column('maquina_id', sa.String(length=36), nullable=True))
    op.create_index(op.f('ix_movimientos_stock_maquina_id'), 'movimientos_stock', ['maquina_id'], unique=False)
    op.create_foreign_key('fk_movimientos_stock_maquina_id', 'movimientos_stock', 'maquinas', ['maquina_id'], ['id'])


def downgrade() -> None:
    op.drop_constraint('fk_movimientos_stock_maquina_id', 'movimientos_stock', type_='foreignkey')
    op.drop_index(op.f('ix_movimientos_stock_maquina_id'), table_name='movimientos_stock')
    op.drop_column('movimientos_stock', 'maquina_id')
    op.drop_column('insumos', 'requiere_maquina')
