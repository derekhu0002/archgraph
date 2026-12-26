'use strict';

const path = require('node:path');
const { buildSemanticRecordText } = require('./semanticRecordText.js');
const { createLiveEmbeddingProviderClient } = require('./liveEmbeddingProviderClient.js');
const { resolveApprovedLiveConfiguration } = require('./liveEmbeddingProviderConfig.js');
const {
  hybridTopK,
  hybridWeights,
  rrfK,
  fuseChannelSeeds,
  sanitizeFulltextQuery,
} = require('./hybridRetrieval.js');
const {
  isRerankEnabled,
  rerankConfig,
  resolveRerankProvider,
  rerankCandidates,
  applyRerankOrder,
} = require('./rerankRetrieval.js');
const {
  DRAFT_SEMANTIC_BASE_LABEL,
  DRAFT_SEMANTIC_STATE_LABEL,
  DRAFT_CHANNELS,
  WORKING_MODEL_PROVENANCE,
  computeDraftKey,
  resolveDraftIndexTargets,
  buildDraftQueryEmbeddingInput,
  requireEmbeddingProfile,
  createQeaDraftSemanticIndex,
} = require('./qeaDraftSemanticIndex.js');

const DEFAULT_MEMORY_THRESHOLD = 0.55;
const DEFAULT_AUDIT_THRESHOLD = 0.8;
const DEFAULT_TOP_K = 8;
const DEFAULT_MAX_CARDS = 24;
const DEFAULT_SNIPPET_LENGTH = 200;
const MAX_STRUCTURAL_HOPS = 2;
const STRUCTURAL_CANDIDATE_CAP_MIN = 50;
const STRUCTURAL_CANDIDATE_CAP_FACTOR = 4;

const CHANNEL_DEFINITIONS = Object.freeze({
  Element: Object.freeze({ channel: 'Element', snapshotProperty: 'elements', kind: 'element' }),
  ArchitectureRelationship: Object.freeze({
    channel: 'ArchitectureRelationship',
    snapshotProperty: 'relationships',
    kind: 'relationship',
  }),
  View: Object.freeze({ channel: 'View', snapshotProperty: 'diagrams', kind: 'diagram' }),
});
const CHANNEL_SPECS = Object.freeze(DRAFT_CHANNELS.map(channel => CHANNEL_DEFINITIONS[channel]));

function categoryError(category, field) {
  const error = new Error(category);
  error.category = category;
  if (field) error.field = field;
  return error;
}

function validationError(message, field) {
  const error = new Error(message);
  error.category = 'QEA_VALIDATION_ERROR';
  if (field) error.field = field;
  return error;
}

function requireNonBlankString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw validationError(`${field} is required`, field);
  }
  return value.trim();
}

function firstNonBlank(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

function toNumber(value) {
  if (value && typeof value.toNumber === 'function') return value.toNumber();
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return value;
}

function channelSpec(channel) {
  const definition = CHANNEL_DEFINITIONS[channel];
  if (!definition) throw validationError(`unsupported draft semantic channel: ${channel}`, 'channel');
  return definition;
}

function resolvePositiveInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function envNumber(env, key, fallback) {
  const value = Number(env && env[key]);
  return Number.isFinite(value) ? value : fallback;
}

function resolveTopK(env, request) {
  if (request && request.topK !== undefined && request.topK !== null && request.topK !== '') {
    return resolvePositiveInt(request.topK, DEFAULT_TOP_K);
  }
  return resolvePositiveInt(envNumber(env, 'ARGO_SEMANTIC_TOP_K', DEFAULT_TOP_K), DEFAULT_TOP_K);
}

function resolveThreshold({ channel, strict, overrides, env }) {
  if (overrides !== undefined && overrides !== null) {
    if (typeof overrides === 'number' && Number.isFinite(overrides)) return overrides;
    if (typeof overrides === 'object') {
      const channelUpper = channel.toUpperCase();
      if (typeof overrides[channel] === 'number' && Number.isFinite(overrides[channel])) return overrides[channel];
      if (typeof overrides[channelUpper] === 'number' && Number.isFinite(overrides[channelUpper])) {
        return overrides[channelUpper];
      }
      const purposeKey = strict ? 'audit' : 'memory';
      if (typeof overrides[purposeKey] === 'number' && Number.isFinite(overrides[purposeKey])) {
        return overrides[purposeKey];
      }
    }
  }
  const purpose = strict ? 'AUDIT' : 'MEMORY';
  const fallback = strict ? DEFAULT_AUDIT_THRESHOLD : DEFAULT_MEMORY_THRESHOLD;
  const channelKey = `ARGO_SEMANTIC_${purpose}_THRESHOLD_${channel.toUpperCase()}`;
  const purposeKey = `ARGO_SEMANTIC_${purpose}_THRESHOLD`;
  const channelValue = Number(env && env[channelKey]);
  if (Number.isFinite(channelValue)) return channelValue;
  const purposeValue = Number(env && env[purposeKey]);
  if (Number.isFinite(purposeValue)) return purposeValue;
  return fallback;
}

function isValidVector(vector, dimensions) {
  if (!Array.isArray(vector) || vector.length === 0) return false;
  if (dimensions && vector.length !== dimensions) return false;
  return vector.every(value => typeof value === 'number' && Number.isFinite(value));
}

function truncateText(value, max) {
  const raw = String(value === undefined || value === null ? '' : value).trim();
  const limit = resolvePositiveInt(max, DEFAULT_SNIPPET_LENGTH);
  return raw.length <= limit ? raw : raw.slice(0, Math.max(0, limit - 1)) + '…';
}

function tokenizeIntent(intent) {
  const lower = String(intent === undefined || intent === null ? '' : intent).toLowerCase();
  const tokens = new Set();
  for (const token of lower.match(/[a-z0-9_]+/g) || []) tokens.add(token);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let index = 0; index < run.length; index += 1) tokens.add(run[index]);
    for (let index = 0; index < run.length - 1; index += 1) tokens.add(run.slice(index, index + 2));
  }
  return [...tokens];
}

function semanticObjectForSnapshot(channel, object, snapshot) {
  if (channel === 'Element') return object;
  if (channel === 'ArchitectureRelationship') {
    const source = snapshot.elements ? snapshot.elements[object.sourceGuid] : null;
    const target = snapshot.elements ? snapshot.elements[object.targetGuid] : null;
    return {
      ...object,
      source_id: object.sourceGuid || null,
      target_id: object.targetGuid || null,
      source_name: source ? source.name : '',
      target_name: target ? target.name : '',
      statement: object.description
        || `${source ? source.name : ''} --(${object.type || ''})--> ${target ? target.name : ''}`,
    };
  }
  return { ...object, view_name: object.name };
}

