'use strict';

// Draft semantic index for a QEA (EA `.qea`) working model.
//
// Canonical semantic retrieval stays untouched: this module only REUSES the
// canonical pure pieces (semantic text composer, live embedding client/config,
// embedding profile vocabulary, draft normalization). It persists into a
// draft-only Neo4j namespace (`ArgoQeaDraftSemantic*` labels /
// `argo_qea_draft_semantic_*` indexes) isolated per draftKey + channel, and
// decides freshness per record via
// `sha256(embeddingText + '\n' + profileKey)`. Layout, geometry, diagram
// membership and connector routes never change `embeddingText`, so they never
// trigger re-embedding.

const crypto = require('node:crypto');
const path = require('node:path');
const { buildSemanticRecordText } = require('./semanticRecordText.js');
const { createLiveEmbeddingProviderClient } = require('./liveEmbeddingProviderClient.js');
const { resolveApprovedLiveConfiguration } = require('./liveEmbeddingProviderConfig.js');
const {
  composeQueryEmbeddingInput,
  DEFAULT_EMBEDDING_DIMENSIONS,
  PROFILE_APPROVED,
} = require('./embeddingProviderProfile.js');
const { readDraftDocument } = require('../qea-draft-target.js');

const DRAFT_SEMANTIC_BASE_LABEL = 'ArgoQeaDraftSemanticRecord';
const DRAFT_SEMANTIC_STATE_LABEL = 'ArgoQeaDraftSemanticState';
const DRAFT_SEMANTIC_NAMESPACE_PREFIX = 'argo_qea_draft_semantic_';
const CANONICAL_SEMANTIC_NAMESPACE_PREFIX = 'argo_production_semantic_';
const CANONICAL_SEMANTIC_LABELS = Object.freeze([
  'ArgoProductionSemanticRecord',
  'ArgoProductionSemanticElement',
  'ArgoProductionSemanticRelationship',
  'ArgoProductionSemanticView',
]);
const WORKING_MODEL_PROVENANCE = 'qea-working-model';
const DRAFT_SEMANTIC_SCHEMA_VERSION = 1;

const CHANNEL_DEFINITIONS = Object.freeze([
  Object.freeze({
    channel: 'Element',
    property: 'elements',
    slug: 'element',
    identity: record => record.id,
  }),
  Object.freeze({
    channel: 'ArchitectureRelationship',
    property: 'relationships',
    slug: 'relationship',
    identity: record => record.id,
  }),
  Object.freeze({
    channel: 'View',
    property: 'views',
    slug: 'view',
    identity: record => record.view_id,
  }),
]);
const DRAFT_CHANNELS = Object.freeze(CHANNEL_DEFINITIONS.map(definition => definition.channel));

function categoryError(category, field) {
  const error = new Error(category);
  error.category = category;
  if (field) error.field = field;
  return error;
}

function requireNonBlankString(value, field, category = 'DRAFT_SEMANTIC_INPUT_INVALID') {
  if (typeof value !== 'string' || value.trim() === '') {
    throw categoryError(category, field);
  }
  return value.trim();
}

