'use strict';

// Modeler HTTP service. The workspace .qea model is the only data source: every
// read is parsed from SQLite and every write goes through modeler-qea's
// EA-compatible working-model layer (backup + cross-process lock + transaction).

const http = require('node:http');
const technologies = require('./modeler-mdg');
const { environment, SettingsError } = require('./modeler-environment');
const fs = require('node:fs');
const path = require('node:path');

const {
  DIAGRAM_TYPES,
  resolveQeaTarget,
  assertQeaModel,
  loadModelerSchema,
  relationshipOptions,
  readModelerModel,
  applyModelerMutations,
} = require('./modeler-qea.js');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const REPO_ROOT = path.resolve(__dirname, '..');

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
});

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function serveStatic(res, filePath, baseDir) {
  const safe = path.resolve(filePath);
  const base = path.resolve(baseDir || path.dirname(filePath));
  if (safe !== base && !safe.startsWith(base + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('forbidden');
  }
  if (!fs.existsSync(safe)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('not found');
  }
  const ext = path.extname(safe).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  return res.end(fs.readFileSync(safe));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, `请求体过大（上限 ${limit} 字节）`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJsonBody(req, limit) {
  const payload = await readBody(req, limit);
  if (!payload.trim()) return {};
  try {
    return JSON.parse(payload);
  } catch (error) {
    throw new HttpError(400, `JSON 解析失败：${error.message}`);
  }
}

function statusForError(error) {
  if (error instanceof HttpError) return error.status;
  const message = String(error && error.message ? error.message : error);
  if (error.code==='QEA_STALE' || /canonical-owned|read-only/i.test(message)) return 409;
  if (/not found/i.test(message)) return 404;
  if (/unsupported|required|must|not declared|no element type|no relationship type|invalid|too |multiple|matched|violates|cannot|already exists|EA GUID/i.test(message)) return 400;
  return 500;
}

function createProject(options) {
  const workspaceRoot = path.resolve(options.workspaceRoot || process.cwd());
  const target = options.qeaPath
    ? { qeaPath: path.resolve(options.qeaPath), workspaceRoot, source: options.source || 'explicit' }
    : resolveQeaTarget({ workspaceRoot, qea: options.qea, env: options.env || process.env });
  const qeaPath = target.qeaPath;
  assertQeaModel(qeaPath);
  const projectId = require('node:crypto').createHash('sha256')
    .update(JSON.stringify([workspaceRoot, qeaPath])).digest('hex');
  const identity = { projectId, workspaceRoot, qeaPath };
  const settingsFile = path.join(options.settingsDir || path.join(require('node:os').homedir(),'.argo','modeler'), projectId+'.json');
  let settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile,'utf8')) : [];
  let base = options.context || loadModelerSchema(workspaceRoot,{multiple:true});
  let policy = technologies.projectPolicy(qeaPath);
  let context = technologies.composeTechnologies(base,settings,policy);
  function technologyStamp() {
    return JSON.stringify([base.technologyPath,...context.rows.map(s=>s.path)].map(file=>{
      const stat = file && fs.statSync(file,{throwIfNoEntry:false});
      return stat && [stat.mtimeMs,stat.ctimeMs,stat.size];
    }));
  }
  let stamp = technologyStamp();
  function refreshTechnology() {
    const latest = technologies.projectPolicy(qeaPath);
    if (technologyStamp() === stamp && JSON.stringify([...latest]) === JSON.stringify([...policy])) return;
    policy = latest;
    const next = loadModelerSchema(workspaceRoot,{multiple:true});
    if (base.mdg && !next.mdg && !settings.some(s=>s.id===base.mdg.id)) {
      settings = [...settings,{id:base.mdg.id,path:base.technologyPath,mode:'required'}];
    }
    base = next;
    context = technologies.composeTechnologies(base,settings,policy);
    stamp = technologyStamp();
  }
  function technologyStatus(elementProfiles) {
    const files = technologies.installed(base);
    for (const row of context.rows) if (row.path && !row.error) files.set(row.id,row.path);
    const refs = technologies.references(qeaPath,files,elementProfiles);
    const required = [...policy].filter(([,mode])=>mode==='required').map(([id])=>id);
    const enabled = context.rows.filter(r=>!r.error && r.mode!=='disabled');
    // Only explicit references warrant a missing-technology alert on startup.
    const missing = refs.explicit.filter(p=>!enabled.some(r=>r.profiles.includes(p)));
    const unknownDiagrams = refs.diagrams.filter(id=>!context.mdg?.diagrams.some(d=>d.diagramID===id || d.technology===id || d.diagramProfile===id));
    const available = [...files].filter(([id])=>!context.rows.some(r=>r.id===id && !r.error));
    return {...refs,required,rows:context.rows,available,missing,unknownDiagrams,blocked:context.blocked};
  }
  function configure(body) {
    const next = settings.slice();
    let id = body.id;
    let file;
    if (body.add) {
      file = localPath(body.add);
      id = technologies.readExtension(file).mdg.id;
    }
    const existing = context.rows.find(r=>r.id===id);
    if (policy.has(id) && (!file || policy.get(id)==='disabled')) throw new Error('该技术由 EA 项目选项控制');
    if (!existing && !file) throw new Error('未知的 MDG 技术');
    if (file && existing?.local && !existing.error && file!==base.technologyPath) throw new Error('不能覆盖工作区技术');
    const mode = body.mode || (existing?.mode==='required' ? 'required' : 'enabled');
    if (!['disabled','enabled','required','remove'].includes(mode)) throw new Error('未知的技术状态');
    const updated = next.filter(s=>s.id!==id);
    if (mode!=='remove') updated.push({id,path:file || existing.path,mode});
    else if (existing?.local) throw new Error('工作区技术只能禁用');
    const candidate = technologies.composeTechnologies(base,updated,policy);
    const error = candidate.rows.find(r=>r.error && r.id===id);
    if (error && mode!=='disabled' && mode!=='remove') throw new Error(error.error);
    fs.mkdirSync(path.dirname(settingsFile),{recursive:true});
    const temp = settingsFile+'.'+require('node:crypto').randomUUID();
    fs.writeFileSync(temp,JSON.stringify(updated),{flag:'wx'});
    fs.renameSync(temp,settingsFile);
    settings = updated;
    context = candidate;
    stamp = technologyStamp();
    return technologyStatus();
  }

  function readModel() {
    return readModelerModel(qeaPath, { typeMapping: context.typeMapping });
  }

  function info() {
    const model = readModel();
    return {
      ...identity,
      qeaFile: path.basename(qeaPath),
      source: target.source,
      schema: {
        drawingStyles: require('./modeler-styles').styles,
        mdg: context.mdg,
        language: context.language,
        elementTypes: context.elementTypes,
        relationshipTypes: context.relationshipTypes,
        actorElementType: context.ontology.actorElementType || null,
      },
      counts: {
        packages: model.packages.length,
        elements: model.elements.length,
        relationships: model.relationships.length,
        diagrams: model.diagrams.length,
      },
      draftRevision: model.draftRevision,
    };
  }

  async function mutate(mutations, dryRun, expectedRevision, agentAudit, studioRevision) {
    refreshTechnology();
    if (context.blocked) throw new HttpError(409,'缺少必需的 MDG 技术，请先在文件菜单中配置');
    return applyModelerMutations({
      qeaPath,
      workspaceRoot,
      mutations,
      expectedRevision,agentAudit,studioRevision,
      dryRun,
      context,
      lockOptions: options.lockOptions,
    });
  }

  async function singleMutation(mutation, dryRun) {
    const result = await mutate([mutation], dryRun);
    return {
      ok: true,
      result: result.results[0],
      draftRevision: result.draftRevision,
      backup: result.backup || null,
      dryRun: Boolean(dryRun),
      written: result.written,
    };
  }

  async function handle(req, res, url, pathname) {
    try {
      if (pathname.startsWith('/api/modeler/')) refreshTechnology();
      if (pathname === '/api/modeler/audit') {
        if (!localManagementRequest(req)) return sendJson(res,403,{error:'仅允许本机访问审计'});
        try {
          const body=await readJsonBody(req,MAX_BODY_BYTES);
          const audit=require('../argo/scripts/qea-audit');
          const file=qeaPath;
          switch(body.action) {
            case 'list': return sendJson(res,200,audit.read(file));
            case 'capture': return sendJson(res,200,audit.capture(file));
            case 'create': return sendJson(res,200,audit.create(file,body));
            case 'review': return sendJson(res,200,audit.review(file,{...body,source:'modeler'}));
            case 'preview':
            case 'restore':
              if(context.blocked) throw Error('缺少必需的 MDG 技术');
              return sendJson(res,200,await require('./modeler-audit-restore')({file,workspaceRoot,context,body}));
            default: throw Error('未知审计操作');
          }
        } catch(error) { return sendJson(res,400,{error:error.message}); }
      }
      if (pathname === '/api/modeler/search') {
        if (!localManagementRequest(req)) return sendJson(res,403,{error:'仅允许本机查询'});
        try {
          const result = await require('./modeler-search.js')(qeaPath, await readJsonBody(req, 131072));
          return sendJson(res,200,result);
        } catch (error) { return sendJson(res,400,{error:error.message}); }
      }
      if (pathname === '/api/modeler/technologies') {
        if (req.method==='GET') return sendJson(res,200,technologyStatus());
        if (!localManagementRequest(req)) return sendJson(res,403,{error:'仅允许本机操作'});
        try { return sendJson(res,200,configure(await readJsonBody(req,16384))); }
        catch (err) { return sendJson(res,400,{error:err.message}); }
      }
      if (req.method === 'GET' && pathname === '/api/modeler/info') {
        return sendJson(res, 200, info());
      }
      if (req.method === 'GET' && pathname === '/api/modeler/relationship-options') {
        const source = url.searchParams.get('source');
        const target = url.searchParams.get('target');
        if (![source, target].every(type => context.elementTypes.includes(type))) {
          return sendJson(res, 400, { error: '端点类型未在当前工作区声明' });
        }
        const types = relationshipOptions(context, source, target);
        return sendJson(res, 200, { types });
      }
      if (req.method === 'GET' && pathname === '/api/modeler/schema') {
        return sendJson(res, 200, {
          mdg: context.mdg,
          language: context.language,
          elementTypes: context.elementTypes,
          relationshipTypes: context.relationshipTypes,
          actorElementType: context.ontology.actorElementType || null,
        });
      }
      if (req.method === 'GET' && pathname === '/api/modeler/model') {
        const modelRevision=require('../argo/scripts/qea-audit').revision(qeaPath);
        const model = readModel();
        const elementProfiles = Object.create(null);
        const {missing,unknownDiagrams,blocked} = technologyStatus(elementProfiles);
        return sendJson(res, 200, {
          info: info(),
          modelRevision,
          elementProfiles,
          technologyWarnings:{missing,unknownDiagrams,blocked},
          packages: model.packages,
          elements: model.elements,
          relationships: model.relationships,
          diagrams: model.diagrams,
        });
      }
      if (req.method === 'GET' && pathname === '/api/modeler/packages') {
        return sendJson(res, 200, { packages: readModel().packages });
      }
      if (req.method === 'GET' && pathname === '/api/modeler/elements') {
        return sendJson(res, 200, { elements: readModel().elements });
      }
      if (req.method === 'GET' && pathname === '/api/modeler/relationships') {
        return sendJson(res, 200, { relationships: readModel().relationships });
      }
      if (req.method === 'GET' && pathname === '/api/modeler/diagrams') {
        return sendJson(res, 200, { diagrams: readModel().diagrams });
      }
      if (req.method === 'GET' && pathname === '/api/modeler/tree') {
        const model = readModel();
        const byPackage = new Map(model.packages.map((pkg) => [pkg.ea_guid, { ...pkg, diagrams: [] }]));
        for (const diagram of model.diagrams) {
          const node = byPackage.get(diagram.packageGuid);
          if (node) node.diagrams.push({
            ea_guid: diagram.ea_guid,
            name: diagram.name,
            type: diagram.type,
            description: diagram.description,
            provenance: diagram.provenance,
            parentElementGuid: diagram.parentElementGuid,
            memberCount: (diagram.geometry && diagram.geometry.elements ? diagram.geometry.elements.length : 0),
            linkCount: (diagram.geometry && diagram.geometry.links ? diagram.geometry.links.filter(l=>!l.unplaced && !l.hidden && !l.composition?.nested).length : 0),
          });
        }
        return sendJson(res, 200, {
          packages: [...byPackage.values()],
          diagramTypes: context.diagramTypes || DIAGRAM_TYPES,
        });
      }
      if (req.method === 'GET' && pathname === '/api/modeler/diagram-types') {
        return sendJson(res, 200, { diagramTypes: context.diagramTypes || DIAGRAM_TYPES });
      }

      const diagramMatch = pathname.match(/^\/api\/modeler\/diagrams\/([^/]+)$/);
      if (req.method === 'GET' && diagramMatch) {
        const model = readModel();
        const locator = diagramMatch[1];
        const diagram = model.diagrams.find((entry) => entry.ea_guid === locator || entry.view_id === locator);
        if (!diagram) throw new HttpError(404, `diagram not found: ${locator}`);
        return sendJson(res, 200, { diagram });
      }
      const geometryMatch = pathname.match(/^\/api\/modeler\/diagrams\/([^/]+)\/geometry$/);
      if (req.method === 'GET' && geometryMatch) {
        const model = readModel();
        const locator = geometryMatch[1];
        const diagram = model.diagrams.find((entry) => entry.ea_guid === locator || entry.view_id === locator);
        if (!diagram) throw new HttpError(404, `diagram not found: ${locator}`);
        return sendJson(res, 200, { diagram: { ea_guid: diagram.ea_guid, view_id: diagram.view_id, name: diagram.view_name, provenance: diagram.provenance }, geometry: diagram.geometry, members: diagram.members });
      }

      if (req.method === 'POST' && pathname === '/api/modeler/mutations') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const result = await mutate(body.mutations, body.dryRun === true,body.expectedRevision);
        return sendJson(res, 200, result);
      }
      if (req.method === 'POST' && pathname === '/api/modeler/elements') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        return sendJson(res, 200, await singleMutation({
          type: 'addElement',
          packageGuid: body.packageGuid,
          element: body.element || body,
          diagramGuid: body.diagramGuid || body.diagram_guid,
          geometry: body.geometry,
        }, body.dryRun === true));
      }
      if (req.method === 'POST' && pathname === '/api/modeler/relationships') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        return sendJson(res, 200, await singleMutation({
          type: 'addRelationship',
          relationship: body.relationship || body,
          diagramGuid: body.diagramGuid || body.diagram_guid,
          path: body.path,
          points: body.points,
          geometry: body.geometry,
          edge: body.edge,
          mode: body.mode, tree: body.tree, style: body.style,
        }, body.dryRun === true));
      }
      if (req.method === 'POST' && pathname === '/api/modeler/diagrams') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        return sendJson(res, 200, await singleMutation({
          type: 'addDiagram',
          packageGuid: body.packageGuid,
          diagram: body.diagram || body,
        }, body.dryRun === true));
      }

      const elementMatch = pathname.match(/^\/api\/modeler\/elements\/([^/]+)$/);
      if (elementMatch) {
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          return sendJson(res, 200, await singleMutation({ type: 'updateElement', guid: elementMatch[1], patch: body.patch || body }, body.dryRun === true));
        }
        if (req.method === 'DELETE') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          return sendJson(res, 200, await singleMutation({ type: 'removeElement', guid: elementMatch[1] }, body.dryRun === true));
        }
      }
      const relationshipMatch = pathname.match(/^\/api\/modeler\/relationships\/([^/]+)$/);
      if (relationshipMatch) {
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          return sendJson(res, 200, await singleMutation({ type: 'updateRelationship', guid: relationshipMatch[1], patch: body.patch || body }, body.dryRun === true));
        }
        if (req.method === 'DELETE') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          return sendJson(res, 200, await singleMutation({ type: 'removeRelationship', guid: relationshipMatch[1] }, body.dryRun === true));
        }
      }
      const diagramIdMatch = pathname.match(/^\/api\/modeler\/diagrams\/([^/]+)$/);
      if (diagramIdMatch) {
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          return sendJson(res, 200, await singleMutation({ type: 'updateDiagram', guid: diagramIdMatch[1], patch: body.patch || body }, body.dryRun === true));
        }
        if (req.method === 'DELETE') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          return sendJson(res, 200, await singleMutation({ type: 'removeDiagram', guid: diagramIdMatch[1] }, body.dryRun === true));
        }
      }
      const layoutMatch = pathname.match(/^\/api\/modeler\/diagrams\/([^/]+)\/layout$/);
      if (req.method === 'POST' && layoutMatch) {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        return sendJson(res, 200, await singleMutation({
          type: 'layoutDiagram',
          diagramGuid: layoutMatch[1],
          mode: body.mode,
          layout: body.layout,
          route: body.route,
          reroute: body.reroute,
          options: body.options,
        }, body.dryRun === true));
      }
      const routeMatch = pathname.match(/^\/api\/modeler\/diagrams\/([^/]+)\/route$/);
      if (req.method === 'POST' && routeMatch) {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        return sendJson(res, 200, await singleMutation({
          type: 'routeDiagram',
          diagramGuid: routeMatch[1],
          relationshipGuid: body.relationshipGuid || body.guid,
          reroute: body.reroute !== false,
        }, body.dryRun === true));
      }
      const diagramElementGeometryMatch = pathname.match(/^\/api\/modeler\/diagrams\/([^/]+)\/elements\/([^/]+)\/geometry$/);
      if (req.method === 'PUT' && diagramElementGeometryMatch) {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        return sendJson(res, 200, await singleMutation({
          type: 'setElementGeometry',
          diagramGuid: diagramElementGeometryMatch[1],
          guid: diagramElementGeometryMatch[2],
          geometry: body.geometry || body,
        }, body.dryRun === true));
      }
      const diagramElementMatch = pathname.match(/^\/api\/modeler\/diagrams\/([^/]+)\/elements\/([^/]+)$/);
      if (diagramElementMatch) {
        if (req.method === 'POST') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          return sendJson(res, 200, await singleMutation({
            type: 'addExistingElementToDiagram',
            diagramGuid: diagramElementMatch[1],
            guid: diagramElementMatch[2],
            geometry: body.geometry,
          }, body.dryRun === true));
        }
        if (req.method === 'DELETE') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          return sendJson(res, 200, await singleMutation({
            type: 'removeExistingElementFromDiagram',
            diagramGuid: diagramElementMatch[1],
            guid: diagramElementMatch[2],
          }, body.dryRun === true));
        }
      }
      const diagramRelationshipGeometryMatch = pathname.match(/^\/api\/modeler\/diagrams\/([^/]+)\/relationships\/([^/]+)\/geometry$/);
      if (req.method === 'PUT' && diagramRelationshipGeometryMatch) {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        return sendJson(res, 200, await singleMutation({
          type: 'setRelationshipGeometry',
          diagramGuid: diagramRelationshipGeometryMatch[1],
          guid: diagramRelationshipGeometryMatch[2],
          path: body.path,
          points: body.points,
          geometry: body.geometry,
          edge: body.edge,
          mode: body.mode, tree: body.tree, style: body.style,
        }, body.dryRun === true));
      }
      const diagramRelationshipMatch = pathname.match(/^\/api\/modeler\/diagrams\/([^/]+)\/relationships\/([^/]+)$/);
      if (diagramRelationshipMatch) {
        if (req.method === 'POST') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          return sendJson(res, 200, await singleMutation({
            type: 'addExistingRelationshipToDiagram',
            diagramGuid: diagramRelationshipMatch[1],
            guid: diagramRelationshipMatch[2],
            path: body.path,
            points: body.points,
            geometry: body.geometry,
            edge: body.edge,
            mode: body.mode, tree: body.tree, style: body.style,
          }, body.dryRun === true));
        }
        if (req.method === 'DELETE') {
          const body = await readJsonBody(req, MAX_BODY_BYTES);
          return sendJson(res, 200, await singleMutation({
            type: 'removeExistingRelationshipFromDiagram',
            diagramGuid: diagramRelationshipMatch[1],
            guid: diagramRelationshipMatch[2],
          }, body.dryRun === true));
        }
      }

      return sendJson(res, 404, { error: `not found: ${pathname}` });
    } catch (error) {
      const status = statusForError(error);
      if (status >= 500) console.error('[modeler-service]', error);
      return sendJson(res, status, { error: error.message || String(error) });
    }
  }

  return { identity, handle, info, readModel, mutate, qeaPath, workspaceRoot, get context() { return context; } };
}