function resolveScope(snapshot, request) {
  let packageGuid = firstNonBlank(request.packageGuid, request.package);
  let diagramGuid = firstNonBlank(request.diagramGuid, request.diagram, request.viewId);
  const scopeInput = request.scope;
  if (scopeInput && typeof scopeInput === 'object') {
    if (typeof scopeInput.packageGuid === 'string' && scopeInput.packageGuid.trim()) {
      packageGuid = firstNonBlank(packageGuid, scopeInput.packageGuid);
    }
    if (typeof scopeInput.diagramGuid === 'string' && scopeInput.diagramGuid.trim()) {
      diagramGuid = firstNonBlank(diagramGuid, scopeInput.diagramGuid);
    }
    if (typeof scopeInput.guid === 'string' && scopeInput.guid.trim()) {
      if (scopeInput.kind === 'package') packageGuid = firstNonBlank(packageGuid, scopeInput.guid);
      else if (scopeInput.kind === 'diagram' || scopeInput.kind === 'view') {
        diagramGuid = firstNonBlank(diagramGuid, scopeInput.guid);
      }
    }
  } else if (typeof scopeInput === 'string' && scopeInput.trim() !== '') {
    const raw = scopeInput.trim();
    if (raw.startsWith('package:')) packageGuid = firstNonBlank(packageGuid, raw.slice(8));
    else if (raw.startsWith('diagram:') || raw.startsWith('view:')) {
      diagramGuid = firstNonBlank(diagramGuid, raw.slice(raw.indexOf(':') + 1));
    }
  }
  if (packageGuid && diagramGuid) {
    throw validationError('provide either package or diagram scope, not both', 'scope');
  }
  if (!packageGuid && !diagramGuid) {
    return {
      identities: null,
      info: {
        kind: 'all',
        packageGuid: null,
        diagramGuid: null,
        counts: Object.freeze({
          packages: Object.keys(snapshot.packages || {}).length,
          elements: Object.keys(snapshot.elements || {}).length,
          relationships: Object.keys(snapshot.relationships || {}).length,
          diagrams: Object.keys(snapshot.diagrams || {}).length,
        }),
      },
    };
  }
  const identities = new Set();
  if (packageGuid) {
    const packages = snapshot.packages || {};
    if (!packages[packageGuid]) throw validationError(`package not found for EA GUID: ${packageGuid}`, 'packageGuid');
    const packageIds = new Set([packageGuid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const pkg of Object.values(packages)) {
        if (pkg && pkg.parentGuid && packageIds.has(pkg.parentGuid) && !packageIds.has(pkg.ea_guid)) {
          packageIds.add(pkg.ea_guid);
          grew = true;
        }
      }
    }
    const elements = [];
    for (const [guid, element] of Object.entries(snapshot.elements || {})) {
      if (element && element.packageGuid && packageIds.has(element.packageGuid)) {
        elements.push(guid);
        identities.add(`Element:${guid}`);
      }
    }
    const elementSet = new Set(elements);
    let relationshipCount = 0;
    for (const [guid, relationship] of Object.entries(snapshot.relationships || {})) {
      if (relationship && (
        elementSet.has(relationship.sourceGuid) || elementSet.has(relationship.targetGuid)
      )) {
        identities.add(`ArchitectureRelationship:${guid}`);
        relationshipCount += 1;
      }
    }
    let diagramCount = 0;
    for (const [guid, diagram] of Object.entries(snapshot.diagrams || {})) {
      if (diagram && diagram.packageGuid && packageIds.has(diagram.packageGuid)) {
        identities.add(`View:${guid}`);
        diagramCount += 1;
      }
    }
    return {
      identities,
      info: {
        kind: 'package',
        packageGuid,
        diagramGuid: null,
        counts: Object.freeze({
          packages: packageIds.size,
          elements: elements.length,
          relationships: relationshipCount,
          diagrams: diagramCount,
        }),
      },
    };
  }
  const diagram = (snapshot.diagrams || {})[diagramGuid];
  if (!diagram) throw validationError(`diagram not found for EA GUID: ${diagramGuid}`, 'diagramGuid');
  const memberElements = [];
  for (const member of diagram.members || []) {
    if ((snapshot.elements || {})[member]) {
      memberElements.push(member);
      identities.add(`Element:${member}`);
    }
  }
  const linkedRelationships = [];
  for (const link of diagram.links || []) {
    if ((snapshot.relationships || {})[link]) {
      linkedRelationships.push(link);
      identities.add(`ArchitectureRelationship:${link}`);
    }
  }
  identities.add(`View:${diagramGuid}`);
  return {
    identities,
    info: {
      kind: 'diagram',
      packageGuid: null,
      diagramGuid,
      counts: Object.freeze({
        packages: 0,
        elements: memberElements.length,
        relationships: linkedRelationships.length,
        diagrams: 1,
      }),
    },
  };
}

