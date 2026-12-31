'use strict';

// Studio's normal diagram style. Coordinates are in diagram units.
const fs = require('node:fs');
const path = require('node:path');
const out = path.join(__dirname, '..', 'docs', 'diagrams');
const escape = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;');

function diagram(name, title, rows, links) {
  const height = 76 + rows.length * 154;
  const svg = [`<svg xmlns="http://www.w3.org/2000/svg" width="800" height="${height}" viewBox="0 0 800 ${height}" role="img" aria-label="${escape(title)}">
  <defs>
    <pattern id="grid" width="12" height="12" patternUnits="userSpaceOnUse"><circle cx="6" cy="6" r=".8" fill="#d6dde5"/></pattern>
    <marker id="arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto"><path d="M1 1L9 5L1 9" fill="none" stroke="#343434"/></marker>
  </defs>
  <rect width="100%" height="100%" fill="white"/>
  <rect width="100%" height="100%" fill="url(#grid)"/>
  <g font-family="Segoe UI, Arial, sans-serif" text-anchor="middle" fill="#141414">
    <text x="400" y="34" font-size="19" font-weight="600">${escape(title)}</text>`];
  const nodes = rows.flat();
  nodes.forEach(([type,label,canonical],i) => {
    const x = 42 + i%2*458, y = 64 + Math.floor(i/2)*154;
    const style = canonical ? 'fill="#faf9ff" stroke="#695886" stroke-dasharray="6 4"' : 'fill="white" stroke="#222222"';
    svg.push(`    <g transform="translate(${x} ${y})">
      <rect width="258" height="86" ${style}/>
      <text x="129" y="22" font-size="15">${escape(type)}</text>
      <text x="129" y="48" font-size="18" font-weight="600">${escape(label)}</text>
    </g>`);
  });
  for (const [a,b,label] of links) {
    const horizontal = Math.floor(a/2) === Math.floor(b/2);
    const dx = horizontal ? Math.sign(b-a) : 0, dy = horizontal ? 0 : Math.sign(b-a);
    const x = 171 + a%2*458 + dx*129, y = 107 + Math.floor(a/2)*154 + dy*43;
    const w = dx*200, h = dy*68;
    svg.push(`    <path d="M${x} ${y}l${w} ${h}" stroke="#343434" stroke-width="1.4" marker-end="url(#arrow)"/>
    <text x="${x+w/2}" y="${y+h/2+(dx ? -10 : 5)}" font-size="16" stroke="white" stroke-width="6" paint-order="stroke">${escape(label)}</text>`);
  }
  const body = svg.join('\n') + '\n  </g>\n</svg>\n';
  if (process.argv.includes('--check')) new (require('@resvg/resvg-js').Resvg)(body).render();
  fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out, name + '.svg'),body);
  const labels = require('./diagram-zh.json');
  const localized = body.replace(/(<text [^>]+>)([^<]+)(<\/text>)/g, (_, start, value, end) => {
    if (!Object.hasOwn(labels, value)) throw new Error('Missing diagram translation: ' + value);
    return start + escape(labels[value]) + end;
  }).replace('aria-label="' + title + '"', 'lang="zh-CN" aria-label="' + escape(labels[title]) + '"');
  fs.mkdirSync(path.join(out, 'zh'), {recursive:true});
  fs.writeFileSync(path.join(out, 'zh', name + '.svg'), localized);

}
module.exports = diagram;

if (require.main === module) {
  diagram('ontology','Order review · permitted direction',[
    [['Business Actor','Release reviewer'],['Review Policy','Retry policy']]
  ],[[0,1,'Approves']]);
  diagram('studio','Order processing',[
    [['Component','Order Service'],['Interface','Submit order']],
    [['Test case','Retry with K-17'],['Constraint','One order per key']]
  ],[[0,1,'provides'],[1,3,'must satisfy'],[2,3,'verifies'],[2,0,'exercises']]);
  diagram('core-model','Architecture Driven Development',[
    [['Harness Design','AgentHarness'],['Target System Design','Target Project']],
    [['Agent','Developer'],['Component','Order Service',true]],
    [['Task','Implement retries'],['Test case','One order per key',true]]
  ],[[0,2,'configures'],[1,3,'contains'],[2,4,'implements'],[3,5,'has'],[4,5,'verified by']]);
  diagram('global-architecture','ArchGraph architecture',[
    [['Human','Architect'],['Agent','Codex or OpenCode']],
    [['Application','ArchGraph Studio'],['Interface','ARGO MCP']],
    [['Working model','EA .qea'],['Canonical model','Architecture graph',true]],
    [['Ontology','ArchiMate 3.2'],['Projection','Neo4j']]
  ],[[0,1,'delegates to'],[0,2,'models in'],[1,3,'calls'],[2,4,'edits'],[3,5,'accesses'],[4,5,'reviewed changes'],[6,4,'default vocabulary'],[5,7,'projects to']]);
  diagram('cap-memory-tiers','Agent memory',[
    [['Session','Working memory'],['T1','Active summary']],
    [['T2','Long-term memory'],['T3','Archive']]
  ],[[0,1,'loads'],[0,2,'recalls on demand'],[2,3,'archives']]);
  diagram('cap-lean-reads','Focused retrieval',[
    [['Agent','Task intent'],['Query','Semantic search']],
    [['Context','Selected element'],['Result','Ranked matches']]
  ],[[0,1,'guides'],[1,3,'returns'],[3,2,'select by ID']]);
}
