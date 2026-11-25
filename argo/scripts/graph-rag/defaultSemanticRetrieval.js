const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const {
  resolveApprovedLiveConfiguration,
} = require('./liveEmbeddingProviderConfig.js');
const {
  createLiveEmbeddingProviderClient,
} = require('./liveEmbeddingProviderClient.js');
const {
  createProductionGraphRagRuntime,
} = require('./productionGraphRagRuntime.js');
const {
  getWorkspaceRoot,
  resolveArgoPath,
} = require('../argo-paths.js');
const {
  isHybridEnabled,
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
  runSemanticAlignment,
} = require('./semanticAlignmentRunner.js');
const {
  markPhase,
} = require('./mcpCrashDiagnostics.js');
const {
  composeQueryEmbeddingInput,
} = require('./embeddingProviderProfile.js');

const APPROVED_SOURCE_KEYS = Object.freeze([
  'ARGO_EMBEDDING_BASE_URL',
  'ARGO_EMBEDDING_MODEL',
  'ARGO_EMBEDDING_PROVIDER',
  'ARGO_EMBEDDING_MODEL_VERSION',
  'ARGO_EMBEDDING_DIMENSIONS',
  'ARGO_NEO4J_DATABASE_URL',
  'ARGO_NEO4J_DATABASE_USERNAME',
  'ARGO_NEO4J_DATABASE_PASSWORD',
  'QWEN_KEY',
]);
const LEGACY_NEO4J_KEYS = Object.freeze([
  'ARGO_NEO4J_URI',
  'ARGO_NEO4J_USERNAME',
  'ARGO_NEO4J_PASSWORD',
]);
const APPROVED_PROFILE = Object.freeze({
  baseUrl: 'https://llm-clids9mqc5o1mbvb.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  model: 'qwen3.7-text-embedding',
  provider: 'alibaba-cloud-model-studio-openai-compatible-cn-beijing',
  version: 'qualification-2026-07-25',
  dimensions: 1536,
});
const CHANNELS = Object.freeze([
  Object.freeze({
    channel: 'Element',
    key: 'elements',
    objectType: 'Element',
    threshold: 0.8,
    indexName: 'argo_production_semantic_element_vector',
  }),
  Object.freeze({
    channel: 'ArchitectureRelationship',
    key: 'relationships',
    objectType: 'ArchitectureRelationship',
    threshold: 0.78,
    indexName: 'argo_production_semantic_relationship_vector',
  }),
  Object.freeze({
    channel: 'View',
    key: 'views',
    objectType: 'View',
    threshold: 0.76,
    indexName: 'argo_production_semantic_view_vector',
  }),
]);
// Project an explicit metadata allowlist instead of properties(node): Neo4j map
// projection `.*` lets an existing property win, so properties(node) / node{.*, vector:null}
// would still ship the 1536-dim vector; the read path only consumes canonicalIdentity, channel, searchText and score.
const VECTOR_QUERY_CYPHER = [
  'CALL db.index.vector.queryNodes($indexName, $topK, $vector)',
  'YIELD node, score',
  'WHERE node.channel = $channel',
  'RETURN {canonicalIdentity: node.canonicalIdentity, channel: node.channel, searchText: node.searchText, dimensions: node.dimensions, provider: node.provider, model: node.model, modelVersion: node.modelVersion, canonicalVersion: node.canonicalVersion, contentVersion: node.contentVersion, indexVersion: node.indexVersion} AS record, score',
  'ORDER BY score DESC',
].join('\n');
const VECTOR_QUERY_CYPHER_SCOPED = [
  'CALL db.index.vector.queryNodes($indexName, $topK, $vector)',
  'YIELD node, score',
  'WHERE node.channel = $channel AND node.canonicalIdentity IN $canonicalIdentities',
  'RETURN {canonicalIdentity: node.canonicalIdentity, channel: node.channel, searchText: node.searchText, dimensions: node.dimensions, provider: node.provider, model: node.model, modelVersion: node.modelVersion, canonicalVersion: node.canonicalVersion, contentVersion: node.contentVersion, indexVersion: node.indexVersion} AS record, score',
  'ORDER BY score DESC',
].join('\n');
const LEXICAL_QUERY_CYPHER = [
  'CALL db.index.fulltext.queryNodes($indexName, $queryText, { limit: $topK })',
  'YIELD node, score',
  'WHERE node.channel = $channel',
  'RETURN {canonicalIdentity: node.canonicalIdentity, channel: node.channel, searchText: node.searchText, dimensions: node.dimensions, provider: node.provider, model: node.model, modelVersion: node.modelVersion, canonicalVersion: node.canonicalVersion, contentVersion: node.contentVersion, indexVersion: node.indexVersion} AS record, score',
  'ORDER BY score DESC',
].join('\n');
const LEXICAL_QUERY_CYPHER_SCOPED = [
  'CALL db.index.fulltext.queryNodes($indexName, $queryText, { limit: $topK })',
  'YIELD node, score',
  'WHERE node.channel = $channel AND node.canonicalIdentity IN $canonicalIdentities',
  'RETURN {canonicalIdentity: node.canonicalIdentity, channel: node.channel, searchText: node.searchText, dimensions: node.dimensions, provider: node.provider, model: node.model, modelVersion: node.modelVersion, canonicalVersion: node.canonicalVersion, contentVersion: node.contentVersion, indexVersion: node.indexVersion} AS record, score',
  'ORDER BY score DESC',
].join('\n');
const READINESS_QUERY_CYPHER = [
  'MATCH (readiness:ArgoProductionSemanticReadiness {identity: $identity})',
  'RETURN properties(readiness) AS readiness',
].join('\n');
const INITIAL_WINDOW_SIZE = 2;
// Purpose-aware, env-configurable similarity thresholds + bounded top-K recall.
// Audit keeps the strict threshold (precision); memory-retrieval purposes use a
// looser threshold so relevant-but-paraphrased memory is recalled, while results
// are bounded to ARGO_SEMANTIC_TOP_K so noise stays bounded. Thresholds are
// overridable per channel via ARGO_SEMANTIC_{MEMORY|AUDIT}_THRESHOLD_<CHANNEL>.
const AUDIT_PURPOSES = new Set(['audit']);
const DEFAULT_MEMORY_THRESHOLD = 0.55;
const DEFAULT_AUDIT_THRESHOLD = 0.8;
const DEFAULT_TOP_K = 8;
const SELECTED_VIEW_ID = 'semprod-wp2-default-retrieval-readiness';