function createQeaDraftSemanticSearchStore(dependencies = {}) {
  const { driver, configuration } = dependencies;
  if (!driver || typeof driver.session !== 'function') {
    throw new TypeError('driver.session is required');
  }

  async function readIndexRevisions(draftKey) {
    return withSession(driver, configuration, async session => {
      const result = await executeRead(
        session,
        [
          `MATCH (semantic:${DRAFT_SEMANTIC_BASE_LABEL} {draftKey: $draftKey})`,
          'RETURN DISTINCT semantic.indexedRevision AS revision',
        ].join('\n'),
        { draftKey },
      );
      return (result.records || []).map(record => {
        const value = recordValue(record, 'revision');
        return value === undefined || value === null ? null : String(value);
      });
    });
  }

  async function readIndexState(draftKey) {
    return withSession(driver, configuration, async session => {
      const result = await executeRead(
        session,
        [
          `MATCH (state:${DRAFT_SEMANTIC_STATE_LABEL} {draftKey: $draftKey})`,
          'RETURN state.draftRevision AS revision, state.profileKey AS profileKey, state.updatedAt AS updatedAt',
        ].join('\n'),
        { draftKey },
      );
      const record = result && Array.isArray(result.records) ? result.records[0] : null;
      if (!record) return null;
      const revision = recordValue(record, 'revision');
      if (revision === undefined || revision === null) return null;
      return Object.freeze({
        draftRevision: String(revision),
        profileKey: recordValue(record, 'profileKey') === undefined ? null : recordValue(record, 'profileKey'),
        updatedAt: recordValue(record, 'updatedAt') === undefined ? null : recordValue(record, 'updatedAt'),
      });
    });
  }

  async function searchVector(input = {}) {
    const draftKey = requireNonBlankString(input.draftKey, 'draftKey');
    const channel = channelSpec(input.channel).channel;
    const targets = resolveDraftIndexTargets(draftKey);
    const target = targets.channels[channel];
    const identities = Array.isArray(input.identities) ? input.identities : null;
    const query = [
      'CALL db.index.vector.queryNodes($indexName, $topK, $vector)',
      'YIELD node, score',
      'WHERE node.channel = $channel AND node.draftKey = $draftKey',
      ...(identities ? ['AND node.identity IN $identities'] : []),
      'RETURN {identity: node.identity, channel: node.channel, id: node.id, ea_guid: node.ea_guid, searchText: node.searchText, indexedRevision: node.indexedRevision, provider: node.provider, model: node.model, dimensions: node.dimensions, qualificationVersion: node.qualificationVersion} AS record, score',
      'ORDER BY score DESC',
    ].join('\n');
    const parameters = { indexName: target.vectorIndex, topK: input.topK, vector: input.vector, channel, draftKey };
    if (identities) parameters.identities = identities;
    return withSession(driver, configuration, async session => {
      const result = await executeRead(session, query, parameters);
      return mapSearchRecords(result);
    });
  }

  async function searchLexical(input = {}) {
    const draftKey = requireNonBlankString(input.draftKey, 'draftKey');
    const channel = channelSpec(input.channel).channel;
    const targets = resolveDraftIndexTargets(draftKey);
    const target = targets.channels[channel];
    const identities = Array.isArray(input.identities) ? input.identities : null;
    const query = [
      'CALL db.index.fulltext.queryNodes($indexName, $queryText, { limit: $topK })',
      'YIELD node, score',
      'WHERE node.channel = $channel AND node.draftKey = $draftKey',
      ...(identities ? ['AND node.identity IN $identities'] : []),
      'RETURN {identity: node.identity, channel: node.channel, id: node.id, ea_guid: node.ea_guid, searchText: node.searchText, indexedRevision: node.indexedRevision, provider: node.provider, model: node.model, dimensions: node.dimensions, qualificationVersion: node.qualificationVersion} AS record, score',
      'ORDER BY score DESC',
    ].join('\n');
    const parameters = {
      indexName: target.fulltextIndex,
      queryText: input.queryText,
      topK: input.topK,
      channel,
      draftKey,
    };
    if (identities) parameters.identities = identities;
    return withSession(driver, configuration, async session => {
      const result = await executeRead(session, query, parameters);
      return mapSearchRecords(result);
    });
  }

  return Object.freeze({ readIndexRevisions, readIndexState, searchVector, searchLexical });
}

function mapSearchRecords(result) {
  const records = result && Array.isArray(result.records) ? result.records : [];
  const mapped = [];
  for (const record of records) {
    const payload = recordValue(record, 'record');
    const score = toNumber(recordValue(record, 'score'));
    if (!payload || typeof payload !== 'object' || !Number.isFinite(score)) continue;
    const identity = typeof payload.identity === 'string' && payload.identity.trim() !== ''
      ? payload.identity
      : `${payload.channel}:${payload.id}`;
    mapped.push({
      ...payload,
      identity,
      channel: payload.channel,
      id: payload.id,
      ea_guid: payload.ea_guid || null,
      searchText: payload.searchText || '',
      indexedRevision: payload.indexedRevision === undefined || payload.indexedRevision === null
        ? null
        : String(payload.indexedRevision),
      dimensions: toNumber(payload.dimensions),
      score,
    });
  }
  return mapped;
}

function recordValue(record, key) {
  if (record && typeof record.get === 'function') return record.get(key);
  return record ? record[key] : undefined;
}

function seedFromRecord(record, source) {
  const identity = typeof record.identity === 'string' && record.identity.trim() !== ''
    ? record.identity
    : `${record.channel}:${record.id}`;
  const seed = {
    id: identity,
    identity,
    channel: record.channel,
    ea_guid: record.ea_guid || null,
    draftId: record.id,
    searchText: record.searchText || '',
    indexedRevision: record.indexedRevision === undefined || record.indexedRevision === null
      ? null
      : String(record.indexedRevision),
    provider: record.provider,
    model: record.model,
    dimensions: record.dimensions,
    qualificationVersion: record.qualificationVersion,
  };
  if (source === 'vector') {
    seed.vectorScore = record.score;
    seed.similarity = record.score;
  } else {
    seed.lexicalScore = record.score;
  }
  seed.score = record.score;
  seed.sourceScore = record.score;
  return seed;
}

function snapshotLexicalSeeds({ snapshot, channel, intent, topK, identities }) {
  const tokens = tokenizeIntent(intent);
  if (tokens.length === 0) return [];
  const spec = channelSpec(channel);
  const objects = snapshot[spec.snapshotProperty] || {};
  const scored = [];
  for (const guid of Object.keys(objects).sort()) {
    const object = objects[guid];
    if (!object) continue;
    const identity = `${channel}:${guid}`;
    if (identities && !identities.has(identity)) continue;
    const semanticObject = semanticObjectForSnapshot(channel, object, snapshot);
    const searchText = buildSemanticRecordText(channel, semanticObject);
    const haystack = searchText.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      let index = 0;
      while ((index = haystack.indexOf(token, index)) !== -1) {
        score += 1;
        index += token.length;
      }
    }
    if (score <= 0) continue;
    scored.push(seedFromRecord({
      identity,
      channel,
      id: guid,
      ea_guid: guid,
      searchText,
      score,
      indexedRevision: null,
    }, 'lexical'));
  }
  scored.sort((left, right) => (
    right.score - left.score || String(left.identity).localeCompare(String(right.identity))
  ));
  return scored.slice(0, Math.max(1, resolvePositiveInt(topK, 1)));
}

function snapshotObjectForSeed(snapshot, seed) {
  const spec = channelSpec(seed.channel);
  const objects = snapshot[spec.snapshotProperty] || {};
  const key = seed.ea_guid || seed.draftId;
  if (key && objects[key]) return objects[key];
  if (key) {
    for (const [guid, object] of Object.entries(objects)) {
      if (object && (guid === key || object.ea_guid === key)) return object;
    }
  }
  return null;
}

