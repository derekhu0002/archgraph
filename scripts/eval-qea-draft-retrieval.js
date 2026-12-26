'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const TEMPLATE = path.join(ROOT, 'argo', 'defaults', 'EA-model-template.qea');
const qea = require(path.join(ROOT, 'argo', 'scripts', 'qea-semantic-mcp.js'));
const { readDraftSnapshot } = require(path.join(ROOT, 'argo', 'scripts', 'qea-semantic-mcp.js'));
const { buildSemanticRecordText } = require(path.join(ROOT, 'argo', 'scripts', 'graph-rag', 'semanticRecordText.js'));
const {
  createQeaDraftSemanticRetrieval,
} = require(path.join(ROOT, 'argo', 'scripts', 'graph-rag', 'qeaDraftSemanticRetrieval.js'));

const EMBEDDING_DIMENSIONS = 64;
const EVAL_PROFILE = Object.freeze({
  provider: 'offline-eval',
  model: 'hash-token-v1',
  version: 'eval-v1',
  dimensions: EMBEDDING_DIMENSIONS,
});

const GOLDEN_QUERIES = Object.freeze([
  Object.freeze({ id: 'name', kind: 'name', intent: 'Order Service', expected: ['Order Service'] }),
  Object.freeze({
    id: 'description',
    kind: 'description',
    intent: 'customers can request refunds within 30 days',
    expected: ['Refund Policy'],
  }),
  Object.freeze({
    id: 'relationship',
    kind: 'relationship',
    intent: 'order service invokes billing service to charge customers',
    expected: ['billing dependency'],
  }),
  Object.freeze({
    id: 'cross-relationship',
    kind: 'cross-relationship',
    intent: 'which service invokes billing to charge customers',
    expected: ['Order Service', 'billing dependency'],
  }),
  Object.freeze({
    id: 'view',
    kind: 'description',
    intent: 'order and billing flow diagram',
    expected: ['Order Flow View'],
  }),
]);

function tokenize(text) {
  const lower = String(text === undefined || text === null ? '' : text).toLowerCase();
  const tokens = [];
  for (const token of lower.match(/[a-z0-9_]+/g) || []) tokens.push(token);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let index = 0; index < run.length; index += 1) tokens.push(run[index]);
    for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2));
  }
  return tokens;
}

function deterministicEmbed(text) {
  const vector = new Array(EMBEDDING_DIMENSIONS).fill(0);
  for (const token of tokenize(text)) {
    const digest = crypto.createHash('sha256').update(token).digest();
    const bucket = digest[0] % EMBEDDING_DIMENSIONS;
    vector[bucket] += 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map(value => value / norm);
}

function cosine(left, right) {
  let dot = 0;
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) dot += left[index] * right[index];
  return dot;
}

function relationshipSemanticObject(relationship, snapshot) {
  const source = snapshot.elements[relationship.sourceGuid];
  const target = snapshot.elements[relationship.targetGuid];
  return {
    ...relationship,
    source_name: source ? source.name : '',
    target_name: target ? target.name : '',
    statement: relationship.description || `${source ? source.name : ''} --(${relationship.type || ''})--> ${target ? target.name : ''}`,
  };
}

function buildRecords(snapshot, revision) {
  const records = [];
  for (const [guid, element] of Object.entries(snapshot.elements || {})) {
    const searchText = buildSemanticRecordText('Element', element);
    records.push({
      identity: `Element:${guid}`,
      channel: 'Element',
      id: guid,
      ea_guid: guid,
      searchText,
      indexedRevision: revision,
      vector: deterministicEmbed(searchText),
      label: element.name,
    });
  }
  for (const [guid, relationship] of Object.entries(snapshot.relationships || {})) {
    const searchText = buildSemanticRecordText('ArchitectureRelationship', relationshipSemanticObject(relationship, snapshot));
    records.push({
      identity: `ArchitectureRelationship:${guid}`,
      channel: 'ArchitectureRelationship',
      id: guid,
      ea_guid: guid,
      searchText,
      indexedRevision: revision,
      vector: deterministicEmbed(searchText),
      label: relationship.name,
    });
  }
  for (const [guid, diagram] of Object.entries(snapshot.diagrams || {})) {
    const searchText = buildSemanticRecordText('View', { view_name: diagram.name, description: diagram.description });
    records.push({
      identity: `View:${guid}`,
      channel: 'View',
      id: guid,
      ea_guid: guid,
      searchText,
      indexedRevision: revision,
      vector: deterministicEmbed(searchText),
      label: diagram.name,
    });
  }
  return records;
}

