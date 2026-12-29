'use strict';

// Interpret the profile dialect emitted by ea-mdg. Never install or regenerate a technology here.
const fs = require('node:fs');
const path = require('node:path');
const sax = require('sax');

function parse(xml) {
  const reader = sax.parser(true, { strictEntities: true });
  const stack = [{ children: [] }];
  reader.ondoctype = reader.onsgmldeclaration = () => { throw new Error('Unsupported XML declaration'); };
  reader.onopentag = ({ name, attributes }) => {
    if (stack.length > 32) throw new Error('Excessive XML nesting');
    const node = { name, attrs: attributes, children: [] };
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  };
  reader.onclosetag = () => stack.pop();
  reader.write(xml).close();
  if (stack.length !== 1) throw new Error('Incomplete document');
  return one(stack[0], 'MDG.Technology');
}

const all = (parent, name) => parent.children.filter(n => n.name === name);
function one(parent, name) {
  const nodes = all(parent, name);
  if (nodes.length !== 1) throw new Error('Expected one ' + name);
  return nodes[0];
}
const stereotypes = profile => all(one(one(profile, 'Content'), 'Stereotypes'), 'Stereotype');
const apply = node => one(one(node, 'AppliesTo'), 'Apply');
const props = node => Object.fromEntries(all(apply(node), 'Property').map(({ attrs }) => [attrs.name, attrs.value]));

function interpret(root, mapping) {
  const doc = one(root, 'Documentation').attrs;
  const profile = one(one(root, 'UMLProfiles'), 'UMLProfile');
  const namespace = one(profile, 'Documentation').attrs.name;
  if (doc.id !== mapping.technologyId || namespace !== mapping.profileName) throw new Error('Workspace profile mismatch');
  const entries = new Map();
  for (const kind of ['elements', 'relationships']) {
    for (const [type, entry] of Object.entries(mapping[kind])) {
      entries.set(namespace + '::' + entry.stereotype, { kind, type, entry });
    }
  }
  function resolve(ref, kind) {
    const item = entries.get(ref);
    if (!item || (kind && item.kind !== kind)) throw new Error('Unknown profile reference ' + ref);
    return item;
  }
  const rules = new Map();
  for (const node of stereotypes(profile)) {
    const item = resolve(namespace + '::' + node.attrs.name);
    const { entry, type, kind } = item;
    const base = apply(node).attrs.type;
    if (!base || item.loaded) throw new Error('Invalid or duplicate stereotype ' + type);
    item.loaded = true;
    entry.baseType = base;
    entry.metatype = node.attrs.metatype;
    const properties = props(node);
    if (kind === 'relationships') {
      if (properties.direction) entry.direction = properties.direction;
      entry.sourceIsAggregate = { 'Composite at Source': 2, 'Aggregate at Source': 1 }[properties.compositionKind] || 0;
      continue;
    }
    const allowed = new Map();
    rules.set(type, allowed);
    for (const section of all(node, 'stereotypedrelationships')) {
      for (const { attrs } of all(section, 'stereotypedrelationship')) {
        const relation = resolve(attrs.stereotype, 'relationships').type;
        if (!allowed.has(relation)) allowed.set(relation, new Set());
        for (const ref of attrs.constraint.split(';').filter(Boolean)) {
          allowed.get(relation).add(resolve(ref, 'elements').type);
        }
      }
    }
  }
  for (const item of entries.values()) {
    if (!item.loaded) throw new Error('Missing stereotype for ' + item.type);
  }
  const toolboxes = new Map();
  for (const box of all(one(root, 'UIToolboxes'), 'UMLProfile')) {
    const name = one(box, 'Documentation').attrs.name;
    if (toolboxes.has(name)) throw new Error('Duplicate toolbox ' + name);
    toolboxes.set(name, stereotypes(box).map(page => {
      if (apply(page).attrs.type !== 'ToolboxPage') throw new Error('Expected ToolboxPage');
      const tools = all(one(page, 'TaggedValues'), 'Tag').map(({ attrs }) => {
        const [ref, base] = attrs.name.split('(UML::');
        const { kind, type, entry } = resolve(ref);
        if (base !== entry.baseType + ')') throw new Error('Tool base mismatch ' + ref);
        return { kind, type, label: attrs.default || type };
      });
      return { name: page.attrs.alias || page.attrs.name, tools };
    }));
  }
  const diagrams = stereotypes(one(one(root, 'DiagramProfile'), 'UMLProfile')).map(node => {
    const { alias, diagramID, toolbox } = props(node);
    const base = /^Diagram_(.+)$/.exec(apply(node).attrs.type);
    const stereotype = node.attrs.name;
    const pages = toolboxes.get(toolbox);
    if (!base || !stereotype || !pages?.length || !diagramID) throw new Error('Invalid diagram profile ' + stereotype);
    return { type: base[1], stereotype, alias: alias || stereotype, diagramID, toolbox, pages };
  });
  if (!diagrams.length || new Set(diagrams.map(d => d.stereotype)).size !== diagrams.length) {
    throw new Error('Missing or ambiguous diagram stereotype');
  }
  return {
    mdg: { id: doc.id, name: doc.name, version: doc.version, profile: namespace, diagrams },
    allows: (source, relation, target) => rules.get(source)?.get(relation)?.has(target) === true,
    diagramTypes: diagrams.map(d => d.stereotype),
  };
}

function loadTechnology({ technologyPath, mapping }) {
  try {
    if (!fs.existsSync(technologyPath)) {
      const dir = path.dirname(technologyPath);
      if (fs.existsSync(dir) && fs.readdirSync(dir).some(n => /^ArchGraph_.*\.xml$/i.test(n))) {
        throw new Error('No matching technology for this workspace');
      }
      return {};
    }
    if (fs.statSync(technologyPath).size > 64 * 1024 * 1024) throw new Error('Technology exceeds 64 MiB');
    return interpret(parse(fs.readFileSync(technologyPath, 'utf8')), mapping);
  } catch (error) {
    throw new Error('MDG ' + path.basename(technologyPath) + ': ' + error.message);
  }
}

function resolveDiagram(context, input) {
  const matches = context.mdg.diagrams.filter(d =>
    (!input.type || input.type === d.type || input.type === d.stereotype) &&
    (!input.stereotype || input.stereotype === d.stereotype));
  if (matches.length !== 1) throw new Error('diagram.type must match a diagram from MDG ' + context.mdg.name);
  return matches[0];
}

module.exports = { loadTechnology, resolveDiagram };
