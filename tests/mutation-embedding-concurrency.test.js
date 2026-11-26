'use strict';

// AT: touched-record embedding runs with a bounded, order-preserving concurrency.
// A batch mutation used to await each provider round trip serially; this pins the
// bounded-parallel behaviour and that the persisted record order still follows
// the touched-id order.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createPersistentMutationEmbeddingLifecycle,
  withPersistentMutationEmbeddingLifecycleTestComposition,
} = require('../argo/scripts/graph-rag/mutationEmbeddingVectorLifecycle.js');

const DIMENSIONS = 4;
const CONFIGURATION = Object.freeze({
  embeddingProvider: 'test-provider',
  embeddingModel: 'test-model',
  embeddingModelVersion: 'v1',
  embeddingDimensions: DIMENSIONS,
});

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createDependencies() {
  const state = { inFlight: 0, maxInFlight: 0, embeddings: [], deletedTombstones: [] };
  const dependencies = {
    state,
    readiness: {
      async invalidate() {},
      async recordAligned() {},
      async recordFailure() {},
    },
    configuration: {
      async resolve() { return CONFIGURATION; },
    },
    provider: {
      async embed(content) {
        state.inFlight += 1;
        state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
        state.embeddings.push(content);
        await delay(15);
        state.inFlight -= 1;
        return [0.1, 0.2, 0.3, 0.4];
      },
    },
    projectionStore: {
      async upsertRecords(records) { state.upserted = records; return { count: records.length }; },
      async deleteTombstones(tombstones) {
        state.deletedTombstones.push(...tombstones.map(tombstone => tombstone.canonicalIdentity));
        return { count: tombstones.length };
      },
    },
    queryability: {
      async verifyTouched() { return true; },
    },
    coherence: {
      async verifyGlobal() { return true; },
    },
  };
  return dependencies;
}

function canonicalWriteFor(ids) {
  return {
    written: true,
    document: {
      name: 'Test Graph',
      elements: ids.map(id => ({ id, name: `Element ${id}`, type: 'Business Object' })),
      relationships: [],
      views: [],
    },
    touchedElementIds: ids,
    touchedRelationshipIds: [],
    touchedViewIds: [],
    mutations: [{ type: 'updateElement' }],
  };
}

test('AT mutation-embedding-concurrency-01: touched records embed with bounded parallelism and preserve order', async () => {
  // GIVEN a batch mutation touching four elements
  const ids = ['e1', 'e2', 'e3', 'e4'];
  const dependencies = createDependencies();

  // WHEN the persistent lifecycle reconciles the write
  const result = await withPersistentMutationEmbeddingLifecycleTestComposition(dependencies, async () => {
    const lifecycle = createPersistentMutationEmbeddingLifecycle();
    return lifecycle.reconcile({
      canonicalWrite: canonicalWriteFor(ids),
      preview: false,
      gates: { ARGO_LIVE_PROVIDER_E2E: '1', ARGO_W31_LIVE_MUTATION_VECTOR_E2E: '1' },
    });
  });

  // THEN it reaches Aligned and persists all four records
  assert.equal(result.state, 'Aligned');
  assert.equal(result.records.length, ids.length);
  assert.equal(dependencies.state.upserted.length, ids.length);
  // AND the persist order follows the touched-id order (not completion order)
  assert.deepEqual(dependencies.state.upserted.map(record => record.objectId), ids);
  // AND embedding actually overlapped: more than one provider call in flight...
  assert.ok(dependencies.state.maxInFlight > 1, `expected overlapping embeds, saw max in-flight ${dependencies.state.maxInFlight}`);
  // AND the concurrency stayed bounded (no unbounded fan-out)
  assert.ok(dependencies.state.maxInFlight <= 4, `concurrency must stay bounded, saw ${dependencies.state.maxInFlight}`);
});

test('AT mutation-embedding-removeonly-01: a remove-only batch tombstones only removed objects, never surviving ones', async () => {
  // GIVEN a remove-only batch (removeRelationship) that touches a still-existing
  // element and view, plus a relationship that is actually gone
  const dependencies = createDependencies();
  const canonicalWrite = {
    written: true,
    document: {
      name: 'remove-only-graph',
      elements: [{ id: 'survivor', name: 'Survivor', type: 'Business Object' }],
      relationships: [],
      views: [{ view_id: 'v1', view_name: 'SystemArchitecture', included_elements: ['survivor'], included_relationships: [] }],
    },
    touchedElementIds: ['survivor'],
    touchedRelationshipIds: ['goneRel'],
    touchedViewIds: ['v1'],
    mutations: [{ type: 'removeRelationship', id: 'goneRel' }],
  };

  // WHEN the persistent lifecycle reconciles it
  const result = await withPersistentMutationEmbeddingLifecycleTestComposition(dependencies, async () => {
    const lifecycle = createPersistentMutationEmbeddingLifecycle();
    return lifecycle.reconcile({
      canonicalWrite,
      preview: false,
      gates: { ARGO_LIVE_PROVIDER_E2E: '1', ARGO_W31_LIVE_MUTATION_VECTOR_E2E: '1' },
    });
  });

  // THEN only the genuinely-removed relationship is tombstoned...
  assert.equal(result.state, 'Aligned');
  assert.deepEqual(
    dependencies.state.deletedTombstones,
    ['ArchitectureRelationship:goneRel'],
    'surviving element/view must NOT have their semantic vectors tombstoned',
  );
  // ...and surviving objects in a remove-only batch are left as-is (no re-embed)
  assert.equal(dependencies.state.upserted, undefined, 'remove-only batch must not re-embed surviving objects');
});
