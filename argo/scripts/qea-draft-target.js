'use strict';

// DraftTarget adapter: normalize the EA .qea working model into the same
// GraphDocument shape the canonical read/context algorithms consume. The .qea
// remains the single source of truth for the draft; this module is read-only.

const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { deterministicGuid } = require('./ea-qea-sync-lib.js');
const { canonicalType } = require('./qea-semantic-mcp.js');

const text = (value) => String(value === undefined || value === null ? '' : value);

function parseStyleToken(style, token) {
  const match = new RegExp('(?:^|;|\\s)' + token + '=([^;]+)', 'i').exec(text(style));
  return match ? match[1].trim() : '';
}

function groupBy(rows, key, mapRow) {
  const grouped = new Map();
  for (const row of rows) {
    const keyValue = Number(row[key]);
    if (!grouped.has(keyValue)) grouped.set(keyValue, []);
    grouped.get(keyValue).push(mapRow(row));
  }
  return grouped;
}

function resolveDraftElement(snapshot, request = {}) {
  const maps = snapshot.maps;
  const guidValue = text(request.guid).trim();
  const idValue = text(request.id !== undefined ? request.id : request.elementId).trim();
  const aliasValue = text(request.alias).trim();
  const nameValue = text(request.name !== undefined ? request.name : request.elementName).trim();
  if (guidValue) {
    const mappedId = maps.elementIdByGuid.get(guidValue);
    const element = mappedId ? maps.elementById.get(mappedId) : null;
    if (!element) return { status: 'failed', error: `element not found for EA GUID: ${guidValue}`, candidates: [] };
    return { status: 'passed', element };
  }
  if (idValue) {
    const element = maps.elementById.get(idValue) || snapshot.document.elements.find((entry) => entry.alias === idValue) || null;
    if (!element) return { status: 'failed', error: `element not found: ${idValue}`, candidates: [] };
    return { status: 'passed', element };
  }
  if (aliasValue) {
    const matches = snapshot.document.elements.filter((entry) => entry.alias === aliasValue);
    if (matches.length === 1) return { status: 'passed', element: matches[0] };
    if (matches.length > 1) return { status: 'ambiguous', error: `element alias '${aliasValue}' matched multiple elements`, candidates: matches.map(candidate) };
    return { status: 'failed', error: `element alias '${aliasValue}' was not found`, candidates: [] };
  }
  if (nameValue) {
    let matches = snapshot.document.elements.filter((entry) => entry.name === nameValue);
    if (!matches.length) {
      const lower = nameValue.toLowerCase();
      matches = snapshot.document.elements.filter((entry) => entry.name.toLowerCase() === lower);
    }
    if (matches.length === 1) return { status: 'passed', element: matches[0] };
    if (matches.length > 1) return { status: 'ambiguous', error: `element name '${nameValue}' matched multiple elements`, candidates: matches.map(candidate) };
    return { status: 'failed', error: `element name '${nameValue}' was not found`, candidates: [] };
  }
  return { status: 'failed', error: 'element locator is required: guid, id, alias, or name', candidates: [] };
}

function candidate(item) {
  return {
    id: item.id,
    ea_guid: item.ea_guid || null,
    name: item.name,
    type: item.type,
    provenance: item.provenance || null,
  };
}

function resolveDraftView(snapshot, request = {}) {
  const maps = snapshot.maps;
  const guidValue = text(request.guid).trim();
  const idValue = text(request.id !== undefined ? request.id : request.view_id).trim();
  const nameValue = text(request.name !== undefined ? request.name : request.view_name).trim();
  if (guidValue) {
    const mappedId = maps.viewIdByGuid.get(guidValue);
    const view = mappedId ? maps.viewById.get(mappedId) : null;
    if (!view) return { status: 'failed', error: `diagram not found for EA GUID: ${guidValue}`, candidates: [] };
    return { status: 'passed', view };
  }
  if (idValue) {
    const view = maps.viewById.get(idValue);
    if (!view) return { status: 'failed', error: `view not found: ${idValue}`, candidates: [] };
    return { status: 'passed', view };
  }
  if (nameValue) {
    let matches = snapshot.document.views.filter((entry) => entry.view_name === nameValue);
    if (!matches.length) {
      const lower = nameValue.toLowerCase();
      matches = snapshot.document.views.filter((entry) => entry.view_name.toLowerCase() === lower);
    }
    if (matches.length === 1) return { status: 'passed', view: matches[0] };
    if (matches.length > 1) {
      return {
        status: 'ambiguous',
        error: `view name '${nameValue}' matched multiple diagrams`,
        candidates: matches.map((view) => ({ view_id: view.view_id, ea_guid: view.ea_guid || null, view_name: view.view_name, provenance: view.provenance || null })),
      };
    }
    return { status: 'failed', error: `view name '${nameValue}' was not found`, candidates: [] };
  }
  return { status: 'failed', error: 'view locator is required: guid, view_id, or view_name', candidates: [] };
}