function firstNonBlank(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

function firstNonBlankPreservingWhitespace(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return '';
}

function toNumber(value) {
  if (value && typeof value.toNumber === 'function') return value.toNumber();
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return value;
}

function computeDraftKey(qeaPath) {
  const resolved = requireNonBlankString(qeaPath, 'qeaPath');
  return crypto.createHash('sha256').update(path.resolve(resolved)).digest('hex').slice(0, 16);
}

function normalizeEmbeddingProfile(source) {
  const supplied = source && typeof source === 'object' ? source : {};
  const nested = supplied.configuration && typeof supplied.configuration === 'object'
    ? supplied.configuration
    : {};
  const merged = { ...nested };
  for (const [key, value] of Object.entries(supplied)) {
    if (value !== undefined) merged[key] = value;
  }
  const provider = firstNonBlank(merged.embeddingProvider, merged.provider);
  const model = firstNonBlank(merged.embeddingModel, merged.model);
  const version = firstNonBlank(
    merged.embeddingModelVersion,
    merged.modelVersion,
    merged.qualificationVersion,
    merged.version,
  );
  const dimensionsRaw = merged.embeddingDimensions !== undefined
    ? merged.embeddingDimensions
    : merged.dimensions;
  const parsedDimensions = typeof dimensionsRaw === 'string' && dimensionsRaw.trim() !== ''
    ? Number(dimensionsRaw)
    : dimensionsRaw;
  const dimensions = Number.isInteger(parsedDimensions) && parsedDimensions > 0
    ? parsedDimensions
    : null;
  const embeddingProfile = firstNonBlank(merged.embeddingProfile, merged.profile, PROFILE_APPROVED);
  return Object.freeze({ embeddingProfile, provider, model, version, dimensions });
}

function requireEmbeddingProfile(source) {
  const profile = normalizeEmbeddingProfile(source);
  if (!profile.provider) throw categoryError('DRAFT_SEMANTIC_PROFILE_REQUIRED', 'provider');
  if (!profile.model) throw categoryError('DRAFT_SEMANTIC_PROFILE_REQUIRED', 'model');
  if (!profile.version) throw categoryError('DRAFT_SEMANTIC_PROFILE_REQUIRED', 'qualificationVersion');
  if (!profile.dimensions) throw categoryError('DRAFT_SEMANTIC_PROFILE_REQUIRED', 'dimensions');
  return profile;
}

function buildProfileKey(source) {
  const profile = requireEmbeddingProfile(source);
  return `provider=${profile.provider};model=${profile.model};dimensions=${profile.dimensions};qualificationVersion=${profile.version}`;
}

function computeContentHash(embeddingText, profileKey) {
  const text = embeddingText === undefined || embeddingText === null ? '' : String(embeddingText);
  const key = profileKey === undefined || profileKey === null ? '' : String(profileKey);
  return crypto.createHash('sha256').update(`${text}\n${key}`).digest('hex');
}

function assertSafeToken(value, field) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_]+$/.test(value)) {
    throw categoryError('DRAFT_SEMANTIC_IDENTIFIER_INVALID', field);
  }
  return value;
}

function channelDefinition(channel) {
  const normalized = channel === 'Relationship' ? 'ArchitectureRelationship' : channel;
  const definition = CHANNEL_DEFINITIONS.find(entry => entry.channel === normalized);
  if (!definition) throw categoryError('DRAFT_SEMANTIC_CHANNEL_INVALID', 'channel');
  return definition;
}

function assertDraftNamespace(label, indexNames = []) {
  if (CANONICAL_SEMANTIC_LABELS.includes(label)) {
    throw categoryError('DRAFT_SEMANTIC_NAMESPACE_FORBIDDEN', 'label');
  }
  for (const indexName of indexNames) {
    if (typeof indexName === 'string' && indexName.startsWith(CANONICAL_SEMANTIC_NAMESPACE_PREFIX)) {
      throw categoryError('DRAFT_SEMANTIC_NAMESPACE_FORBIDDEN', 'indexName');
    }
  }
}

function draftChannelLabel(draftKey, channel) {
  const definition = channelDefinition(channel);
  assertSafeToken(draftKey, 'draftKey');
  const label = `${DRAFT_SEMANTIC_BASE_LABEL}D${draftKey}${definition.channel}`;
  assertDraftNamespace(label);
  return label;
}

function resolveDraftIndexTargets(draftKey) {
  assertSafeToken(draftKey, 'draftKey');
  const channels = {};
  const vectorIndexes = [];
  const fulltextIndexes = [];
  for (const definition of CHANNEL_DEFINITIONS) {
    const label = draftChannelLabel(draftKey, definition.channel);
    const vectorIndex = `${DRAFT_SEMANTIC_NAMESPACE_PREFIX}${draftKey}_${definition.slug}_vector`;
    const fulltextIndex = `${DRAFT_SEMANTIC_NAMESPACE_PREFIX}${draftKey}_${definition.slug}_fulltext`;
    assertDraftNamespace(label, [vectorIndex, fulltextIndex]);
    channels[definition.channel] = Object.freeze({ label, vectorIndex, fulltextIndex });
    vectorIndexes.push(vectorIndex);
    fulltextIndexes.push(fulltextIndex);
  }
  return Object.freeze({
    draftKey,
    channels: Object.freeze(channels),
    vectorIndexes: Object.freeze(vectorIndexes),
    fulltextIndexes: Object.freeze(fulltextIndexes),
  });
}

