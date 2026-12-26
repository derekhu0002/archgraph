'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const qea = require(path.join(ROOT, 'argo', 'scripts', 'qea-semantic-mcp.js'));
const { readDraftDocument } = require(path.join(ROOT, 'argo', 'scripts', 'qea-draft-target.js'));
const {
  DRAFT_SEMANTIC_BASE_LABEL,
  DRAFT_SEMANTIC_NAMESPACE_PREFIX,
  DRAFT_CHANNELS,
  computeDraftKey,
  buildProfileKey,
  computeContentHash,
  resolveDraftIndexTargets,
  collectDraftSemanticRecords,
  createQeaDraftSemanticIndex,
  buildDraftQueryEmbeddingInput,
} = require(path.join(ROOT, 'argo', 'scripts', 'graph-rag', 'qeaDraftSemanticIndex.js'));

const BASE_PROFILE = Object.freeze({
  provider: 'test-provider',
  model: 'test-embedding-model',
  version: 'qualification-test-v1',
  dimensions: 8,
});

const CANONICAL_PATHS = Object.freeze([
  'argo/scripts/graph-rag/defaultSemanticRetrieval.js',
  'argo/scripts/graph-rag/mutationEmbeddingVectorLifecycle.js',
  'argo/scripts/graph-rag/productionGraphRagRuntime.js',
  'argo/scripts/graph-rag/semantic-persistence',
  'argo/scripts/graph-rag/neo4jNativeRetrieval.js',
  'argo/scripts/graph-rag/semanticRecordText.js',
  'argo/scripts/graph-rag/liveEmbeddingProviderClient.js',
  'argo/scripts/graph-rag/liveEmbeddingProviderConfig.js',
  'argo/scripts/graph-rag/embeddingProviderProfile.js',
]);

function fakeRecord(values) {
  return { get: key => values[key] };
}