function readDraftDocument(qeaPath, options = {}) {
  const mapping = options.typeMapping || null;
  const db = new DatabaseSync(qeaPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=15000');

    const packageGuidByPackageId = new Map();
    for (const row of db.prepare('SELECT Package_ID, ea_guid FROM t_package').all()) {
      packageGuidByPackageId.set(Number(row.Package_ID), text(row.ea_guid));
    }

    const objectTags = groupBy(
      db.prepare('SELECT Object_ID, Property, Value, Notes FROM t_objectproperties ORDER BY Object_ID, PropertyID').all(),
      'Object_ID',
      (row) => ({ name: text(row.Property), value: text(row.Value), description: text(row.Notes) }),
    );
    const attributesByObject = groupBy(
      db.prepare('SELECT Object_ID, Name, Type, "Default", Notes FROM t_attribute ORDER BY Object_ID, Pos, ID').all(),
      'Object_ID',
      (row) => ({ name: text(row.Name), value: text(row.Default), description: text(row.Notes) }),
    );
    const testsByObject = groupBy(
      db.prepare('SELECT Object_ID, Test, TestType, Notes, InputData, AcceptanceCriteria FROM t_objecttests ORDER BY Object_ID').all(),
      'Object_ID',
      (row) => ({
        name: text(row.Test),
        type: text(row.TestType) || 'Acceptance Test',
        description: text(row.Notes),
        Input: text(row.InputData),
        acceptanceCriteria: text(row.AcceptanceCriteria),
      }),
    );

    const objectRows = db.prepare('SELECT Object_ID, Object_Type, Name, Alias, Note, Status, Stereotype, Package_ID, ParentID, ea_guid FROM t_object ORDER BY Object_ID').all();
    const objectIdToElementId = new Map();
    const elementIdByGuid = new Map();
    const elements = [];
    for (const row of objectRows) {
      const objectId = Number(row.Object_ID);
      const tags = objectTags.get(objectId) || [];
      const schemaTag = tags.find((tag) => tag.name === 'schema_id');
      const id = schemaTag && text(schemaTag.value) ? text(schemaTag.value) : text(row.ea_guid);
      objectIdToElementId.set(objectId, id);
      if (row.ea_guid) elementIdByGuid.set(text(row.ea_guid), id);
      elements.push({
        id,
        ea_guid: text(row.ea_guid),
        name: text(row.Name),
        type: canonicalType(mapping, 'elements', row.Stereotype, row.Object_Type),
        description: text(row.Note),
        status: text(row.Status),
        alias: text(row.Alias),
        provenance: schemaTag ? 'canonical-projection' : 'qea-working-model',
        packageGuid: packageGuidByPackageId.get(Number(row.Package_ID)) || null,
        attributes: attributesByObject.get(objectId) || [],
        testcases: testsByObject.get(objectId) || [],
        taggedValues: tags.filter((tag) => tag.name !== 'schema_id'),
        subdiagram_views: [],
      });
    }
    const elementById = new Map(elements.map((element) => [element.id, element]));
    for (const row of objectRows) {
      const id = objectIdToElementId.get(Number(row.Object_ID));
      const parentId = row.ParentID && Number(row.ParentID) !== 0 ? objectIdToElementId.get(Number(row.ParentID)) : null;
      if (id && parentId && parentId !== id && elementById.has(id)) {
        elementById.get(id).parent = parentId;
      }
    }

    const connectorTags = groupBy(
      db.prepare('SELECT ElementID, Property, VALUE, NOTES FROM t_connectortag ORDER BY ElementID, PropertyID').all(),
      'ElementID',
      (row) => ({ name: text(row.Property), value: text(row.VALUE), description: text(row.NOTES) }),
    );
    const connectorRows = db.prepare('SELECT Connector_ID, Name, Notes, Connector_Type, Stereotype, Direction, Start_Object_ID, End_Object_ID, ea_guid FROM t_connector ORDER BY Connector_ID').all();
    const connectorIdToRelationshipId = new Map();
    const relationships = [];
    for (const row of connectorRows) {
      const connectorId = Number(row.Connector_ID);
      const tags = connectorTags.get(connectorId) || [];
      const schemaTag = tags.find((tag) => tag.name === 'schema_id');
      const id = schemaTag && text(schemaTag.value) ? text(schemaTag.value) : text(row.ea_guid);
      const sourceId = objectIdToElementId.get(Number(row.Start_Object_ID));
      const targetId = objectIdToElementId.get(Number(row.End_Object_ID));
      if (!sourceId || !targetId) continue;
      connectorIdToRelationshipId.set(connectorId, id);
      const relationshipType = canonicalType(mapping, 'relationships', row.Stereotype, row.Connector_Type);
      const sourceName = (elementById.get(sourceId) || {}).name || '';
      const targetName = (elementById.get(targetId) || {}).name || '';
      let attributes = [];
      const relationshipAttributesTag = tags.find((tag) => tag.name === 'relationship_attributes_json');
      if (relationshipAttributesTag) {
        try {
          const parsed = JSON.parse(text(relationshipAttributesTag.value));
          if (Array.isArray(parsed)) attributes = parsed;
        } catch { /* invalid attribute mirror falls back to semantic tags */ }
      }
      if (!attributes.length) {
        attributes = tags
          .filter((tag) => tag.name !== 'schema_id' && tag.name !== 'relationship_attributes_json')
          .map((tag) => ({ name: tag.name, value: tag.value, description: tag.description }));
      }
      relationships.push({
        id,
        ea_guid: text(row.ea_guid),
        name: text(row.Name),
        type: relationshipType,
        source_id: sourceId,
        target_id: targetId,
        source_name: sourceName,
        target_name: targetName,
        statement: text(row.Notes) || `${sourceName} --(${relationshipType})--> ${targetName}`,
        description: text(row.Notes),
        provenance: schemaTag ? 'canonical-projection' : 'qea-working-model',
        attributes,
      });
    }

    const diagramElements = groupBy(
      db.prepare('SELECT Diagram_ID, Object_ID FROM t_diagramobjects ORDER BY Diagram_ID, Sequence').all(),
      'Diagram_ID',
      (row) => objectIdToElementId.get(Number(row.Object_ID)),
    );
    const diagramRelationships = groupBy(
      db.prepare('SELECT DiagramID, ConnectorID FROM t_diagramlinks ORDER BY DiagramID, ConnectorID').all(),
      'DiagramID',
      (row) => connectorIdToRelationshipId.get(Number(row.ConnectorID)),
    );

    const canonicalDiagramGuids = new Set();
    try {
      const hasMeta = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='kg_sync_meta'").get();
      if (hasMeta) {
        for (const entry of db.prepare("SELECT key FROM kg_sync_meta WHERE kind='view'").all()) {
          canonicalDiagramGuids.add(deterministicGuid('diag:' + entry.key));
        }
      }
    } catch { /* optional projection metadata table */ }

    const views = [];
    const viewById = new Map();
    const viewIdByGuid = new Map();
    const viewNameToIds = new Map();
    for (const row of db.prepare('SELECT Diagram_ID, Package_ID, ParentID, Name, Notes, StyleEx, ea_guid FROM t_diagram ORDER BY Diagram_ID').all()) {
      const diagramId = Number(row.Diagram_ID);
      const schemaViewId = parseStyleToken(row.StyleEx, 'schema_view_id');
      const viewId = schemaViewId || text(row.ea_guid);
      const parentElementId = row.ParentID && Number(row.ParentID) !== 0 ? objectIdToElementId.get(Number(row.ParentID)) : undefined;
      const view = {
        view_id: viewId,
        ea_guid: text(row.ea_guid),
        view_name: text(row.Name),
        description: text(row.Notes),
        parent_element_id: parentElementId || undefined,
        provenance: (schemaViewId || canonicalDiagramGuids.has(text(row.ea_guid))) ? 'canonical-projection' : 'qea-working-model',
        included_elements: (diagramElements.get(diagramId) || []).filter(Boolean),
        included_relationships: (diagramRelationships.get(diagramId) || []).filter(Boolean),
      };
      views.push(view);
      viewById.set(view.view_id, view);
      if (row.ea_guid) viewIdByGuid.set(text(row.ea_guid), view.view_id);
      if (!viewNameToIds.has(view.view_name)) viewNameToIds.set(view.view_name, []);
      viewNameToIds.get(view.view_name).push(view.view_id);
      if (parentElementId && elementById.has(parentElementId)) {
        const parentElement = elementById.get(parentElementId);
        parentElement.subdiagram_views.push({ view_id: view.view_id, view_name: view.view_name });
      }
    }

    return {
      document: {
        name: `ArchGraph draft (${path.basename(qeaPath)})`,
        description: '',
        elements,
        relationships,
        views,
      },
      maps: {
        elementById,
        elementIdByGuid,
        viewById,
        viewIdByGuid,
        relationshipById: new Map(relationships.map((relationship) => [relationship.id, relationship])),
        connectorIdToRelationshipId,
      },
    };
  } finally {
    db.close();
  }
}

