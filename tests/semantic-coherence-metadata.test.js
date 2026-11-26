'use strict';

// AT: the write-path global-coherence verdict consumes IDENTITY METADATA only.
// Reading full persisted records materialised every 1536-dim vector (twice per
// write) and was the dominant write cost; this pins the contract so a regression
// reintroducing vector-heavy reads fails here.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  isIncrementalProjectionGloballyCoherent,
} = require('../argo/scripts/graph-rag/mutationEmbeddingVectorLifecycle.js');

const ROOT = path.join(__dirname, '..');

function metadataRecord(identity, channel, canonicalVersion = 'v1') {
  return { canonicalIdentity: identity, channel, canonicalVersion };
}

function canonicalWriteWith(document, touched = {}) {
  return {
    document,
    touchedElementIds: touched.elements || [],
    touchedRelationshipIds: touched.relationships || [],
    touchedViewIds: touched.views || [],
  };
}

test('AT write-coherence-metadata-01: metadata-only records (no vector/content) satisfy global coherence', () => {
  // GIVEN a canonical write whose projection is persisted as IDENTITY METADATA
  //   only (the shape the metadata-only read returns: no vector, no content)
  const document = {
    elements: [{ id: 'e1' }],
    relationships: [{ id: 'r1' }],
    views: [{ view_id: 'v1' }],
  };
  const persisted = [
    metadataRecord('Element:e1', 'Element'),
    metadataRecord('ArchitectureRelationship:r1', 'ArchitectureRelationship'),
    metadataRecord('View:v1', 'View'),
  ];
  for (const record of persisted) {
    assert.equal('vector' in record, false, 'the coherence read must not need a vector');
    assert.equal('content' in record, false, 'the coherence read must not need record content');
  }

  // WHEN global coherence is evaluated with the same canonical version
  const coherent = isIncrementalProjectionGloballyCoherent(
    persisted,
    canonicalWriteWith(document, { elements: ['e1'], relationships: ['r1'], views: ['v1'] }),
    'v1',
  );

  // THEN it is coherent without ever consulting a vector
  assert.equal(coherent, true);
});

test('AT write-coherence-metadata-02: missing identity, stale touched version, or missing channel is incoherent', () => {
  const document = {
    elements: [{ id: 'e1' }, { id: 'e2' }],
    relationships: [{ id: 'r1' }],
    views: [{ view_id: 'v1' }],
  };
  const complete = [
    metadataRecord('Element:e1', 'Element'),
    metadataRecord('Element:e2', 'Element'),
    metadataRecord('ArchitectureRelationship:r1', 'ArchitectureRelationship'),
    metadataRecord('View:v1', 'View'),
  ];

  // WHEN one expected identity is missing
  // THEN coherence fails
  assert.equal(
    isIncrementalProjectionGloballyCoherent(
      complete.filter(record => record.canonicalIdentity !== 'Element:e2'),
      canonicalWriteWith(document, { elements: ['e1'] }),
      'v1',
    ),
    false,
  );

  // AND WHEN a touched record is still on the previous canonical version
  // THEN coherence fails
  const stale = complete.map(record => (
    record.canonicalIdentity === 'Element:e1' ? { ...record, canonicalVersion: 'v0' } : record
  ));
  assert.equal(
    isIncrementalProjectionGloballyCoherent(stale, canonicalWriteWith(document, { elements: ['e1'] }), 'v1'),
    false,
  );

  // AND WHEN a required channel has no persisted record
  // THEN coherence fails
  const noViews = complete.filter(record => record.channel !== 'View');
  assert.equal(
    isIncrementalProjectionGloballyCoherent(noViews, canonicalWriteWith(document, { elements: ['e1'] }), 'v1'),
    false,
  );
});

test('AT write-coherence-metadata-04: a graph with no relationships does not require an ArchitectureRelationship channel', () => {
  // GIVEN a coherent projection for a graph that has zero relationships
  //   (e.g. after deleting the last relationship)
  const document = {
    elements: [{ id: 'e1' }, { id: 'e2' }],
    relationships: [],
    views: [{ view_id: 'v1' }],
  };
  const persisted = [
    metadataRecord('Element:e1', 'Element'),
    metadataRecord('Element:e2', 'Element'),
    metadataRecord('View:v1', 'View'),
  ];
  // WHEN global coherence is evaluated
  // THEN it is coherent — no ArchitectureRelationship record is demanded when the
  //      document itself has no relationships
  assert.equal(
    isIncrementalProjectionGloballyCoherent(persisted, canonicalWriteWith(document, {}), 'v1'),
    true,
  );
});

test('AT write-coherence-metadata-03: production lifecycle reads coherence via a metadata allowlist, never full records/properties()', () => {
  // GIVEN the production lifecycle module source
  const source = fs.readFileSync(
    path.join(ROOT, 'argo/scripts/graph-rag/mutationEmbeddingVectorLifecycle.js'),
    'utf8',
  );

  // THEN the global-coherence path must not read every persisted record through
  // the projection store (that materialises all vectors)
  assert.equal(
    /verifyGlobal[\s\S]{0,900}projectionStore\.readRecords\(\)/.test(source),
    false,
    'verifyGlobal must not call projectionStore.readRecords()',
  );
  // AND it must project only the coherence metadata fields
  assert.ok(
    /verifyGlobal[\s\S]{0,900}readPersistentProjectionMetadata\(active\)/.test(source),
    'verifyGlobal must read the metadata allowlist',
  );
  assert.ok(
    /semantic\.canonicalIdentity AS canonicalIdentity[\s\S]{0,200}semantic\.channel AS channel[\s\S]{0,200}semantic\.canonicalVersion AS canonicalVersion/.test(source),
    'the metadata read must project identity/channel/canonicalVersion only',
  );
  // AND the touched-vector queryability check must not return properties(node)
  assert.equal(
    /RETURN properties\(node\) AS record/.test(source),
    false,
    'queryability must project node.canonicalIdentity, not the whole node',
  );
});