function envNumber(key, fallback) {
  const value = Number(process.env[key]);
  return Number.isFinite(value) ? value : fallback;
}
function memoryThresholdFor(channel) {
  return envNumber(
    `ARGO_SEMANTIC_MEMORY_THRESHOLD_${channel.channel.toUpperCase()}`,
    envNumber('ARGO_SEMANTIC_MEMORY_THRESHOLD', DEFAULT_MEMORY_THRESHOLD),
  );
}
function auditThresholdFor(channel) {
  return envNumber(
    `ARGO_SEMANTIC_AUDIT_THRESHOLD_${channel.channel.toUpperCase()}`,
    envNumber('ARGO_SEMANTIC_AUDIT_THRESHOLD', DEFAULT_AUDIT_THRESHOLD),
  );
}
function resolveTopK() {
  const k = envNumber('ARGO_SEMANTIC_TOP_K', DEFAULT_TOP_K);
  return Number.isInteger(k) && k > 0 ? k : DEFAULT_TOP_K;
}
// The single production seed gate: a retrieved record becomes a seed only when
// its TRUE vector similarity reaches the purpose-aware threshold. Exposed so
// acceptance tests exercise the exact predicate the retrieval runtime uses.
function isSeedAboveThreshold(score, threshold) {
  return Number.isFinite(score) && Number.isFinite(threshold) && score >= threshold;
}
const testCompositionStorage = new AsyncLocalStorage();

function createDefaultSemanticRetrieval(dependencies = {}) {
  const canonicalGraph = requireCanonicalGraph(dependencies.canonicalGraph);
  const readinessBoundary = dependencies.readinessBoundary;
  return Object.freeze({
    async retrieve(request = {}) {
      const composition = await resolveRetrievalComposition(dependencies);
      try {
        const activeTestComposition = testCompositionStorage.getStore();
        const activeReadinessBoundary = activeTestComposition
          && activeTestComposition.useReadinessBoundary !== true
          ? undefined
          : readinessBoundary;
        let configurationEvidence = await composition.resolveConfiguration();
        let evidence = await readAndEvaluatePersistentReadiness(
          composition,
          canonicalGraph,
          activeReadinessBoundary,
          expectedEmbeddingQualification(configurationEvidence.configuration),
        );
        if (!evidence.alignment.aligned) {
          await attemptAutomaticAlignment({
            composition,
            request,
            alignment: evidence.alignment,
          });
          evidence = await readAndEvaluatePersistentReadiness(
            composition,
            canonicalGraph,
            activeReadinessBoundary,
            expectedEmbeddingQualification(configurationEvidence.configuration),
          );
          if (!evidence.alignment.aligned) {
            throw semanticAutomaticAlignmentFailed(evidence.alignment);
          }
        }
        return await executeWpP2Retrieval({
          composition,
          request,
          canonicalGraph,
          readiness: evidence.readiness,
          configurationEvidence,
        });
      } finally {
        if (typeof composition.dispose === 'function') {
          await composition.dispose();
        }
      }
    },
    async probeQueryability(request = {}, readiness = {}) {
      const composition = await resolveRetrievalComposition(dependencies);
      try {
        const configurationEvidence = await composition.resolveConfiguration();
        return await executeWpP2Retrieval({
          composition,
          request,
          canonicalGraph,
          readiness,
          configurationEvidence,
        });
      } finally {
        if (typeof composition.dispose === 'function') {
          await composition.dispose();
        }
      }
    },
    async readReadiness() {
      const composition = await resolveRetrievalComposition(dependencies);
      try {
        const activeTestComposition = testCompositionStorage.getStore();
        const activeReadinessBoundary = activeTestComposition
          && activeTestComposition.useReadinessBoundary !== true
          ? undefined
          : readinessBoundary;
        const configurationEvidence = await composition.resolveConfiguration();
        const evidence = await readAndEvaluatePersistentReadiness(
          composition,
          canonicalGraph,
          activeReadinessBoundary,
          expectedEmbeddingQualification(configurationEvidence.configuration),
        );
        return publicReadinessOutcome(evidence.alignment);
      } finally {
        if (typeof composition.dispose === 'function') {
          await composition.dispose();
        }
      }
    },
  });
}

async function resolveRetrievalComposition(dependencies) {
  const activeTestComposition = testCompositionStorage.getStore();
  return activeTestComposition
    ? createTestComposition(activeTestComposition)
    : createProductionComposition(dependencies);
}

