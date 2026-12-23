-- Newer SQLite versions, such as 3.54 in Bun 1.4.5, hand the JSON of a subquery to json_set as plain text, so a deletion saved both lists as text. json() around each keeps them lists.
DROP TRIGGER evaluation_fix_checks_forget_repeat;
--> statement-breakpoint
CREATE TRIGGER evaluation_fix_checks_forget_repeat AFTER DELETE ON runs
 WHEN EXISTS(SELECT 1 FROM evaluation_fix_checks WHERE instr(record,OLD.id)>0)
 BEGIN UPDATE evaluation_fix_checks SET record=json_set(record,
  '$.repeats',json((SELECT json_group_array(json(item)) FROM (SELECT CASE WHEN json_extract(value,'$.runId')=OLD.id
   THEN json_set(value,'$.checks',json('[]'),'$.problem','This run was deleted, and what its checks read was deleted with it.') ELSE value END item FROM json_each(record,'$.repeats') ORDER BY key))),
  '$.result.repeats',json((SELECT json_group_array(json(item)) FROM (SELECT CASE WHEN json_extract(value,'$.runId')=OLD.id AND json_extract(value,'$.problem') IS NOT NULL
   THEN json_set(value,'$.problem','This run was deleted, and what its checks read was deleted with it.') ELSE value END item FROM json_each(record,'$.result.repeats') ORDER BY key))))
  WHERE instr(record,OLD.id)>0 AND EXISTS(SELECT 1 FROM json_each(record,'$.repeats') WHERE json_extract(value,'$.runId')=OLD.id); END;
--> statement-breakpoint
-- A record that holds something else than JSON objects was never written by this program. It stays as it is, because an error here would keep the database from opening.
UPDATE evaluation_fix_checks SET record=json_set(record,'$.repeats',json(json_extract(record,'$.repeats')))
 WHERE CASE WHEN json_valid(record) THEN json_type(record,'$.repeats')='text' AND json_valid(json_extract(record,'$.repeats')) ELSE 0 END;
--> statement-breakpoint
UPDATE evaluation_fix_checks SET record=json_set(record,'$.result.repeats',json(json_extract(record,'$.result.repeats')))
 WHERE CASE WHEN json_valid(record) THEN json_type(record,'$.result.repeats')='text' AND json_valid(json_extract(record,'$.result.repeats')) ELSE 0 END;
--> statement-breakpoint
-- A later deletion could not look inside such a text, so what the deleted runs left behind goes now.
UPDATE evaluation_fix_checks SET record=json_set(record,'$.repeats',json((SELECT json_group_array(json(item)) FROM (SELECT CASE WHEN json_extract(value,'$.runId') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=json_extract(value,'$.runId'))
   THEN json_set(value,'$.checks',json('[]'),'$.problem','This run was deleted, and what its checks read was deleted with it.') ELSE value END item FROM json_each(record,'$.repeats') ORDER BY key))))
 WHERE CASE WHEN json_valid(record) THEN json_type(record,'$.repeats')='array' AND NOT EXISTS(SELECT 1 FROM json_each(record,'$.repeats') WHERE type<>'object') ELSE 0 END;
--> statement-breakpoint
UPDATE evaluation_fix_checks SET record=json_set(record,'$.result.repeats',json((SELECT json_group_array(json(item)) FROM (SELECT CASE WHEN json_extract(value,'$.runId') IS NOT NULL AND json_extract(value,'$.problem') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs WHERE id=json_extract(value,'$.runId'))
   THEN json_set(value,'$.problem','This run was deleted, and what its checks read was deleted with it.') ELSE value END item FROM json_each(record,'$.result.repeats') ORDER BY key))))
 WHERE CASE WHEN json_valid(record) THEN json_type(record,'$.result.repeats')='array' AND NOT EXISTS(SELECT 1 FROM json_each(record,'$.result.repeats') WHERE type<>'object') ELSE 0 END;
