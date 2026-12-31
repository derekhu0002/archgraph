'use strict';
const diagram = require('./gen-diagrams');

const dependencies = [[0,1,'Assigned To'],[1,3,'Depends On'],[3,2,'Depends On']];
diagram('team-graph-ontology','Team Graph · permitted endpoints',[
  [['Actor type','Agent Node'],['Element type','Team Node']],
  [['Element type','Service Node'],['Element type','Service Node']]
], dependencies);
diagram('team-graph-elements-relations','Team Graph · project model',[
  [['Agent Node','Agent 001'],['Team Node','Team A']],
  [['Service Node','Service B'],['Service Node','Service A']]
], dependencies);
diagram('team-graph-view-composition','Team Graph · view structure',[
  [['Root view','Project overview'],['Team Node','Team A']],
  [['Membership','4 elements, 3 links'],['Optional child view','Organization']]
], [[0,1,'includes'],[0,2,'shows'],[1,3,'parent element']]);
diagram('team-graph-recall-sequence','Team Graph · retrieval sequence',[
  [['Agent','Find dependencies'],['ARGO MCP','getSystemArchitecture']],
  [['Agent','Select a match'],['Search result','Ranked element IDs']],
  [['ARGO MCP','getIntentElementContext'],['Model','Team A and its links']]
], [[0,1,'1. Query by intent'],[1,3,'2. Retrieve'],[3,2,'3. Return matches'],[2,4,'4. Look up ID'],[4,5,'5. Read context']]);