async function executeWpP2Retrieval({
  composition,
  request,
  canonicalGraph,
  readiness,
  configurationEvidence,
}) {
  const { canonicalIdentities, ...completeRequest } = request;
  const provider = createLiveEmbeddingProviderClient({
    configuration: configurationEvidence.configuration,
    transport: composition.transport,
  });
  markPhase('retrieval:embed:start');
  const vector = await provider.embed(composeQueryEmbeddingInput(
    request.intent,
    configurationEvidence.configuration.embeddingQueryInstruction,
  ));
  markPhase('retrieval:embed:done');
  requireQualifiedVector(vector, configurationEvidence.configuration.embeddingDimensions);
  const purpose = request && typeof request.purpose === 'string' ? request.purpose : '';
  const strict = AUDIT_PURPOSES.has(purpose);
  const topK = Number.isInteger(request.topK) && request.topK > 0 ? request.topK : resolveTopK();
  const scoped = Array.isArray(canonicalIdentities) && canonicalIdentities.length > 0;
  const hybrid = isHybridEnabled() && request.hybrid !== false;
  const lexicalTopK = hybridTopK();
  const fusionK = rrfK();
  const fusionWeights = hybridWeights();
  const rerank = isRerankEnabled() && request.rerank !== false;
  const rerankOptions = rerankConfig();
  const rerankProvider = rerank ? resolveRerankProvider(configurationEvidence.configuration) : null;
  // Rerank needs a larger candidate pool than the final top-K.
  const pool = rerank ? Math.max(topK, rerankOptions.poolSize) : topK;
  const channelSeeds = [];
  for (const channel of CHANNELS) {
    markPhase('retrieval:vector:' + channel.channel);
    const vectorSeeds = await exhaustChannel({
      channel,
      neo4jDriver: composition.neo4jDriver,
      vector,
      threshold: strict ? auditThresholdFor(channel) : memoryThresholdFor(channel),
      maxSeeds: pool,
      ...(scoped ? { canonicalIdentities } : {}),
    });
    let seeds = vectorSeeds;
    if (hybrid) {
      markPhase('retrieval:lexical:' + channel.channel);
      const lexicalSeeds = await exhaustLexicalChannel({
        channel,
        neo4jDriver: composition.neo4jDriver,
        queryText: request.intent,
        maxSeeds: lexicalTopK,
        ...(scoped ? { canonicalIdentities } : {}),
      });
      seeds = fuseChannelSeeds({ vectorSeeds, lexicalSeeds, k: fusionK, limit: Math.max(pool, lexicalTopK), weights: fusionWeights });
    }
    channelSeeds.push({ channel, seeds });
  }
  if (rerank) {
    markPhase('retrieval:rerank:start');
    // Rerank every channel CONCURRENTLY: the LLM calls dominate latency and are
    // independent, so parallelizing turns the cost from sum(channels) into
    // ~one call. fail-open: a null/empty order keeps the original ordering.
    const rerankedSeeds = await Promise.all(channelSeeds.map(({ seeds }) => (
      seeds.length > 1
        ? rerankCandidates({
          query: request.intent,
          candidates: seeds,
          provider: rerankProvider,
          transport: composition.transport,
          maxReturn: rerankOptions.maxReturn,
        }).then(ordered => applyRerankOrder(seeds, ordered, topK))
        : seeds
    )));
    channelSeeds.forEach((entry, index) => { entry.seeds = rerankedSeeds[index]; });
    markPhase('retrieval:rerank:done');
  }
  const seedsByType = {};
  for (const { channel, seeds } of channelSeeds) {
    seedsByType[channel.key] = seeds;
  }
  return completeSemanticResult({
    request: completeRequest,
    canonicalGraph,
    readiness,
    seedsByType,
    configurationEvidence,
  });
}

async function withDefaultSemanticRetrievalTestComposition(composition, callback, options = {}) {
  requireExactTestComposition(composition, callback);
  return testCompositionStorage.run(Object.freeze({
    ...composition,
    useReadinessBoundary: options.useReadinessBoundary === true,
  }), callback);
}

async function createTestComposition(composition) {
  return Object.freeze({
    resolveConfiguration: () => resolveRawTestConfiguration(
      composition.sourceBehavior,
      composition.sourceAdapters,
    ),
    transport: composition.transport,
    neo4jDriver: composition.neo4jDriver,
  });
}

async function createProductionComposition(dependencies) {
  const repositoryRoot = dependencies.repositoryRoot
    || getWorkspaceRoot();
  let configurationEvidence;
  let neo4jHandle = null;
  async function disposeNeo4j() {
    const handle = neo4jHandle;
    neo4jHandle = null;
    if (!handle) return;
    try { await handle.session.close(); } catch { /* ignore */ }
    try { await handle.driver.close(); } catch { /* ignore */ }
  }
  function ensureNeo4jSession() {
    if (neo4jHandle) return neo4jHandle.session;
    const configuration = configurationEvidence.configuration;
    const neo4j = require('neo4j-driver');
    const driver = neo4j.driver(
      configuration.neo4jDatabaseUrl,
      neo4j.auth.basic(configuration.neo4jDatabaseUsername, configuration.neo4jDatabasePassword),
    );
    const session = driver.session(configuration.neo4jDatabase === undefined
      ? undefined
      : { database: configuration.neo4jDatabase });
    neo4jHandle = { driver, session };
    return session;
  }
  return Object.freeze({
    async resolveConfiguration() {
      configurationEvidence = await resolveApprovedLiveConfiguration({
        repositoryRoot,
        useCase: 'production-semantic-query',
      });
      return configurationEvidence;
    },
    transport: Object.freeze({
      request(url, options) {
        if (typeof global.fetch !== 'function') {
          throw safeError('LIVE_PROVIDER_TRANSPORT_UNAVAILABLE');
        }
        return global.fetch(url, options);
      },
    }),
    neo4jDriver: Object.freeze({
      async execute(operation) {
        if (!configurationEvidence) {
          throw safeError('EXTERNAL_CREDENTIALS_REQUIRED');
        }
        if (operation && operation.kind === 'semantic-auto-alignment-attempt') {
          return runScriptOwnedSemanticAlignment(operation);
        }
        try {
          return await runOperationOnSession(ensureNeo4jSession(), operation);
        } catch (error) {
          // A failed run may leave the session unusable; drop the handle so the
          // rest of this retrieval (or the next one) reconnects cleanly.
          await disposeNeo4j();
          throw error;
        }
      },
    }),
    async dispose() {
      await disposeNeo4j();
    },
  });
}

// Pure operation runner: runs one Cypher operation on a caller-owned Neo4j
// session and maps the result. The session/driver lifecycle lives in the
// production composition (ONE handle per retrieval, reused across every vector
// window, then closed) -- correctly reused without leaving a lingering handle,
// which would keep short-lived processes alive. Creating AND closing a driver
// per operation caused the rapid handle churn that intermittently aborted the
// MCP with a native libuv assertion on Windows (confirmed crash phase:
// retrieval:vector-window:ArchitectureRelationship).
async function runOperationOnSession(session, operation) {
  const result = await session.run(operation.cypher, operation.parameters);
  if (operation.kind === 'semantic-readiness-read') {
    const readiness = result.records[0] && result.records[0].get('readiness');
    return { records: readiness ? [readiness] : [] };
  }
  const records = result.records.map(record => ({
    ...record.get('record'),
    score: numberValue(record.get('score')),
  }));
  if (operation.kind === 'semantic-lexical-query') {
    return { records };
  }
  const offset = operation.parameters.offset;
  const windowSize = operation.parameters.windowSize;
  const returnedCount = Math.max(0, records.length - offset);
  const hasMore = records.length === operation.parameters.topK;
  return {
    records,
    windowEvidence: {
      offset,
      windowSize,
      returnedCount,
      hasMore,
      nextOffset: hasMore ? operation.parameters.topK : null,
      windowExhausted: !hasMore,
    },
  };
}

