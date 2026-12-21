import test from 'node:test';
import assert from 'node:assert';
import { OntologyRegistry } from './registry.ts';

test('OntologyRegistry: object type registration and versioning', () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({
    name: 'TestObj',
    primaryKey: 'id',
    schemaVersion: 1,
    properties: {
      id: { name: 'id', type: 'string', description: 'ID', required: true },
      title: { name: 'title', type: 'string', description: 'Title', required: true },
      count: { name: 'count', type: 'number', description: 'Count' }
    }
  });

  const obj = reg.getObjectType('TestObj');
  assert.ok(obj);
  assert.strictEqual(obj.schemaVersion, 1);

  // Re-register to test version bump
  reg.registerObjectType({
    name: 'TestObj',
    primaryKey: 'id',
    schemaVersion: 1,
    properties: {
      id: { name: 'id', type: 'string', description: 'ID', required: true },
      title: { name: 'title', type: 'string', description: 'Title', required: true }
    }
  });
  assert.strictEqual(reg.getObjectType('TestObj')?.schemaVersion, 2);
});

test('OntologyRegistry: validation checks', () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({
    name: 'Item',
    primaryKey: 'id',
    schemaVersion: 1,
    properties: {
      id: { name: 'id', type: 'string', description: 'ID', required: true },
      active: { name: 'active', type: 'boolean', description: 'Active', required: true },
      created: { name: 'created', type: 'datetime', description: 'Created' }
    }
  });

  // Valid record
  const v1 = reg.validateObject('Item', { id: '123', active: true, created: new Date().toISOString() });
  assert.strictEqual(v1.valid, true);
  assert.strictEqual(v1.errors.length, 0);

  // Missing primary key
  const v2 = reg.validateObject('Item', { active: true });
  assert.strictEqual(v2.valid, false);
  assert.ok(v2.errors.some(e => e.includes('primary key')));

  // Wrong property type
  const v3 = reg.validateObject('Item', { id: '123', active: 'yes' });
  assert.strictEqual(v3.valid, false);
  assert.ok(v3.errors.some(e => e.includes('expected type')));
});

test('OntologyRegistry: link type registration constraints', () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({ name: 'User', primaryKey: 'id', schemaVersion: 1, properties: { id: { name: 'id', type: 'string', description: 'ID', required: true } } });
  reg.registerObjectType({ name: 'Role', primaryKey: 'id', schemaVersion: 1, properties: { id: { name: 'id', type: 'string', description: 'ID', required: true } } });

  // Unregistered source/target throws
  assert.throws(() => {
    reg.registerLinkType({
      name: 'User-has-Role',
      sourceType: 'User',
      targetType: 'Unknown',
      cardinality: 'many-to-many',
      description: 'Link'
    });
  });

  // Valid link registration
  reg.registerLinkType({
    name: 'User-has-Role',
    sourceType: 'User',
    targetType: 'Role',
    cardinality: 'many-to-many',
    description: 'Link'
  });
  assert.ok(reg.getLinkType('User-has-Role'));
});

test('OntologyRegistry: validateObject ignores inherited prototype members as property values', () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({
    name: 'Proto',
    primaryKey: 'id',
    schemaVersion: 1,
    properties: {
      id: { name: 'id', type: 'string', description: 'ID', required: true },
      toString: { name: 'toString', type: 'string', description: 'Prototype-named', required: true },
    },
  });
  const res = reg.validateObject('Proto', { id: 'a' });
  assert.strictEqual(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("Required property 'toString' is missing")));
  assert.strictEqual(reg.validateObject('Proto', { id: 'a', toString: 'x' }).valid, true);
});

test('OntologyRegistry: registerLinkType rejects unknown cardinality', () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({
    name: 'A',
    primaryKey: 'id',
    schemaVersion: 1,
    properties: { id: { name: 'id', type: 'string', description: 'ID', required: true } },
  });
  const bad = { name: 'A-A', sourceType: 'A', targetType: 'A', cardinality: 'toString', description: 'x' };
  assert.throws(() => reg.registerLinkType(bad as never), /unknown cardinality 'toString'/);
  assert.strictEqual(reg.getLinkType('A-A'), undefined);
  reg.registerLinkType({ ...bad, cardinality: 'many-to-many' });
  assert.ok(reg.getLinkType('A-A'));
});