function buildCard({
  channel,
  identity,
  ea_guid,
  object,
  snapshot,
  seed,
  snippetLength,
  structural,
  reason,
  distance,
  via,
}) {
  const spec = channelSpec(channel);
  const guid = ea_guid || object.ea_guid || identity.split(':').slice(1).join(':');
  const semanticObject = semanticObjectForSnapshot(channel, object, snapshot);
  const semanticText = buildSemanticRecordText(channel, semanticObject);
  const snippet = truncateText(object.description || semanticText, snippetLength);
  const card = {
    ea_guid: guid,
    name: object.name || object.view_name || '',
    type: object.type || '',
    kind: spec.kind,
    channel,
    score: structural ? 0 : (seed && Number.isFinite(seed.score) ? seed.score : 0),
    snippet,
    provenance: WORKING_MODEL_PROVENANCE,
    packageGuid: object.packageGuid || null,
  };
  if (structural) {
    card.structural = true;
    card.reason = reason;
    if (distance !== undefined) card.distance = distance;
    if (via) card.via = via;
  } else if (seed) {
    if (Number.isFinite(seed.vectorScore)) card.vectorScore = seed.vectorScore;
    if (Number.isFinite(seed.lexicalScore)) card.lexicalScore = seed.lexicalScore;
    if (Number.isFinite(seed.matchedLists)) card.matchedLists = seed.matchedLists;
  }
  if (channel === 'ArchitectureRelationship') {
    const source = snapshot.elements ? snapshot.elements[object.sourceGuid] : null;
    const target = snapshot.elements ? snapshot.elements[object.targetGuid] : null;
    card.source = { ea_guid: object.sourceGuid || null, name: source ? source.name : '' };
    card.target = { ea_guid: object.targetGuid || null, name: target ? target.name : '' };
  } else if (channel === 'View') {
    card.elementCount = Array.isArray(object.members) ? object.members.length : 0;
    card.relationshipCount = Array.isArray(object.links) ? object.links.length : 0;
  }
  return card;
}

function buildStructuralIndex(snapshot) {
  const childrenByParent = new Map();
  const incident = new Map();
  const diagramsByMember = new Map();
  const diagramsByLink = new Map();
  for (const [guid, element] of Object.entries(snapshot.elements || {})) {
    if (element && element.parentGuid) {
      if (!childrenByParent.has(element.parentGuid)) childrenByParent.set(element.parentGuid, []);
      childrenByParent.get(element.parentGuid).push(guid);
    }
  }
  for (const [relGuid, relationship] of Object.entries(snapshot.relationships || {})) {
    if (!relationship) continue;
    for (const endpoint of [relationship.sourceGuid, relationship.targetGuid]) {
      if (!endpoint) continue;
      if (!incident.has(endpoint)) incident.set(endpoint, []);
      incident.get(endpoint).push({
        relGuid,
        relationship,
        other: endpoint === relationship.sourceGuid ? relationship.targetGuid : relationship.sourceGuid,
      });
    }
  }
  for (const list of childrenByParent.values()) list.sort();
  for (const list of incident.values()) {
    list.sort((left, right) => (
      String(left.relGuid).localeCompare(String(right.relGuid))
      || String(left.other).localeCompare(String(right.other))
    ));
  }
  for (const [diagramGuid, diagram] of Object.entries(snapshot.diagrams || {})) {
    if (!diagram) continue;
    for (const member of diagram.members || []) {
      if (!diagramsByMember.has(member)) diagramsByMember.set(member, []);
      diagramsByMember.get(member).push(diagramGuid);
    }
    for (const link of diagram.links || []) {
      if (!diagramsByLink.has(link)) diagramsByLink.set(link, []);
      diagramsByLink.get(link).push(diagramGuid);
    }
  }
  for (const list of diagramsByMember.values()) list.sort();
  for (const list of diagramsByLink.values()) list.sort();
  return { childrenByParent, incident, diagramsByMember, diagramsByLink };
}

function buildFreshness({
  indexAvailable,
  indexReady,
  indexedRevisions,
  currentRevision,
  indexStateRevision,
}) {
  const revisions = (Array.isArray(indexedRevisions) ? indexedRevisions : [])
    .map(revision => (revision === undefined || revision === null ? null : String(revision)));
  const stateRevision = indexStateRevision === undefined || indexStateRevision === null || indexStateRevision === ''
    ? null
    : String(indexStateRevision);
  if (!indexAvailable) {
    return {
      status: 'unknown',
      fresh: false,
      currentRevision,
      indexedRevisions: [],
    };
  }
  if (!indexReady && revisions.length === 0) {
    return {
      status: 'not-indexed',
      fresh: false,
      currentRevision,
      indexedRevisions: [],
    };
  }
  if (currentRevision === undefined || currentRevision === null || currentRevision === '') {
    return {
      status: 'unknown',
      fresh: false,
      currentRevision: currentRevision === undefined ? null : currentRevision,
      indexedRevisions: revisions,
    };
  }
  const fresh = stateRevision !== null
    ? stateRevision === String(currentRevision)
    : (revisions.length > 0 && revisions.every(revision => revision === String(currentRevision)));
  const freshness = {
    status: fresh ? 'fresh' : 'stale',
    fresh,
    currentRevision: String(currentRevision),
    indexedRevisions: revisions,
  };
  if (stateRevision !== null) freshness.indexedRevision = stateRevision;
  return freshness;
}

function defaultReadSnapshot(qeaPath, options) {
  const { readDraftSnapshot } = require('../qea-semantic-mcp.js');
  return readDraftSnapshot(qeaPath, {}, options);
}

function defaultFetchTransport() {
  return Object.freeze({
    request(url, requestOptions) {
      if (typeof global.fetch !== 'function') {
        const error = new Error('LIVE_PROVIDER_TRANSPORT_UNAVAILABLE');
        error.category = 'LIVE_PROVIDER_TRANSPORT_UNAVAILABLE';
        throw error;
      }
      return global.fetch(url, requestOptions);
    },
  });
}