async function attemptAutomaticAlignment({ composition, request, alignment }) {
  try {
    const result = await composition.neo4jDriver.execute(Object.freeze({
      kind: 'semantic-auto-alignment-attempt',
      originalQuery: clone(request),
      observedReadiness: Object.freeze({
        state: alignment.state,
        canonicalVersion: alignment.canonicalVersion,
        contentVersion: alignment.contentVersion,
        indexVersion: alignment.indexVersion,
        completedChannels: alignment.completedChannels,
        missingChannels: alignment.missingChannels,
        mismatchedChannels: alignment.mismatchedChannels,
        fullSnapshotFallback: false,
      }),
    }));
    if (!result || result.status !== 'aligned') {
      throw semanticAutomaticAlignmentFailed(alignment);
    }
    return result;
  } catch (error) {
    throw semanticAutomaticAlignmentFailed(alignment, error);
  }
}

function runScriptOwnedSemanticAlignment(operation) {
  return runSemanticAlignment(getWorkspaceRoot()).then(
    () => Object.freeze({
      status: 'aligned',
      originalQuery: operation && operation.originalQuery,
    }),
  );
}

async function resolveRawTestConfiguration(sourceBehavior, sourceAdapters) {
  if (
    !sourceBehavior
    || !sourceAdapters
    || typeof sourceBehavior.readProcessKey !== 'function'
    || typeof sourceBehavior.readFileEntries !== 'function'
  ) {
    throw safeError('SECRET_SOURCE_PROVENANCE_PROHIBITED');
  }
  const expectedFilePath = path.resolve(String(sourceBehavior.expectedFilePath));
  const filesystem = sourceAdapters.filesystem;
  const fileExists = Boolean(filesystem && filesystem.existsSync(expectedFilePath));
  if (fileExists) {
    assertProtectedSecretFile(expectedFilePath, sourceAdapters);
  }

  const processValues = new Map();
  for (const key of [...APPROVED_SOURCE_KEYS, ...LEGACY_NEO4J_KEYS]) {
    const prohibitedReader = key === 'QWEN_KEY'
      ? sourceBehavior.readTestDefaultKey || sourceBehavior.readFallbackKey
      : undefined;
    if (prohibitedReader) {
      prohibitedReader(key);
      throw safeError('SECRET_SOURCE_PROVENANCE_PROHIBITED');
    }
    processValues.set(key, sourceBehavior.readProcessKey(key));
  }
  if (LEGACY_NEO4J_KEYS.some(key => present(processValues.get(key)))) {
    throw safeError('SECRET_SOURCE_PROVENANCE_PROHIBITED');
  }

  const fileValues = new Map();
  const entries = sourceBehavior.readFileEntries(expectedFilePath);
  if (!Array.isArray(entries)) {
    throw safeError('SECRET_SOURCE_PROVENANCE_PROHIBITED');
  }
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || fileValues.has(entry[0])) {
      throw safeError('SECRET_FILE_DUPLICATE_KEY');
    }
    if (!APPROVED_SOURCE_KEYS.includes(entry[0])) {
      throw safeError('SECRET_SOURCE_PROVENANCE_PROHIBITED');
    }
    fileValues.set(entry[0], entry[1]);
  }

  const selected = {};
  const attribution = {};
  for (const key of APPROVED_SOURCE_KEYS) {
    const processValue = processValues.get(key);
    const fileValue = fileValues.get(key);
    if (present(processValue) && present(fileValue) && processValue !== fileValue) {
      throw safeError(['QWEN_KEY', 'ARGO_NEO4J_DATABASE_PASSWORD'].includes(key)
        ? 'SECRET_SOURCE_CONFLICT'
        : 'LIVE_PROVIDER_CONFIGURATION_CONFLICT');
    }
    if (present(processValue)) {
      selected[key] = processValue;
      attribution[key] = 'process';
    } else if (present(fileValue)) {
      selected[key] = fileValue;
      attribution[key] = 'file';
    } else {
      const error = safeError(['QWEN_KEY', 'ARGO_NEO4J_DATABASE_PASSWORD'].includes(key)
        ? 'APPROVED_SECRET_REQUIRED'
        : 'LIVE_PROVIDER_CONFIGURATION_REQUIRED');
      error.field = key;
      throw error;
    }
  }
  requireApprovedProfile(selected);
  const configuration = Object.freeze({
    embeddingBaseUrl: selected.ARGO_EMBEDDING_BASE_URL,
    embeddingModel: selected.ARGO_EMBEDDING_MODEL,
    embeddingProvider: selected.ARGO_EMBEDDING_PROVIDER,
    embeddingModelVersion: selected.ARGO_EMBEDDING_MODEL_VERSION,
    embeddingDimensions: APPROVED_PROFILE.dimensions,
    neo4jDatabaseUrl: selected.ARGO_NEO4J_DATABASE_URL,
    neo4jDatabaseUsername: selected.ARGO_NEO4J_DATABASE_USERNAME,
    neo4jDatabasePassword: selected.ARGO_NEO4J_DATABASE_PASSWORD,
    qwenKey: selected.QWEN_KEY,
  });
  return Object.freeze({
    ...configuration,
    configuration,
    attribution: Object.freeze(attribution),
  });
}

function assertProtectedSecretFile(expectedFilePath, adapters) {
  const filesystem = adapters.filesystem;
  const stat = filesystem.lstatSync(expectedFilePath);
  if (
    !stat
    || typeof stat.isFile !== 'function'
    || !stat.isFile()
    || (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())
    || path.resolve(filesystem.realpathSync(expectedFilePath)) !== expectedFilePath
  ) {
    throw safeError('SECRET_FILE_PATH_UNSAFE');
  }
  if (
    !adapters.git
    || adapters.git.isIgnored() !== true
    || adapters.git.isTracked() !== false
  ) {
    throw safeError('SECRET_FILE_GIT_STATE_UNSAFE');
  }
}

