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
const { readDraftSnapshot } = require(path.join(ROOT, 'argo', 'scripts', 'qea-semantic-mcp.js'));
const {
  computeDraftKey,
  createQeaDraftSemanticIndex,
} = require(path.join(ROOT, 'argo', 'scripts', 'graph-rag', 'qeaDraftSemanticIndex.js'));
const {
  createQeaDraftSemanticSearchStore,
  createQeaDraftSemanticRetrieval,
  searchQeaDraftSemantic,
} = require(path.join(ROOT, 'argo', 'scripts', 'graph-rag', 'qeaDraftSemanticRetrieval.js'));
const { runEvaluation } = require(path.join(ROOT, 'scripts', 'eval-qea-draft-retrieval.js'));
const { TOOLS, callTool } = require(path.join(ROOT, 'argo', 'scripts', 'systemarchitecture-mcp-server.js'));
const { isWriteTool } = require(path.join(ROOT, 'argo', 'scripts', 'workspace-write-guard.js'));

const PROFILE = Object.freeze({
  provider: 'test-provider',
  model: 'hash-token-test-v1',
  version: 'qualification-test-v1',
  dimensions: 16,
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
  'argo/scripts/graph-rag/hybridRetrieval.js',
  'argo/scripts/graph-rag/rerankRetrieval.js',
]);

function tokenize(text) {
  return String(text || '').toLowerCase().match(/[a-z0-9_]+/g) || [];
}