function collectDraftSemanticRecords(document, options = {}) {
  const doc = document && document.document && typeof document.document === 'object'
    ? document.document
    : document;
  if (!doc || typeof doc !== 'object') {
    throw categoryError('DRAFT_SEMANTIC_INPUT_INVALID', 'document');
  }
  const profileKey = options.profileKey || buildProfileKey(options.profile);
  const records = [];
  const skipped = [];
  for (const definition of CHANNEL_DEFINITIONS) {
    const objects = Array.isArray(doc[definition.property]) ? doc[definition.property] : [];
    for (const object of objects) {
      if (!object || typeof object !== 'object') continue;
      const id = definition.identity(object);
      if (typeof id !== 'string' || id.trim() === '') {
        skipped.push(Object.freeze({
          identity: `${definition.channel}:`,
          channel: definition.channel,
          id: id || null,
          ea_guid: object.ea_guid || null,
          provenance: object.provenance || null,
          reason: 'missing-id',
        }));
        continue;
      }
      const identity = `${definition.channel}:${id}`;
      const eaGuid = object.ea_guid || null;
      if (object.provenance !== WORKING_MODEL_PROVENANCE) {
        skipped.push(Object.freeze({
          identity,
          channel: definition.channel,
          id,
          ea_guid: eaGuid,
          provenance: object.provenance || null,
          reason: 'not-working-model',
        }));
        continue;
      }
      const embeddingText = buildSemanticRecordText(definition.channel, object);
      records.push(Object.freeze({
        identity,
        channel: definition.channel,
        id,
        ea_guid: eaGuid,
        embeddingText,
        searchText: embeddingText,
        contentHash: computeContentHash(embeddingText, profileKey),
      }));
    }
  }
  return Object.freeze({
    records: Object.freeze(records),
    skipped: Object.freeze(skipped),
    profileKey,
  });
}

function buildDraftNodeRecord(candidate, context) {
  return Object.freeze({
    draftKey: context.draftKey,
    identity: candidate.identity,
    channel: candidate.channel,
    id: candidate.id,
    ea_guid: candidate.ea_guid,
    searchText: candidate.searchText,
    vector: Object.freeze([...context.vector]),
    contentHash: candidate.contentHash,
    provider: context.profile.provider,
    model: context.profile.model,
    dimensions: context.profile.dimensions,
    qualificationVersion: context.profile.version,
    indexedRevision: context.indexedRevision === undefined || context.indexedRevision === null
      ? null
      : String(context.indexedRevision),
    updatedAt: context.updatedAt,
    schemaVersion: DRAFT_SEMANTIC_SCHEMA_VERSION,
  });
}

