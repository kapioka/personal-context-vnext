export const provenanceSql=`(SELECT json_group_array(json_array(event_id,relation,content_hash,sensitivity,evidence_basis)) FROM
  (SELECT s.event_id,s.relation,e.content_hash,e.sensitivity,e.evidence_basis FROM knowledge_sources s JOIN events e ON e.event_id=s.event_id
   WHERE s.knowledge_id=k.knowledge_id ORDER BY s.event_id,s.relation))`;

// related is the retained historical spelling of the symmetric related_to type.
export const pairTypeSql="CASE r.relation_type WHEN 'related' THEN 'related_to' ELSE r.relation_type END";
export const scopeConditions=`NOT EXISTS (SELECT 1 FROM json_each(?1,'$.entities') j LEFT JOIN knowledge k ON k.knowledge_id=json_extract(j.value,'$.knowledge_id')
 WHERE k.knowledge_id IS NULL OR k.version<>json_extract(j.value,'$.version') OR k.content_hash<>json_extract(j.value,'$.content_hash')
 OR k.status<>json_extract(j.value,'$.status') OR k.sensitivity<>json_extract(j.value,'$.sensitivity'))
 AND NOT EXISTS (SELECT 1 FROM json_each(?1,'$.evidence') j LEFT JOIN events e ON e.event_id=json_extract(j.value,'$.event_id')
 WHERE e.event_id IS NULL OR e.content_hash<>json_extract(j.value,'$.content_hash') OR e.sensitivity<>json_extract(j.value,'$.sensitivity')
 OR NOT EXISTS (SELECT 1 FROM knowledge_sources ks WHERE ks.knowledge_id=json_extract(j.value,'$.knowledge_id') AND ks.event_id=e.event_id AND ks.relation IN ('supports','context')))
 AND NOT EXISTS (SELECT 1 FROM json_each(?1,'$.provenance') j JOIN knowledge k ON k.knowledge_id=json_extract(j.value,'$.knowledge_id')
 WHERE ${provenanceSql}<>json_extract(j.value,'$.signature'))
 AND NOT EXISTS (SELECT 1 FROM json_each(?1,'$.pairs') p JOIN relations r
 ON r.source_type='knowledge' AND r.target_type='knowledge' AND ${pairTypeSql}=json_extract(p.value,'$[2]')
 AND ((r.source_id=json_extract(p.value,'$[0]') AND r.target_id=json_extract(p.value,'$[1]'))
 OR (json_extract(p.value,'$[3]')=1 AND r.source_id=json_extract(p.value,'$[1]') AND r.target_id=json_extract(p.value,'$[0]'))))`;
