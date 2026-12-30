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

function relationshipBase(node,base) {
  return node.attrs.notes?.startsWith('ArchGraph relationship type:') ||
          /^(Association|Aggregation|Dependency|Generalization|Realisation|Realization|Connector|Abstraction|ControlFlow|ObjectFlow|InformationFlow|Usage|Trace|Include|Extend|Transition|Message|CommunicationPath)$/i.test(base);
}

function interpret(root, mapping) {
  const doc = one(root, 'Documentation').attrs;
  const profiles = all(one(root, 'UMLProfiles'), 'UMLProfile').filter(p=>mapping || all(one(p,'Content'),'Stereotypes').length);
  const profile = profiles[0];
  const external = !mapping;
  const native = external && !doc.notes?.startsWith('Generated from ontology ');
  const skipped = new Set();
  if (native) {
    // Only modelable metaclasses are selectable. Ignore image definitions and add-in actions.
    const tags = all(root,'UIToolboxes').flatMap(s=>all(s,'UMLProfile')).flatMap(stereotypes)
      .flatMap(n=>all(n,'TaggedValues')).flatMap(n=>all(n,'Tag'));
    for (const p of profiles) {
      const content = one(one(p,'Content'),'Stereotypes');
      const prefix = one(p,'Documentation').attrs.name+'::';
      content.children = content.children.filter(n=>{
        if (n.name!=='Stereotype') return false;
        const applies = all(n,'AppliesTo')[0];
        const choices = applies ? all(applies,'Apply').filter(a=>!['Attribute','Operation','Port','Property'].includes(a.attrs.type)) : [];
        if (!choices.length) { skipped.add(prefix+n.attrs.name); return false; }
        const preferred = choices.find(a=>tags.some(t=>t.attrs.name===prefix+n.attrs.name+'(UML::'+a.attrs.type+')'));
        applies.children = [preferred || choices[0]];
        return true;
      });
    }
  }
  if (external) {
    if (!doc.id || !profile) throw new Error('Missing technology ID or profile');
    mapping = { technologyId:doc.id, profileName:one(profile,'Documentation').attrs.name, elements:{}, relationships:{} };
    for (const p of profiles) {
      const name = one(p,'Documentation').attrs.name;
      for (const node of stereotypes(p)) {
        const stereotype = node.attrs.name;
        if (!name || !stereotype || /[;@]/.test(name+stereotype)) throw new Error('Invalid stereotype');
        const base = apply(node).attrs.type;
        const relation = relationshipBase(node,base);
        const type = name + '::' + stereotype;
        mapping[relation ? 'relationships' : 'elements'][type] = { stereotype, profile:name, fq:type };
      }
    }
  }
  const namespace = one(profile, 'Documentation').attrs.name;
  if (doc.id !== mapping.technologyId || namespace !== mapping.profileName) throw new Error('Workspace profile mismatch');
  const entries = new Map();
  for (const kind of ['elements', 'relationships']) {
    for (const [type, entry] of Object.entries(mapping[kind])) {
      entries.set(entry.fq || namespace + '::' + entry.stereotype, { kind, type, entry });
    }
  }
  function resolve(ref, kind) {
    const item = entries.get(ref);
    if (!item || (kind && item.kind !== kind)) throw new Error('Unknown profile reference ' + ref);
    return item;
  }
  const rules = new Map();
  for (const p of profiles) for (const node of stereotypes(p)) {
    const item = resolve(one(p,'Documentation').attrs.name + '::' + node.attrs.name);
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
  for (const box of all(root,'UIToolboxes').flatMap(section=>all(section,'UMLProfile'))) {
    const name = one(box, 'Documentation').attrs.name;
    if (toolboxes.has(name)) throw new Error('Duplicate toolbox ' + name);
    toolboxes.set(name, stereotypes(box).filter(page=>!native ||
      all(page,'AppliesTo').some(s=>all(s,'Apply').some(a=>a.attrs.type==='ToolboxPage'))).map(page => {
      if (!native && apply(page).attrs.type !== 'ToolboxPage') throw new Error('Expected ToolboxPage');
      const tools = all(page,'TaggedValues').flatMap(s=>all(s,'Tag')).flatMap(({ attrs }) => {
        const [ref, base] = attrs.name.split('(UML::');
        if (native && !entries.has(ref)) { skipped.add(ref); return []; }
        const { kind, type, entry } = resolve(ref);
        if (native && base && base!==entry.baseType+')') { skipped.add(attrs.name); return []; }
        if (!native && base !== entry.baseType + ')') throw new Error('Tool base mismatch ' + ref);
        return { kind, type, label: attrs.default || type };
      });
      return { name: page.attrs.alias || page.attrs.name, tools };
    }));
  }
  const diagrams = all(root,'DiagramProfile').flatMap(section=>all(section,'UMLProfile').flatMap(p=>
    stereotypes(p).map(node=>({node,diagramProfile:one(p,'Documentation').attrs.name})))).map(({node,diagramProfile}) => {
    const { alias, diagramID, toolbox } = props(node);
    const base = /^Diagram_(.+)$/.exec(apply(node).attrs.type);
    const stereotype = node.attrs.name;
    const pages = toolboxes.get(toolbox) || (native && toolboxes.get(toolbox?.split('::').pop()));
    if (!base || !stereotype || !pages?.length || !diagramID) throw new Error('Invalid diagram profile ' + stereotype);
    return { type: base[1], stereotype, diagramProfile, alias: alias || stereotype, diagramID, toolbox, pages };
  });
  if ((!external && !diagrams.length) || new Set(diagrams.map(d => d.stereotype)).size !== diagrams.length) {
    throw new Error('Missing or ambiguous diagram stereotype');
  }
  return {
    ...(external ? {mapping} : {}),
    mdg: { skipped:skipped.size, native, profiles:profiles.map(p=>one(p,'Documentation').attrs.name), id: doc.id, name: doc.name, version: doc.version, profile: namespace, diagrams },
    hasRules:[...rules.values()].some(r=>r.size),
    allows: (source, relation, target) => rules.get(source)?.get(relation)?.has(target) === true,
    diagramTypes: diagrams.map(d => d.stereotype),
  };
}

function loadTechnology({ technologyPath, mapping }, options = {}) {
  try {
    if (!fs.existsSync(technologyPath)) {
      const dir = path.dirname(technologyPath);
      if (!options.multiple && fs.existsSync(dir) && fs.readdirSync(dir).some(n => /^ArchGraph_.*\.xml$/i.test(n))) {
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


function readExtension(file) {
  if (path.extname(file).toLowerCase() !== '.xml' || !fs.statSync(file).isFile()) throw new Error('请选择 MDG XML 文件');
  return loadTechnology({technologyPath:file});
}

// Read names independently of the toolbox interpreter. A valid reference may
// belong to a profile whose scripts or diagram pages we cannot execute.
const definitionCache = new Map();
function definitions(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return [];
  const stamp = [stat.size,stat.mtimeMs,stat.ctimeMs].join('/');
  const cached = definitionCache.get(file);
  if (cached?.stamp === stamp) return cached.entries;
  const entries = [];
  try {
    const root = parse(fs.readFileSync(file,'utf8'));
    const technology = one(root,'Documentation').attrs.id;
    if (!technology) return [];
    const profiles = section => all(root,section).flatMap(s=>all(s,'UMLProfile'));
    const namespace = p=>one(p,'Documentation').attrs.name;
    const nodes = p=>all(p,'Content').flatMap(c=>all(c,'Stereotypes')).flatMap(s=>all(s,'Stereotype'));
    const uml = profiles('UMLProfiles').filter(p=>nodes(p).length && namespace(p));
    for (const p of uml) {
      const profile = namespace(p);
      for (const node of nodes(p)) {
        for (const a of all(node,'AppliesTo').flatMap(s=>all(s,'Apply'))) {
          if (!a.attrs.type || ['Attribute','Operation','Property'].includes(a.attrs.type)) continue;
          const kind = relationshipBase(node,a.attrs.type) ? 'relationships' : 'elements';
          entries.push({technology,profile,kind,name:node.attrs.name});
        }
      }
    }
    for (const p of profiles('DiagramProfile')) {
      const diagramProfile = namespace(p);
      // A diagram alone cannot select among unrelated UML profiles.
      const profile = uml.length===1 ? namespace(uml[0]) : diagramProfile;
      for (const node of nodes(p)) {
        for (const a of all(node,'AppliesTo').flatMap(s=>all(s,'Apply'))) {
          const id = all(a,'Property').find(x=>x.attrs.name==='diagramID')?.attrs.value;
          entries.push({technology,profile,diagramProfile,kind:'diagrams',name:node.attrs.name,id});
        }
      }
    }
  } catch { entries.length = 0; } // Unreadable definitions are never proof of usage.
  if (definitionCache.size >= 256) definitionCache.delete(definitionCache.keys().next().value);
  definitionCache.set(file,{stamp,entries});
  return entries;
}

function references(file, files = new Map(), elementProfiles) {
  const qualifiedNames = new Map();
  function remember(guid,stereotype,profile='') {
    if (!elementProfiles || !guid || !stereotype) return;
    const values = elementProfiles[guid] ||= [];
    if (!values.some(v=>v.stereotype===stereotype && v.profile===profile)) values.push({stereotype,profile});
  }
  const db = new (require('node:sqlite').DatabaseSync)(file,{readOnly:true});
  const explicit = new Set(), diagrams = new Set(), qualified = new Set();
  const pending = new Map();
  function add(kind,raw,namespace='') {
    const name = raw?.trim();
    if (!name) return;
    const key = JSON.stringify([kind,name,namespace]);
    if (!pending.has(key)) pending.set(key,{kind,name,namespace,count:0});
    pending.get(key).count++;
  }
  try {
    for (const {Client,Description} of db.prepare("SELECT Client,Description FROM t_xref WHERE Name='Stereotypes'").iterate()) {
      for (const m of String(Description).matchAll(/FQName=([^;:]+)::([^;]+)/g)) {
        explicit.add(m[1]);
        if (Client) {
          qualified.add(Client);
          if (elementProfiles) {
            if (!qualifiedNames.has(Client)) qualifiedNames.set(Client,[]);
            qualifiedNames.get(Client).push({profile:m[1],stereotype:m[2]});
          }
        }
      }
    }
    for (const [table,kind] of [['t_object','elements'],['t_connector','relationships']]) {
      const inspect = elementProfiles && kind==='elements';
      const filter = inspect ? '' : "WHERE Stereotype<>''";
      for (const row of db.prepare(`SELECT ea_guid,Stereotype FROM ${table} ${filter}`).iterate()) {
        const names = (row.Stereotype || '').split(',').map(s=>s.trim()).filter(Boolean);
        if (inspect) {
          const refs = qualifiedNames.get(row.ea_guid) || [];
          for (const ref of refs) remember(row.ea_guid,ref.stereotype,ref.profile);
          for (const name of names) {
            const [prefix,short] = name.split('::');
            if (short) remember(row.ea_guid,short,prefix);
            else if (!refs.length) remember(row.ea_guid,name);
          }
        }
        if (qualified.has(row.ea_guid)) continue;
        for (const name of names) {
          if (name.includes('::')) explicit.add(name.split('::')[0].trim());
          else add(kind,name);
        }
      }
    }
    for (const {StyleEx,Stereotype} of db.prepare('SELECT StyleEx,Stereotype FROM t_diagram').iterate()) {
      const token = /(?:^|;)MDGDgm=([^;]+)/.exec(StyleEx)?.[1] || Stereotype;
      if (!token) continue;
      const [first,second] = token.split('::');
      if (second) diagrams.add(first);
      add('diagrams',second || first,second ? first : '');
    }
  } finally { db.close(); }

  const index = new Map();
  if (pending.size || qualifiedNames.size || (elementProfiles && Object.keys(elementProfiles).length)) for (const [id,path] of files) {
    let entries;
    try { entries = definitions(path); } catch { continue; }
    for (const entry of entries) {
      if (entry.technology!==id) continue;
      for (const name of [entry.name,entry.id].filter(Boolean)) {
        const key = entry.kind+'::'+name;
        if (!index.has(key)) index.set(key,[]);
        index.get(key).push(entry);
      }
    }
  }
  if (elementProfiles) for (const refs of Object.values(elementProfiles)) {
    for (const ref of refs) {
      const candidates = new Map();
      for (const {technology,profile} of index.get('elements::'+ref.stereotype) || []) {
        if (ref.profile && profile!==ref.profile) continue;
        candidates.set(JSON.stringify([technology,profile]),{technology,profile});
      }
      ref.candidates = [...candidates.values()];
    }
  }
  const inferred = new Map(), ambiguous = [];
  for (const item of pending.values()) {
    const candidates = new Map();
    for (const entry of index.get(item.kind+'::'+item.name) || []) {
      const {technology,profile,diagramProfile} = entry;
      if (!profile || (item.namespace && ![technology,profile,diagramProfile].includes(item.namespace))) continue;
      candidates.set(JSON.stringify([technology,profile]),{technology,profile});
    }
    if (candidates.size>1) ambiguous.push({...item,candidates:[...candidates.values()]});
    if (candidates.size!==1) continue;
    const [[key,match]] = candidates;
    if (!inferred.has(key)) inferred.set(key,{...match,elements:0,relationships:0,diagrams:0});
    inferred.get(key)[item.kind]+=item.count;
  }
  const used = new Set(explicit);
  for (const {profile} of inferred.values()) used.add(profile);
  return {used:[...used], diagrams:[...diagrams], explicit:[...explicit], inferred:[...inferred.values()], ambiguous};
}

// Local installation paths are preferences. Only model semantics belong in SQLite.
function projectPolicy(file) {
  const db = new (require('node:sqlite').DatabaseSync)(file,{readOnly:true});
  const policy = new Map();
  try {
    for (const row of db.prepare(`SELECT AppliesTo, "Option" AS ids FROM t_genopt
        WHERE AppliesTo IN ('MDGRequire','MDGBlklist')`).all()) {
      for (const id of String(row.ids || '').split(',').map(x=>x.trim()).filter(Boolean)) {
        policy.set(id,row.AppliesTo==='MDGRequire' ? 'required' : 'disabled');
      }
    }
    return policy;
  } finally { db.close(); }
}

function installed(base) {
  const dirs = [path.dirname(base.technologyPath)];
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA,'Sparx Systems','EA','MDGTechnologies'));
  for (const root of [process.env.ProgramFiles,process.env['ProgramFiles(x86)']].filter(Boolean)) {
    for (const edition of ['EA','EA Trial']) dirs.push(path.join(root,'Sparx Systems',edition,'MDGTechnologies'));
  }
  const files = new Map();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      if (!entry.isFile() || !/\.xml$/i.test(entry.name)) continue;
      const file = path.join(dir,entry.name);
      let fd;
      try {
        fd = fs.openSync(file,'r');
        const buf = Buffer.alloc(8192);
        const head = buf.toString('utf8',0,fs.readSync(fd,buf));
        const id = /<Documentation\s[^>]*?\bid=["']([^"']+)["']/.exec(head)?.[1];
        if (id && !files.has(id)) files.set(id,file);
      } catch { /* unreadable technology */ }
      finally { if (fd!==undefined) fs.closeSync(fd); }
    }
  }
  return files;
}

function composeTechnologies(base, settings, policy = new Map()) {
  const rows = [], active = [], profiles = new Set(), diagrams = new Set();
  const mapping = {...base.typeMapping, elements:{...base.typeMapping.elements}, relationships:{...base.typeMapping.relationships}};
  const extra = new Map();
  const primaryId = base.typeMapping.technologyId;
  const configured = new Map(settings.map(row=>[row.id,row]));
  if (base.mdg && !configured.has(primaryId)) configured.set(primaryId,{id:primaryId,mode:'enabled'});
  const files = policy.size ? installed(base) : new Map();
  for (const [id,mode] of policy) {
    configured.set(id,{id,mode,native:true,path:configured.get(id)?.path || files.get(id)});
  }
  const primary = configured.get(primaryId);
  configured.delete(primaryId);
  for (const row of [primary,...configured.values()].filter(Boolean)) {
    const local = row.id === primaryId;
    const file = local && (base.mdg || !row.path) ? base.technologyPath : row.path;
    const record = {...row,path:file,local};
    rows.push(record);
    try {
      if (!file) throw new Error('未找到对应的 XML');
      const tech = !local ? readExtension(file) : base.mdg ? base :
        loadTechnology({technologyPath:file,mapping});
      if (tech.mdg?.id !== row.id) throw new Error('缺失或技术 ID 不匹配');
      const {mdg} = tech;
      Object.assign(record,{name:mdg.name,version:mdg.version,profiles:mdg.profiles,skipped:mdg.skipped,limited:mdg.native,hasRules:tech.hasRules});
      if (row.mode === 'disabled') continue;
      if (mdg.profiles.some(p=>profiles.has(p))) throw new Error('Profile 名称冲突');
      if (mdg.diagrams.some(d=>diagrams.has(d.stereotype))) throw new Error('Diagram 构造型冲突');
      mdg.profiles.forEach(p=>profiles.add(p));
      mdg.diagrams.forEach(d=>diagrams.add(d.stereotype));
      active.push(tech);
      if (!local) for (const kind of ['elements','relationships']) {
        Object.assign(mapping[kind],tech.mapping[kind]);
        for (const type of Object.keys(tech.mapping[kind])) extra.set(type,tech);
      }
    } catch (err) { record.error = err.message; }
  }
  const blocked = rows.some(r=>r.mode==='required' && r.error);
  const primaryTech = active.find(t=>t.mdg.id===primaryId);
  const off = primary?.mode==='disabled' || !!rows.find(r=>r.local && r.error);
  const list = active.flatMap(t=>t.mdg.diagrams.map(d=>({...d,technology:t.mdg.id})));
  mapping.diagramProfiles = list;
  const mdg = list.length ? {...active[0].mdg,diagrams:list} : undefined;
  const types = (kind,key) => [...(off ? [] : base[key]),...Object.keys(mapping[kind]).filter(k=>extra.has(k))];
  return {...base, mdg, typeMapping:mapping, extra, off, rows, blocked,
    elementTypes:types('elements','elementTypes'), relationshipTypes:types('relationships','relationshipTypes'),
    diagramTypes:mdg ? list.map(d=>d.stereotype) : base.diagramTypes,
    allows:(s,r,t)=>extra.has(r) ? extra.get(r).allows(s,r,t) :
      !off && !extra.has(s) && !extra.has(t) && (!primaryTech?.allows || primaryTech.allows(s,r,t)),
  };
}

module.exports = { installed, projectPolicy, loadTechnology, resolveDiagram, composeTechnologies, references, readExtension };
