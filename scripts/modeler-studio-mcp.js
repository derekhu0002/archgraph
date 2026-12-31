'use strict';
// The server is launched from the installed Studio, never from a worker checkout.
const path=require('node:path');
const fs=require('node:fs');
const readline=require('node:readline');
const reads=new Set(['getSystemArchitecture','getIntentElementContext','getArchitectureViewContext',
  'queryNeo4jGraph','memory_search','qea_read_model','qea_find','qea_read_changes','qea_semantic_search']);

async function serve(root,qea,database,revision) {
  if(!path.isAbsolute(root)||!path.isAbsolute(qea)||!database||!revision) throw Error('Missing Studio binding');
  const real=p=>fs.realpathSync.native(p);
  const home=real(root),file=real(qea);
  process.chdir(home);
  console.log=console.error;
  delete process.env.ARGO_WORKSPACE_ROOT_TRUSTED;
  // Studio shares the user's deployed settings, never the source checkout's .env.
  process.env.ARGO_ENV_FILE=path.join(require('node:os').homedir(),'.argo','.env');
  Object.assign(process.env,{ARGO_REPO_ROOT:root,ARGO_EA_QEA:qea,ARGO_NEO4J_DATABASE:database});
  const server=require('../argo/scripts/argo-mcp-server.js');
  const audit=require('../argo/scripts/qea-audit.js');
  function check() {
    if(real(root)!==home||real(qea)!==file||audit.revision(qea)!==revision)
      throw Error('Studio 模型基线已变化，请返回主项目刷新并重新派发。');
  }
  async function handle(req) {
    if(req.id==null) return;
    if(req.method==='tools/list') {
      const result=await server.handleRequest(req);
      result.result.tools=result.result.tools.filter(t=>reads.has(t.name)).map(t=>{
        const properties={...t.inputSchema.properties};
        for(const key of ['workspaceRoot','projectId','architecturePath']) delete properties[key];
        return {...t,inputSchema:{...t.inputSchema,properties}};
      });
      return result;
    }
    if(req.method==='initialize'||req.method==='ping') return server.handleRequest(req);
    if(req.method!=='tools/call'||!reads.has(req.params?.name)) throw Error('Studio 只读架构连接禁止此操作');
    const args=req.params.arguments||{};
    if((args.workspaceRoot!==undefined&&(!path.isAbsolute(args.workspaceRoot)||real(args.workspaceRoot)!==home))||
       args.projectId!=null||args.architecturePath!=null||args.qeaPath!=null||args.database!=null)
      throw Error('禁止覆盖 Studio 已绑定的架构数据源');
    check();
    req.params.arguments={...args,workspaceRoot:root};
    const result=await server.handleRequest(req);
    check();
    return result;
  }
  const input=readline.createInterface({input:process.stdin,crlfDelay:Infinity});
  for await(const line of input) {
    if(!line.trim()) continue;
    let req,reply;
    try {req=JSON.parse(line);reply=await handle(req);}
    catch(e) {
      reply={jsonrpc:'2.0',id:req?.id??null,result:{isError:true,content:[{type:'text',text:e.message}]}};
    }
    if(reply) process.stdout.write(JSON.stringify(reply)+'\n');
  }
}
serve(...process.argv.slice(2)).then(()=>process.exit(0),e=>{console.error(e.message);process.exit(1);});
