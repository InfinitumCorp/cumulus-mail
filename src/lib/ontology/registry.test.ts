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

test('OntologyRegistry: deprecated flag is kept and version bumps on re-register', () => {
  const reg = new OntologyRegistry();
  const def = {
    name: 'Old',
    primaryKey: 'id',
    schemaVersion: 1,
    deprecated: true,
    properties: { id: { name: 'id', type: 'string' as const, description: 'ID', required: true } }
  };
  reg.registerObjectType(def);
  assert.strictEqual(reg.getObjectType('Old')?.deprecated, true);
  reg.registerObjectType(def);
  assert.strictEqual(reg.getObjectType('Old')?.schemaVersion, 2);
  assert.strictEqual(reg.getObjectType('Old')?.deprecated, true);
});

test('OntologyRegistry: primaryKey must be a declared property', () => {
  const reg = new OntologyRegistry();
  assert.throws(
    () => reg.registerObjectType({ name: 'Bad', primaryKey: 'id', schemaVersion: 1, properties: { title: { name: 'title', type: 'string', description: 'T' } } }),
    /primaryKey 'id' is not a declared property/
  );
  assert.strictEqual(reg.getObjectType('Bad'), undefined);
});

test("registry: link type rejects bad cardinality and duplicate names", () => {
  const reg = new OntologyRegistry();
  const t = (n: string) => ({ name: n, primaryKey: "id", properties: { id: { type: "string", required: true } }, version: 1 }) as never;
  reg.registerObjectType(t("A"));
  reg.registerObjectType(t("B"));
  const ok = { name: "A-B", sourceType: "A", targetType: "B", cardinality: "one-to-one", description: "" } as never;
  reg.registerLinkType(ok);
  assert.throws(() => reg.registerLinkType(ok), /already registered/);
  assert.throws(() => reg.registerLinkType({ ...(ok as object), name: "X", cardinality: "weird" } as never), /Invalid cardinality/);
});

test('registry: rejects unsupported property types and non-object records', () => {
  const r = new OntologyRegistry();
  assert.throws(() => r.registerObjectType({ name: 'X', primaryKey: 'id', schemaVersion: 1, properties: { id: { name: 'id', type: 'bogus' as any, description: '' } } }), /unsupported type/);
  r.registerObjectType({ name: 'Y', primaryKey: 'id', schemaVersion: 1, properties: { id: { name: 'id', type: 'string', description: '' } } });
  assert.equal(r.validateObject('Y', null as any).valid, false);
  assert.equal(r.validateObject('Y', [] as any).valid, false);
});

test('registry: registered definitions are isolated from caller mutation', () => {
  const reg = new OntologyRegistry();
  const def = {
    name: 'Iso',
    primaryKey: 'id',
    schemaVersion: 1,
    properties: { id: { name: 'id', type: 'string' as const, description: 'ID', required: true } },
  };
  reg.registerObjectType(def);
  def.properties.id.type = 'number' as any;
  (def.properties as any).extra = { name: 'extra', type: 'string', description: 'x' };
  const stored = reg.getObjectType('Iso')!;
  assert.strictEqual(stored.properties.id.type, 'string');
  assert.ok(!('extra' in stored.properties));
  assert.strictEqual(reg.validateObject('Iso', { id: 'a' }).valid, true);

  const link = { name: 'Iso-self', sourceType: 'Iso', targetType: 'Iso', cardinality: 'many-to-many' as const, description: 'd' };
  reg.registerLinkType(link);
  link.cardinality = 'one-to-one' as any;
  assert.strictEqual(reg.getLinkType('Iso-self')!.cardinality, 'many-to-many');
});

test('registry: datetime properties reject unparseable values', () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({
    name: 'Evt',
    primaryKey: 'id',
    schemaVersion: 1,
    properties: { id: { type: 'string', required: true }, at: { type: 'datetime' } },
  } as any);
  assert.equal(reg.validateObject('Evt', { id: 'a', at: '2026-12-28T10:00:00Z' }).valid, true);
  assert.equal(reg.validateObject('Evt', { id: 'a', at: 1788000000000 }).valid, true);
  const bad = reg.validateObject('Evt', { id: 'a', at: 'not-a-date' });
  assert.equal(bad.valid, false);
  assert.match(bad.errors[0], /not a valid datetime/);
});

test('registry: number properties reject NaN and Infinity', () => {
  const reg = new OntologyRegistry();
  reg.registerObjectType({
    name: 'Num',
    primaryKey: 'id',
    schemaVersion: 1,
    properties: { id: { type: 'string', required: true }, n: { type: 'number' } },
  } as any);
  assert.equal(reg.validateObject('Num', { id: 'a', n: 3.5 }).valid, true);
  for (const n of [NaN, Infinity, -Infinity]) {
    const r = reg.validateObject('Num', { id: 'a', n });
    assert.equal(r.valid, false);
    assert.match(r.errors[0], /finite number/);
  }
});