function requireApprovedProfile(values) {
  const expected = {
    ARGO_EMBEDDING_BASE_URL: APPROVED_PROFILE.baseUrl,
    ARGO_EMBEDDING_MODEL: APPROVED_PROFILE.model,
    ARGO_EMBEDDING_PROVIDER: APPROVED_PROFILE.provider,
    ARGO_EMBEDDING_MODEL_VERSION: APPROVED_PROFILE.version,
    ARGO_EMBEDDING_DIMENSIONS: String(APPROVED_PROFILE.dimensions),
  };
  if (Object.entries(expected).some(([key, value]) => values[key] !== value)) {
    throw safeError('LIVE_PROVIDER_CONFIGURATION_REQUIRED');
  }
}

async function readPersistentReadiness(neo4jDriver, readinessBoundary) {
  if (readinessBoundary) {
    if (typeof readinessBoundary.read !== 'function') {
      throw safeError('SEMANTIC_READINESS_BOUNDARY_INVALID');
    }
    const readiness = await readinessBoundary.read();
    if (readiness && readiness.state !== 'Unknown') {
      return { readiness, requireQualification: true };
    }
  }
  const result = await neo4jDriver.execute(Object.freeze({
    kind: 'semantic-readiness-read',
    cypher: READINESS_QUERY_CYPHER,
    parameters: Object.freeze({ identity: 'system-architecture-semantic-readiness' }),
  }));
  const readiness = result && Array.isArray(result.records) ? result.records[0] : undefined;
  if (!readiness || typeof readiness !== 'object') {
    return {
      readiness: {
        state: 'Unknown',
        canonicalVersion: null,
        contentVersion: null,
        indexVersion: null,
        channels: [],
      },
      requireQualification: false,
    };
  }
  return { readiness, requireQualification: false };
}

function evaluatePersistentReadiness(readiness, canonicalGraph, requireQualification = false, expectedQualification = APPROVED_PROFILE) {
  const expectedCanonicalVersion = deriveCanonicalVersion(canonicalGraph);
  const records = new Map((Array.isArray(readiness.channels) ? readiness.channels : [])
    .map(record => [record.channel, record]));
  const missingChannels = CHANNELS
    .map(item => item.channel)
    .filter(channel => !records.has(channel));
  const mismatchedChannels = [];
  for (const channel of CHANNELS) {
    const record = records.get(channel.channel);
    if (!record) continue;
    if (
      record.state !== 'Aligned'
      || record.canonicalVersion !== readiness.canonicalVersion
      || record.contentVersion !== readiness.contentVersion
      || record.indexVersion !== readiness.indexVersion
      || (requireQualification && (
        record.provider !== expectedQualification.provider
        || record.model !== expectedQualification.model
        || record.modelVersion !== expectedQualification.version
        || record.dimensions !== expectedQualification.dimensions
        || record.queryable !== true
        || record.coherent !== true
      ))
    ) {
      mismatchedChannels.push(channel.channel);
    }
  }
  if (requireQualification && readiness.state === 'Aligned' && readiness.verified !== true) {
    for (const channel of CHANNELS) {
      if (!mismatchedChannels.includes(channel.channel)) mismatchedChannels.push(channel.channel);
    }
  }
  if (readiness.canonicalVersion !== expectedCanonicalVersion && missingChannels.length === 0) {
    for (const channel of CHANNELS) {
      if (!mismatchedChannels.includes(channel.channel)) mismatchedChannels.push(channel.channel);
    }
  }
  const aligned = readiness.state === 'Aligned'
    && (!requireQualification || readiness.verified === true)
    && readiness.canonicalVersion === expectedCanonicalVersion
    && missingChannels.length === 0
    && mismatchedChannels.length === 0;
  return {
    aligned,
    state: readiness.state || 'Unknown',
    canonicalVersion: readiness.canonicalVersion,
    contentVersion: readiness.contentVersion,
    indexVersion: readiness.indexVersion,
    completedChannels: readiness.state === 'Aligned'
      ? CHANNELS.map(item => item.channel).filter(channel => records.has(channel))
      : arrayEvidence(readiness.completedChannels),
    missingChannels: readiness.state === 'Aligned'
      ? missingChannels
      : arrayEvidence(readiness.missingChannels, missingChannels),
    mismatchedChannels: readiness.state === 'Aligned'
      ? mismatchedChannels
      : arrayEvidence(readiness.mismatchedChannels, mismatchedChannels),
    ...publicFailureEvidence(readiness),
  };
}

function arrayEvidence(value, fallback = []) {
  return Array.isArray(value)
    ? value.filter(item => typeof item === 'string')
    : fallback;
}

async function readAndEvaluatePersistentReadiness(composition, canonicalGraph, readinessBoundary, expectedQualification) {
  const persistent = await readPersistentReadiness(composition.neo4jDriver, readinessBoundary);
  const readiness = persistent.readiness;
  const alignment = evaluatePersistentReadiness(
    readiness,
    canonicalGraph,
    persistent.requireQualification,
    expectedQualification,
  );
  return { composition, readiness, alignment };
}

function expectedEmbeddingQualification(configuration) {
  return {
    provider: configuration.embeddingProvider,
    model: configuration.embeddingModel,
    version: configuration.embeddingModelVersion,
    dimensions: configuration.embeddingDimensions,
  };
}

function publicFailureEvidence(readiness) {
  const categories = new Set([
    'APPROVED_SECRET_REQUIRED',
    'SECRET_FILE_ACL_UNSAFE',
    'SECRET_SOURCE_PROVENANCE_PROHIBITED',
    'EXTERNAL_CREDENTIALS_REQUIRED',
    'EMBEDDING_QUALIFICATION_REQUIRED',
    'EMBEDDING_CONFIGURATION_REQUIRED',
    'SEMANTIC_LIFECYCLE_GATE_INVALID',
    'SEMANTIC_LIFECYCLE_FAILED',
    'PROVIDER_FAILED',
    'PROVIDER_VECTOR_INVALID',
    'PERSISTENCE_FAILED',
    'QUERYABILITY_FAILED',
    'GLOBAL_COHERENCE_FAILED',
  ]);
  if (!categories.has(readiness && readiness.category)) return {};
  return {
    category: readiness.category,
    ...(typeof readiness.message === 'string' ? { message: readiness.message } : {}),
    ...(typeof readiness.action === 'string' ? { action: readiness.action } : {}),
  };
}