function normalizeDepth(value) {
  if (value === undefined || value === null || value === '') return 0;
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue) || numericValue < 0) return 0;
  return Math.floor(numericValue);
}

function expandDraftElementContext(snapshot, response, request = {}) {
  if (!response || response.status !== 'passed') return response;
  const descendantDepth = normalizeDepth(request.descendantDepth);
  const includeSubviews = request.includeSubviews === true;
  if (descendantDepth <= 0 && !includeSubviews) return response;
  const document = snapshot.document;
  const elementById = snapshot.maps.elementById;
  const baseSubgraph = response.subgraph || { elements: [], relationships: [], views: [] };
  const subgraph = {
    ...baseSubgraph,
    elements: [...(baseSubgraph.elements || [])],
    relationships: [...(baseSubgraph.relationships || [])],
    views: [...(baseSubgraph.views || [])],
  };
  const includedElementIds = new Set(subgraph.elements.map((element) => element.id));
  const includedRelationshipIds = new Set(subgraph.relationships.map((relationship) => relationship.id));
  const includeAttributes = request.includeAttributes === true;
  const includeTestcases = request.includeTestcases === true;
  const projectElement = (element) => {
    const copy = JSON.parse(JSON.stringify(element));
    if (!includeAttributes && copy.id !== response.focusElementId) delete copy.attributes;
    if (!includeTestcases && copy.id !== response.focusElementId) delete copy.testcases;
    return copy;
  };
  const projectRelationship = (relationship) => {
    const copy = JSON.parse(JSON.stringify(relationship));
    if (!includeAttributes) delete copy.attributes;
    return copy;
  };

  if (descendantDepth > 0) {
    const childrenByParent = new Map();
    for (const element of document.elements || []) {
      if (!element || !element.parent) continue;
      if (!childrenByParent.has(element.parent)) childrenByParent.set(element.parent, []);
      childrenByParent.get(element.parent).push(element.id);
    }
    const startId = response.focusElementId;
    const visited = new Set([startId]);
    const queue = [{ id: startId, depth: 0 }];
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index];
      if (current.depth >= descendantDepth) continue;
      for (const childId of childrenByParent.get(current.id) || []) {
        if (visited.has(childId) || !elementById.has(childId)) continue;
        visited.add(childId);
        if (!includedElementIds.has(childId)) {
          includedElementIds.add(childId);
          subgraph.elements.push(projectElement(elementById.get(childId)));
        }
        queue.push({ id: childId, depth: current.depth + 1 });
      }
    }
    for (const relationship of document.relationships || []) {
      if (!includedRelationshipIds.has(relationship.id)
        && includedElementIds.has(relationship.source_id)
        && includedElementIds.has(relationship.target_id)) {
        includedRelationshipIds.add(relationship.id);
        subgraph.relationships.push(projectRelationship(relationship));
      }
    }
  }

  const result = { ...response, subgraph };
  if (includeSubviews) {
    result.attachedViews = (document.views || [])
      .filter((view) => view && view.parent_element_id && includedElementIds.has(view.parent_element_id))
      .map((view) => ({
        view_id: view.view_id,
        view_name: view.view_name,
        parent_element_id: view.parent_element_id,
        ...(view.ea_guid ? { ea_guid: view.ea_guid } : {}),
        ...(view.provenance ? { provenance: view.provenance } : {}),
      }));
  }
  result.query = { ...(response.query || {}) };
  if (descendantDepth > 0) result.query.descendantDepth = descendantDepth;
  if (includeSubviews) result.query.includeSubviews = true;
  return result;
}

module.exports = {
  readDraftDocument,
  resolveDraftElement,
  resolveDraftView,
  expandDraftElementContext,
};
