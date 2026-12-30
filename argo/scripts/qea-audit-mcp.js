'use strict';

// Audit is opt-in and uses journal event IDs, never semantic draft revisions.
const metadataSchema = {
  type:'object', additionalProperties:false,
  description:'Self-reported agent label and task context; not a verified user identity. Source is assigned by the writer.',
  properties:{ actor:{type:'string',maxLength:200}, task:{type:'string',maxLength:200,description:'Auto-group commits for this actor/task until first review. Pass current eventIds with reviewChangeSet.'}, reason:{type:'string',maxLength:2000} },
};
const querySchema = {
  type:'object', additionalProperties:false,
  description:'Query the durable journal instead of the session delta. Events newest first. Use setId to inspect a change set. For a comparison, pass fromEventId (exclusive) and toEventId (inclusive) to see each intervening change.',
  properties:{
    mode:{ type:'string',enum:['history','sets'],description:'Default history. Use sets to page through change sets.' },
    guid:{type:'string',description:'Only changes to this object, its owned items or its diagram membership.'},
    source:{type:'string',enum:['agent','modeler','ea','sync','external','restore']},
    actor:{type:'string'}, task:{type:'string'},
    eventId:{type:'string'}, setId:{type:'string'},
    fromEventId:{type:'string'}, toEventId:{type:'string'},
    includePresentation:{type:'boolean',description:'Opt in to position, route and style changes. Default false.'},
    limit:{type:'integer',minimum:1,maximum:100,description:'Events or sets per page, default 20.'},
    offset:{type:'integer',minimum:0,description:'Use the previous nextOffset.'},
  },
};

function validate(input, schema) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('audit must be an object');
  for (const [key,value] of Object.entries(input)) {
    const def = Object.hasOwn(schema.properties,key) && schema.properties[key];
    if (!def || (def.type === 'integer'
      ? !Number.isSafeInteger(value) || value < def.minimum || value > (def.maximum ?? Number.MAX_SAFE_INTEGER)
      : typeof value !== def.type) ||
      (def.enum && !def.enum.includes(value)) ||
      (def.type === 'string' && (!value.trim() || value.length > (def.maxLength ?? 4000)))) {
      throw new TypeError('Invalid audit.' + key);
    }
  }
  return input;
}

function semanticChange(change) {
  if (!['semantic','structure'].includes(change.category)) return null;
  // Added or removed records contain entire database rows, including visual fields.
  const { category } = require('./qea-audit-snapshot');
  const semantic = row => row && Object.fromEntries(Object.entries(row).filter(([key]) =>
    ['semantic','structure'].includes(category(change.kind,key))));
  return {...change, before:semantic(change.before), after:semantic(change.after)};
}

function read(file, args) {
  if (args.since !== undefined || args.endSession !== undefined) throw new Error('Use either audit or the session delta, not both');
  const filter = validate(args.audit,querySchema);
  const { mode='history',offset=0,limit=20 } = filter;
  const { events, sets, warnings } = require('./qea-audit').read(file);
  const page = (key,rows) => {
    const result = rows.slice(offset,offset+limit);
    const truncated = offset + result.length < rows.length;
    return {status:'passed',mode,[key]:result,total:rows.length,offset,limit,truncated,
      nextOffset:truncated ? offset+result.length : null,warnings};
  };
  const set = filter.setId && sets.find(s=>s.id===filter.setId);
  if (filter.setId && !set) throw new Error('Unknown change set: '+filter.setId);
  if (mode === 'sets') {
    if (Object.keys(filter).some(k=>!['mode','offset','limit','setId'].includes(k))) {
      throw new Error('Use history mode to filter individual events');
    }
    return page('sets',set ? [set] : sets);
  }
  function boundary(id,fallback) {
    if (!id) return fallback;
    const index = events.findIndex(e=>e.id===id);
    if (index < 0) throw new Error('Unknown event: '+id);
    return index;
  }
  const start = boundary(filter.toEventId,0);
  const end = boundary(filter.fromEventId,events.length);
  if (start>end) throw new Error('fromEventId must precede toEventId');
  const ids = set && new Set(set.eventIds);
  const guid = filter.guid?.toLowerCase();
  const matches = [];
  for (const event of events.slice(start,end)) {
    if (ids && !ids.has(event.id)) continue;
    if (filter.eventId && filter.eventId !== event.id) continue;
    if (['actor','task','source'].some(k=>filter[k] && event[k]!==filter[k])) continue;
    let changes = event.changes;
    if (guid) changes = changes.filter(c=>[c.guid,c.ownerGuid,c.diagramGuid].some(v=>v?.toLowerCase()===guid));
    if (!filter.includePresentation) changes = changes.map(semanticChange).filter(Boolean);
    if (changes.length) matches.push({...event,changes});
  }
  return {...page('events',matches), set, includePresentation:!!filter.includePresentation};
}

const setTypes = ['createChangeSet','reviewChangeSet'];
function writeSet(file,args) {
  if (args.mutations.length!==1 || args.audit!==undefined) throw new Error('Change set operations must be sent alone');
  // The workspace write guard treats dryRun:true as a read. Never call a persistent writer on that path.
  if (args.dryRun !== undefined && args.dryRun !== false) throw new Error('Change set operations do not support dryRun');
  const mutation = args.mutations[0];
  const journal = require('./qea-audit');
  let result;
  if (mutation.type==='createChangeSet') {
    const {eventIds,title,reason=''} = mutation;
    if (!Array.isArray(eventIds) || !eventIds.length || eventIds.some(id=>typeof id!=='string' || !id.trim()) ||
        typeof title!=='string' || !title.trim() || typeof reason!=='string') throw new Error('Require eventIds and title for createChangeSet');
    if (title.length>2000 || reason.length>2000) throw new Error('Change set title and reason are limited to 2000 characters each');
    result = journal.create(file,{eventIds,title,reason,source:'agent'});
  } else {
    const {id,status,review} = mutation;
    if (typeof id!=='string' || !id.trim() || !['accepted','changes_requested','pending'].includes(status) ||
        typeof review!=='string' || !review.trim()) throw new Error('Require id, status and review for reviewChangeSet');
    if (review.length>2000) throw new Error('Review is limited to 2000 characters');
    result = journal.review(file,{id,status,review,eventIds:mutation.eventIds,source:'agent'});
  }
  return {status:'passed',written:true,set:result.set};
}

module.exports = {metadataSchema,querySchema,read,setTypes,writeSet,metadata:input=>validate(input,metadataSchema)};
