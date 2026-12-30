'use strict';

const { fork } = require('node:child_process');
const { DatabaseSync, constants: sqlite } = require('node:sqlite');

// Bind the value separately, including EA's LIKE '%<Search Term>%' form.
function expand(sql) {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"]|"")*"|'(?:[^']|'')*'|<Search Term>|#WC#/gi, token => {
    if (token.startsWith("'")) return token.replace(/#WC#/gi,'%').replace(/<Search Term>/gi, "' || :term || '");
    if (token.startsWith('<')) return ':term';
    return token;
  });
}

function query(file, sql, term) {
  const db = new DatabaseSync(file, { readOnly:true, allowExtension:false });
  try {
    if (!db.setAuthorizer) throw new Error('SQL 搜索需要支持 SQLite 授权器的 Node.js 24.10+');
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA hard_heap_limit=67108864');
    db.setAuthorizer((action, arg, fn) => {
      if ([sqlite.SQLITE_SELECT,sqlite.SQLITE_READ,sqlite.SQLITE_RECURSIVE].includes(action)) return sqlite.SQLITE_OK;
      if (action === sqlite.SQLITE_FUNCTION && !/^(load_extension|readfile|writefile|fts3_tokenizer)$/i.test(fn)) return sqlite.SQLITE_OK;
      return sqlite.SQLITE_DENY;
    });
    const source = expand(sql.trim());
    const stmt = db.prepare(source);
    if (source.slice(stmt.sourceSQL.length).replace(/--[^\n]*|\/\*[\s\S]*?\*\//g,'').trim()) throw new Error('请一次执行一条 SQL');
    stmt.setReturnArrays(true);
    stmt.setReadBigInts(true);
    stmt.setAllowUnknownNamedParameters(true);
    const fields = stmt.columns();
    const columns = fields.map(c => c.name);
    const objectIndex = fields.findIndex(c => /^t_object$/i.test(c.table) && /^Object_ID$/i.test(c.column));
    const objectGuids = Object.create(null);
    const lookup = objectIndex >= 0 && !columns.some(c=>/^(CLASSGUID|ea_guid)$/i.test(c))
      ? db.prepare('SELECT ea_guid FROM t_object WHERE Object_ID=?') : null;
    if (!columns.length) throw new Error('仅允许只读查询');
    const rows = [];
    let size = 0;
    for (const row of stmt.iterate({ ':term':term })) {
      const values = row.map(v => v instanceof Uint8Array ? '[BLOB ' + v.length + ' B]' : v === null ? null : String(v));
      size += JSON.stringify(values).length;
      if (rows.length >= 5000 || size > 2000000) return { columns, rows, objectIndex, objectGuids, truncated:true };
      if (lookup && row[objectIndex] != null) {
        objectGuids[values[objectIndex]] ??= lookup.get(row[objectIndex])?.ea_guid;
      }
      rows.push(values);
    }
    return { columns, rows, objectIndex, objectGuids, truncated:false };
  } finally { db.close(); }
}

if (require.main === module) {
  process.once('message', ({file,sql,term}) => {
    try { process.send(query(file,sql,term)); }
    catch (e) { process.send({error:e.message}); }
    process.disconnect();
  });
}

// A separate process lets us interrupt expensive SQLite operations without
// blocking the workspace or changing the main process's SQLite heap limit.
let running = 0;
module.exports = async function search(file, { sql, term = '' }) {
  if (typeof sql !== 'string' || !sql.trim() || typeof term !== 'string') throw new Error('请输入 SQL 查询');
  if (running >= 3) throw new Error('已有多个查询正在运行，请稍后再试');
  running++;
  try {
    return await new Promise((resolve,reject) => {
      const child = fork(__filename, [], { silent:true, execArgv:['--max-old-space-size=128'] });
      const timer = setTimeout(() => { reject(new Error('查询超过 10 秒，请缩小范围')); child.kill(); },10000);
      child.once('message', data => data.error ? reject(new Error(data.error)) : resolve(data));
      child.once('error', reject);
      child.once('exit', () => { clearTimeout(timer); reject(new Error('查询进程退出，请缩小查询范围')); });
      child.send({ file, sql, term });
    });
  } finally { running--; }
};