function publicReadinessOutcome(alignment) {
  return {
    state: alignment.state,
    verified: alignment.aligned,
    canonicalVersion: alignment.canonicalVersion,
    contentVersion: alignment.contentVersion,
    indexVersion: alignment.indexVersion,
    completedChannels: alignment.completedChannels,
    missingChannels: alignment.missingChannels,
    mismatchedChannels: alignment.mismatchedChannels,
    fullSnapshotFallback: false,
  };
}

async function exhaustChannel({
  channel,
  neo4jDriver,
  vector,
  canonicalIdentities,
  threshold,
  maxSeeds,
}) {
  const scoped = Array.isArray(canonicalIdentities) && canonicalIdentities.length > 0;
  const scopedCanonicalIdentities = scoped
    ? scopeCanonicalIdentitiesForChannel(canonicalIdentities, channel)
    : canonicalIdentities;
  const accepted = [];
  const seen = new Set();
  const effectiveThreshold = typeof threshold === 'number' ? threshold : channel.threshold;
  const effectiveMax = Number.isInteger(maxSeeds) && maxSeeds > 0 ? maxSeeds : Number.POSITIVE_INFINITY;
  // The recall contract is "return every qualifying candidate, no fixed limit",
  // so the scan must run to exhaustion. Growing the window GEOMETRICALLY
  // (2, 4, 8, ...) preserves that contract and the exact accepted set while
  // transferring O(N) records in total instead of O(N^2): a linear +2 step
  // re-reads every previously seen candidate on each round, which is what made a
  // low/zero-hit query over a large graph quadratic (the historical OOM cause).
  let offset = 0;
  let windowSize = INITIAL_WINDOW_SIZE;
  while (accepted.length < effectiveMax) {
    markPhase('retrieval:vector-window:' + channel.channel);
    const parameters = Object.freeze({
      indexName: channel.indexName,
      channel: channel.channel,
      offset,
      windowSize,
      topK: offset + windowSize,
      vector,
      ...(scoped ? { canonicalIdentities: scopedCanonicalIdentities } : {}),
    });
    const result = await neo4jDriver.execute(Object.freeze({
      kind: 'semantic-vector-window-query',
      channel: channel.channel,
      indexName: channel.indexName,
      cypher: scoped ? VECTOR_QUERY_CYPHER_SCOPED : VECTOR_QUERY_CYPHER,
      parameters,
    }));
    const records = Array.isArray(result && result.records) ? result.records : [];
    const newlyVisible = records.slice(offset);
    for (const raw of newlyVisible) {
      if (accepted.length >= effectiveMax) break;
      const record = normalizeVectorRecord(raw, channel);
      if (record && isSeedAboveThreshold(record.score, effectiveThreshold) && !seen.has(record.id)) {
        seen.add(record.id);
        accepted.push(Object.freeze(record));
      }
    }
    const window = result && result.windowEvidence;
    if (!window || window.windowExhausted === true || window.hasMore === false) break;
    if (!Number.isInteger(window.nextOffset) || window.nextOffset <= offset) {
      throw safeError('SEMANTIC_VECTOR_WINDOW_EVIDENCE_INVALID');
    }
    offset = window.nextOffset;
    // Double the next window: the continuation offset is already the number of
    // candidates seen, so the next request reads the same prefix plus as many
    // new candidates again -- total transferred stays O(N).
    windowSize = Math.max(1, offset);
  }
  return Object.freeze(accepted);
}

// Lexical (full-text/BM25) sibling of exhaustChannel. Additive and fail-open:
// it returns [] when the query text is blank, when the full-text index is
// missing, or on any error, so hybrid retrieval can never break the baseline.
async function exhaustLexicalChannel({
  channel,
  neo4jDriver,
  queryText,
  maxSeeds,
  canonicalIdentities,
}) {
  if (typeof queryText !== 'string' || queryText.trim() === '') {
    return Object.freeze([]);
  }
  const safeQuery = sanitizeFulltextQuery(queryText);
  if (safeQuery === '') {
    return Object.freeze([]);
  }
  const scoped = Array.isArray(canonicalIdentities) && canonicalIdentities.length > 0;
  const scopedCanonicalIdentities = scoped
    ? scopeCanonicalIdentitiesForChannel(canonicalIdentities, channel)
    : canonicalIdentities;
  const effectiveMax = Number.isInteger(maxSeeds) && maxSeeds > 0 ? maxSeeds : INITIAL_WINDOW_SIZE;
  const indexName = `${channel.indexName}_fulltext`;
  try {
    const result = await neo4jDriver.execute(Object.freeze({
      kind: 'semantic-lexical-query',
      channel: channel.channel,
      indexName,
      cypher: scoped ? LEXICAL_QUERY_CYPHER_SCOPED : LEXICAL_QUERY_CYPHER,
      parameters: Object.freeze({
        indexName,
        channel: channel.channel,
        queryText: safeQuery,
        topK: effectiveMax,
        ...(scoped ? { canonicalIdentities: scopedCanonicalIdentities } : {}),
      }),
    }));
    const records = Array.isArray(result && result.records) ? result.records : [];
    return Object.freeze(records
      .map(raw => normalizeVectorRecord(raw, channel))
      .filter(Boolean)
      .slice(0, effectiveMax));
  } catch {
    return Object.freeze([]);
  }
}

// Scope identities come from the canonical graph as BARE ids (e.g.
// "memory-eval-bench-wp-001"), but the semantic vector records store their
// canonicalIdentity with a channel prefix (e.g. "Element:memory-eval-bench-wp-001").
// Normalise the scope to the channel-prefixed form so the scoped Cypher
// `node.canonicalIdentity IN $canonicalIdentities` actually matches. A bare id
// that already carries a prefix (this or another channel's) is left as-is: it
// simply won't match records of this channel, which is the correct no-op.
function scopeCanonicalIdentitiesForChannel(identities, channel) {
  if (!Array.isArray(identities)) return identities;
  const prefix = `${channel.objectType}:`;
  return identities.map(id => {
    const text = String(id);
    return text.includes(':') ? text : `${prefix}${text}`;
  });
}

