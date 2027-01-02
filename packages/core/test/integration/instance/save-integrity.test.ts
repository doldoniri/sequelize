import type { Transaction } from '@sequelize/core';
import { DataTypes, OptimisticLockError, TransactionNestMode } from '@sequelize/core';
import { expect } from 'chai';
import { sequelize } from '../support.js';

describe('Model#save write isolation', () => {
  async function createRow(version = false) {
    const Note = sequelize.define(
      'Note',
      { title: DataTypes.STRING, n: DataTypes.INTEGER },
      { timestamps: false, version },
    );
    await Note.sync({ force: true });
    const note = await Note.create({ title: 'old', n: 0 });
    const read = async () => Note.findByPk(note.get('id'), { rejectOnEmpty: true });

    return { Note, note, read };
  }

  if (sequelize.dialect.supports.returnValues) {
    it('uses the database-generated primary key when copying a row with fields', async () => {
      const Entry = sequelize.define(
        'Entry',
        {
          id: { type: DataTypes.STRING, primaryKey: true },
          title: DataTypes.STRING,
        },
        { timestamps: false },
      );
      // The database provides a default which is not declared on the model.
      await sequelize.queryInterface.createTable(Entry.table, {
        id: { type: DataTypes.STRING, primaryKey: true, defaultValue: 'generated' },
        title: DataTypes.STRING,
      });
      const source = await Entry.create({ id: 'source', title: 'original' });
      const copy = Entry.build({ id: source.get('id'), title: 'copy' });
      await copy.save({ fields: ['title'] });
      await copy.update({ title: 'edited' });
      expect((await source.reload()).get('title')).to.equal('original');
      expect(copy.get('id')).to.equal('generated');
    });

    it('links included children to the inserted source key', async () => {
      const Parent = sequelize.define(
        'Parent',
        {
          code: { type: DataTypes.STRING, unique: true, defaultValue: 'generated' },
          name: DataTypes.STRING,
        },
        { timestamps: false },
      );
      const Child = sequelize.define('Child', { name: DataTypes.STRING }, { timestamps: false });
      const children = Parent.hasMany(Child, {
        as: 'children',
        foreignKey: 'parentCode',
        sourceKey: 'code',
      });
      await Parent.sync({ force: true });
      await Child.sync({ force: true });
      await Parent.create({ code: 'existing', name: 'first' });
      const copy = Parent.build(
        { code: 'existing', name: 'copy', children: [{ name: 'child' }] },
        { include: [children] },
      );
      await copy.save({ fields: ['name'] });
      const linked = await Child.findOne({ rejectOnEmpty: true });
      expect(linked.get('parentCode')).to.equal('generated');
    });
  }

  if (sequelize.dialect.supports.transactions) {
    for (const shared of [true, false]) {
      it(`does not replay a nested UPDATE after a caught afterQuery error (shared transaction: ${shared})`, async () => {
        const { Note, note, read } = await createRow();
        const off = Note.hooks.addListener('afterUpdate', async (item, options) => {
          const update = async (transaction: Transaction) => {
            const error = new Error('after query');
            const stop = sequelize.hooks.addListener('afterQuery', query => {
              if (query.instance === item) {
                throw error;
              }
            });
            try {
              await expect(
                item.update({ title: 'nested' }, { hooks: false, transaction }),
              ).to.be.rejectedWith(error);
            } finally {
              stop();
            }
          };

          if (shared) {
            await update(options.transaction!);
          } else {
            await sequelize.transaction(update);
          }
        });

        try {
          if (shared) {
            await sequelize.transaction(async transaction => {
              await note.update({ title: 'outer' }, { transaction });
            });
          } else {
            await note.update({ title: 'outer' });
          }
        } finally {
          off();
        }

        const other = await read();
        expect(other.get('title')).to.equal('nested');
        expect(note.previous('title')).to.equal('nested');
        expect(note.changed('title')).to.be.false;
        await other.update({ title: 'external' });
        note.set('n', 1);
        await note.save();
        expect((await read()).get('title')).to.equal('external');
      });
    }

    it('retains an unsaved field when a nested afterSave failure rolls it back', async () => {
      const { Note, note, read } = await createRow();
      const off = Note.hooks.addListener('afterUpdate', async item => {
        if (item.get('title') === 'pending') {
          return;
        }

        const stop = Note.hooks.addListener('afterSave', () => {
          throw new Error('after save');
        });
        try {
          item.set('title', 'pending');
          await expect(
            sequelize.transaction(async transaction => {
              await item.save({ fields: ['title'], transaction });
            }),
          ).to.be.rejectedWith('after save');
        } finally {
          stop();
        }
      });

      try {
        await note.update({ n: 1 });
      } finally {
        off();
      }

      expect((await read()).get('title')).to.equal('old');
      await note.save();
      expect((await read()).get('title')).to.equal('pending');
    });
  }

  if (sequelize.dialect.supports.transactions && sequelize.dialect.supports.savepoints) {
    for (const version of [false, true]) {
      it(`does not replay a restored value after savepoint rollback (version: ${version})`, async () => {
        const { Note, note, read } = await createRow(version);
        const off = Note.hooks.addListener('afterUpdate', async (item, options) => {
          const original = item.get('title');
          await expect(
            sequelize.transaction(
              { transaction: options.transaction, nestMode: TransactionNestMode.savepoint },
              async transaction => {
                await item.update({ title: 'inner' }, { transaction, hooks: false });
                throw new Error('abort savepoint');
              },
            ),
          ).to.be.rejectedWith('abort savepoint');
          item.set('title', original);
        });
        try {
          await sequelize.transaction(async transaction => {
            await note.update({ title: 'outer' }, { transaction });
          });
        } finally {
          off();
        }

        const other = await read();
        expect(other.get('title')).to.equal('outer');
        expect(note.get('title')).to.equal('outer');
        await other.update({ title: 'external' });
        note.set('n', 1);
        try {
          await note.save();
        } catch (error) {
          if (!version || !(error instanceof OptimisticLockError)) {
            throw error;
          }
        }

        expect((await read()).get('title')).to.equal('external');
      });
    }
  }

  it('does not write a raw display value back on an unrelated save', async () => {
    const { Note, note, read } = await createRow();
    const off = Note.hooks.addListener('afterSave', item => {
      item.set({ title: 'masked' }, { raw: true });
    });
    try {
      await note.update({ title: 'stored' });
    } finally {
      off();
    }

    note.set('n', 1);
    await note.save();
    expect((await read()).get('title')).to.equal('stored');
  });

  if (sequelize.dialect.supports.dataTypes.JSON) {
    it('accepts a JSON document with a __wrapped__ property after a nested edit', async () => {
      const Doc = sequelize.define('Doc', { payload: DataTypes.JSON }, { timestamps: false });
      await Doc.sync({ force: true });
      Doc.hooks.addListener('afterCreate', instance => {
        instance.set('payload.state', 'next');
      });
      const doc = await Doc.create({ payload: { __wrapped__: true, state: 'old' } });
      expect(doc.isNewRecord).to.equal(false);
      expect(await Doc.count()).to.equal(1);
    });
  }
});