function createInMemorySearchStore(records, revision) {
  return Object.freeze({
    async readIndexRevisions() {
      return [revision];
    },
    async searchVector({ channel, vector, topK, identities }) {
      const allowed = identities ? new Set(identities) : null;
      return records
        .filter(record => record.channel === channel && (!allowed || allowed.has(record.identity)))
        .map(record => ({
          ...record,
          dimensions: EMBEDDING_DIMENSIONS,
          provider: EVAL_PROFILE.provider,
          model: EVAL_PROFILE.model,
          qualificationVersion: EVAL_PROFILE.version,
          score: cosine(vector, record.vector),
        }))
        .sort((left, right) => right.score - left.score || left.identity.localeCompare(right.identity))
        .slice(0, topK);
    },
    async searchLexical({ channel, queryText, topK, identities }) {
      const allowed = identities ? new Set(identities) : null;
      const terms = [...new Set(tokenize(String(queryText || '').replace(/\\/g, '')))];
      return records
        .filter(record => record.channel === channel && (!allowed || allowed.has(record.identity)))
        .map(record => {
          const haystack = record.searchText.toLowerCase();
          let score = 0;
          for (const term of terms) {
            let index = 0;
            while ((index = haystack.indexOf(term, index)) !== -1) {
              score += 1;
              index += term.length;
            }
          }
          return {
            ...record,
            dimensions: EMBEDDING_DIMENSIONS,
            provider: EVAL_PROFILE.provider,
            model: EVAL_PROFILE.model,
            qualificationVersion: EVAL_PROFILE.version,
            score,
          };
        })
        .filter(record => record.score > 0)
        .sort((left, right) => right.score - left.score || left.identity.localeCompare(right.identity))
        .slice(0, topK);
    },
  });
}

function seedDraft(file) {
  const readOnly = new DatabaseSync(file, { readOnly: true });
  const pkg = readOnly.prepare('SELECT ea_guid FROM t_package WHERE Parent_ID=0 ORDER BY Package_ID LIMIT 1').get();
  readOnly.close();
  const diagram = qea.applyMutations(file, [
    { type: 'addDiagram', packageGuid: pkg.ea_guid, diagram: { name: 'Order Flow View', description: 'order and billing flow diagram' } },
  ]).results[0].diagram;
  const created = qea.applyMutations(file, [
    {
      type: 'addElement',
      packageGuid: pkg.ea_guid,
      diagramGuid: diagram.ea_guid,
      geometry: { left: 20, top: 20, right: 180, bottom: 80 },
      element: { name: 'Order Service', type: 'Business Service', description: 'handles customer orders and checkout' },
    },
    {
      type: 'addElement',
      packageGuid: pkg.ea_guid,
      diagramGuid: diagram.ea_guid,
      geometry: { left: 240, top: 20, right: 420, bottom: 80 },
      element: { name: 'Billing Service', type: 'Business Service', description: 'issues invoices and processes payments' },
    },
    {
      type: 'addElement',
      packageGuid: pkg.ea_guid,
      diagramGuid: diagram.ea_guid,
      geometry: { left: 20, top: 160, right: 200, bottom: 220 },
      element: { name: 'Refund Policy', type: 'Business Rule', description: 'customers can request refunds within 30 days' },
    },
    {
      type: 'addElement',
      packageGuid: pkg.ea_guid,
      diagramGuid: diagram.ea_guid,
      geometry: { left: 240, top: 160, right: 420, bottom: 220 },
      element: { name: 'Payment Gateway', type: 'Application Component', description: 'connects to external card processor' },
    },
  ]);
  const [order, billing, refund, gateway] = created.results.map(result => result.element);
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
    packageGuid: pkg.ea_guid,
    diagramGuid: diagram.ea_guid,
    order: order.ea_guid,
    billing: billing.ea_guid,
    refund: refund.ea_guid,
    gateway: gateway.ea_guid,
    relationship: relationship.ea_guid,
  };
}