function createFakeNeo4j() {
  const state = {
    indexes: new Map(),
    nodes: new Map(),
    states: new Map(),
    queries: [],
  };

  function run(cypher, parameters = {}) {
    const query = String(cypher).trim();
    state.queries.push({ cypher: query, parameters });

    if (query.includes('MERGE (state:ArgoQeaDraftSemanticState {draftKey: $draftKey})')) {
      state.states.set(parameters.draftKey, {
        draftRevision: parameters.draftRevision,
        profileKey: parameters.profileKey,
        updatedAt: parameters.updatedAt,
      });
      return { records: [fakeRecord({ count: 1 })] };
    }

    if (query.includes('RETURN state.draftRevision AS revision')) {
      const current = state.states.get(parameters.draftKey);
      return {
        records: current
          ? [fakeRecord({
            revision: current.draftRevision,
            profileKey: current.profileKey,
            updatedAt: current.updatedAt,
          })]
          : [],
      };
    }

    if (query.startsWith('MATCH (semantic:ArgoQeaDraftSemanticState')) {
      const existing = state.states.delete(parameters.draftKey);
      return { records: [fakeRecord({ count: existing ? 1 : 0 })] };
    }

    if (query.startsWith('SHOW INDEXES')) {
      const entry = state.indexes.get(parameters.name);
      const records = entry
        ? [fakeRecord({
          name: entry.name,
          options: { indexConfig: { 'vector.dimensions': entry.dimensions } },
        })]
        : [];
      return { records };
    }

    if (query.startsWith('CREATE VECTOR INDEX')) {
      const match = /^CREATE VECTOR INDEX (\S+) IF NOT EXISTS\s+FOR \(semantic:([A-Za-z0-9_]+)\) ON \(semantic\.vector\)\s+OPTIONS \{ indexConfig: \{ `vector\.dimensions`: (\d+)/s.exec(query);
      if (!match) throw new Error(`unexpected vector index cypher: ${query}`);
      const [, name, label, dimensions] = match;
      if (!state.indexes.has(name)) {
        state.indexes.set(name, {
          name,
          type: 'VECTOR',
          label,
          dimensions: Number(dimensions),
        });
      }
      return { records: [] };
    }

    if (query.startsWith('CREATE FULLTEXT INDEX')) {
      const match = /^CREATE FULLTEXT INDEX (\S+) IF NOT EXISTS\s+FOR \(semantic:([A-Za-z0-9_]+)\) ON EACH \[semantic\.searchText\]/.exec(query);
      if (!match) throw new Error(`unexpected fulltext index cypher: ${query}`);
      const [, name, label] = match;
      if (!state.indexes.has(name)) {
        state.indexes.set(name, { name, type: 'FULLTEXT', label });
      }
      return { records: [] };
    }

    if (query.startsWith('DROP INDEX')) {
      const match = /^DROP INDEX (\S+) IF EXISTS/.exec(query);
      if (!match) throw new Error(`unexpected drop index cypher: ${query}`);
      state.indexes.delete(match[1]);
      return { records: [] };
    }

    if (query.includes('UNWIND $records AS record')) {
      const baseLabel = /MERGE \(semantic:([A-Za-z0-9_]+)/.exec(query);
      const channelLabel = /SET semantic:([A-Za-z0-9_]+)/.exec(query);
      if (!baseLabel || !channelLabel) throw new Error(`unexpected upsert cypher: ${query}`);
      const records = Array.isArray(parameters.records) ? parameters.records : [];
      for (const record of records) {
        const key = `${record.draftKey}\u0000${record.identity}`;
        const existing = state.nodes.get(key);
        const labels = existing ? existing.labels : new Set();
        labels.add(baseLabel[1]);
        labels.add(channelLabel[1]);
        state.nodes.set(key, { labels, props: { ...record, vector: [...record.vector] } });
      }
      return { records: [fakeRecord({ count: records.length })] };
    }

    if (query.includes('UNWIND $identities AS identity')) {
      const label = /MATCH \(semantic:([A-Za-z0-9_]+) \{draftKey: \$draftKey, identity: identity\}\)/.exec(query);
      if (!label) throw new Error(`unexpected delete cypher: ${query}`);
      const identities = new Set(parameters.identities || []);
      let count = 0;
      for (const [key, node] of [...state.nodes.entries()]) {
        if (node.labels.has(label[1])
          && node.props.draftKey === parameters.draftKey
          && identities.has(node.props.identity)) {
          state.nodes.delete(key);
          count += 1;
        }
      }
      return { records: [fakeRecord({ count })] };
    }

    if (query.startsWith('MATCH (semantic:') && query.includes('RETURN properties(semantic) AS record')) {
      const label = /MATCH \(semantic:([A-Za-z0-9_]+) \{draftKey: \$draftKey\}\)/.exec(query);
      if (!label) throw new Error(`unexpected read cypher: ${query}`);
      const records = [];
      for (const node of state.nodes.values()) {
        if (node.labels.has(label[1]) && node.props.draftKey === parameters.draftKey) {
          records.push(fakeRecord({ record: { ...node.props, vector: [...node.props.vector] } }));
        }
      }
      records.sort((left, right) => (
        String(left.get('record').identity).localeCompare(String(right.get('record').identity))
      ));
      return { records };
    }

    if (query.startsWith('MATCH (semantic:') && query.includes('DETACH DELETE semantic')) {
      const label = /MATCH \(semantic:([A-Za-z0-9_]+) \{draftKey: \$draftKey\}\)/.exec(query);
      if (!label) throw new Error(`unexpected delete-draft cypher: ${query}`);
      let count = 0;
      for (const [key, node] of [...state.nodes.entries()]) {
        if (node.labels.has(label[1]) && node.props.draftKey === parameters.draftKey) {
          state.nodes.delete(key);
          count += 1;
        }
      }
      return { records: [fakeRecord({ count })] };
    }

    throw new Error(`unexpected cypher: ${query}`);
  }

  const session = {
    run,
    async close() {},
  };

  const driver = {
    session() {
      return session;
    },
  };

  return { state, driver };
}

function createFakeEmbeddingProvider(dimensions) {
  const calls = [];
  return {
    calls,
    async embed(text) {
      calls.push(text);
      const digest = crypto.createHash('sha256').update(String(text)).digest();
      return Array.from({ length: dimensions }, (_, index) => (digest[index % digest.length] - 128) / 128);
    },
  };
}

function snapshotCounts(file) {
  const snapshot = readDraftDocument(file);
  const document = snapshot.document;
  const properties = ['elements', 'relationships', 'views'];
  let working = 0;
  let skipped = 0;
  for (const property of properties) {
    for (const object of document[property] || []) {
      if (object.provenance === 'qea-working-model') working += 1;
      else skipped += 1;
    }
  }
  return { working, skipped, document };
}

function draftNodes(state, draftKey) {
  return [...state.nodes.values()].filter(node => node.props.draftKey === draftKey);
}

async function withDraft(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-draft-semantic-index-'));
  const file = path.join(dir, 'draft.qea');
  fs.copyFileSync(TEMPLATE, file);
  try {
    return await callback({ dir, file });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seedDraft(file) {
  const seedDb = new DatabaseSync(file);
  const pkg = seedDb.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
  seedDb.close();

  const diagram = qea.applyMutations(file, [
    {
      type: 'addDiagram',
      packageGuid: pkg.ea_guid,
      diagram: { name: 'Order Flow View', description: 'order flow view' },
    },
  ]).results[0].diagram;

  const created = qea.applyMutations(file, [
    {
      type: 'addElement',
      packageGuid: pkg.ea_guid,
      diagramGuid: diagram.ea_guid,
      geometry: { left: 10, top: 10, right: 150, bottom: 70 },
      element: { name: 'Order Service', type: 'Business Service', description: 'handles customer orders' },
    },
    {
      type: 'addElement',
      packageGuid: pkg.ea_guid,
      diagramGuid: diagram.ea_guid,
      geometry: { left: 220, top: 10, right: 360, bottom: 70 },
      element: { name: 'Billing Service', type: 'Business Service', description: 'handles invoices' },
    },
    {
      type: 'addElement',
      packageGuid: pkg.ea_guid,
      element: { name: 'Temporary Draft Note', type: 'Business Object', description: 'standalone object for deletion' },
    },
  ]);
  const [elementA, elementB, temporary] = created.results.map(result => result.element);

  const relationship = qea.applyMutations(file, [
    {
      type: 'addRelationship',
      diagramGuid: diagram.ea_guid,
      relationship: {
        name: 'billing dependency',
        type: 'Serving',
        sourceGuid: elementA.ea_guid,
        targetGuid: elementB.ea_guid,
        description: 'order service invokes billing service',
      },
    },
  ]).results[0].relationship;

  const canonicalElement = qea.applyMutations(file, [
    {
      type: 'addElement',
      packageGuid: pkg.ea_guid,
      element: { name: 'Canonical Projected Element', type: 'Business Object', description: 'owned by canonical graph' },
    },
  ]).results[0].element;
  const canonicalView = qea.applyMutations(file, [
    {
      type: 'addDiagram',
      packageGuid: pkg.ea_guid,
      diagram: { name: 'Canonical Projected View', description: 'owned by canonical graph' },
    },
  ]).results[0].diagram;

  const markDb = new DatabaseSync(file);
  const canonicalObjectId = markDb.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(canonicalElement.ea_guid).Object_ID;
  markDb.prepare("INSERT INTO t_objectproperties (Object_ID, Property, Value, Notes) VALUES (?, 'schema_id', 'kg-canonical-1', '')").run(canonicalObjectId);
  markDb.prepare('UPDATE t_diagram SET StyleEx=? WHERE ea_guid=?').run('schema_view_id=canonical-view-1;', canonicalView.ea_guid);
  markDb.close();

  return {
    packageGuid: pkg.ea_guid,
    diagramGuid: diagram.ea_guid,
    elementA: elementA.ea_guid,
    elementB: elementB.ea_guid,
    temporaryGuid: temporary.ea_guid,
    relationshipGuid: relationship.ea_guid,
    canonicalElementGuid: canonicalElement.ea_guid,
    canonicalViewGuid: canonicalView.ea_guid,
  };
}

test('AT-qea-draft-semantic-01: first sync embeds only working-model records; repeat sync is idempotent with 0 embeddings', async () => {
  await withDraft(async ({ file }) => {
    seedDraft(file);
    const expected = snapshotCounts(file);
    const draftKey = computeDraftKey(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider(BASE_PROFILE.dimensions);
    const index = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: provider,
      profile: BASE_PROFILE,
    });

    const first = await index.sync({ qeaPath: file, draftRevision: 'rev-1' });
    assert.equal(first.status, 'passed');
    assert.equal(first.counts.workingModel, expected.working);
    assert.equal(first.counts.embedded, expected.working);
    assert.equal(first.counts.embeddingCalls, expected.working);
    assert.equal(first.counts.skippedCanonical, expected.skipped);
    assert.equal(provider.calls.length, expected.working);
    assert.ok(expected.skipped >= 2, 'fixture must carry canonical-projection element and view');

    const nodes = draftNodes(neo4j.state, draftKey);
    assert.equal(nodes.length, expected.working);
    assert.equal(nodes.some(node => node.props.id === 'kg-canonical-1'), false, 'canonical-projection element must not be indexed');
    assert.equal(nodes.some(node => node.props.id === 'canonical-view-1'), false, 'canonical-projection view must not be indexed');
    assert.ok(nodes.every(node => node.props.searchText && typeof node.props.searchText === 'string'));
    assert.ok(nodes.every(node => node.props.contentHash && node.props.vector.length === BASE_PROFILE.dimensions));
    assert.ok(nodes.every(node => typeof node.props.ea_guid === 'string' && node.props.ea_guid.length > 0));
    assert.ok(nodes.every(node => node.props.provider === BASE_PROFILE.provider));
    assert.ok(nodes.every(node => node.props.model === BASE_PROFILE.model));
    assert.ok(nodes.every(node => node.props.qualificationVersion === BASE_PROFILE.version));
    assert.ok(nodes.every(node => node.props.indexedRevision === 'rev-1'));
    for (const channel of DRAFT_CHANNELS) {
      assert.ok(nodes.some(node => node.props.channel === channel), `channel ${channel} must be indexed`);
    }

    const callsBefore = provider.calls.length;
    const queriesBefore = neo4j.state.queries.length;
    const second = await index.sync({ qeaPath: file, draftRevision: 'rev-2' });
    assert.equal(second.status, 'passed');
    assert.equal(second.counts.embedded, 0);
    assert.equal(second.counts.embeddingCalls, 0);
    assert.equal(second.counts.unchanged, expected.working);
    assert.equal(second.counts.removed, 0);
    assert.equal(provider.calls.length, callsBefore);
    const repeatQueries = neo4j.state.queries.slice(queriesBefore).map(entry => entry.cypher).join('\n');
    assert.doesNotMatch(repeatQueries, /UNWIND \$records/, 'repeat sync must not rewrite records');
    assert.equal(draftNodes(neo4j.state, draftKey).length, expected.working);
  });
});

test('AT-qea-draft-semantic-02: moving geometry, changing connector routes, and changing diagram membership cause zero re-embeddings', async () => {
  await withDraft(async ({ file }) => {
    const seeded = seedDraft(file);
    const draftKey = computeDraftKey(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider(BASE_PROFILE.dimensions);
    const index = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: provider,
      profile: BASE_PROFILE,
    });

    const first = await index.sync({ qeaPath: file });
    assert.equal(first.status, 'passed');
    const before = draftNodes(neo4j.state, draftKey)
      .map(node => ({ identity: node.props.identity, contentHash: node.props.contentHash }))
      .sort((left, right) => left.identity.localeCompare(right.identity));

    // Layout/geometry edit (element box) + connector route edit, directly in the EA tables.
    const db = new DatabaseSync(file);
    const diagramId = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(seeded.diagramGuid).Diagram_ID;
    const elementObjectId = db.prepare('SELECT Object_ID FROM t_object WHERE ea_guid=?').get(seeded.elementA).Object_ID;
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?, RectTop=?, RectRight=?, RectBottom=? WHERE Diagram_ID=? AND Object_ID=?')
      .run(500, 320, 680, 390, diagramId, elementObjectId);
    db.prepare('UPDATE t_diagramlinks SET Path=? WHERE ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)')
      .run('0:0;1:1;2:0;', seeded.relationshipGuid);
    db.close();

    // Membership edit: detach element A from the diagram, then re-attach it.
    qea.applyMutations(file, [
      { type: 'removeExistingElementFromDiagram', diagramGuid: seeded.diagramGuid, guid: seeded.elementA, acknowledgeLoss: true },
    ]);

    const callsBefore = provider.calls.length;
    const afterLayoutAndMembership = await index.sync({ qeaPath: file });
    assert.equal(afterLayoutAndMembership.status, 'passed');
    assert.equal(afterLayoutAndMembership.counts.embedded, 0);
    assert.equal(afterLayoutAndMembership.counts.embeddingCalls, 0);
    assert.equal(afterLayoutAndMembership.counts.removed, 0);
    assert.equal(provider.calls.length, callsBefore, 'layout/membership edits must not call the embedding provider');

    qea.applyMutations(file, [
      {
        type: 'addExistingElementToDiagram',
        diagramGuid: seeded.diagramGuid,
        guid: seeded.elementA,
        geometry: { left: 40, top: 40, right: 180, bottom: 100 },
      },
    ]);
    const afterReattach = await index.sync({ qeaPath: file });
    assert.equal(afterReattach.counts.embedded, 0);
    assert.equal(afterReattach.counts.embeddingCalls, 0);
    assert.equal(provider.calls.length, callsBefore);

    const after = draftNodes(neo4j.state, draftKey)
      .map(node => ({ identity: node.props.identity, contentHash: node.props.contentHash }))
      .sort((left, right) => left.identity.localeCompare(right.identity));
    assert.deepEqual(after, before, 'semantic content hashes must be untouched by layout/membership changes');
  });
});

test('AT-qea-draft-semantic-03: an external EA edit to one object re-embeds only that object', async () => {
  await withDraft(async ({ file }) => {
    const seeded = seedDraft(file);
    const expected = snapshotCounts(file);
    const draftKey = computeDraftKey(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider(BASE_PROFILE.dimensions);
    const index = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: provider,
      profile: BASE_PROFILE,
    });

    await index.sync({ qeaPath: file });
    const beforeNodes = new Map(
      draftNodes(neo4j.state, draftKey).map(node => [node.props.identity, { ...node.props }]),
    );
    const callsBefore = provider.calls.length;

    // Simulate a human editing the element directly in EA (direct SQLite write, no QEA write API).
    const db = new DatabaseSync(file);
    db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?')
      .run('handles customer orders and refunds', seeded.elementA);
    db.close();

    const result = await index.sync({ qeaPath: file });
    assert.equal(result.status, 'passed');
    assert.equal(result.counts.embedded, 1);
    assert.equal(result.counts.embeddingCalls, 1);
    assert.equal(result.counts.unchanged, expected.working - 1);
    assert.equal(provider.calls.length, callsBefore + 1);
    assert.match(provider.calls[provider.calls.length - 1], /handles customer orders and refunds/);

    const nodes = new Map(
      draftNodes(neo4j.state, draftKey).map(node => [node.props.identity, node.props]),
    );
    const changedIdentity = `Element:${seeded.elementA}`;
    assert.notEqual(nodes.get(changedIdentity).contentHash, beforeNodes.get(changedIdentity).contentHash);
    for (const [identity, previous] of beforeNodes.entries()) {
      if (identity === changedIdentity) continue;
      assert.equal(nodes.get(identity).contentHash, previous.contentHash, `${identity} must stay unchanged`);
      assert.deepEqual([...nodes.get(identity).vector], [...previous.vector], `${identity} vector must stay unchanged`);
    }
  });
});

test('AT-qea-draft-semantic-04: deleting an object removes its indexed vector (and no embedding is called)', async () => {
  await withDraft(async ({ file }) => {
    const seeded = seedDraft(file);
    const expected = snapshotCounts(file);
    const draftKey = computeDraftKey(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider(BASE_PROFILE.dimensions);
    const index = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: provider,
      profile: BASE_PROFILE,
    });

    await index.sync({ qeaPath: file });
    assert.ok(draftNodes(neo4j.state, draftKey).some(node => node.props.id === seeded.temporaryGuid));

    // Simulate deletion in EA directly.
    const db = new DatabaseSync(file);
    db.prepare('DELETE FROM t_object WHERE ea_guid=?').run(seeded.temporaryGuid);
    db.close();

    const callsBefore = provider.calls.length;
    const result = await index.sync({ qeaPath: file });
    assert.equal(result.status, 'passed');
    assert.equal(result.counts.removed, 1);
    assert.equal(result.counts.embedded, 0);
    assert.equal(result.counts.embeddingCalls, 0);
    assert.equal(provider.calls.length, callsBefore);
    assert.deepEqual([...result.removedIdentities], [`Element:${seeded.temporaryGuid}`]);

    const remaining = draftNodes(neo4j.state, draftKey);
    assert.equal(remaining.length, expected.working - 1);
    assert.equal(remaining.some(node => node.props.id === seeded.temporaryGuid), false);
  });
});

test('AT-qea-draft-semantic-05: a profile/model change invalidates all content hashes and re-embeds every record', async () => {
  await withDraft(async ({ file }) => {
    seedDraft(file);
    const expected = snapshotCounts(file);
    const draftKey = computeDraftKey(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider(BASE_PROFILE.dimensions);
    const index = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: provider,
      profile: BASE_PROFILE,
    });

    const first = await index.sync({ qeaPath: file });
    assert.equal(first.counts.embedded, expected.working);

    const changedProfile = {
      ...BASE_PROFILE,
      model: 'test-embedding-model-v2',
      version: 'qualification-test-v2',
    };
    assert.notEqual(buildProfileKey(changedProfile), buildProfileKey(BASE_PROFILE));
    const callsBefore = provider.calls.length;
    const second = await index.sync({ qeaPath: file, profile: changedProfile });
    assert.equal(second.status, 'passed');
    assert.equal(second.counts.embedded, expected.working);
    assert.equal(second.counts.embeddingCalls, expected.working);
    assert.equal(second.counts.unchanged, 0);
    assert.equal(provider.calls.length, callsBefore + expected.working);
    const nodes = draftNodes(neo4j.state, draftKey);
    assert.ok(nodes.every(node => node.props.model === changedProfile.model));
    assert.ok(nodes.every(node => node.props.qualificationVersion === changedProfile.version));

    // Dimension change drops/recreates the per-draft vector index and re-embeds.
    const widerProfile = { ...changedProfile, dimensions: 16 };
    const widerProvider = createFakeEmbeddingProvider(16);
    const widerIndex = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: widerProvider,
      profile: widerProfile,
    });
    const third = await widerIndex.sync({ qeaPath: file });
    assert.equal(third.status, 'passed');
    assert.equal(third.counts.embedded, expected.working);
    assert.equal(widerProvider.calls.length, expected.working);
    const targets = resolveDraftIndexTargets(draftKey);
    assert.equal(neo4j.state.indexes.get(targets.channels.Element.vectorIndex).dimensions, 16);
    assert.ok(draftNodes(neo4j.state, draftKey).every(node => node.props.vector.length === 16));
    assert.ok(draftNodes(neo4j.state, draftKey).every(node => node.props.dimensions === 16));
  });
});