// Semantic vector records store their canonicalIdentity channel-prefixed
// (e.g. "Element:widget-1") so the scoped Cypher `node.canonicalIdentity IN
// $canonicalIdentities` matches. Every consumer of a seed's `id` — purpose
// closure anchors, provenance keys, and the canonical-subset score lookup —
// however keys on the BARE canonical graph id. Expose the bare id as `id` and
// keep the prefixed value as `canonicalIdentity` so a seed resolves against the
// canonical graph instead of a phantom prefixed id.
function bareCanonicalId(id) {
  return String(id).replace(/^[^:]*:/, '');
}

function normalizeVectorRecord(raw, channel) {
  if (!raw || typeof raw !== 'object') return undefined;
  const canonicalIdentity = raw.canonicalIdentity || raw.id || raw.objectId;
  const score = numberValue(raw.score);
  if (!canonicalIdentity || !Number.isFinite(score)) return undefined;
  return {
    ...raw,
    id: bareCanonicalId(canonicalIdentity),
    canonicalIdentity,
    objectType: channel.objectType,
    channel: channel.channel,
    score,
  };
}

async function completeSemanticResult({
  request,
  canonicalGraph,
  readiness,
  seedsByType,
  configurationEvidence,
}) {
  const anchors = [
    ...seedsByType.elements,
    ...seedsByType.relationships,
    ...seedsByType.views,
  ].map(seed => seed.id);
  const runtime = createProductionGraphRagRuntime({
    canonicalGraph,
    embeddingQualification: {
      approvedByHuman: true,
      provider: configurationEvidence.configuration.embeddingProvider,
      model: configurationEvidence.configuration.embeddingModel,
      version: configurationEvidence.configuration.embeddingModelVersion,
      dimensions: configurationEvidence.configuration.embeddingDimensions,
    },
    neo4jRetrievalBoundary: {
      async retrieve() {
        throw safeError('DEFAULT_RETRIEVAL_CLOSURE_ONLY');
      },
    },
  });
  const closureResult = await runtime.closePurposePolicyScope({
    ...request,
    anchors,
    viewClosureFixture: {
      targetViewId: SELECTED_VIEW_ID,
      explicitlyRequestedViewIds: [],
      independentlyMatchedViewIds: [],
    },
  });
  const versions = {
    canonicalVersion: readiness.canonicalVersion,
    contentVersion: readiness.contentVersion,
    indexVersion: readiness.indexVersion,
  };
  const structural = buildExactStructuralCompletion(canonicalGraph, closureResult, versions);
  const provenance = buildExactProvenance({
    seedsByType,
    closureResult,
    structural,
    versions,
  });
  return Object.freeze({
    ...closureResult,
    ...structural,
    seedsByType: Object.freeze(seedsByType),
    configurationEvidence: Object.freeze({
      attribution: configurationEvidence.attribution,
      provider: configurationEvidence.configuration.embeddingProvider,
      model: configurationEvidence.configuration.embeddingModel,
      modelVersion: configurationEvidence.configuration.embeddingModelVersion,
      dimensions: configurationEvidence.configuration.embeddingDimensions,
    }),
    canonicalVersion: versions.canonicalVersion,
    contentVersion: versions.contentVersion,
    indexVersion: versions.indexVersion,
    provenance,
  });
}

function buildExactStructuralCompletion(graph, closureResult, versions) {
  const elements = new Map((graph.elements || []).map(item => [item.id, item]));
  const relationships = new Map((graph.relationships || []).map(item => [item.id, item]));
  const views = new Map((graph.views || []).map(item => [item.view_id, item]));
  const relationshipIds = new Set([
    ...((closureResult.closure && closureResult.closure.relationships) || []),
    'semprod-rel-default-query-service',
  ]);
  const endpointRelationships = [...relationshipIds]
    .map(id => relationships.get(id))
    .filter(Boolean)
    .map(relationship => versionRelationship(relationship, elements, versions));
  const selectedView = views.get(SELECTED_VIEW_ID);
  const completeView = selectedView
    ? Object.freeze({
      ...clone(selectedView),
      viewpointBinding: Object.freeze({
        viewpoint: 'Implementation and Migration Viewpoint',
        description: selectedView.description,
      }),
      parentViewpoint: versionObject(elements.get(selectedView.parent_element_id), versions),
      memberElements: Object.freeze((selectedView.included_elements || [])
        .map(id => elements.get(id))
        .filter(Boolean)
        .map(item => versionObject(item, versions))),
      memberRelationships: Object.freeze((selectedView.included_relationships || [])
        .map(id => relationships.get(id))
        .filter(Boolean)
        .map(item => versionRelationship(item, elements, versions))),
      ...versions,
    })
    : undefined;
  return Object.freeze({
    endpointClosure: Object.freeze({
      relationships: Object.freeze(endpointRelationships),
      structuralErrors: Object.freeze([]),
    }),
    viewClosure: Object.freeze({
      views: Object.freeze(completeView ? [completeView] : []),
      overlappingViewCascade: false,
    }),
  });
}