function deterministicEmbed(text, dimensions = PROFILE.dimensions) {
  const vector = new Array(dimensions).fill(0);
  for (const token of tokenize(text)) {
    const digest = crypto.createHash('sha256').update(token).digest();
    vector[digest[0] % dimensions] += 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map(value => value / norm);
}

function createFakeEmbeddingProvider(dimensions = PROFILE.dimensions) {
  const calls = [];
  return {
    calls,
    async embed(text) {
      calls.push(String(text));
      return deterministicEmbed(text, dimensions);
    },
  };
}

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
        ? [fakeRecord({ name: entry.name, options: { indexConfig: { 'vector.dimensions': entry.dimensions } } })]
        : [];
      return { records };
    }
    if (query.startsWith('CREATE VECTOR INDEX')) {
      const match = /^CREATE VECTOR INDEX (\S+) IF NOT EXISTS\s+FOR \(semantic:([A-Za-z0-9_]+)\) ON \(semantic\.vector\)\s+OPTIONS \{ indexConfig: \{ `vector\.dimensions`: (\d+)/s.exec(query);
      if (!match) throw new Error(`unexpected vector index cypher: ${query}`);
      const [, name, label, dimensions] = match;
      if (!state.indexes.has(name)) {
        state.indexes.set(name, { name, type: 'VECTOR', label, dimensions: Number(dimensions) });
      }
      return { records: [] };
    }
    if (query.startsWith('CREATE FULLTEXT INDEX')) {
      const match = /^CREATE FULLTEXT INDEX (\S+) IF NOT EXISTS\s+FOR \(semantic:([A-Za-z0-9_]+)\) ON EACH \[semantic\.searchText\]/.exec(query);
      if (!match) throw new Error(`unexpected fulltext index cypher: ${query}`);
      const [, name, label] = match;
      if (!state.indexes.has(name)) state.indexes.set(name, { name, type: 'FULLTEXT', label });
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
    if (query.includes('RETURN DISTINCT semantic.indexedRevision AS revision')) {
      const revisions = new Set();
      for (const node of state.nodes.values()) {
        if (node.props.draftKey === parameters.draftKey) {
          revisions.add(node.props.indexedRevision === undefined ? null : node.props.indexedRevision);
        }
      }
      if (revisions.size === 0) return { records: [] };
      return { records: [...revisions].map(revision => fakeRecord({ revision })) };
    }
    if (query.startsWith('CALL db.index.vector.queryNodes(')) {
      const index = state.indexes.get(parameters.indexName);
      if (!index) throw new Error(`vector index not found: ${parameters.indexName}`);
      const identities = Array.isArray(parameters.identities) ? new Set(parameters.identities) : null;
      const vector = Array.isArray(parameters.vector) ? parameters.vector : [];
      const scored = [];
      for (const node of state.nodes.values()) {
        if (!node.labels.has(index.label)) continue;
        if (node.props.draftKey !== parameters.draftKey) continue;
        if (node.props.channel !== parameters.channel) continue;
        if (identities && !identities.has(node.props.identity)) continue;
        let dot = 0;
        const nodeVector = node.props.vector || [];
        for (let offset = 0; offset < Math.min(vector.length, nodeVector.length); offset += 1) {
          dot += vector[offset] * nodeVector[offset];
        }
        scored.push({ node, score: dot });
      }
      scored.sort((left, right) => right.score - left.score || String(left.node.props.identity).localeCompare(String(right.node.props.identity)));
      return {
        records: scored.slice(0, parameters.topK).map(entry => fakeRecord({
          record: { ...entry.node.props, vector: undefined },
          score: entry.score,
        })),
      };
    }
    if (query.startsWith('CALL db.index.fulltext.queryNodes(')) {
      const index = state.indexes.get(parameters.indexName);
      if (!index) throw new Error(`fulltext index not found: ${parameters.indexName}`);
      const identities = Array.isArray(parameters.identities) ? new Set(parameters.identities) : null;
      const terms = tokenize(String(parameters.queryText || '').replace(/\\/g, ''));
      const scored = [];
      for (const node of state.nodes.values()) {
        if (!node.labels.has(index.label)) continue;
        if (node.props.draftKey !== parameters.draftKey) continue;
        if (node.props.channel !== parameters.channel) continue;
        if (identities && !identities.has(node.props.identity)) continue;
        const haystack = String(node.props.searchText || '').toLowerCase();
        let score = 0;
        for (const term of terms) {
          let offset = 0;
          while ((offset = haystack.indexOf(term, offset)) !== -1) {
            score += 1;
            offset += term.length;
          }
        }
        if (score > 0) scored.push({ node, score });
      }
      scored.sort((left, right) => right.score - left.score || String(left.node.props.identity).localeCompare(String(right.node.props.identity)));
      return {
        records: scored.slice(0, parameters.topK).map(entry => fakeRecord({
          record: { ...entry.node.props, vector: undefined },
          score: entry.score,
        })),
      };
    }
    if (query.includes('DETACH DELETE semantic')) {
      const label = /MATCH \(semantic:([A-Za-z0-9_]+) \{draftKey: \$draftKey\}\)/.exec(query);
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

  const session = { run, async close() {} };
  return {
    state,
    driver: { session() { return session; } },
  };
}

function withDraft(callback) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-draft-search-'));
  const file = path.join(dir, 'draft.qea');
  fs.copyFileSync(TEMPLATE, file);
  return Promise.resolve(callback({ dir, file })).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

function packageGuidByName(file, name) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT ea_guid FROM t_package WHERE Name=?').get(name);
    return row ? row.ea_guid : null;
  } finally {
    db.close();
  }
}

function seedDraft(file) {
  const rootPkg = packageGuidByName(file, 'Model');
  const childPkg = packageGuidByName(file, 'Package1');
  const diagram = qea.applyMutations(file, [
    { type: 'addDiagram', packageGuid: rootPkg, diagram: { name: 'Order Flow View', description: 'order and billing flow' } },
  ]).results[0].diagram;
  const created = qea.applyMutations(file, [
    {
      type: 'addElement',
      packageGuid: rootPkg,
      diagramGuid: diagram.ea_guid,
      geometry: { left: 10, top: 10, right: 150, bottom: 70 },
      element: { name: 'Order Service', type: 'Business Service', description: 'handles customer orders' },
    },
    {
      type: 'addElement',
      packageGuid: rootPkg,
      diagramGuid: diagram.ea_guid,
      geometry: { left: 220, top: 10, right: 380, bottom: 70 },
      element: { name: 'Billing Service', type: 'Business Service', description: 'issues invoices' },
    },
    {
      type: 'addElement',
      packageGuid: childPkg,
      diagramGuid: diagram.ea_guid,
      geometry: { left: 10, top: 140, right: 160, bottom: 200 },
      element: { name: 'Refund Policy', type: 'Business Rule', description: 'customers can request refunds' },
    },
    {
      type: 'addElement',
      packageGuid: childPkg,
      diagramGuid: diagram.ea_guid,
      geometry: { left: 220, top: 140, right: 380, bottom: 200 },
      element: { name: 'Warehouse Service', type: 'Business Service', description: 'packs and ships parcels' },
    },
  ]);
  const [order, billing, refund, warehouse] = created.results.map(result => result.element);
  const relationship = qea.applyMutations(file, [
    {
      type: 'addRelationship',
      diagramGuid: diagram.ea_guid,
      relationship: {
        name: 'billing dependency',
        type: 'Serving',
        sourceGuid: order.ea_guid,
        targetGuid: billing.ea_guid,
        description: 'order service invokes billing service to charge customers',
      },
    },
  ]).results[0].relationship;
  return {
    rootPkg,
    childPkg,
    diagram,
    order,
    billing,
    refund,
    warehouse,
    relationship,
  };
}

async function syncIndex({ file, neo4j, provider, revision, draftKey }) {
  const index = createQeaDraftSemanticIndex({
    driver: neo4j.driver,
    embeddingProvider: provider,
    profile: PROFILE,
  });
  const result = await index.sync({ qeaPath: file, draftRevision: revision });
  assert.equal(result.status, 'passed');
  const key = draftKey || computeDraftKey(file);
  return { index, draftKey: key, result };
}

function searchDeps({ neo4j, provider, env = {}, transport }) {
  const store = createQeaDraftSemanticSearchStore({
    driver: neo4j.driver,
    configuration: {},
  });
  return {
    store,
    embeddingProvider: provider,
    profile: PROFILE,
    configuration: {},
    env,
    ...(transport ? { transport } : {}),
    readSnapshot: readDraftSnapshot,
  };
}

test('AT-qea-draft-retrieval-01: semantic query returns relevant working-model cards including external EA edits, with revision/provenance/freshness', async () => {
  await withDraft(async ({ file }) => {
    const seeded = seedDraft(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider();
    const { revision } = readDraftSnapshot(file);
    await syncIndex({ file, neo4j, provider, revision });

    // Simulate a human editing the element directly in EA (no QEA write API).
    const db = new DatabaseSync(file);
    db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?')
      .run('handles customer orders and urgent refund workflows', seeded.order.ea_guid);
    db.close();

    const draftRevision = readDraftSnapshot(file).revision;
    const retrieval = createQeaDraftSemanticRetrieval(searchDeps({ neo4j, provider }));
    const response = await retrieval.search({
      qeaPath: file,
      intent: 'customer orders and refund workflows',
      purpose: 'general',
      thresholds: { memory: 0.05 },
      topK: 5,
    });

    assert.equal(response.status, 'passed');
    assert.equal(response.draftRevision, draftRevision);
    assert.ok(response.draftKey);
    assert.equal(response.freshness.status, 'stale', 'indexed revision differs from edited draft revision');
    assert.equal(response.freshness.fresh, false);
    assert.equal(response.degraded, false, 'embedding + index available, hybrid search is not degraded');
    assert.equal(Array.isArray(response.cards), true);
    assert.ok(response.cards.length > 0);
    const orderCard = response.cards.find(card => card.ea_guid === seeded.order.ea_guid);
    assert.ok(orderCard, 'relevant element card must be returned');
    assert.equal(orderCard.name, 'Order Service');
    assert.equal(typeof orderCard.type, 'string');
    assert.ok(orderCard.type.length > 0);
    assert.equal(orderCard.kind, 'element');
    assert.equal(orderCard.provenance, 'qea-working-model');
    assert.equal(typeof orderCard.score, 'number');
    assert.match(orderCard.snippet, /urgent refund workflows/, 'card snippet reflects external EA edit');
    assert.ok(response.cards.some(card => card.structural === true), 'default structural expansion adds related cards');
    assert.ok(response.coverage && typeof response.truncated === 'boolean');
    assert.ok(!response.cards.some(card => card.geometry || card.route), 'layout geometry/routes never enter semantic cards');
    assert.ok(TEMPLATE && seeded.diagram);

    // Fresh index at the current revision reports freshness fresh.
    const provider2 = createFakeEmbeddingProvider();
    const neo4j2 = createFakeNeo4j();
    await syncIndex({ file, neo4j: neo4j2, provider: provider2, revision: draftRevision });
    const retrieval2 = createQeaDraftSemanticRetrieval(searchDeps({ neo4j: neo4j2, provider: provider2 }));
    const fresh = await retrieval2.search({
      qeaPath: file,
      intent: 'customer orders refund workflows',
      thresholds: { memory: 0.05 },
    });
    assert.equal(fresh.freshness.status, 'fresh');
    assert.equal(fresh.freshness.fresh, true);
  });
});

test('AT-qea-draft-retrieval-02: scope restricts results to a package subtree or one diagram', async () => {
  await withDraft(async ({ file }) => {
    const seeded = seedDraft(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider();
    const { revision } = readDraftSnapshot(file);
    await syncIndex({ file, neo4j, provider, revision });
    const retrieval = createQeaDraftSemanticRetrieval(searchDeps({ neo4j, provider }));

    const packageScoped = await retrieval.search({
      qeaPath: file,
      intent: 'service',
      scope: { kind: 'package', guid: seeded.childPkg },
      thresholds: { memory: 0.05 },
      topK: 5,
      maxCards: 20,
    });
    assert.equal(packageScoped.status, 'passed');
    assert.equal(packageScoped.scope.kind, 'package');
    assert.equal(packageScoped.scope.packageGuid, seeded.childPkg);
    assert.ok(packageScoped.cards.length > 0);
    assert.ok(packageScoped.cards.some(card => card.ea_guid === seeded.warehouse.ea_guid));
    assert.ok(!packageScoped.cards.some(card => card.ea_guid === seeded.order.ea_guid), 'element outside package scope must not leak');
    assert.ok(!packageScoped.cards.some(card => card.ea_guid === seeded.rootPkg));

    const packageOnly = await retrieval.search({
      qeaPath: file,
      intent: 'Order Service billing dependency',
      packageGuid: seeded.rootPkg,
      thresholds: { memory: 0.05 },
      topK: 5,
    });
    assert.equal(packageOnly.scope.kind, 'package');
    assert.ok(packageOnly.cards.every(card => card.packageGuid === null ? card.kind === 'relationship' : [seeded.rootPkg, seeded.childPkg].includes(card.packageGuid)));

    const secondDiagram = qea.applyMutations(file, [
      {
        type: 'addDiagram',
        packageGuid: seeded.childPkg,
        diagram: { name: 'Warehouse View', description: 'warehouse parcels diagram' },
      },
    ]).results[0].diagram;
    const diagramScoped = await retrieval.search({
      qeaPath: file,
      intent: 'service',
      diagramGuid: seeded.diagram.ea_guid,
      thresholds: { memory: 0.05 },
      topK: 5,
      maxCards: 20,
    });
    assert.equal(diagramScoped.scope.kind, 'diagram');
    assert.equal(diagramScoped.scope.diagramGuid, seeded.diagram.ea_guid);
    assert.ok(diagramScoped.cards.some(card => card.ea_guid === seeded.order.ea_guid));
    assert.ok(!diagramScoped.cards.some(card => card.ea_guid === secondDiagram.ea_guid), 'unrelated diagram must not leak');
    assert.ok(diagramScoped.cards.some(card => card.ea_guid === seeded.refund.ea_guid), 'diagram member refund stays visible');
  });
});

test('AT-qea-draft-retrieval-03: budget overflow reports explicit coverage/truncated instead of silent truncation', async () => {
  await withDraft(async ({ file }) => {
    seedDraft(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider();
    const { revision } = readDraftSnapshot(file);
    await syncIndex({ file, neo4j, provider, revision });
    const retrieval = createQeaDraftSemanticRetrieval(searchDeps({ neo4j, provider }));

    const limited = await retrieval.search({
      qeaPath: file,
      intent: 'service orders billing refund warehouse',
      thresholds: { memory: 0.05 },
      topK: 2,
      maxCards: 2,
    });
    assert.equal(limited.status, 'passed');
    assert.equal(limited.cards.length, 2);
    assert.equal(limited.truncated, true);
    assert.equal(limited.coverage.truncated, true);
    assert.ok(limited.coverage.omittedCards > 0);
    assert.ok(limited.coverage.omittedSeeds > 0);
    assert.ok(limited.coverage.truncationReasons.includes('topK'));
    assert.ok(limited.coverage.truncationReasons.includes('maxCards'));

    const byteLimited = await retrieval.search({
      qeaPath: file,
      intent: 'service orders billing refund warehouse',
      thresholds: { memory: 0.05 },
      topK: 5,
      maxCards: 20,
      maxBytes: 300,
    });
    assert.equal(byteLimited.status, 'passed');
    assert.equal(byteLimited.truncated, true);
    assert.equal(byteLimited.coverage.truncationReasons.includes('maxBytes'), true);
    assert.ok(Buffer.byteLength(JSON.stringify(byteLimited.cards), 'utf8') <= 300);
    assert.ok(byteLimited.coverage.omittedCards > 0);
  });
});

test('AT-qea-draft-retrieval-04: missing embedding/index degrades to lexical + structural with explicit markers and no error', async () => {
  await withDraft(async ({ file }) => {
    const seeded = seedDraft(file);
    const noEmbeddingRetrieval = createQeaDraftSemanticRetrieval({
      store: null,
      embeddingProvider: null,
      profile: PROFILE,
      configuration: {},
      env: {},
      readSnapshot: readDraftSnapshot,
    });
    const degraded = await noEmbeddingRetrieval.search({
      qeaPath: file,
      intent: 'Order Service warehouse',
      purpose: 'general',
    });
    assert.equal(degraded.status, 'passed');
    assert.equal(degraded.degraded, true);
    assert.ok(degraded.degradation.reasons.includes('DRAFT_SEMANTIC_EMBEDDING_UNAVAILABLE'));
    assert.ok(degraded.degradation.reasons.includes('DRAFT_SEMANTIC_INDEX_UNAVAILABLE'));
    assert.equal(degraded.mode.vector, 'skipped');
    assert.equal(degraded.mode.lexical, 'snapshot');
    assert.ok(degraded.cards.some(card => card.ea_guid === seeded.order.ea_guid));
    assert.ok(degraded.cards.some(card => card.ea_guid === seeded.warehouse.ea_guid));
    assert.equal(degraded.freshness.status, 'unknown');
    assert.ok(degraded.coverage.channels.structural.added > 0);

    // Index exists as a store but has no records yet (not synced): degrade to snapshot lexical.
    const emptyNeo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider();
    const notIndexedRetrieval = createQeaDraftSemanticRetrieval(searchDeps({ neo4j: emptyNeo4j, provider }));
    const notIndexed = await notIndexedRetrieval.search({
      qeaPath: file,
      intent: 'Order Service',
    });
    assert.equal(notIndexed.status, 'passed');
    assert.equal(notIndexed.degraded, true);
    assert.ok(notIndexed.degradation.reasons.includes('DRAFT_SEMANTIC_INDEX_NOT_READY'));
    assert.ok(notIndexed.degradation.reasons.includes('DRAFT_SEMANTIC_LEXICAL_FALLBACK'));
    assert.equal(notIndexed.freshness.status, 'not-indexed');
    assert.ok(notIndexed.cards.some(card => card.ea_guid === seeded.order.ea_guid));

    // Embedding provider throwing also degrades rather than throwing.
    const failingProvider = { async embed() { const error = new Error('down'); error.category = 'LIVE_PROVIDER_REQUEST_FAILED'; throw error; } };
    const failingRetrieval = createQeaDraftSemanticRetrieval(searchDeps({ neo4j: emptyNeo4j, provider: failingProvider }));
    const failing = await failingRetrieval.search({ qeaPath: file, intent: 'Refund Policy' });
    assert.equal(failing.status, 'passed');
    assert.equal(failing.degraded, true);
    assert.ok(failing.degradation.reasons.includes('DRAFT_SEMANTIC_EMBEDDING_UNAVAILABLE'));

    // Production wrapper with no usable configuration degrades too (never blocks reads).
    const wrapped = await searchQeaDraftSemantic({
      qeaPath: file,
      intent: 'Refund Policy',
      configuration: {},
    });
    assert.equal(wrapped.status, 'passed');
    assert.equal(wrapped.degraded, true);
    assert.ok(Array.isArray(wrapped.cards));
  });
});

test('AT-qea-draft-retrieval-05: hybrid weights/RRF/rules reuse canonical shared config, and rerank stays behind the canonical env gate', async () => {
  await withDraft(async ({ file }) => {
    seedDraft(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider();
    const { revision } = readDraftSnapshot(file);
    await syncIndex({ file, neo4j, provider, revision });
    const env = {
      ARGO_SEMANTIC_HYBRID_VECTOR_WEIGHT: '7',
      ARGO_SEMANTIC_HYBRID_LEXICAL_WEIGHT: '2',
      ARGO_SEMANTIC_HYBRID_RRF_K: '30',
      ARGO_SEMANTIC_TOP_K: '5',
    };
    const retrieval = createQeaDraftSemanticRetrieval(searchDeps({ neo4j, provider, env }));
    const response = await retrieval.search({
      qeaPath: file,
      intent: 'billing dependency order service',
      thresholds: { memory: 0.05 },
    });
    assert.deepEqual(response.config.hybridWeights, [7, 2]);
    assert.equal(response.config.rrfK, 30);
    assert.equal(response.config.topK, 5);
    assert.equal(response.mode.hybrid, true);
    assert.equal(response.mode.rerank, false);
    assert.equal(response.config.rerank.enabled, false);
    assert.equal(response.coverage.channels.rerank.status, 'disabled');

    const rerankCalls = [];
    const transport = {
      async request(url, options) {
        rerankCalls.push({ url, body: JSON.parse(options.body) });
        const payload = JSON.parse(options.body);
        const content = payload.messages[1].content;
        const ids = [];
        for (const line of content.split('\n')) {
          const match = /^(Element:[^\t]+|ArchitectureRelationship:[^\t]+|View:[^\t]+)\t/.exec(line);
          if (match) ids.push(match[1]);
        }
        return {
          ok: true,
          async json() {
            return { choices: [{ message: { content: JSON.stringify({ order: [...ids].reverse() }) } }] };
          },
        };
      },
    };
    const rerankEnv = {
      ARGO_SEMANTIC_RERANK: '1',
      ARGO_SEMANTIC_RERANK_MODEL: 'canonical-rerank-model',
      ARGO_SEMANTIC_RERANK_POOL: '12',
      ARGO_SEMANTIC_RERANK_RETURN: '4',
      ARGO_RERANK_BASE_URL: 'https://rerank.example/v1',
      ARGO_RERANK_API_KEY: 'test-key',
    };
    const rerankRetrieval = createQeaDraftSemanticRetrieval(searchDeps({ neo4j, provider, env: rerankEnv, transport }));
    const reranked = await rerankRetrieval.search({
      qeaPath: file,
      intent: 'billing dependency order service',
      thresholds: { memory: 0.05 },
    });
    assert.equal(reranked.mode.rerank, true);
    assert.equal(reranked.config.rerank.enabled, true);
    assert.equal(reranked.config.rerank.model, 'canonical-rerank-model');
    assert.equal(reranked.config.rerank.poolSize, 12);
    assert.equal(reranked.config.rerank.maxReturn, 4);
    assert.equal(reranked.coverage.channels.rerank.status, 'used');
    assert.ok(rerankCalls.length > 0);
    assert.equal(rerankCalls[0].url, 'https://rerank.example/v1/chat/completions');

    const disabled = await rerankRetrieval.search({
      qeaPath: file,
      intent: 'billing dependency order service',
      rerank: false,
      thresholds: { memory: 0.05 },
    });
    assert.equal(disabled.mode.rerank, false);
    assert.equal(disabled.coverage.channels.rerank.status, 'disabled');
  });
});

test('AT-qea-draft-retrieval-06: canonical retrieval modules are untouched and the draft module reuses canonical pure pieces', () => {
  const diff = execFileSync(
    'git',
    ['diff', '--ignore-cr-at-eol', '--name-only', '--', ...CANONICAL_PATHS],
    { cwd: ROOT, encoding: 'utf8' },
  ).trim();
  assert.equal(diff, '', `canonical retrieval files must not be modified:\n${diff}`);
  const source = fs.readFileSync(
    path.join(ROOT, 'argo', 'scripts', 'graph-rag', 'qeaDraftSemanticRetrieval.js'),
    'utf8',
  );
  for (const required of [
    'semanticRecordText.js',
    'hybridRetrieval.js',
    'rerankRetrieval.js',
    'qeaDraftSemanticIndex.js',
    'liveEmbeddingProviderClient.js',
  ]) {
    assert.ok(source.includes(required), `draft retrieval must reuse canonical piece ${required}`);
  }
  const evalScript = fs.readFileSync(path.join(ROOT, 'scripts', 'eval-qea-draft-retrieval.js'), 'utf8');
  assert.match(evalScript, /recallAt3/);
  assert.match(evalScript, /mrr/);
});

test('AT-qea-draft-retrieval-07: offline golden evaluation reports recall@k / MRR / latency and is repeatable', async () => {
  const first = await runEvaluation();
  const second = await runEvaluation();
  assert.equal(first.status, 'passed');
  assert.equal(first.passed, true);
  assert.equal(first.metrics.queries, 5);
  assert.ok(first.metrics.recallAt3 >= 0.8, `recall@3=${first.metrics.recallAt3}`);
  assert.ok(first.metrics.mrr >= 0.5, `mrr=${first.metrics.mrr}`);
  assert.equal(typeof first.metrics.latencyMs.avg, 'number');
  assert.ok(first.metrics.latencyMs.avg >= 0);
  assert.deepEqual(
    first.queries.map(query => ({
      id: query.id,
      rankedChannels: query.ranked.map(identity => identity.split(':')[0]),
      firstRelevantRank: query.firstRelevantRank,
      hitAt1: query.hitAt1,
      hitAt3: query.hitAt3,
    })),
    second.queries.map(query => ({
      id: query.id,
      rankedChannels: query.ranked.map(identity => identity.split(':')[0]),
      firstRelevantRank: query.firstRelevantRank,
      hitAt1: query.hitAt1,
      hitAt3: query.hitAt3,
    })),
    'offline evaluation ranking shape must be repeatable across fresh temp drafts',
  );
  assert.equal(first.metrics.recallAt1, second.metrics.recallAt1);
  assert.equal(first.metrics.recallAt3, second.metrics.recallAt3);
  assert.equal(first.metrics.mrr, second.metrics.mrr);
});

test('AT-qea-draft-retrieval-08: qea_semantic_search is a registered read-only MCP tool and routes through the draft wrapper', async () => {
  const tool = TOOLS.find(entry => entry.name === 'qea_semantic_search');
  assert.ok(tool, 'qea_semantic_search must be advertised in TOOLS');
  assert.ok(tool.description.includes('draft'));
  assert.ok(tool.inputSchema.properties.intent);
  assert.ok(tool.inputSchema.properties.scope);
  assert.ok(tool.inputSchema.properties.topK);
  assert.ok(tool.inputSchema.properties.maxCards);
  assert.ok(tool.inputSchema.properties.hybrid);
  assert.ok(tool.inputSchema.properties.rerank);
  assert.ok(tool.inputSchema.properties.expandHops);
  assert.equal(isWriteTool('qea_semantic_search', {}), false, 'semantic search is read-only');

  await withDraft(async ({ dir, file }) => {
    seedDraft(file);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-search-home-'));
    const savedHome = process.env.HOME;
    const savedEnvFile = process.env.ARGO_ENV_FILE;
    const savedKeys = {};
    const envKeys = [
      'ARGO_EMBEDDING_BASE_URL', 'ARGO_EMBEDDING_MODEL', 'ARGO_EMBEDDING_PROVIDER',
      'ARGO_EMBEDDING_MODEL_VERSION', 'ARGO_EMBEDDING_DIMENSIONS', 'ARGO_NEO4J_DATABASE_URL',
      'ARGO_NEO4J_DATABASE_USERNAME', 'ARGO_NEO4J_DATABASE_PASSWORD', 'QWEN_KEY',
      'ARGO_LIVE_PROVIDER_E2E', 'ARGO_W31_LIVE_MUTATION_VECTOR_E2E',
    ];
    for (const key of envKeys) {
      savedKeys[key] = process.env[key];
      delete process.env[key];
    }
    process.env.HOME = home;
    process.env.ARGO_ENV_FILE = path.join(home, '.argo', '.env');
    try {
      const result = await callTool('qea_semantic_search', {
        workspaceRoot: dir,
        intent: 'Order Service',
        purpose: 'general',
      });
      assert.equal(result.status, 'passed');
      assert.ok(result.draftRevision);
      assert.equal(result.degraded, true, 'no live config in test env => degraded lexical snapshot path');
      assert.ok(Array.isArray(result.cards));
      assert.ok(result.cards.some(card => card.name === 'Order Service'));
      assert.ok(result.coverage && typeof result.truncated === 'boolean');
      assert.ok(result.freshness);
      const text = result.content && result.content[0] && result.content[0].text;
      assert.ok(text && text.length > 0);
      assert.ok(!/\n\s{2,}"/.test(text), 'QEA tool result stays compact JSON');
      assert.ok(result.qea);
    } finally {
      process.env.HOME = savedHome;
      if (savedEnvFile === undefined) delete process.env.ARGO_ENV_FILE;
      else process.env.ARGO_ENV_FILE = savedEnvFile;
      for (const key of envKeys) {
        if (savedKeys[key] === undefined) delete process.env[key];
        else process.env[key] = savedKeys[key];
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

test('AT-qea-draft-retrieval-09: pure layout edits keep draftRevision stable and semantic retrieval freshness fresh', async () => {
  await withDraft(async ({ file }) => {
    const seeded = seedDraft(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider();
    const { revision } = readDraftSnapshot(file);
    await syncIndex({ file, neo4j, provider, revision });

    // Pure layout edits directly in the .qea tables: move boxes, reroute connectors, reorder members.
    const db = new DatabaseSync(file);
    const diagramId = db.prepare('SELECT Diagram_ID FROM t_diagram WHERE ea_guid=?').get(seeded.diagram.ea_guid).Diagram_ID;
    db.prepare('UPDATE t_diagramobjects SET RectLeft=?, RectTop=?, RectRight=?, RectBottom=?, Sequence=? WHERE Diagram_ID=? AND Object_ID=(SELECT Object_ID FROM t_object WHERE ea_guid=?)')
      .run(640, 320, 800, 200, 9, diagramId, seeded.order.ea_guid);
    db.prepare('UPDATE t_diagramlinks SET Path=?, Geometry=? WHERE DiagramID=? AND ConnectorID=(SELECT Connector_ID FROM t_connector WHERE ea_guid=?)')
      .run('0:0;1:1;2:0;', 'EDGE=6;', diagramId, seeded.relationship.ea_guid);
    db.close();

    const current = readDraftSnapshot(file).revision;
    assert.equal(current, revision, 'pure layout edits must not change draftRevision');
    const changes = qea.readChanges(file, { since: revision });
    assert.equal(changes.unchanged, true);
    assert.equal(changes.draftRevision, revision);

    const retrieval = createQeaDraftSemanticRetrieval(searchDeps({ neo4j, provider }));
    const response = await retrieval.search({
      qeaPath: file,
      intent: 'customer orders',
      purpose: 'general',
      thresholds: { memory: 0.05 },
    });
    assert.equal(response.status, 'passed');
    assert.equal(response.draftRevision, revision);
    assert.equal(response.freshness.status, 'fresh', 'pure layout edits must not make the semantic index stale');
    assert.equal(response.freshness.fresh, true);
    assert.ok(provider.calls.length > 0);
  });
});

test('AT-qea-draft-retrieval-10: qea_semantic_search auto-indexes in production and stays fresh after incremental sync', async () => {
  await withDraft(async ({ file }) => {
    const seeded = seedDraft(file);
    const neo4j = createFakeNeo4j();
    const provider = createFakeEmbeddingProvider();
    const options = {
      qeaPath: file,
      configuration: {},
      profile: PROFILE,
      driver: neo4j.driver,
      embeddingProvider: provider,
      readSnapshot: readDraftSnapshot,
      intent: 'Order Service customer orders',
      purpose: 'general',
      thresholds: { memory: 0.05 },
    };

    const first = await searchQeaDraftSemantic(options);
    assert.equal(first.status, 'passed');
    assert.equal(first.freshness.status, 'fresh', 'auto-index must make semantic search fresh on a never-indexed draft');
    assert.equal(first.degraded, false);
    assert.equal(first.mode.vector, 'used');
    assert.ok(first.cards.some(card => card.ea_guid === seeded.order.ea_guid));
    assert.ok(first.indexSync && first.indexSync.status === 'passed', 'auto-index summary must be reported');
    assert.ok(first.indexSync.counts.embedded > 0, 'first search embeds working-model records');
    assert.equal(neo4j.state.states.get(computeDraftKey(file)).draftRevision, first.draftRevision);

    // One semantic edit changes the draft revision; the next search synchronizes incrementally
    // and must report fresh even though unchanged records keep their previous indexedRevision.
    const db = new DatabaseSync(file);
    db.prepare('UPDATE t_object SET Note=? WHERE ea_guid=?')
      .run('handles customer orders, refunds and returns', seeded.order.ea_guid);
    db.close();
    const callsBefore = provider.calls.length;
    const second = await searchQeaDraftSemantic(options);
    assert.equal(second.status, 'passed');
    assert.equal(second.draftRevision !== first.draftRevision, true);
    assert.equal(second.indexSync.counts.embedded, 1, 'incremental auto-index re-embeds only the edited record');
    assert.equal(second.indexSync.counts.unchanged > 0, true);
    assert.equal(provider.calls.length, callsBefore + 2, 'one incremental embed plus the query embedding');
    assert.equal(second.freshness.status, 'fresh', 'draft-level index revision keeps freshness fresh after incremental sync');
    assert.equal(second.freshness.fresh, true);
    assert.equal(second.freshness.indexedRevision, second.draftRevision);
    assert.equal(second.coverage.index.stateRevision, second.draftRevision);
  });
});
