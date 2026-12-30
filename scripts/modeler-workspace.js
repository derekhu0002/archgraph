'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {promisify}=require('node:util');
const exec=promisify(require('node:child_process').execFile);
const running=new Map();
function inspect(root) {
  if(!fs.statSync(root).isDirectory()) throw Error('请选择工作区目录');
  const entries=fs.readdirSync(root);
  const files=entries.filter(n=>/\.qea$/i.test(n)).sort().map(n=>path.join(root,n));
  const partial=fs.existsSync(path.join(root,'design','KG','SystemArchitecture.json'))||
    entries.some(n=>/\.(feap|eapx?)$/i.test(n));
  return {files,state:files.length>1?'multiple':files.length?'existing':partial?'partial':'new',
    custom:fs.existsSync(path.join(root,'.argo','schema'))};
}
async function bootstrap(root) {
  const database=require('../argo/scripts/neo4j-system-architecture-store').getDefaultNeo4jDatabaseName(root);
  const env={...process.env,ARGO_NEO4J_DATABASE:database,ARGO_REPO_ROOT:root,ARGO_EA_QEA:path.join(root,path.basename(root)+'.qea')};
  const args=[path.join(__dirname,'../bin/argo-init.js'),'--workspace',root,'--json'];
  const {stdout}=await exec(process.execPath,args,{cwd:root,env,windowsHide:true,timeout:600000,maxBuffer:32*1024*1024})
    .catch(()=>{throw Error('初始化未完成，请检查环境配置和 .argo/temp/argo-harness-init-report.json。若已生成 QEA 可直接打开。');});
  const report=JSON.parse(stdout.slice(stdout.indexOf('{')));
  if(report.status!=='ok'||(report.neo4j?.database && report.neo4j.database!==database)||
     report.qeaFullProjection?.status!=='ok'||path.resolve(report.qeaFullProjection.qea)!==path.resolve(env.ARGO_EA_QEA))
    throw Error('初始化报告未通过，检查 Neo4j 数据库和工作区配置');
  require('../argo/scripts/ea-mdg').writeMdgTechnology(root);
}
async function initialize(root,start=bootstrap) {
  const real=fs.realpathSync(root);
  if(real===path.parse(real).root) throw Error('请选择具体项目目录');
  const key=process.platform==='win32'?real.toLowerCase():real;
  if(running.has(key)) return running.get(key);
  const job=(async()=>{
    const {state}=inspect(root);
    if(state==='new') {
      for(const sub of ['design','design/KG','.argo','.argo/schema','.argo/ea','.argo/temp','.argo/temp/qea-backups']) {
        const dir=path.join(root,sub);
        if(fs.lstatSync(dir,{throwIfNoEntry:false})?.isSymbolicLink()) throw Error('初始化目录包含链接，请使用真实目录');
      }
      await start(root);
    }
    if(inspect(root).state!=='existing') throw Error('存在未完成的初始化或多个模型，请检查项目并明确选择 QEA 文件');
  })();
  running.set(key,job);
  try {await job;} finally {running.delete(key);}
}
module.exports={inspect,initialize};