test('AT-qea-draft-semantic-06: Neo4j draft namespace is isolated from canonical labels/indexes and per draftKey+channel', async () => {
  await withDraft(async ({ dir, file }) => {
    seedDraft(file);
    const draftKey = computeDraftKey(file);
    const neo4j = createFakeNeo4j();
    const canonicalIndexName = 'argo_production_semantic_element_vector';
    neo4j.state.indexes.set(canonicalIndexName, {
      name: canonicalIndexName,
      type: 'VECTOR',
      label: 'ArgoProductionSemanticElement',
      dimensions: 1536,
    });
    const canonicalNode = {
      labels: new Set(['ArgoProductionSemanticRecord', 'ArgoProductionSemanticElement']),
      props: { canonicalIdentity: 'Element:x', searchText: 'canonical text', vector: [1, 2, 3] },
    };
    neo4j.state.nodes.set('canonical-seed', canonicalNode);

    const provider = createFakeEmbeddingProvider(BASE_PROFILE.dimensions);
    const index = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: provider,
      profile: BASE_PROFILE,
    });
    const result = await index.sync({ qeaPath: file });
    assert.equal(result.status, 'passed');

    const targets = resolveDraftIndexTargets(draftKey);
    for (const name of [...targets.vectorIndexes, ...targets.fulltextIndexes]) {
      assert.ok(name.startsWith(DRAFT_SEMANTIC_NAMESPACE_PREFIX));
      assert.equal(name.startsWith('argo_production_semantic_'), false);
      assert.ok(neo4j.state.indexes.has(name));
    }
    assert.ok(neo4j.state.indexes.has(canonicalIndexName), 'canonical index must be untouched');
    assert.equal(neo4j.state.indexes.get(canonicalIndexName).dimensions, 1536);

    const draftNodeValues = draftNodes(neo4j.state, draftKey);
    assert.ok(draftNodeValues.length > 0);
    for (const node of draftNodeValues) {
      assert.ok(node.labels.has(DRAFT_SEMANTIC_BASE_LABEL));
      for (const label of node.labels) {
        assert.equal(label.startsWith('ArgoProductionSemantic'), false);
      }
      const channelTarget = targets.channels[node.props.channel];
      assert.ok(node.labels.has(channelTarget.label), 'each record carries its draftKey+channel label');
    }
    assert.equal(neo4j.state.nodes.get('canonical-seed'), canonicalNode);
    assert.deepEqual(neo4j.state.nodes.get('canonical-seed').props.searchText, 'canonical text');

    const queries = neo4j.state.queries.map(entry => entry.cypher).join('\n');
    assert.doesNotMatch(queries, /ArgoProductionSemantic/);
    assert.doesNotMatch(queries, /argo_production_semantic_/);

    // A second draft gets a distinct namespace; cleaning it does not touch the first draft.
    const secondFile = path.join(dir, 'second-draft.qea');
    fs.copyFileSync(TEMPLATE, secondFile);
    seedDraft(secondFile);
    const secondKey = computeDraftKey(secondFile);
    assert.notEqual(secondKey, draftKey);
    const secondTargets = resolveDraftIndexTargets(secondKey);
    assert.notEqual(secondTargets.channels.Element.label, targets.channels.Element.label);
    assert.notEqual(secondTargets.channels.Element.vectorIndex, targets.channels.Element.vectorIndex);

    const secondIndex = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: provider,
      profile: BASE_PROFILE,
    });
    const secondResult = await secondIndex.sync({ qeaPath: secondFile });
    assert.equal(secondResult.status, 'passed');
    const firstCountBefore = draftNodes(neo4j.state, draftKey).length;
    await secondIndex.deleteDraft({ qeaPath: secondFile });
    assert.equal(draftNodes(neo4j.state, secondKey).length, 0);
    assert.equal(draftNodes(neo4j.state, draftKey).length, firstCountBefore);
    assert.ok(neo4j.state.nodes.has('canonical-seed'));
  });
});