function createQeaDraftSemanticNeo4jStore(dependencies = {}) {
  const { driver, configuration } = dependencies;
  if (!driver || typeof driver.session !== 'function') {
    throw new TypeError('driver.session is required');
  }

  async function ensureIndexes(input = {}) {
    const draftKey = assertSafeToken(
      requireNonBlankString(input.draftKey, 'draftKey'),
      'draftKey',
    );
    const dimensions = input.dimensions;
    if (!Number.isInteger(dimensions) || dimensions <= 0) {
      throw categoryError('DRAFT_SEMANTIC_DIMENSIONS_INVALID', 'dimensions');
    }
    const targets = resolveDraftIndexTargets(draftKey);
    const requestedChannels = Array.isArray(input.channels) && input.channels.length > 0
      ? input.channels.map(channel => channelDefinition(channel).channel)
      : DRAFT_CHANNELS;
    return withSession(driver, configuration, async session => {
      for (const channel of requestedChannels) {
        const target = targets.channels[channel];
        const existing = await executeRead(
          session,
          "SHOW INDEXES YIELD name, type, options WHERE type = 'VECTOR' AND name = $name RETURN name, options",
          { name: target.vectorIndex },
        );
        if (existing.records && existing.records.length > 0) {
          const options = existing.records[0].get('options');
          const existingDimensions = options && options.indexConfig
            ? toNumber(options.indexConfig['vector.dimensions'])
            : undefined;
          if (existingDimensions !== dimensions) {
            await executeWrite(session, `DROP INDEX ${target.vectorIndex} IF EXISTS`, {});
          }
        }
        await executeWrite(
          session,
          [
            `CREATE VECTOR INDEX ${target.vectorIndex} IF NOT EXISTS`,
            `FOR (semantic:${target.label}) ON (semantic.vector)`,
            `OPTIONS { indexConfig: { \`vector.dimensions\`: ${dimensions}, \`vector.similarity_function\`: "cosine" } }`,
          ].join('\n'),
          {},
        );
        await executeWrite(
          session,
          [
            `CREATE FULLTEXT INDEX ${target.fulltextIndex} IF NOT EXISTS`,
            `FOR (semantic:${target.label}) ON EACH [semantic.searchText]`,
          ].join('\n'),
          {},
        );
      }
      return { status: 'passed', draftKey, channels: [...requestedChannels] };
    });
  }

  async function readRecords(draftKeyInput) {
    const draftKey = assertSafeToken(
      requireNonBlankString(draftKeyInput, 'draftKey'),
      'draftKey',
    );
    return withSession(driver, configuration, async session => {
      const result = await executeRead(
        session,
        [
          `MATCH (semantic:${DRAFT_SEMANTIC_BASE_LABEL} {draftKey: $draftKey})`,
          'RETURN properties(semantic) AS record',
          'ORDER BY semantic.identity',
        ].join('\n'),
        { draftKey },
      );
      return (result.records || [])
        .map(resultRecord)
        .filter(Boolean)
        .map(normalizeStoredRecord);
    });
  }

  async function upsertRecords(draftKeyInput, records) {
    const draftKey = assertSafeToken(
      requireNonBlankString(draftKeyInput, 'draftKey'),
      'draftKey',
    );
    const supplied = Array.isArray(records) ? records : [];
    if (supplied.length === 0) return { count: 0 };
    return withSession(driver, configuration, async session => {
      let count = 0;
      for (const definition of CHANNEL_DEFINITIONS) {
        const label = draftChannelLabel(draftKey, definition.channel);
        const channelRecords = supplied
          .filter(record => (
            record
            && record.channel === definition.channel
            && record.draftKey === draftKey
          ))
          .map(cloneRecord);
        if (channelRecords.length === 0) continue;
        const query = [
          'UNWIND $records AS record',
          `MERGE (semantic:${DRAFT_SEMANTIC_BASE_LABEL} {draftKey: record.draftKey, identity: record.identity})`,
          'SET semantic = record',
          `SET semantic:${label}`,
          'RETURN count(semantic) AS count',
        ].join('\n');
        await executeWrite(session, query, { records: channelRecords });
        count += channelRecords.length;
      }
      return { count };
    });
  }

  async function deleteRecords(draftKeyInput, identities) {
    const draftKey = assertSafeToken(
      requireNonBlankString(draftKeyInput, 'draftKey'),
      'draftKey',
    );
    const requested = Array.isArray(identities)
      ? identities.filter(identity => typeof identity === 'string' && identity.trim() !== '')
      : [];
    if (requested.length === 0) return { count: 0 };
    return withSession(driver, configuration, async session => {
      const result = await executeWrite(
        session,
        [
          'UNWIND $identities AS identity',
          `MATCH (semantic:${DRAFT_SEMANTIC_BASE_LABEL} {draftKey: $draftKey, identity: identity})`,
          'DETACH DELETE semantic',
          'RETURN count(*) AS count',
        ].join('\n'),
        { draftKey, identities: requested },
      );
      return { count: resultCount(result, requested.length) };
    });
  }

  async function readState(draftKeyInput) {
    const draftKey = assertSafeToken(
      requireNonBlankString(draftKeyInput, 'draftKey'),
      'draftKey',
    );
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

  async function writeState(draftKeyInput, input = {}) {
    const draftKey = assertSafeToken(
      requireNonBlankString(draftKeyInput, 'draftKey'),
      'draftKey',
    );
    const draftRevision = input.draftRevision === undefined || input.draftRevision === null
      ? null
      : String(input.draftRevision);
    if (draftRevision === null) {
      throw categoryError('DRAFT_SEMANTIC_STATE_INVALID', 'draftRevision');
    }
    const profileKey = input.profileKey === undefined || input.profileKey === null
      ? null
      : String(input.profileKey);
    const updatedAt = input.updatedAt === undefined || input.updatedAt === null
      ? new Date().toISOString()
      : String(input.updatedAt);
    return withSession(driver, configuration, async session => {
      const result = await executeWrite(
        session,
        [
          `MERGE (state:${DRAFT_SEMANTIC_STATE_LABEL} {draftKey: $draftKey})`,
          'SET state.draftRevision = $draftRevision, state.profileKey = $profileKey, state.updatedAt = $updatedAt',
          'RETURN count(state) AS count',
        ].join('\n'),
        { draftKey, draftRevision, profileKey, updatedAt },
      );
      return { count: resultCount(result, 1) };
    });
  }

  async function deleteDraft(draftKeyInput) {
    const draftKey = assertSafeToken(
      requireNonBlankString(draftKeyInput, 'draftKey'),
      'draftKey',
    );
    return withSession(driver, configuration, async session => {
      const result = await executeWrite(
        session,
        [
          `MATCH (semantic:${DRAFT_SEMANTIC_BASE_LABEL} {draftKey: $draftKey})`,
          'DETACH DELETE semantic',
          'RETURN count(*) AS count',
        ].join('\n'),
        { draftKey },
      );
      await executeWrite(
        session,
        [
          `MATCH (semantic:${DRAFT_SEMANTIC_STATE_LABEL} {draftKey: $draftKey})`,
          'DETACH DELETE semantic',
          'RETURN count(*) AS count',
        ].join('\n'),
        { draftKey },
      );
      return { count: resultCount(result, 0) };
    });
  }

  return Object.freeze({
    ensureIndexes,
    readRecords,
    upsertRecords,
    deleteRecords,
    readState,
    writeState,
    deleteDraft,
  });
}

function createQeaDraftSemanticIndex(dependencies = {}) {
  if (!dependencies || typeof dependencies !== 'object') {
    throw new TypeError('dependencies object is required');
  }
  let configurationResolved = false;
  let resolvedConfiguration = null;
  let cachedStore = null;
  let cachedProvider = null;
  let providerError = null;

  async function resolveConfigurationOnce() {
    if (configurationResolved) return resolvedConfiguration;
    configurationResolved = true;
    if (dependencies.configuration !== undefined) {
      resolvedConfiguration = dependencies.configuration
        && typeof dependencies.configuration === 'object'
        && dependencies.configuration.configuration
        ? dependencies.configuration.configuration
        : dependencies.configuration;
      return resolvedConfiguration;
    }
    if (typeof dependencies.resolveConfiguration === 'function') {
      const evidence = await dependencies.resolveConfiguration();
      resolvedConfiguration = evidence && typeof evidence === 'object' && evidence.configuration
        ? evidence.configuration
        : evidence;
      return resolvedConfiguration;
    }
    resolvedConfiguration = null;
    return null;
  }

  function resolveStore(configuration) {
    if (cachedStore) return cachedStore;
    if (dependencies.store) {
      cachedStore = dependencies.store;
      return cachedStore;
    }
    if (dependencies.driver) {
      cachedStore = createQeaDraftSemanticNeo4jStore({
        driver: dependencies.driver,
        configuration,
      });
      return cachedStore;
    }
    throw categoryError('DRAFT_SEMANTIC_STORE_REQUIRED', 'driver');
  }

  async function resolveEmbeddingProvider(configuration) {
    if (cachedProvider) return cachedProvider;
    if (dependencies.embeddingProvider) {
      const supplied = dependencies.embeddingProvider;
      cachedProvider = typeof supplied === 'function' ? { embed: supplied } : supplied;
      return cachedProvider;
    }
    if (typeof dependencies.createEmbeddingProvider === 'function') {
      try {
        cachedProvider = await dependencies.createEmbeddingProvider(configuration);
      } catch (error) {
        providerError = error;
        cachedProvider = null;
      }
      return cachedProvider;
    }
    if (!configuration) return null;
    try {
      cachedProvider = createLiveEmbeddingProviderClient({
        configuration,
        transport: dependencies.transport || defaultFetchTransport(),
      });
    } catch (error) {
      providerError = error;
      cachedProvider = null;
    }
    return cachedProvider;
  }

  async function sync(options = {}) {
    if (typeof options === 'string') options = { qeaPath: options };
    if (!options || typeof options !== 'object') options = {};
    const qeaPath = requireNonBlankString(options.qeaPath, 'qeaPath');
    const absoluteQeaPath = path.resolve(qeaPath);
    const draftKey = options.draftKey
      ? assertSafeToken(String(options.draftKey), 'draftKey')
      : computeDraftKey(absoluteQeaPath);
    const configuration = await resolveConfigurationOnce();
    const profile = requireEmbeddingProfile(
      options.profile || dependencies.profile || configuration,
    );
    const profileKey = buildProfileKey(profile);
    const indexedRevision = options.draftRevision === undefined || options.draftRevision === null
      ? null
      : String(options.draftRevision);
    const updatedAt = typeof dependencies.now === 'function'
      ? dependencies.now()
      : new Date().toISOString();
    const typeMapping = options.typeMapping || dependencies.typeMapping;
    const reader = dependencies.readDraft || readDraftDocument;
    const snapshot = reader(absoluteQeaPath, typeMapping ? { typeMapping } : {});
    const document = snapshot && snapshot.document ? snapshot.document : snapshot;
    const collected = collectDraftSemanticRecords(document, { profileKey });
    const candidates = collected.records;
    const currentIdentities = new Set(candidates.map(record => record.identity));
    const store = resolveStore(configuration);

    let existingRecords;
    try {
      await store.ensureIndexes({ draftKey, dimensions: profile.dimensions });
      existingRecords = await store.readRecords(draftKey);
    } catch (error) {
      return buildSyncResult({
        status: 'degraded',
        draftKey,
        qeaPath: absoluteQeaPath,
        profile,
        profileKey,
        indexedRevision,
        candidates,
        skipped: collected.skipped,
        embedded: 0,
        unchanged: 0,
        removed: 0,
        failures: [],
        embeddingCalls: 0,
        embeddingUnavailable: false,
        unindexed: candidates.map(candidate => Object.freeze({
          identity: candidate.identity,
          channel: candidate.channel,
          id: candidate.id,
          category: error && error.category ? error.category : 'DRAFT_SEMANTIC_STORE_FAILED',
        })),
        removedIdentities: [],
        error,
      });
    }

    const existingByIdentity = new Map();
    for (const existing of existingRecords) {
      if (existing && typeof existing.identity === 'string') {
        existingByIdentity.set(existing.identity, existing);
      }
    }

    const force = options.force === true;
    const unchanged = [];
    const pending = [];
    for (const candidate of candidates) {
      const existing = existingByIdentity.get(candidate.identity);
      if (!force && isReusableRecord(existing, candidate, profile)) {
        unchanged.push(candidate);
      } else {
        pending.push(candidate);
      }
    }

    const embeddedRecords = [];
    const failures = [];
    let embeddingCalls = 0;
    let embeddingUnavailable = false;
    if (pending.length > 0) {
      let provider = null;
      try {
        provider = await resolveEmbeddingProvider(configuration);
      } catch (error) {
        providerError = error;
        provider = null;
      }
      if (!provider || typeof provider.embed !== 'function') {
        embeddingUnavailable = true;
        const category = (providerError && providerError.category)
          || 'DRAFT_SEMANTIC_EMBEDDING_UNAVAILABLE';
        for (const candidate of pending) {
          failures.push(Object.freeze({
            identity: candidate.identity,
            channel: candidate.channel,
            id: candidate.id,
            category,
          }));
        }
      } else {
        for (const candidate of pending) {
          try {
            embeddingCalls += 1;
            const vector = await provider.embed(candidate.embeddingText);
            if (!isValidVector(vector, profile.dimensions)) {
              throw categoryError('DRAFT_SEMANTIC_EMBEDDING_INVALID', 'vector');
            }
            embeddedRecords.push(buildDraftNodeRecord(candidate, {
              draftKey,
              profile,
              vector,
              indexedRevision,
              updatedAt,
            }));
          } catch (error) {
            failures.push(Object.freeze({
              identity: candidate.identity,
              channel: candidate.channel,
              id: candidate.id,
              category: error && error.category
                ? error.category
                : 'DRAFT_SEMANTIC_EMBEDDING_FAILED',
            }));
          }
        }
      }
    }

    let operationError = null;
    let embedded = 0;
    if (embeddedRecords.length > 0) {
      try {
        await store.upsertRecords(draftKey, embeddedRecords);
        embedded = embeddedRecords.length;
      } catch (error) {
        operationError = operationError || error;
      }
    }

    const staleIdentities = existingRecords
      .map(existing => existing && existing.identity)
      .filter(identity => (
        typeof identity === 'string'
        && identity.trim() !== ''
        && !currentIdentities.has(identity)
      ));
    let removed = 0;
    if (staleIdentities.length > 0) {
      try {
        await store.deleteRecords(draftKey, staleIdentities);
        removed = staleIdentities.length;
      } catch (error) {
        operationError = operationError || error;
      }
    }

    let stateWriteError = null;
    let stateWritten = false;
    if (
      failures.length === 0
      && !operationError
      && indexedRevision !== null
      && typeof store.writeState === 'function'
    ) {
      try {
        await store.writeState(draftKey, {
          draftRevision: indexedRevision,
          profileKey,
          updatedAt,
        });
        stateWritten = true;
      } catch (error) {
        stateWriteError = error;
      }
    }
    const status = failures.length === 0 && !operationError && !stateWriteError ? 'passed' : 'degraded';
    return buildSyncResult({
      status,
      draftKey,
      qeaPath: absoluteQeaPath,
      profile,
      profileKey,
      indexedRevision,
      candidates,
      skipped: collected.skipped,
      embedded,
      unchanged: unchanged.length,
      removed,
      failures,
      embeddingCalls,
      embeddingUnavailable,
      unindexed: failures,
      removedIdentities: staleIdentities,
      error: operationError || stateWriteError,
      stateWritten,
    });
  }

  async function deleteDraft(options = {}) {
    if (typeof options === 'string') options = { qeaPath: options };
    if (!options || typeof options !== 'object') options = {};
    const qeaPath = requireNonBlankString(options.qeaPath, 'qeaPath');
    const draftKey = options.draftKey
      ? assertSafeToken(String(options.draftKey), 'draftKey')
      : computeDraftKey(path.resolve(qeaPath));
    const configuration = await resolveConfigurationOnce();
    const store = resolveStore(configuration);
    const result = await store.deleteDraft(draftKey);
    return Object.freeze({
      status: 'passed',
      draftKey,
      removed: result && Number.isFinite(Number(result.count)) ? Number(result.count) : 0,
    });
  }

  return Object.freeze({
    sync,
    deleteDraft,
    resolveTargets(draftKey, inputOptions = {}) {
      const resolvedDraftKey = draftKey
        ? assertSafeToken(String(draftKey), 'draftKey')
        : computeDraftKey(inputOptions.qeaPath);
      return resolveDraftIndexTargets(resolvedDraftKey);
    },
  });
}

function isReusableRecord(existing, candidate, profile) {
  if (!existing || typeof existing !== 'object') return false;
  if (existing.contentHash !== candidate.contentHash) return false;
  if (existing.channel !== candidate.channel) return false;
  if (!Array.isArray(existing.vector) || existing.vector.length !== profile.dimensions) return false;
  if (toNumber(existing.dimensions) !== profile.dimensions) return false;
  if (existing.provider !== profile.provider) return false;
  if (existing.model !== profile.model) return false;
  if (String(existing.qualificationVersion || '') !== profile.version) return false;
  return true;
}

function isValidVector(vector, dimensions) {
  return Array.isArray(vector)
    && vector.length === dimensions
    && vector.every(value => typeof value === 'number' && Number.isFinite(value));
}

function buildSyncResult(input) {
  return Object.freeze({
    status: input.status,
    draftKey: input.draftKey,
    qeaPath: input.qeaPath,
    profileKey: input.profileKey,
    profile: Object.freeze({
      provider: input.profile.provider,
      model: input.profile.model,
      dimensions: input.profile.dimensions,
      qualificationVersion: input.profile.version,
    }),
    draftRevision: input.indexedRevision,
    counts: Object.freeze({
      workingModel: input.candidates.length,
      embedded: input.embedded,
      unchanged: input.unchanged,
      removed: input.removed,
      failed: input.failures.length,
      skippedCanonical: input.skipped.length,
      embeddingCalls: input.embeddingCalls,
    }),
    embeddingUnavailable: input.embeddingUnavailable === true,
    stateWritten: input.stateWritten === true,
    unindexed: Object.freeze([...input.unindexed]),
    removedIdentities: Object.freeze([...input.removedIdentities]),
    error: input.error ? errorSummary(input.error) : null,
  });
}

function errorSummary(error) {
  return Object.freeze({
    category: error && error.category ? error.category : 'DRAFT_SEMANTIC_INDEX_FAILED',
    message: error && typeof error.message === 'string' ? error.message : String(error),
  });
}

function buildDraftQueryEmbeddingInput(intent, options = {}) {
  const supplied = options && typeof options === 'object' ? options : {};
  const configuration = supplied.configuration && typeof supplied.configuration === 'object'
    ? (supplied.configuration.configuration || supplied.configuration)
    : {};
  const instruction = firstNonBlankPreservingWhitespace(
    supplied.embeddingQueryInstruction,
    supplied.queryInstruction,
    configuration.embeddingQueryInstruction,
  );
  return composeQueryEmbeddingInput(intent, instruction);
}

async function syncQeaDraftSemanticIndex(options = {}) {
  const qeaPath = requireNonBlankString(options.qeaPath, 'qeaPath');
  const repositoryRoot = options.repositoryRoot || options.workspaceRoot || process.cwd();
  let configuration = options.configuration;
  if (!configuration) {
    const evidence = await resolveApprovedLiveConfiguration({
      repositoryRoot,
      useCase: 'production-semantic-query',
    });
    configuration = evidence && evidence.configuration ? evidence.configuration : evidence;
  } else if (configuration && typeof configuration === 'object' && configuration.configuration) {
    configuration = configuration.configuration;
  }
  const ownsDriver = !options.driver;
  const neo4j = options.neo4jDriverModule || require('neo4j-driver');
  const driver = options.driver || neo4j.driver(
    configuration.neo4jDatabaseUrl,
    neo4j.auth.basic(
      configuration.neo4jDatabaseUsername,
      configuration.neo4jDatabasePassword,
    ),
  );
  const embeddingProvider = options.embeddingProvider || createLiveEmbeddingProviderClient({
    configuration,
    transport: options.transport || defaultFetchTransport(),
  });
  const index = createQeaDraftSemanticIndex({
    driver,
    configuration,
    embeddingProvider,
    profile: options.profile || configuration,
    resolveConfiguration: options.resolveConfiguration,
    readDraft: options.readDraft,
    now: options.now,
    typeMapping: options.typeMapping,
  });
  try {
    return await index.sync(options);
  } finally {
    if (ownsDriver && driver && typeof driver.close === 'function') {
      try {
        await driver.close();
      } catch { /* ignore */ }
    }
  }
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

function executeWrite(session, query, parameters) {
  if (typeof session.executeWrite === 'function') {
    return session.executeWrite(transaction => transaction.run(query, parameters));
  }
  return session.run(query, parameters);
}

function executeRead(session, query, parameters) {
  if (typeof session.executeRead === 'function') {
    return session.executeRead(transaction => transaction.run(query, parameters));
  }
  return session.run(query, parameters);
}

function resultRecord(record) {
  if (record && typeof record.get === 'function') {
    return record.get('record');
  }
  return record && record.record ? record.record : record;
}

function recordValue(record, key) {
  if (record && typeof record.get === 'function') return record.get(key);
  return record ? record[key] : undefined;
}

function resultCount(result, fallback) {
  const record = result && Array.isArray(result.records) ? result.records[0] : null;
  let value;
  if (record && typeof record.get === 'function') {
    value = record.get('count');
  } else if (record && record.count !== undefined) {
    value = record.count;
  }
  const numeric = toNumber(value);
  return typeof numeric === 'number' && Number.isFinite(numeric) ? numeric : fallback;
}

function normalizeStoredRecord(record) {
  if (!record || typeof record !== 'object') return record;
  const normalized = { ...record };
  if (normalized.dimensions !== undefined) {
    normalized.dimensions = toNumber(normalized.dimensions);
  }
  if (Array.isArray(normalized.vector)) {
    normalized.vector = [...normalized.vector];
  }
  return Object.freeze(normalized);
}

function cloneRecord(record) {
  return Object.freeze({
    ...record,
    ...(Array.isArray(record && record.vector)
      ? { vector: Object.freeze([...record.vector]) }
      : {}),
  });
}

module.exports = {
  DRAFT_SEMANTIC_BASE_LABEL,
  DRAFT_SEMANTIC_STATE_LABEL,
  DRAFT_SEMANTIC_NAMESPACE_PREFIX,
  DRAFT_SEMANTIC_SCHEMA_VERSION,
  DRAFT_CHANNELS,
  WORKING_MODEL_PROVENANCE,
  DEFAULT_EMBEDDING_DIMENSIONS,
  computeDraftKey,
  normalizeEmbeddingProfile,
  requireEmbeddingProfile,
  buildProfileKey,
  computeContentHash,
  resolveDraftIndexTargets,
  collectDraftSemanticRecords,
  buildDraftSemanticRecords: collectDraftSemanticRecords,
  createQeaDraftSemanticNeo4jStore,
  createQeaDraftSemanticIndex,
  syncQeaDraftSemanticIndex,
  buildDraftQueryEmbeddingInput,
};