function createQeaDraftSemanticRetrieval(dependencies = {}) {
  if (!dependencies || typeof dependencies !== 'object') {
    throw new TypeError('dependencies object is required');
  }
  const readSnapshot = typeof dependencies.readSnapshot === 'function'
    ? dependencies.readSnapshot
    : defaultReadSnapshot;
  const nowMs = typeof dependencies.nowMs === 'function' ? dependencies.nowMs : () => Date.now();

  async function search(rawOptions = {}) {
    const startedAt = nowMs();
    const options = (rawOptions && typeof rawOptions === 'object') ? rawOptions : {};
    const intent = firstNonBlank(options.intent, options.query);
    if (!intent) throw validationError('intent is required', 'intent');
    const qeaPath = requireNonBlankString(options.qeaPath, 'qeaPath');
    const absoluteQeaPath = path.resolve(qeaPath);
    const draftKey = options.draftKey
      ? String(options.draftKey)
      : computeDraftKey(absoluteQeaPath);
    const env = options.env || dependencies.env || process.env;
    const typeMapping = options.typeMapping || dependencies.typeMapping;
    const snapshotOptions = {};
    if (typeMapping) snapshotOptions.typeMapping = typeMapping;
    if (typeof options.sessionId === 'string' && options.sessionId.trim() !== '') {
      snapshotOptions.sessionId = options.sessionId.trim();
    }
    const snapshotResult = readSnapshot(absoluteQeaPath, snapshotOptions);
    const snapshot = snapshotResult && snapshotResult.snapshot ? snapshotResult.snapshot : {};
    const currentRevision = snapshotResult && snapshotResult.revision !== undefined
      ? snapshotResult.revision
      : null;

    const configuration = options.configuration !== undefined
      ? options.configuration
      : dependencies.configuration;
    const profileSource = options.profile || dependencies.profile || configuration;
    let profile = null;
    try {
      profile = profileSource ? requireEmbeddingProfile(profileSource) : null;
    } catch {
      profile = null;
    }

    const store = dependencies.store || (dependencies.driver
      ? createQeaDraftSemanticSearchStore({ driver: dependencies.driver, configuration })
      : null);

    let embeddingProvider = dependencies.embeddingProvider || null;
    if (typeof embeddingProvider === 'function') embeddingProvider = { embed: embeddingProvider };
    if (!embeddingProvider && typeof dependencies.createEmbeddingProvider === 'function') {
      try {
        embeddingProvider = await dependencies.createEmbeddingProvider(configuration);
        if (typeof embeddingProvider === 'function') embeddingProvider = { embed: embeddingProvider };
      } catch {
        embeddingProvider = null;
      }
    }

    const purpose = typeof options.purpose === 'string' && options.purpose.trim()
      ? options.purpose.trim()
      : 'general';
    const strict = purpose === 'audit';
    const topK = resolveTopK(env, options);
    const hybrid = options.hybrid !== false;
    const rerankEnabled = isRerankEnabled(env) && options.rerank !== false;
    const weights = hybridWeights(env);
    const fusionK = rrfK(env);
    const lexicalTopK = resolvePositiveInt(hybridTopK(env), 16);
    const rerankOptions = rerankConfig(env);
    const pool = rerankEnabled ? Math.max(topK, rerankOptions.poolSize) : topK;
    const fusionLimit = Math.max(pool, lexicalTopK);
    const thresholdOverrides = options.thresholds !== undefined
      ? options.thresholds
      : dependencies.thresholds;
    const thresholds = {};
    for (const spec of CHANNEL_SPECS) {
      thresholds[spec.channel] = resolveThreshold({
        channel: spec.channel,
        strict,
        overrides: thresholdOverrides,
        env,
      });
    }

    const scope = resolveScope(snapshot, options);
    const allowedIdentities = scope.identities;
    const allowedIdentityList = allowedIdentities ? [...allowedIdentities] : null;

    const reasons = new Set();
    const details = [];
    const addReason = (category) => {
      if (typeof category === 'string' && category.trim() !== '') reasons.add(category.trim());
    };

    let indexAvailable = false;
    let indexReady = false;
    let indexedRevisions = [];
    let indexStateRevision = null;
    if (!store) {
      addReason('DRAFT_SEMANTIC_INDEX_UNAVAILABLE');
    } else {
      try {
        indexedRevisions = await store.readIndexRevisions(draftKey);
        indexAvailable = true;
        indexReady = indexedRevisions.length > 0;
        if (!indexReady) addReason('DRAFT_SEMANTIC_INDEX_NOT_READY');
        if (typeof store.readIndexState === 'function') {
          try {
            const indexState = await store.readIndexState(draftKey);
            if (indexState && indexState.draftRevision !== undefined && indexState.draftRevision !== null) {
              indexStateRevision = String(indexState.draftRevision);
            }
          } catch {
            indexStateRevision = null;
          }
        }
      } catch (error) {
        indexAvailable = false;
        indexReady = false;
        addReason('DRAFT_SEMANTIC_INDEX_UNAVAILABLE');
        if (error && error.category) details.push(error.category);
      }
    }

    let queryVector = null;
    if (!embeddingProvider || typeof embeddingProvider.embed !== 'function') {
      addReason('DRAFT_SEMANTIC_EMBEDDING_UNAVAILABLE');
    } else {
      try {
        const input = buildDraftQueryEmbeddingInput(intent, { configuration });
        const vector = await embeddingProvider.embed(input);
        if (!isValidVector(vector, profile ? profile.dimensions : null)) {
          throw categoryError('DRAFT_SEMANTIC_EMBEDDING_INVALID');
        }
        queryVector = vector;
      } catch (error) {
        addReason('DRAFT_SEMANTIC_EMBEDDING_UNAVAILABLE');
        if (error && error.category) details.push(error.category);
      }
    }

    const channelStates = [];
    for (const spec of CHANNEL_SPECS) {
      const channel = spec.channel;
      const state = {
        channel,
        vectorHits: 0,
        lexicalHits: 0,
        vectorStatus: 'skipped',
        lexicalStatus: 'skipped',
        lexicalMode: 'none',
        seeds: [],
      };
      let vectorSeeds = [];
      if (queryVector) {
        if (store && indexReady) {
          try {
            const hits = await store.searchVector({
              draftKey,
              channel,
              vector: queryVector,
              topK: pool,
              identities: allowedIdentityList,
            });
            const threshold = thresholds[channel];
            vectorSeeds = hits
              .filter(hit => Number.isFinite(hit.score) && hit.score >= threshold)
              .map(hit => seedFromRecord(hit, 'vector'));
            state.vectorHits = vectorSeeds.length;
            state.vectorStatus = 'used';
          } catch (error) {
            state.vectorStatus = 'degraded';
            addReason('DRAFT_SEMANTIC_VECTOR_QUERY_FAILED');
            if (error && error.category) details.push(error.category);
          }
        } else {
          state.vectorStatus = 'degraded';
        }
      }

      const shouldUseLexical = hybrid || state.vectorStatus !== 'used';
      let lexicalSeeds = [];
      if (shouldUseLexical) {
        const queryText = sanitizeFulltextQuery(intent);
        let useSnapshotFallback = false;
        if (store && indexReady && queryText) {
          try {
            const hits = await store.searchLexical({
              draftKey,
              channel,
              queryText,
              topK: Math.max(lexicalTopK, fusionLimit),
              identities: allowedIdentityList,
            });
            lexicalSeeds = hits.map(hit => seedFromRecord(hit, 'lexical'));
            state.lexicalMode = 'neo4j';
            state.lexicalStatus = 'used';
          } catch (error) {
            useSnapshotFallback = true;
            addReason('DRAFT_SEMANTIC_LEXICAL_QUERY_FAILED');
            if (error && error.category) details.push(error.category);
          }
        } else {
          useSnapshotFallback = true;
        }
        if (useSnapshotFallback) {
          lexicalSeeds = snapshotLexicalSeeds({
            snapshot,
            channel,
            intent,
            topK: Math.max(lexicalTopK, fusionLimit),
            identities: allowedIdentities,
          });
          state.lexicalMode = 'snapshot';
          state.lexicalStatus = 'used';
          addReason('DRAFT_SEMANTIC_LEXICAL_FALLBACK');
        }
        state.lexicalHits = lexicalSeeds.length;
      }

      if (hybrid || (vectorSeeds.length === 0 && lexicalSeeds.length > 0)) {
        state.seeds = fuseChannelSeeds({
          vectorSeeds,
          lexicalSeeds,
          k: fusionK,
          limit: fusionLimit,
          weights,
        });
      } else {
        state.seeds = vectorSeeds;
      }
      channelStates.push(state);
    }

    let rerankStatus = 'disabled';
    if (rerankEnabled) {
      const rerankProvider = resolveRerankProvider(configuration || {}, env);
      const transport = dependencies.transport || defaultFetchTransport();
      let anyAttempt = false;
      let anyOrder = false;
      let anyFailOpen = false;
      const reranked = await Promise.all(channelStates.map(async state => {
        if (state.seeds.length <= 1) return state.seeds;
        anyAttempt = true;
        const ordered = await rerankCandidates({
          query: intent,
          candidates: state.seeds,
          provider: rerankProvider,
          transport,
          maxReturn: rerankOptions.maxReturn,
        });
        if (!Array.isArray(ordered) || ordered.length === 0) {
          anyFailOpen = true;
          return state.seeds;
        }
        anyOrder = true;
        return applyRerankOrder(state.seeds, ordered, fusionLimit);
      }));
      channelStates.forEach((state, index) => { state.seeds = reranked[index]; });
      if (anyOrder) rerankStatus = 'used';
      else if (anyAttempt && anyFailOpen) rerankStatus = 'fail-open';
    }

    const allSeeds = channelStates.flatMap(state => state.seeds.map(seed => ({
      ...seed,
      channel: seed.channel || state.channel,
    })));
    allSeeds.sort((left, right) => (
      (Number.isFinite(right.score) ? right.score : 0) - (Number.isFinite(left.score) ? left.score : 0)
      || String(left.id).localeCompare(String(right.id))
    ));
    const semanticSeeds = allSeeds.slice(0, topK);
    const omittedSeeds = Math.max(0, allSeeds.length - semanticSeeds.length);

    const snippetLength = resolvePositiveInt(options.snippetLength, DEFAULT_SNIPPET_LENGTH);
    const cardEntries = [];
    const byIdentity = new Map();
    const addCard = (entry) => {
      if (!entry || !entry.identity) return false;
      if (byIdentity.has(entry.identity)) return false;
      if (allowedIdentities && !allowedIdentities.has(entry.identity)) return false;
      byIdentity.set(entry.identity, entry);
      cardEntries.push(entry);
      return true;
    };

    const seedInfos = [];
    let skippedUnmatchedSeeds = 0;
    for (const seed of semanticSeeds) {
      const object = snapshotObjectForSeed(snapshot, seed);
      if (!object) {
        skippedUnmatchedSeeds += 1;
        continue;
      }
      const identity = seed.identity || `${seed.channel}:${seed.ea_guid || seed.draftId}`;
      const card = buildCard({
        channel: seed.channel,
        identity,
        ea_guid: seed.ea_guid || seed.draftId,
        object,
        snapshot,
        seed,
        snippetLength,
        structural: false,
      });
      if (addCard({ identity, card })) {
        seedInfos.push({ seed, identity, channel: seed.channel, guid: seed.ea_guid || seed.draftId, object });
      }
    }
    const semanticCardCount = cardEntries.length;

    const structureDisabled = options.structure === false;
    const hops = structureDisabled
      ? 0
      : Math.min(
        MAX_STRUCTURAL_HOPS,
        resolveNonNegativeInt(options.expandHops !== undefined ? options.expandHops : options.hops, 1),
      );
    const includeHierarchy = !structureDisabled && options.includeHierarchy !== false;
    const includeDiagrams = !structureDisabled && options.includeDiagrams !== false;
    const includeDiagramMembers = includeDiagrams && options.includeDiagramMembers !== false;

    const maxCards = resolvePositiveInt(options.maxCards, DEFAULT_MAX_CARDS);
    const structuralCandidateCap = Math.max(
      STRUCTURAL_CANDIDATE_CAP_MIN,
      maxCards * STRUCTURAL_CANDIDATE_CAP_FACTOR,
    );
    let structuralAdded = 0;
    let structuralCapped = false;
    const structuralIndex = buildStructuralIndex(snapshot);

    const addStructural = (channel, guid, reason, distance, via) => {
      if (!guid) return;
      const identity = `${channel}:${guid}`;
      if (byIdentity.has(identity)) return;
      if (allowedIdentities && !allowedIdentities.has(identity)) return;
      const spec = channelSpec(channel);
      const object = (snapshot[spec.snapshotProperty] || {})[guid];
      if (!object) return;
      if (structuralAdded >= structuralCandidateCap) {
        structuralCapped = true;
        return;
      }
      const card = buildCard({
        channel,
        identity,
        ea_guid: guid,
        object,
        snapshot,
        snippetLength,
        structural: true,
        reason,
        distance,
        via,
      });
      if (addCard({ identity, card })) structuralAdded += 1;
    };

    if (!structureDisabled) {
      const elementSeedGuids = new Set();
      for (const info of seedInfos) {
        if (info.channel === 'Element') elementSeedGuids.add(info.guid);
      }
      const visitedElements = new Set(elementSeedGuids);
      const queue = [];
      for (const info of seedInfos) {
        if (info.channel === 'Element' && hops > 0) queue.push({ guid: info.guid, depth: 0, via: info.guid });
      }
      for (let index = 0; index < queue.length; index += 1) {
        const current = queue[index];
        if (current.depth >= hops) continue;
        const edges = structuralIndex.incident.get(current.guid) || [];
        for (const edge of edges) {
          addStructural(
            'ArchitectureRelationship',
            edge.relGuid,
            'relationship-edge',
            current.depth + 1,
            current.via,
          );
          const neighbor = edge.other;
          if (!neighbor || visitedElements.has(neighbor)) continue;
          if (!(snapshot.elements || {})[neighbor]) continue;
          visitedElements.add(neighbor);
          addStructural('Element', neighbor, 'relationship-hop', current.depth + 1, current.via);
          if (current.depth + 1 < hops) queue.push({ guid: neighbor, depth: current.depth + 1, via: current.via });
        }
      }

      for (const info of seedInfos) {
        if (info.channel === 'Element') {
          const guid = info.guid;
          const element = (snapshot.elements || {})[guid];
          if (includeHierarchy) {
            if (element && element.parentGuid) {
              addStructural('Element', element.parentGuid, 'composition-hierarchy', 1, guid);
            }
            for (const childGuid of structuralIndex.childrenByParent.get(guid) || []) {
              addStructural('Element', childGuid, 'composition-hierarchy', 1, guid);
            }
            for (const edge of structuralIndex.incident.get(guid) || []) {
              if (!/composition|aggregation/i.test(String(edge.relationship.type || ''))) continue;
              addStructural('ArchitectureRelationship', edge.relGuid, 'composition-edge', 1, guid);
              if (edge.other) addStructural('Element', edge.other, 'composition-edge', 1, guid);
            }
          }
          if (includeDiagrams) {
            for (const diagramGuid of structuralIndex.diagramsByMember.get(guid) || []) {
              addStructural('View', diagramGuid, 'diagram-membership', 1, guid);
              if (includeDiagramMembers) {
                const diagram = (snapshot.diagrams || {})[diagramGuid];
                for (const member of diagram ? (diagram.members || []) : []) {
                  if (member !== guid) addStructural('Element', member, 'diagram-member', 1, diagramGuid);
                }
              }
            }
          }
        } else if (info.channel === 'ArchitectureRelationship') {
          const guid = info.guid;
          const relationship = (snapshot.relationships || {})[guid];
          if (relationship) {
            if (relationship.sourceGuid) {
              addStructural('Element', relationship.sourceGuid, 'relationship-endpoint', 1, guid);
            }
            if (relationship.targetGuid) {
              addStructural('Element', relationship.targetGuid, 'relationship-endpoint', 1, guid);
            }
          }
          if (includeDiagrams) {
            for (const diagramGuid of structuralIndex.diagramsByLink.get(guid) || []) {
              addStructural('View', diagramGuid, 'diagram-membership', 1, guid);
            }
          }
        } else if (info.channel === 'View') {
          const guid = info.guid;
          const diagram = (snapshot.diagrams || {})[guid];
          if (diagram) {
            for (const member of diagram.members || []) {
              addStructural('Element', member, 'diagram-member', 1, guid);
            }
            for (const link of diagram.links || []) {
              addStructural('ArchitectureRelationship', link, 'diagram-edge', 1, guid);
            }
          }
        }
      }
    }

    const truncationReasons = [];
    if (omittedSeeds > 0) truncationReasons.push('topK');
    const cappedEntries = cardEntries.slice(0, maxCards);
    if (cardEntries.length > cappedEntries.length) truncationReasons.push('maxCards');
    if (structuralCapped) truncationReasons.push('structural-cap');
    let selectedEntries = cappedEntries;
    const maxBytesRaw = options.maxBytes;
    if (maxBytesRaw !== undefined && maxBytesRaw !== null && maxBytesRaw !== '') {
      const maxBytes = Number(maxBytesRaw);
      if (Number.isFinite(maxBytes) && maxBytes > 0) {
        const bytesOf = entries => Buffer.byteLength(JSON.stringify(entries.map(entry => entry.card)), 'utf8');
        if (bytesOf(selectedEntries) > maxBytes) {
          const trimmed = [...selectedEntries];
          while (trimmed.length > 0 && bytesOf(trimmed) > maxBytes) trimmed.pop();
          selectedEntries = trimmed;
          truncationReasons.push('maxBytes');
        }
      }
    }
    const omittedCards = cardEntries.length - selectedEntries.length;
    const truncated = omittedCards > 0 || omittedSeeds > 0 || structuralCapped;

    const vectorStatus = channelStates.some(state => state.vectorStatus === 'degraded')
      ? 'degraded'
      : (channelStates.some(state => state.vectorStatus === 'used') ? 'used' : 'skipped');
    const lexicalStatus = channelStates.some(state => state.lexicalStatus === 'used') ? 'used' : 'skipped';
    const lexicalModes = [...new Set(channelStates.map(state => state.lexicalMode).filter(mode => mode !== 'none'))];
    const lexicalMode = lexicalModes.length === 0
      ? 'none'
      : (lexicalModes.length === 1 ? lexicalModes[0] : 'mixed');
    const freshness = buildFreshness({
      indexAvailable,
      indexReady,
      indexedRevisions,
      currentRevision,
      indexStateRevision,
    });
    const degradedReasons = [...reasons];
    const degraded = degradedReasons.length > 0;
    const latencyMs = Math.max(0, nowMs() - startedAt);

    return {
      status: 'passed',
      query: intent,
      purpose,
      draftRevision: currentRevision,
      draftKey,
      scope: scope.info,
      degraded,
      degradation: {
        degraded,
        reasons: degradedReasons,
        details: [...new Set(details)].slice(0, 10),
      },
      freshness,
      mode: {
        hybrid,
        rerank: rerankEnabled,
        vector: vectorStatus,
        lexical: lexicalMode,
        structural: !structureDisabled,
      },
      config: {
        hybridWeights: weights,
        rrfK: fusionK,
        topK,
        lexicalTopK,
        thresholds,
        rerank: {
          enabled: rerankEnabled,
          model: rerankOptions.model,
          poolSize: rerankOptions.poolSize,
          maxReturn: rerankOptions.maxReturn,
        },
        profile: profile ? {
          provider: profile.provider,
          model: profile.model,
          dimensions: profile.dimensions,
          qualificationVersion: profile.version,
        } : null,
      },
      cards: selectedEntries.map(entry => entry.card),
      coverage: {
        scope: scope.info,
        index: {
          available: indexAvailable,
          ready: indexReady,
          revisions: indexedRevisions,
          ...(indexStateRevision !== null ? { stateRevision: indexStateRevision } : {}),
        },
        channels: {
          vector: {
            status: vectorStatus,
            hits: channelStates.reduce((sum, state) => sum + state.vectorHits, 0),
            thresholdByChannel: thresholds,
          },
          lexical: {
            status: lexicalStatus,
            mode: lexicalMode,
            hits: channelStates.reduce((sum, state) => sum + state.lexicalHits, 0),
          },
          rerank: { status: rerankStatus },
          structural: {
            status: structureDisabled ? 'skipped' : 'used',
            added: structuralAdded,
            capped: structuralCapped,
          },
        },
        matchedSeeds: allSeeds.length,
        returnedSeeds: semanticSeeds.length,
        omittedSeeds,
        semanticCards: semanticCardCount,
        structuralCards: cardEntries.length - semanticCardCount,
        returnedCards: selectedEntries.length,
        omittedCards,
        skippedUnmatchedSeeds,
        truncated,
        truncationReasons,
      },
      truncated,
      latencyMs,
    };
  }

  return Object.freeze({ search });
}