test('AT-qea-draft-semantic-07: unavailable embedding degrades gracefully without breaking reads/writes or existing vectors', async () => {
  await withDraft(async ({ file }) => {
    const seeded = seedDraft(file);
    const expected = snapshotCounts(file);
    const draftKey = computeDraftKey(file);
    const neo4j = createFakeNeo4j();

    // Fresh draft with no embedding provider at all: sync must not throw.
    const unavailableIndex = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      profile: BASE_PROFILE,
    });
    const degraded = await unavailableIndex.sync({ qeaPath: file });
    assert.equal(degraded.status, 'degraded');
    assert.equal(degraded.embeddingUnavailable, true);
    assert.equal(degraded.counts.embedded, 0);
    assert.equal(degraded.counts.embeddingCalls, 0);
    assert.equal(degraded.counts.failed, expected.working);
    assert.equal(degraded.unindexed.length, expected.working);
    assert.ok(degraded.unindexed.every(entry => entry.category === 'DRAFT_SEMANTIC_EMBEDDING_UNAVAILABLE'));
    assert.equal(draftNodes(neo4j.state, draftKey).length, 0);

    // Reads/writes still work while the semantic index is unavailable.
    assert.equal(qea.readModel(file, { kind: 'diagram', guid: seeded.diagramGuid }).status, 'passed');
    const created = qea.applyMutations(file, [
      { type: 'addElement', packageGuid: seeded.packageGuid, element: { name: 'Offline Draft Object', type: 'Business Object' } },
    ]);
    assert.equal(created.status, 'passed');

    // Build a real index, then make the provider fail: existing vectors must be preserved.
    const workingProvider = createFakeEmbeddingProvider(BASE_PROFILE.dimensions);
    const workingIndex = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: workingProvider,
      profile: BASE_PROFILE,
    });
    const indexed = await workingIndex.sync({ qeaPath: file });
    assert.equal(indexed.status, 'passed');
    const beforeNodes = new Map(
      draftNodes(neo4j.state, draftKey).map(node => [node.props.identity, { ...node.props }]),
    );

    const db = new DatabaseSync(file);
    db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?')
      .run('edited while embedding provider is down', seeded.elementA);
    db.close();

    const failingProvider = {
      async embed() {
        const error = new Error('embedding endpoint down');
        error.category = 'LIVE_PROVIDER_REQUEST_FAILED';
        throw error;
      },
    };
    const failingIndex = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: failingProvider,
      profile: BASE_PROFILE,
    });
    const partial = await failingIndex.sync({ qeaPath: file });
    assert.equal(partial.status, 'degraded');
    assert.equal(partial.counts.embedded, 0);
    assert.equal(partial.counts.failed, 1);
    assert.equal(partial.unindexed.length, 1);
    assert.equal(partial.unindexed[0].identity, `Element:${seeded.elementA}`);
    assert.equal(partial.unindexed[0].category, 'LIVE_PROVIDER_REQUEST_FAILED');
    const afterNodes = new Map(
      draftNodes(neo4j.state, draftKey).map(node => [node.props.identity, { ...node.props }]),
    );
    for (const [identity, previous] of beforeNodes.entries()) {
      assert.deepEqual([...afterNodes.get(identity).vector], [...previous.vector], `${identity} vector must be preserved`);
    }
  });
});

