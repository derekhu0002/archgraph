'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { ENV_FILE_KEYS, ENV_FILE_SECRET_KEYS, APPROVED_EMBEDDING_VALUES, buildProfileConfiguration } =
  require('../argo/scripts/graph-rag/liveEmbeddingProviderConfig');
const { getArgoEnvPath } = require('../argo/scripts/argo-paths');

// Deliberately exclude host variables, executable extensions and live-test switches.
const fields = [
  ['Neo4j','ARGO_NEO4J_DATABASE_URL','连接地址',true],
  ['Neo4j','ARGO_NEO4J_DATABASE_USERNAME','用户名',true],
  ['Neo4j','ARGO_NEO4J_DATABASE_PASSWORD','密码',true],
  ['Neo4j','ARGO_NEO4J_DATABASE','数据库名'],
  ['向量模型','ARGO_EMBEDDING_PROFILE','配置模式',false,['approved','openai-compatible']],
  ['向量模型','ARGO_EMBEDDING_BASE_URL','服务地址',true],
  ['向量模型','ARGO_EMBEDDING_MODEL','模型名称',true],
  ['向量模型','ARGO_EMBEDDING_PROVIDER','服务商',true],
  ['向量模型','ARGO_EMBEDDING_MODEL_VERSION','模型版本',true],
  ['向量模型','ARGO_EMBEDDING_DIMENSIONS','向量维度',true],
  ['向量模型','QWEN_KEY','通用 API 密钥',true],
  ['向量模型','ARGO_EMBEDDING_API_KEY','独立向量密钥'],
  ['向量模型','ARGO_EMBEDDING_QUERY_INSTRUCTION','查询前缀'],
  ['重排','ARGO_SEMANTIC_RERANK','启用重排',false,['1','0']],
  ['重排','ARGO_RERANK_TRANSPORT','接口模式',false,['chat','native']],
  ['重排','ARGO_RERANK_BASE_URL','服务地址'],
  ['重排','ARGO_RERANK_MODEL','模型名称'],
  ['重排','ARGO_RERANK_PROVIDER','服务商'],
  ['重排','ARGO_RERANK_API_KEY','独立重排密钥'],
].map(([group,key,label,required=false,choices])=>{
  if (!ENV_FILE_KEYS.includes(key)) throw new Error('Unknown modeler setting: '+key);
  return {group,key,label,required,choices,secret:ENV_FILE_SECRET_KEYS.includes(key)};
});

class SettingsError extends Error {
  constructor(message,status=400) { super(message); this.status=status; }
}
const revisionKey = crypto.randomBytes(32);
const revision = raw => crypto.createHmac('sha256',revisionKey).update(raw).digest('hex');

function valid(field,value) {
  if (typeof value!=='string' || value.length>4096 || value.trim()!==value ||
      /[\x00-\x1f\x7f]|\s#|^["']/.test(value)) return false;
  if (!value) return true;
  if (field.choices) return field.choices.includes(value);
  if (field.key==='ARGO_EMBEDDING_DIMENSIONS') return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(+value);
  if (field.key.endsWith('_URL')) {
    try {
      const u=new URL(value);
      const protocol=field.group==='Neo4j' ? /^(neo4j|bolt)(\+s|\+ssc)?:$/ : /^https?:$/;
      return !!u.hostname && protocol.test(u.protocol) && !u.username && !u.password && !u.search && !u.hash;
    } catch {return false;}
  }
  return true;
}

function read(file) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return '';
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1 || stat.size>1024*1024 ||
      path.resolve(fs.realpathSync(file))!==file) throw new SettingsError('配置文件不是安全的本地普通文件。');
  return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(fs.readFileSync(file));
}

