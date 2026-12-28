import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProfileFact } from './auto-memory-types.js';
import { inReadSnapshot } from './sqlite-utils.js';

type ProfileRevision = { facts: ProfileFact[]; sources: string[][] };
type Manifest = { objects: number[]; checksum: string };

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function fact(item: unknown): ProfileFact {
  if (!item || typeof item !== 'object') throw new Error('画像条目格式错误。');
  const row = item as Record<string,unknown>;
  if (typeof row.content !== 'string' || !['self','third_party','inference'].includes(String(row.sourceType))
    || !Array.isArray(row.messageIds) || row.messageIds.some(id=>typeof id!=='string' || !id)) {
    throw new Error('画像缺少有效的原始依据。');
  }
  return item as ProfileFact;
}

function checkedManifest(data: unknown, personId: string, revision: number): number[] {
  const manifest = data as Partial<Manifest> | null;
  if (!Array.isArray(manifest?.objects) || !manifest.objects.every(id=>Number.isSafeInteger(id)&&id>0)
    || manifest.checksum !== digest([personId,revision,manifest.objects])) throw new Error('画像历史版本清单无效。');
  return manifest.objects;
}

function readRevision(db: DatabaseSync, personId: string, revision: number): (ProfileRevision & { archived: boolean }) | undefined {
  const row = db.prepare('SELECT facts_json FROM person_profile_revisions WHERE person_id=? AND revision=?').get(personId,revision);
  if (!row) return undefined;
  const data: unknown = JSON.parse(String(row.facts_json));
  if (Array.isArray(data)) {
    const facts = data.map(fact);
    const sources = facts.map((): string[] => []);
    const rows = db.prepare(`SELECT fact_index,message_id FROM person_profile_revision_sources
      WHERE person_id=? AND revision=? ORDER BY fact_index,message_id`).all(personId,revision);
    for (const source of rows) {
      const list = sources[Number(source.fact_index)];
      if (!list || typeof source.message_id !== 'string') throw new Error('画像来源与事实位置不一致。');
      list.push(source.message_id);
    }
    return {facts,sources,archived:false};
  }
  const objects = checkedManifest(data,personId,revision);
  const rows = db.prepare(`SELECT obj.fact_json,obj.digest,
      (SELECT json_group_array(message_id ORDER BY message_id) FROM profile_history_sources WHERE object_id=obj.id) AS sources
    FROM json_each(?) ref LEFT JOIN profile_history_objects obj ON obj.id=ref.value AND obj.person_id=?
    ORDER BY ref.key`).all(JSON.stringify(objects),personId);
  const facts: ProfileFact[] = [], sources: string[][] = [];
  for (const stored of rows) {
    if (stored.fact_json == null) throw new Error('画像历史对象缺失或归属错误。');
    const value = fact(JSON.parse(String(stored.fact_json)));
    const links = JSON.parse(String(stored.sources)) as string[];
    if (digest([value,links]) !== stored.digest) throw new Error('历史画像或来源校验不一致。');
    facts.push(value);
    sources.push(links);
  }
  return {facts,sources,archived:true};
}

export function readProfileRevision(db: DatabaseSync, personId: string, revision: number): ProfileRevision | undefined {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('画像版本号无效。');
  const value = inReadSnapshot(db, () => readRevision(db,personId,revision));
  return value && {facts:value.facts,sources:value.sources};
}

export function countProfileStates(db: DatabaseSync, personId: string, hasSources: boolean): number {
  const rows = db.prepare('SELECT revision,facts_json FROM person_profile_revisions WHERE person_id=? ORDER BY revision');
  let previous: { revision: number; objects?: string; snapshot?: string } | undefined;
  let count = 0;
  for (const row of rows.iterate(personId)) {
    const revision = Number(row.revision);
    const data: unknown = JSON.parse(String(row.facts_json));
    if (!Array.isArray(data)) {
      // Object IDs include the full evidence. Expand only at the boundary with raw revisions.
      const objects = JSON.stringify(checkedManifest(data,personId,revision));
      if (previous?.objects !== objects) count++;
      previous = {revision,objects};
    } else {
      const snapshot = JSON.stringify(hasSources ? readProfileRevision(db,personId,revision) : data);
      const prior = previous?.objects
        ? JSON.stringify(readProfileRevision(db,personId,previous.revision))
        : previous?.snapshot;
      if (snapshot !== prior) count++;
      previous = {revision,snapshot};
    }
  }
  return count;
}

/** The current revision stays directly readable. Only pack its predecessor after all evidence has been inherited. */
export function archiveProfileRevision(db: DatabaseSync, personId: string, revision: number): void {
  if (revision === 0) return;
  if (!db.isTransaction) throw new Error('归档必须与画像更新使用同一个事务。');
  if (!db.prepare('SELECT 1 FROM persons WHERE id=? AND revision>?').get(personId,revision)) {
    throw new Error('只能归档已被取代的历史画像。');
  }
  const original = readRevision(db,personId,revision);
  if (!original) throw new Error('缺少原画像版本。');
  if (original.archived) return;

  const find = db.prepare('SELECT id FROM profile_history_objects WHERE person_id=? AND digest=?');
  const add = db.prepare('INSERT INTO profile_history_objects(person_id,fact_json,digest) VALUES (?,?,?)');
  const addSource = db.prepare('INSERT INTO profile_history_sources(object_id,message_id) VALUES (?,?)');
  const objects = original.facts.map((entry,index)=>{
    const sources = original.sources[index]!;
    const key = digest([entry,sources]);
    const found = find.get(personId,key);
    if (found) return Number(found.id);
    const id = Number(add.run(personId,JSON.stringify(entry),key).lastInsertRowid);
    for (const source of sources) addSource.run(id,source);
    return id;
  });
  const manifest: Manifest = { objects, checksum:digest([personId,revision,objects]) };
  db.prepare('UPDATE person_profile_revisions SET facts_json=? WHERE person_id=? AND revision=?')
    .run(JSON.stringify(manifest),personId,revision);
  const reread = readProfileRevision(db,personId,revision);
  if (JSON.stringify(reread) !== JSON.stringify({facts:original.facts,sources:original.sources})) {
    throw new Error('历史画像归档前后不一致。');
  }
  db.prepare('DELETE FROM person_profile_revision_sources WHERE person_id=? AND revision=?').run(personId,revision);
}

export function migrateProfileHistory(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS profile_history_objects (
      id INTEGER PRIMARY KEY NOT NULL,
      person_id TEXT NOT NULL REFERENCES persons(id),
      fact_json TEXT NOT NULL,
      digest TEXT NOT NULL,
      UNIQUE(person_id,digest)
    );
    CREATE TABLE IF NOT EXISTS profile_history_sources (
      object_id INTEGER NOT NULL REFERENCES profile_history_objects(id),
      message_id TEXT NOT NULL REFERENCES messages(id),
      PRIMARY KEY(object_id,message_id)
    ) WITHOUT ROWID;
  `);
  const revisions = db.prepare(`SELECT r.person_id,r.revision FROM person_profile_revisions r
    JOIN persons p ON p.id=r.person_id WHERE r.revision<p.revision ORDER BY r.person_id,r.revision`).all();
  for (const row of revisions) {
    if (typeof row.person_id !== 'string' || typeof row.revision !== 'number') throw new Error('版本索引无效。');
    archiveProfileRevision(db, row.person_id, row.revision);
  }
}