test('AT-qea-draft-semantic-08: canonical semantic retrieval files are untouched and pure helpers reuse canonical text/profile', () => {
  const diff = execFileSync(
    'git',
    ['diff', '--ignore-cr-at-eol', '--name-only', '--', ...CANONICAL_PATHS],
    { cwd: ROOT, encoding: 'utf8' },
  ).trim();
  assert.equal(diff, '', `canonical retrieval files must not be modified:\n${diff}`);

  const document = {
    elements: [{ id: 'e1', ea_guid: '{E1}', name: 'Order Service', type: 'Business Service', description: 'orders', provenance: 'qea-working-model' }],
    relationships: [],
    views: [{ view_id: 'v1', ea_guid: '{V1}', view_name: 'Order View', description: 'view desc', included_elements: ['e1'], provenance: 'qea-working-model' }],
  };
  const profileKey = buildProfileKey(BASE_PROFILE);
  const collected = collectDraftSemanticRecords(document, { profileKey });
  assert.equal(collected.records.length, 2);
  const elementRecord = collected.records.find(record => record.channel === 'Element');
  assert.equal(
    elementRecord.embeddingText,
    require(path.join(ROOT, 'argo/scripts/graph-rag/semanticRecordText.js')).buildSemanticRecordText('Element', document.elements[0]),
    'embedding text must come from the canonical buildSemanticRecordText',
  );
  assert.equal(
    elementRecord.contentHash,
    computeContentHash(elementRecord.embeddingText, profileKey),
    'contentHash must be sha256(embeddingText + \\n + profileKey)',
  );
  assert.notEqual(
    computeContentHash(elementRecord.embeddingText, buildProfileKey({ ...BASE_PROFILE, model: 'other-model' })),
    elementRecord.contentHash,
    'profile change must change the content hash',
  );
  assert.equal(buildDraftQueryEmbeddingInput('find orders', { configuration: { embeddingQueryInstruction: 'Instruct: x\\nQuery: ' } }), 'Instruct: x\nQuery: find orders');
});