async function searchQeaDraftSemantic(options = {}) {
  const qeaPath = requireNonBlankString(options.qeaPath, 'qeaPath');
  const absoluteQeaPath = path.resolve(qeaPath);
  const repositoryRoot = options.repositoryRoot || options.workspaceRoot || process.cwd();
  let configuration = options.configuration !== undefined ? options.configuration : null;
  if (configuration === null || configuration === undefined) {
    try {
      const evidence = await resolveApprovedLiveConfiguration({
        repositoryRoot,
        useCase: 'production-semantic-query',
      });
      configuration = evidence && evidence.configuration ? evidence.configuration : evidence;
    } catch {
      configuration = null;
    }
  } else if (configuration && typeof configuration === 'object' && configuration.configuration) {
    configuration = configuration.configuration;
  }

  const profileSource = options.profile || configuration;
  let profile = null;
  try {
    profile = profileSource ? requireEmbeddingProfile(profileSource) : null;
  } catch {
    profile = null;
  }

  let driver = options.driver || null;
  let ownsDriver = false;
  if (!driver && configuration && configuration.neo4jDatabaseUrl) {
    try {
      const neo4j = options.neo4jDriverModule || require('neo4j-driver');
      driver = neo4j.driver(
        configuration.neo4jDatabaseUrl,
        neo4j.auth.basic(
          configuration.neo4jDatabaseUsername,
          configuration.neo4jDatabasePassword,
        ),
      );
      ownsDriver = true;
    } catch {
      driver = null;
    }
  }

  let embeddingProvider = options.embeddingProvider || null;
  if (!embeddingProvider && configuration) {
    try {
      embeddingProvider = createLiveEmbeddingProviderClient({
        configuration,
        transport: options.transport || defaultFetchTransport(),
      });
    } catch {
      embeddingProvider = null;
    }
  }

  let indexSync = null;
  if (options.autoIndex !== false && driver && embeddingProvider) {
    try {
      let indexProfile = profile;
      if (!indexProfile) {
        const profileSource = options.profile || configuration;
        indexProfile = profileSource ? requireEmbeddingProfile(profileSource) : null;
      }
      if (indexProfile) {
        const snapshotOptions = {};
        if (options.typeMapping) snapshotOptions.typeMapping = options.typeMapping;
        const revisionReader = typeof options.readSnapshot === 'function'
          ? options.readSnapshot
          : defaultReadSnapshot;
        const snapshotResult = revisionReader(absoluteQeaPath, snapshotOptions);
        const draftRevision = snapshotResult && snapshotResult.revision !== undefined
          && snapshotResult.revision !== null
          ? String(snapshotResult.revision)
          : null;
        const index = createQeaDraftSemanticIndex({
          driver,
          configuration,
          embeddingProvider,
          profile: indexProfile,
          resolveConfiguration: options.resolveConfiguration,
          readDraft: options.readDraft,
          now: options.now,
          typeMapping: options.typeMapping,
        });
        const syncResult = await index.sync({
          qeaPath: absoluteQeaPath,
          draftRevision,
          profile: indexProfile,
          typeMapping: options.typeMapping,
        });
        indexSync = {
          status: syncResult.status,
          embeddingUnavailable: syncResult.embeddingUnavailable,
          draftRevision: syncResult.draftRevision,
          counts: syncResult.counts,
          ...(syncResult.error ? { error: syncResult.error } : {}),
        };
      }
    } catch (error) {
      indexSync = {
        status: 'degraded',
        error: {
          category: error && error.category ? error.category : 'DRAFT_SEMANTIC_AUTO_INDEX_FAILED',
          message: error && typeof error.message === 'string' ? error.message : String(error),
        },
      };
    }
  }

  const retrieval = createQeaDraftSemanticRetrieval({
    driver,
    store: options.store,
    configuration,
    profile,
    embeddingProvider,
    transport: options.transport || defaultFetchTransport(),
    readSnapshot: options.readSnapshot,
    env: options.env,
    nowMs: options.nowMs,
    thresholds: options.thresholds,
    typeMapping: options.typeMapping,
  });
  try {
    const response = await retrieval.search({
      ...options,
      qeaPath: absoluteQeaPath,
      configuration,
      profile,
    });
    if (indexSync) response.indexSync = indexSync;
    return response;
  } finally {
    if (ownsDriver && driver && typeof driver.close === 'function') {
      try {
        await driver.close();
      } catch { /* ignore */ }
    }
  }
}

async function withSession(driver, configuration, action) {
  const database = configuration && configuration.neo4jDatabase;
  const session = driver.session(database === undefined ? undefined : { database });
  try {
    return await action(session);
  } finally {
    if (session && typeof session.close === 'function') {
      await session.close();
    }
  }
}

function executeRead(session, query, parameters) {
  if (typeof session.executeRead === 'function') {
    return session.executeRead(transaction => transaction.run(query, parameters));
  }
  return session.run(query, parameters);
}

module.exports = {
  DEFAULT_MEMORY_THRESHOLD,
  DEFAULT_AUDIT_THRESHOLD,
  DEFAULT_TOP_K,
  DEFAULT_MAX_CARDS,
  createQeaDraftSemanticSearchStore,
  createQeaDraftSemanticRetrieval,
  searchQeaDraftSemantic,
  resolveScope,
  resolveThreshold,
  snapshotLexicalSeeds,
  buildFreshness,
};
