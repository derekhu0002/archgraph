'use strict';
const fs=require('node:fs'); const path=require('node:path');
const ID=/^[A-Za-z0-9_-]{8,80}$/;
function fileFor(root,id,dir){if(typeof id!=='string'||!ID.test(id))throw new Error('invalid sessionId');const base=path.resolve(dir||path.join(root,'.argo','temp','session-boards'));const file=path.resolve(base,`${id}.json`);if(!file.startsWith(base+path.sep))throw new Error('invalid sessionId');return {base,file};}
function read(root,id,dir){const {file}=fileFor(root,id,dir);const board=JSON.parse(fs.readFileSync(file,'utf8'));if(Date.now()-Date.parse(board.updatedAt)>24*60*60*1000)throw new Error('session board expired');return board;}
function write(root,id,board,dir){const {base,file}=fileFor(root,id,dir);fs.mkdirSync(base,{recursive:true});const next={...board,sessionId:id,updatedAt:new Date().toISOString()};const tmp=`${file}.${process.pid}.tmp`;fs.writeFileSync(tmp,JSON.stringify(next,null,2));fs.renameSync(tmp,file);return next;}
module.exports={fileFor,read,write};