test('AT-qea-draft-semantic-09: a draft-level index state revision is written only by a fully successful sync', async () => {
  await withDraft(async ({ file }) => {
    const seeded = seedDraft(file);
    const expected = snapshotCounts(file);
    const draftKey = computeDraftKey(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider(BASE_PROFILE.dimensions);
    const index = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: provider,
      profile: BASE_PROFILE,
    });

    const revision1 = qea.readDraftSnapshot(file).revision;
    const first = await index.sync({ qeaPath: file, draftRevision: revision1 });
    assert.equal(first.status, 'passed');
    assert.equal(first.stateWritten, true);
    assert.equal(neo4j.state.states.get(draftKey).draftRevision, revision1);

    const db = new DatabaseSync(file);
    db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?')
      .run('handles customer orders and returns', seeded.elementA);
    db.close();
    const revision2 = qea.readDraftSnapshot(file).revision;
    assert.notEqual(revision2, revision1);
    const second = await index.sync({ qeaPath: file, draftRevision: revision2 });
    assert.equal(second.status, 'passed');
    assert.equal(second.counts.embedded, 1);
    assert.equal(second.counts.unchanged, expected.working - 1);
    assert.equal(second.stateWritten, true);
    assert.equal(neo4j.state.states.get(draftKey).draftRevision, revision2);
    assert.ok(
      draftNodes(neo4j.state, draftKey).some(node => node.props.indexedRevision === revision1),
      'unchanged records keep their old indexedRevision; freshness uses the draft-level state',
    );

    // A degraded sync (embedding failure) must not advance the state revision.
    const failingProvider = {
      async embed() {
        const error = new Error('embedding down');
        error.category = 'LIVE_PROVIDER_REQUEST_FAILED';
        throw error;
      },
    };
    const db2 = new DatabaseSync(file);
    db2.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?')
      .run('failing edit', seeded.elementA);
    db2.close();
    const revision3 = qea.readDraftSnapshot(file).revision;
    const failingIndex = createQeaDraftSemanticIndex({
      driver: neo4j.driver,
      embeddingProvider: failingProvider,
      profile: BASE_PROFILE,
    });
    const degraded = await failingIndex.sync({ qeaPath: file, draftRevision: revision3 });
    assert.equal(degraded.status, 'degraded');
    assert.equal(degraded.stateWritten, false);
    assert.equal(neo4j.state.states.get(draftKey).draftRevision, revision2);
  });
});