function localManagementRequest(req) {
  const authority = req.headers.host;
  return !(req.method !== 'POST' || req.headers['x-modeler-open'] !== '1' ||
          !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
          !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(authority) ||
          req.headers.origin !== 'http://' + authority);
}

function localPath(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input) || /^[\\/]{2}/.test(input)) {
    throw new Error('请选择本机的绝对路径');
  }
  return path.resolve(input);
}

function createModelerService(options = {}) {
  const host = options.host || process.env.MODELER_HOST || DEFAULT_HOST;
  const port = options.port !== undefined
    ? options.port
    : process.env.MODELER_PORT ? Number(process.env.MODELER_PORT) : DEFAULT_PORT;
  const staticDir = path.resolve(options.staticDir || path.join(REPO_ROOT, 'web'));
  const primary = options.choose ? null : createProject(options);
  const studios=new Map();
  const projects = new Map(primary ? [[primary.identity.projectId, primary]] : []);
  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendJson(res, 400, { error: '非法的 URL 编码' });
    }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/modeler.html')) {
      res.setHeader('X-Frame-Options','DENY');
      return serveStatic(res, path.join(staticDir, 'modeler.html'), staticDir);
    }
    if (req.method === 'GET' && pathname === '/studio-markdown.js') {
      return serveStatic(res, require.resolve('markdown-it/browser'));
    }
    if (req.method === 'GET' && (pathname === '/modeler.js' || pathname === '/modeler-search.js' ||
        ['/modeler-studio.js','/modeler-studio.css','/modeler-nested.js','/modeler-audit.js','/modeler-audit.css','/modeler-audit-visual.js'].includes(pathname) || pathname === '/modeler-routes.js' || pathname === '/modeler-skins.js' || pathname === '/modeler-skins.css' || pathname === '/modeler-sketch.js' || pathname === '/modeler-connectors.js' || pathname === '/app.js' || pathname === '/style.css')) {
      const targetName = pathname === '/modeler.js' ? 'modeler.js' : pathname.slice(1);
      return serveStatic(res, path.join(staticDir, targetName), staticDir);
    }
    if (req.method === 'GET' && pathname === '/vendor/elk.bundled.js') {
      return serveStatic(res,require.resolve('elkjs/lib/elk.bundled.js'));
    }
    if (req.method === 'GET' && pathname.startsWith('/vendor/')) {
      return serveStatic(res, path.join(staticDir, pathname.slice(1)), staticDir);
    }
    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    const route = pathname;
    if (route === '/api/modeler/environment') {
      res.setHeader('Cache-Control','no-store');
      if (!localManagementRequest(req) || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site']!=='same-origin'))
        return sendJson(res,403,{error:'仅允许本机建模工具访问配置'});
      try {
        const project = projects.get(req.headers['x-modeler-project']) || primary;
        const body = await readJsonBody(req, 65536);
        return sendJson(res,200,environment(body,project?.workspaceRoot,options.environmentDir));
      } catch (error) {
        if (error instanceof SettingsError) return sendJson(res,error.status,{error:error.message});
        return sendJson(res,400,{error:'无法读取或保存配置，请检查文件格式与权限。'});
      }
    }
    if (['open','browse','inspect','initialize'].some(op=>route==='/api/modeler/projects/'+op)) {
      if (!localManagementRequest(req)) {
        return sendJson(res, 403, { error:'仅允许本机建模工具打开项目' });
      }
      try {
        const body = await readJsonBody(req, 16384);
        const target = localPath(body.path);
        const stat = fs.statSync(target);
        const workspace=require('./modeler-workspace');
        if (route.endsWith('/inspect')) return sendJson(res,200,workspace.inspect(target));
        if (route.endsWith('/initialize')) await workspace.initialize(target,options.initializeWorkspace);
        if (route.endsWith('/browse')) {
          const dir = stat.isDirectory() ? target : path.dirname(target);
          const entries = fs.readdirSync(dir, { withFileTypes:true })
            .filter(e => e.isDirectory() || (e.isFile() && /\.qea$/i.test(e.name)))
            .map(e => ({ name:e.name, path:path.join(dir,e.name), folder:e.isDirectory() }))
            .sort((a,b) => b.folder-a.folder || a.name.localeCompare(b.name));
          return sendJson(res, 200, { dir, parent:path.dirname(dir), entries });
        }
        const workspaceRoot = stat.isDirectory() ? target :
          body.workspaceRoot ? localPath(body.workspaceRoot) : path.dirname(target);
        if (!fs.statSync(workspaceRoot).isDirectory()) throw new Error('工作区目录无效');
        const qeaPath = stat.isDirectory() ? resolveQeaTarget({ workspaceRoot, env:{} }).qeaPath : target;
        if (!/\.qea$/i.test(qeaPath) || !fs.statSync(qeaPath).isFile()) throw new Error('请选择 .qea 文件');
        const project = createProject({ workspaceRoot, qeaPath, settingsDir:options.settingsDir });
        project.info(); // Validate the model before publishing a binding.
        projects.set(project.identity.projectId, project);
        return sendJson(res, 200, project.identity);
      } catch (error) {
        return sendJson(res, 400, { error:error.message });
      }
    }
    const id = req.headers['x-modeler-project'];
    const project = id === undefined ? primary : projects.get(id);
    if (!project && id === undefined && route === '/api/modeler/projects/current') {
      return sendJson(res, 200, { choose:true, workspaceRoot:options.workspaceRoot });
    }
    if (!project) return sendJson(res, 409, { error:'项目未打开，请重新打开项目' });
    if (route === '/api/modeler/projects/current') return sendJson(res, 200, project.identity);
    if(route==='/api/modeler/studio') {
      res.setHeader('Cache-Control','no-store');
      if(!localManagementRequest(req)) return sendJson(res,403,{error:'仅允许本机访问助手'});
      try {
        const body=await readJsonBody(req,128*1024);
        const key=project.identity.projectId;
        if(!studios.has(key)) {
          const dir=path.join(options.settingsDir||path.join(require('node:os').homedir(),'.argo','modeler'),'studio');
          studios.set(key,require('./modeler-studio').createStudio(project,dir,options.runEngine));
        }
        return sendJson(res,200,await studios.get(key).request(body));
      } catch(e) {return sendJson(res,400,{error:e.message});}
    }
    return project.handle(req, res, url, pathname);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { error: error.message || String(error) });
    });
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const address = server.address();
        resolve({ host, port: address && address.port ? address.port : port });
      });
    });
  }

  function stop() {
    for(const studio of studios.values()) studio.close();
    studios.clear();
    return new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
  }

  return {
    server, start, stop, handle,
    info:primary?.info, mutate:primary?.mutate,
    qeaPath:primary?.qeaPath, workspaceRoot:primary?.workspaceRoot,
    get context() { return primary?.context; },
  };
}

module.exports = {
  DEFAULT_HOST,
  DEFAULT_PORT,
  HttpError,
  createModelerService,
};