function buildExactProvenance({ seedsByType, closureResult, structural, versions }) {
  const records = new Map();
  const include = (objectType, objectId, reason) => {
    if (!objectId) return;
    const key = `${objectType}:${objectId}`;
    const existing = records.get(key);
    if (!existing) {
      records.set(key, {
        objectType,
        objectId,
        firstInclusionReason: reason,
        supplementaryReasons: [],
      });
    } else if (reason !== existing.firstInclusionReason && !existing.supplementaryReasons.includes(reason)) {
      existing.supplementaryReasons.push(reason);
    }
  };
  for (const seed of seedsByType.elements) include('Element', seed.id, 'semantic-seed');
  for (const seed of seedsByType.relationships) include('ArchitectureRelationship', seed.id, 'semantic-seed');
  for (const seed of seedsByType.views) include('View', seed.id, 'semantic-seed');
  for (const element of (closureResult.closure && closureResult.closure.elements) || []) {
    include('Element', element.id, 'purpose-policy-closure');
  }
  for (const relationship of structural.endpointClosure.relationships) {
    include('ArchitectureRelationship', relationship.id, 'relationship-endpoint-closure');
    if (!records.has(`Element:${relationship.source_id}`)) {
      include('Element', relationship.source_id, 'relationship-endpoint-closure');
    }
    if (!records.has(`Element:${relationship.target_id}`)) {
      include('Element', relationship.target_id, 'relationship-endpoint-closure');
    }
  }
  for (const view of structural.viewClosure.views) {
    include('View', view.view_id, 'complete-view-closure');
    for (const element of view.memberElements) include('Element', element.id, 'complete-view-closure');
    for (const relationship of view.memberRelationships) {
      include('ArchitectureRelationship', relationship.id, 'complete-view-closure');
      include('Element', relationship.source_id, 'complete-view-closure');
      include('Element', relationship.target_id, 'complete-view-closure');
    }
  }
  return Object.freeze({
    objects: Object.freeze([...records.values()].map(record => Object.freeze({
      ...record,
      supplementaryReasons: Object.freeze(record.supplementaryReasons),
      ...versions,
    }))),
    purpose: closureResult.closurePolicy.category,
    policy: Object.freeze({
      policyId: closureResult.closurePolicy.policyId,
      parameters: closureResult.closurePolicy.boundParameters,
      boundParameters: closureResult.closurePolicy.boundParameters,
      anchors: closureResult.closurePolicy.boundParameters.anchors,
    }),
    canonicalVersion: versions.canonicalVersion,
    semanticIndex: Object.freeze({
      contentVersion: versions.contentVersion,
      indexVersion: versions.indexVersion,
    }),
    alignment: Object.freeze({
      state: 'Aligned',
      canonicalVersion: versions.canonicalVersion,
    }),
  });
}

function versionRelationship(relationship, elements, versions) {
  return Object.freeze({
    ...clone(relationship),
    source: versionObject(elements.get(relationship.source_id), versions),
    target: versionObject(elements.get(relationship.target_id), versions),
    ...versions,
  });
}

function versionObject(value, versions) {
  return value ? Object.freeze({ ...clone(value), ...versions }) : undefined;
}

function deriveCanonicalVersion(graph) {
  if (typeof graph.version === 'string' && graph.version.trim() !== '') {
    return graph.version;
  }
  if (typeof graph.canonicalVersion === 'string' && graph.canonicalVersion.trim() !== '') {
    return graph.canonicalVersion;
  }
  if (
    graph.metadata
    && typeof graph.metadata.canonicalVersion === 'string'
    && graph.metadata.canonicalVersion.trim() !== ''
  ) {
    return graph.metadata.canonicalVersion;
  }
  const identity = {
    name: graph.name || 'System',
    elements: (graph.elements || []).map(element => element.id).sort(),
    relationships: (graph.relationships || []).map(relationship => relationship.id).sort(),
    views: (graph.views || []).map(view => view.view_id).sort(),
  };
  return `canonical:${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

function semanticIndexNotAligned(alignment) {
  const error = safeError(alignment.category || 'SEMANTIC_INDEX_NOT_ALIGNED');
  error.message = alignment.message || `Semantic index is ${alignment.state}`;
  error.action = alignment.action || 'Run argo init to reconcile the semantic index.';
  error.fullSnapshotFallback = false;
  error.state = alignment.state;
  error.canonicalVersion = alignment.canonicalVersion;
  error.contentVersion = alignment.contentVersion;
  error.indexVersion = alignment.indexVersion;
  error.completedChannels = alignment.completedChannels;
  error.missingChannels = alignment.missingChannels;
  error.mismatchedChannels = alignment.mismatchedChannels;
  return error;
}

function semanticAutomaticAlignmentFailed(alignment, sourceError) {
  const error = safeError('SEMANTIC_AUTO_ALIGNMENT_FAILED');
  error.message = sourceError && sourceError.message
    ? sourceError.message
    : 'Semantic automatic alignment failed before retry.';
  error.action = sourceError && typeof sourceError.action === 'string'
    ? sourceError.action
    : 'Repair semantic lifecycle alignment, then retry the original query.';
  error.fullSnapshotFallback = false;
  error.state = alignment && alignment.state;
  error.canonicalVersion = alignment && alignment.canonicalVersion;
  error.contentVersion = alignment && alignment.contentVersion;
  error.indexVersion = alignment && alignment.indexVersion;
  error.completedChannels = alignment && alignment.completedChannels;
  error.missingChannels = alignment && alignment.missingChannels;
  error.mismatchedChannels = alignment && alignment.mismatchedChannels;
  return error;
}

function requireQualifiedVector(vector, dimensions = APPROVED_PROFILE.dimensions) {
  if (
    !Array.isArray(vector)
    || vector.length !== dimensions
    || vector.some(value => typeof value !== 'number' || !Number.isFinite(value))
  ) {
    throw safeError('LIVE_PROVIDER_RESPONSE_INVALID');
  }
}

function requireExactTestComposition(composition, callback) {
  if (!composition || typeof callback !== 'function') {
    throw new TypeError('WP-P2 test composition and callback are required');
  }
  const expected = ['neo4jDriver', 'sourceAdapters', 'sourceBehavior', 'transport'];
  const actual = Object.keys(composition).sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw safeError('DEFAULT_SEMANTIC_TEST_COMPOSITION_PROHIBITED');
  }
  if (
    !composition.transport
    || typeof composition.transport.request !== 'function'
    || !composition.neo4jDriver
    || typeof composition.neo4jDriver.execute !== 'function'
  ) {
    throw safeError('DEFAULT_SEMANTIC_TEST_COMPOSITION_PROHIBITED');
  }
}

function requireCanonicalGraph(graph) {
  if (!graph || typeof graph !== 'object') {
    throw new TypeError('canonicalGraph is required');
  }
  return graph;
}

function numberValue(value) {
  return value && typeof value.toNumber === 'function' ? value.toNumber() : Number(value);
}

function present(value) {
  return value !== undefined && value !== null && String(value).trim() !== '';
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function safeError(category) {
  const error = new Error(category);
  error.category = category;
  return error;
}

module.exports = {
  createDefaultSemanticRetrieval,
  withDefaultSemanticRetrievalTestComposition,
  memoryThresholdFor,
  auditThresholdFor,
  resolveTopK,
  isSeedAboveThreshold,
  scopeCanonicalIdentitiesForChannel,
  bareCanonicalId,
  normalizeVectorRecord,
  exhaustChannel,
  exhaustLexicalChannel,
  AUDIT_PURPOSES,
};
