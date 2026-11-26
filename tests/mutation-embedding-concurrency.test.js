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
  isIncrementalProjectionGloballyCoherent,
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
  // ...and surviving objects touched by the remove batch ARE refreshed (upserted):
  // their records must carry the new canonicalVersion or global coherence fails.
  const upsertedIds = (dependencies.state.upserted || []).map(record => record.objectId).sort();
  assert.deepEqual(upsertedIds, ['survivor', 'v1'], 'surviving touched objects must be refreshed, not left stale');
});

test('AT mutation-embedding-removeonly-aligned-01: a remove-only write returns Aligned (real coherence)', async () => {
  // GIVEN a prior store where every expected identity still carries the OLD version
  const store = new Map();
  const seed = (identity, channel) => store.set(identity, { canonicalIdentity: identity, channel, canonicalVersion: 'c1' });
  seed('Element:survivor', 'Element');
  seed('Element:keep2', 'Element');
  seed('ArchitectureRelationship:keepRel', 'ArchitectureRelationship');
  seed('View:v1', 'View');
  seed('ArchitectureRelationship:goneRel', 'ArchitectureRelationship');

  const state = { upserted: [], deletedTombstones: [] };
  const canonicalWrite = {
    written: true,
    canonicalVersion: 'c2',
    document: {
      name: 'remove-only-graph',
      elements: [
        { id: 'survivor', name: 'Survivor', type: 'Business Object' },
        { id: 'keep2', name: 'Keep2', type: 'Business Object' },
      ],
      relationships: [
        { id: 'keepRel', name: 'Association', type: 'Association', source_id: 'survivor', target_id: 'keep2', source_name: 'Survivor', target_name: 'Keep2', statement: 'Survivor --(Association)--> Keep2' },
      ],
      views: [{ view_id: 'v1', view_name: 'SystemArchitecture', included_elements: ['survivor', 'keep2'], included_relationships: ['keepRel'] }],
    },
    touchedElementIds: ['survivor'],
    touchedRelationshipIds: ['goneRel', 'keepRel'],
    touchedViewIds: ['v1'],
    mutations: [{ type: 'removeRelationship', id: 'goneRel' }],
  };

  const dependencies = {
    readiness: { async invalidate() {}, async recordAligned() {}, async recordFailure() {} },
    configuration: { async resolve() { return CONFIGURATION; } },
    provider: { async embed() { return [0.1, 0.2, 0.3, 0.4]; } },
    projectionStore: {
      async upsertRecords(records) { state.upserted.push(...records); for (const r of records) store.set(r.canonicalIdentity, r); return { count: records.length }; },
      async deleteTombstones(tombstones) { state.deletedTombstones.push(...tombstones.map(t => t.canonicalIdentity)); for (const t of tombstones) store.delete(t.canonicalIdentity); return { count: tombstones.length }; },
    },
    queryability: { async verifyTouched() { return true; } },
    // Drive the REAL global-coherence check against the simulated store.
    coherence: { async verifyGlobal() { return isIncrementalProjectionGloballyCoherent([...store.values()], canonicalWrite); } },
  };

  // WHEN the persistent lifecycle reconciles the remove-only write
  const result = await withPersistentMutationEmbeddingLifecycleTestComposition(dependencies, async () => {
    const lifecycle = createPersistentMutationEmbeddingLifecycle();
    return lifecycle.reconcile({ canonicalWrite, preview: false, gates: { ARGO_LIVE_PROVIDER_E2E: '1', ARGO_W31_LIVE_MUTATION_VECTOR_E2E: '1' } });
  });

  // THEN it returns Aligned immediately (no GLOBAL_COHERENCE_FAILED / Stale)...
  assert.equal(result.state, 'Aligned', JSON.stringify(result));
  // ...survivors were refreshed, the removed identity was tombstoned.
  const upserted = new Set(state.upserted.map(r => r.canonicalIdentity));
  assert.ok(upserted.has('Element:survivor'), 'surviving element refreshed');
  assert.ok(upserted.has('ArchitectureRelationship:keepRel'), 'surviving relationship refreshed');
  assert.ok(upserted.has('View:v1'), 'surviving view refreshed');
  assert.deepEqual(state.deletedTombstones, ['ArchitectureRelationship:goneRel']);
});