function percentage(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : 0;
}

function latencySummary(samples) {
  if (!samples.length) return { avg: 0, p50: 0, max: 0 };
  const sorted = [...samples].sort((left, right) => left - right);
  const avg = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  const p50 = sorted[Math.floor((sorted.length - 1) / 2)];
  return {
    avg: Math.round(avg * 100) / 100,
    p50: Math.round(p50 * 100) / 100,
    max: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

async function runEvaluation(options = {}) {
  const topK = options.topK || 3;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qea-draft-retrieval-eval-'));
  const file = path.join(dir, 'eval.qea');
  fs.copyFileSync(TEMPLATE, file);
  try {
    const seeded = seedDraft(file);
    const { revision, snapshot } = readDraftSnapshot(file);
    const records = buildRecords(snapshot, revision);
    const store = createInMemorySearchStore(records, revision);
    const retrieval = createQeaDraftSemanticRetrieval({
      store,
      embeddingProvider: { embed: async text => deterministicEmbed(text) },
      profile: EVAL_PROFILE,
      env: {},
      readSnapshot: readDraftSnapshot,
    });
    const expectedResolvers = {
      'Order Service': `Element:${seeded.order}`,
      'Refund Policy': `Element:${seeded.refund}`,
      'billing dependency': `ArchitectureRelationship:${seeded.relationship}`,
      'Order Flow View': `View:${seeded.diagramGuid}`,
    };
    const queryResults = [];
    const latencies = [];
    let hitAt1 = 0;
    let hitAt3 = 0;
    let reciprocalRankSum = 0;
    for (const golden of GOLDEN_QUERIES) {
      const expectedIdentities = golden.expected.map(label => expectedResolvers[label]);
      const started = Date.now();
      const response = await retrieval.search({
        qeaPath: file,
        intent: golden.intent,
        purpose: 'general',
        topK,
        thresholds: { memory: 0.05 },
        structure: false,
      });
      const latencyMs = Date.now() - started;
      latencies.push(latencyMs);
      const semanticCards = response.cards.filter(card => card.structural !== true);
      const ranked = semanticCards.map(card => `${card.channel}:${card.ea_guid}`);
      const firstRank = ranked.findIndex(identity => expectedIdentities.includes(identity)) + 1;
      const matched = firstRank > 0;
      if (matched) {
        hitAt1 += firstRank <= 1 ? 1 : 0;
        hitAt3 += firstRank <= 3 ? 1 : 0;
        reciprocalRankSum += 1 / firstRank;
      }
      queryResults.push({
        id: golden.id,
        kind: golden.kind,
        intent: golden.intent,
        expectedIdentities,
        ranked,
        firstRelevantRank: matched ? firstRank : null,
        hitAt1: matched && firstRank <= 1,
        hitAt3: matched && firstRank <= 3,
        degraded: response.degraded,
        freshness: response.freshness.status,
        latencyMs,
      });
    }
    const queryCount = GOLDEN_QUERIES.length;
    const metrics = {
      recallAt1: percentage(hitAt1, queryCount),
      recallAt3: percentage(hitAt3, queryCount),
      mrr: reciprocalRankSum / queryCount,
      queries: queryCount,
      latencyMs: latencySummary(latencies),
      topK,
    };
    const passed = metrics.recallAt3 >= 0.8 && metrics.mrr >= 0.5;
    return {
      status: passed ? 'passed' : 'failed',
      draftRevision: revision,
      profile: EVAL_PROFILE,
      metrics,
      queries: queryResults,
      passed,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = {
  GOLDEN_QUERIES,
  EVAL_PROFILE,
  deterministicEmbed,
  runEvaluation,
};

if (require.main === module) {
  runEvaluation().then(report => {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exit(report.passed ? 0 : 1);
  }).catch(error => {
    process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
    process.exit(1);
  });
}