function snapshot(file,workspaceRoot,isolated) {
  const raw=read(file);
  const values=new Map(), warnings=[];
  let blocked='';
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const i=line.indexOf('='), key=line.slice(0,i).trim();
    if (i<1 || !ENV_FILE_KEYS.includes(key) || values.has(key)) {
      blocked='文件包含未知、重复或格式错误的配置项，请先检查 .env。';
      break;
    }
    values.set(key,line.slice(i+1).trim());
  }
  const overrides=new Set();
  if (workspaceRoot) {
    const local=path.resolve(workspaceRoot,'.argo','.env');
    if (local!==file && fs.existsSync(local)) {
      for (const line of read(local).split(/\r?\n/)) {
        const match=/^\s*(\w+)\s*=/.exec(line);
        if (match) overrides.add(match[1]);
      }
    }
  }
  if (!isolated && path.resolve(getArgoEnvPath())!==file && (process.env.ARGO_ENV_FILE || fs.existsSync(getArgoEnvPath())))
    warnings.push('运行时另有环境文件来源。这里仅编辑用户文件，请检查 ARGO_ENV_FILE 和工作区配置。');
  const effective={};
  const entries=fields.map(field=>{
    const {key,secret,required}=field;
    const value=values.get(key)||'';
    const host=isolated ? '' : process.env[key]||'';
    const active=host||value;
    effective[key]=active;
    const conflict=Boolean(host && value && host!==value);
    const missing=required && !active;
    const invalid=!valid(field,active);
    return {...field,configured:!!value,process:!!host,workspace:overrides.has(key),conflict,missing,invalid,
      value:secret || !valid(field,value) ? '' : value};
  });
  if (entries.some(f=>f.workspace)) warnings.push('工作区 .argo/.env 定义了同名项，可能覆盖用户配置。');
  if (entries.some(f=>f.conflict)) warnings.push('进程与文件中的值冲突，框架可能拒绝加载。请检查启动环境。');
  if (entries.some(f=>f.invalid)) warnings.push('存在格式不正确的配置，原值不会自动更改。');
  if (Object.keys(APPROVED_EMBEDDING_VALUES).every(k=>effective[k])) {
    try { buildProfileConfiguration(effective,effective.ARGO_EMBEDDING_PROFILE); }
    catch {warnings.push('向量模型参数与模式不符。可填入预设，或为自建服务选择 openai-compatible。');}
  }
  return {raw,report:{fields:entries,revision:revision(raw),blocked,warnings,defaults:APPROVED_EMBEDDING_VALUES,
    missing:entries.filter(f=>f.missing).length}};
}

// Match the provider's file policy even when the user's home is a Git worktree.
function checkGit(dir) {
  for (let at=dir;;at=path.dirname(at)) {
    if (fs.existsSync(path.join(at,'.git'))) break;
    if (at===path.dirname(at)) return;
  }
  const git=(...args)=>require('node:child_process').spawnSync('git',args,
    {cwd:dir,windowsHide:true,stdio:'ignore',timeout:3000}).status;
  if (git('ls-files','--error-unmatch','--','.env')!==1 || git('check-ignore','--quiet','--','.env')!==0)
    throw new SettingsError('配置文件必须被 Git 忽略且未纳入版本控制。');
}

function environment(body,workspaceRoot,environmentDir) {
  const dir=path.resolve(environmentDir||path.join(os.homedir(),'.argo'));
  const file=path.join(dir,'.env');
  const load=()=>snapshot(file,workspaceRoot,Boolean(environmentDir));
  const {raw,report}=load();
  if (body.changes===undefined) return report;
  if (report.blocked) throw new SettingsError(report.blocked);
  if (report.revision!==body.revision) throw new SettingsError('配置已变化，请重新读取后再保存。',409);
  if (!body.changes || typeof body.changes!=='object' || Array.isArray(body.changes)) throw new SettingsError('配置格式无效');
  const changes=new Map(Object.entries(body.changes));
  if (!changes.size) throw new SettingsError('没有变更');
  for (const [key,value] of changes) {
    const field=fields.find(f=>f.key===key);
    if (!field) throw new SettingsError('不支持此配置项。');
    if (!valid(field,value) || (field.secret && !value)) throw new SettingsError(field.group+' · '+field.label+' 格式不正确，请检查地址、维度、空格或换行。');
  }
  const newline=raw.includes('\r\n')?'\r\n':'\n';
  let updated=raw.replace(/^([ \t\uFEFF]*)(\w+)[ \t]*=.*$/gm,(line,indent,key)=>{
    if (!changes.has(key)) return line;
    const value=changes.get(key);
    changes.delete(key);
    return indent+key+'='+value;
  });
  if (updated && !updated.endsWith('\n')) updated+=newline;
  for (const [key,value] of changes) updated+=key+'='+value+newline;
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if (path.resolve(fs.realpathSync(dir))!==dir) throw new SettingsError('不支持重定向的配置目录。');
  checkGit(dir);
  const temp=path.join(dir,'.env.'+crypto.randomUUID()+'.tmp');
  try {
    fs.writeFileSync(temp,updated,{flag:'wx',mode:0o600});
    if (read(file)!==raw) throw new SettingsError('文件已被修改，请重新读取。',409);
    fs.renameSync(temp,file);
  } finally {fs.rmSync(temp,{force:true});}
  return load().report;
}

module.exports={environment,SettingsError};
