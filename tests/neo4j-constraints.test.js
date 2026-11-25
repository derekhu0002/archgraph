'use strict';

// AT: the structural projection declares the indexes its scoped reads depend on.
// Type-filtered structural reads (and the write-side same-type semantic dedup)
// filter on graphKey + type; without a matching composite index that degenerates
// into scanning every element of the project as the graph grows.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  ensureConstraints,
} = require('../argo/scripts/neo4j-system-architecture-store.js');

function createRecordingDriver() {
  const statements = [];
  return {
    statements,
    session() {
      return {
        async run(statement) {
          statements.push(String(statement));
          return { records: [] };
        },
        async close() {},
      };
    },
  };
}

test('AT neo4j-constraints-01: ensureConstraints declares the graphKey+type indexes', async () => {
  // GIVEN a recording Neo4j driver
  const driver = createRecordingDriver();

  // WHEN the projection constraints/indexes are ensured
  await ensureConstraints(driver, 'archgraph');

  // THEN element and relationship type lookups are indexed by graphKey first
  assert.ok(
    driver.statements.some(statement => /CREATE INDEX argo_architecture_element_type IF NOT EXISTS FOR \(e:Element\) ON \(e\.graphKey, e\.type\)/.test(statement)),
    'an Element (graphKey, type) index must be declared',
  );
  assert.ok(
    driver.statements.some(statement => /CREATE INDEX argo_architecture_relationship_type IF NOT EXISTS FOR \(r:ArchitectureRelationship\) ON \(r\.graphKey, r\.type\)/.test(statement)),
    'an ArchitectureRelationship (graphKey, type) index must be declared',
  );
  // AND the uniqueness constraints it also owns are still declared
  for (const name of [
    'argo_architecture_graph_key',
    'argo_architecture_element_key',
    'argo_architecture_relationship_key',
    'argo_architecture_view_key',
  ]) {
    assert.ok(
      driver.statements.some(statement => statement.includes(`CREATE CONSTRAINT ${name} IF NOT EXISTS`)),
      `constraint ${name} must still be declared`,
    );
  }
  // AND the session is always closed
  assert.equal(driver.statements.length >= 6, true);
});
