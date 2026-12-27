import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { MemoryError, type PrimaryPerson } from './memory-types.js';
import type { AutoMemoryJob, AutoMemoryMessage, AutoMemoryPipeline, AutoMemoryReason, AutoMemoryTaskInput, MaterialBackfillBatch, MaterialBackfillLimits, MaterialBackfillPlan, MaterialBackfillRun, PersonProfile, PersonProfilePending, ProfileFact, ProfileObservation, ProfileObservationOperation, SummaryCorrections, TopicRecord, ValidatedExtract } from './auto-memory-types.js';
import { SelfProfileStore } from './self-profile-store.js';
import { flushRetiredTopics, stageRetiredTopics } from './memory-topic-archive.js';
import { memoryWords, rawMemoryWords, STOP_WORDS } from './memory-text.js';
import { assertProfileCapacity, PERSON_PROFILE_OBSERVATION_LIMITS, PROFILE_OBSERVATION_SCENE_GAP_MS, profileCapacity } from './profile-limits.js';
import { assertProfileEvidenceStrength, assertLiveProfileProtocol, assertProfileProtocol, validateProfilePendingResults } from './profile-pending.js';
import { assertMemorySourceRange, assertProcessedRanges, COMPACT_TOPIC_LIMITS } from './memory-work.js';
import { memoryScheduleDue, memoryScheduleNextAt, noteMemoryContent, type MemoryScheduleActivity, type MemorySchedulePolicy } from './memory-schedule.js';
import { inferPersonProfileEvidence, isVerifiedOwnProfileSource, resolveProfileSubject, type ProfileSubjectCandidate, type ProfileSubjectEvidence } from './profile-attribution.js';
import { validateProfileUpdates } from './profile-updates.js';
import { materialProfileSources } from './material-profile-wire.js';
import { normalizeProfileObservationContent, observationSceneCount, sameObservationContent, validateProfileObservationOperations } from './profile-observations.js';
import { MemoryProposalRejectedError, MemoryStatePersistenceError } from './memory-diagnostics.js';
import { parseContextReferences, type ContextReference } from './context-references.js';
import { messagePeople } from './context-people.js';
import { CONTEXT_COMPACTION_LIMITS, selectCompressionBoundary, renderContextSummary,
  validateCompressionOutput } from './context-compaction.js';

const timestamp = () => new Date().toISOString();
const DEFAULT_COMPRESSION_INTERVAL_MS = 7 * 86_400_000;
const DEFAULT_COMPRESSION_IDLE_MS = 600_000;

export interface CompressionSchedulePolicy {
  intervalMs?: number;
  idleMs?: number;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const parseFrozen = <T>(value:unknown):T=>{
  try{return parse<T>(value);} catch(error){throw new MemoryStatePersistenceError('冻结整理状态不是有效JSON。',{cause:error});}
};
export const sameFact = (a:ProfileFact,b:ProfileFact) => a.content===b.content && a.sourceType===b.sourceType
  && (a.occurredAt??null)===(b.occurredAt??null) && (a.expiresAt??null)===(b.expiresAt??null)
  && JSON.stringify([...a.messageIds].sort())===JSON.stringify([...b.messageIds].sort());
export const sameFactContent = (a: ProfileFact, b: ProfileFact) => a.content.normalize('NFKC').trim() === b.content.normalize('NFKC').trim()
  && a.sourceType === b.sourceType && (a.occurredAt ?? null) === (b.occurredAt ?? null)
  && (a.expiresAt ?? null) === (b.expiresAt ?? null);

/** Called separately for each person; exact facts may share evidence, never identities or inferred meanings. */
export function mergeProfileFacts(facts: readonly ProfileFact[]): ProfileFact[] {
  const merged: ProfileFact[] = [];
  for (const fact of facts) {
    const existing = merged.find(old => sameFactContent(old, fact));
    if (existing) existing.messageIds = [...new Set([...existing.messageIds, ...fact.messageIds])];
    else merged.push({ ...fact, messageIds: [...fact.messageIds] });
  }
  return merged;
}

const samePending = (a: PersonProfilePending, b: PersonProfilePending) => a.id === b.id && a.content === b.content
  && a.sourceMessageId === b.sourceMessageId && a.sourceType === b.sourceType && JSON.stringify(a.subject) === JSON.stringify(b.subject);

export {
  migrateAutoMemory,
  migrateMemoryRetrieval,
  migrateRollingContext,
  migrateMemoryPipelines,
  migrateMaterialBackfill,
  migrateProfileAttribution,
} from './auto-memory-migrations.js';

export class ObsoletePersonalMemoryError extends Error {
  constructor() {
    super('个人长期事件协议已过期；固定输入与进度已保留，需操作者处理。');
    this.name = 'ObsoletePersonalMemoryError';
  }
}

/** Old frozen personal-event work is kept for explicit operator handling, never reinterpreted as a profile. */
export function assertCurrentMemoryProtocol(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { value.forEach(assertCurrentMemoryProtocol); return; }
  const object = value as Record<string, unknown>;
  if (object.memoryVersion !== undefined && object.memoryVersion !== 2) throw new Error('未知记忆任务协议。');
  if (object.materialsProtocol !== undefined && object.materialsProtocol !== 3) throw new Error('未知资料组件协议。');
  if (object.profileProposalProtocol !== undefined && (object.profileProposalProtocol !== 'delta-v1' || object.materialsProtocol !== 3)) {
    throw new Error('未知人物增量提案协议；固定输入与进度保持不变。');
  }
  if (object.extractionProtocol !== undefined && object.extractionProtocol !== 2) throw new Error('未知整理协议；固定输入与进度保持不变。');
  if (object.profileBaselineProtocol !== undefined && object.profileBaselineProtocol !== 1) throw new Error('未知画像基线协议；固定输入与进度保持不变。');
  if (object.profileAttributionProtocol !== undefined && object.profileAttributionProtocol !== 1) throw new Error('未知画像对象协议；固定输入与进度保持不变。');
  if (object.selfProfileProtocol !== undefined && object.selfProfileProtocol !== 2) throw new Error('未知AI画像协议；固定输入与进度保持不变。');
  if (object.purpose === 'memory' || object.memoryPending !== undefined || object.memoryArchives !== undefined) {
    throw new ObsoletePersonalMemoryError();
  }
  Object.values(object).forEach(assertCurrentMemoryProtocol);
}

export class AutoMemoryStore {
  readonly selfProfile: SelfProfileStore;
  private hasPendingTable = false;
  constructor(private readonly db: DatabaseSync, private readonly transaction?: <T>(operation: () => T) => T) {
    this.selfProfile = new SelfProfileStore(db, operation => this.atomic(operation));
  }
  private pendingTableReady(): boolean {
    if (this.hasPendingTable) return true;
    if (this.db.prepare("SELECT name FROM sqlite_master WHERE name='person_profile_pending'").get()) {
      this.hasPendingTable = true;
      return true;
    }
    return false;
  }
  private atomic<T>(operation: () => T): T {
    if (this.transaction) return this.transaction(operation);
    this.db.exec('SAVEPOINT auto_memory_operation');
    try { const result = operation(); this.db.exec('RELEASE SAVEPOINT auto_memory_operation'); return result; }
    catch (error) { this.db.exec('ROLLBACK TO SAVEPOINT auto_memory_operation; RELEASE SAVEPOINT auto_memory_operation'); throw error; }
  }
  ensurePerson(id: string): void {
    this.db.prepare('INSERT OR IGNORE INTO persons(id,created_at) VALUES (?,?)').run(id,timestamp());
  }
  ensureActorPerson(actorId: string): string {
    const existing = this.personForActor(actorId);
    if (existing) return existing;
    const actor = this.db.prepare(`SELECT b.person_id FROM actors a LEFT JOIN rooms r ON r.id=a.room_id
      LEFT JOIN person_bindings b ON b.channel=r.channel AND b.account=r.account AND b.room_type=r.room_type
      AND b.room_id=r.external_chat_id AND b.sender_id=a.external_user_id WHERE a.id=?`).get(actorId);
    if (!actor) throw new Error('人物身份不存在。');
    const personId = actor.person_id == null ? `actor:${actorId}` : String(actor.person_id);
    this.ensurePerson(personId);
    this.db.prepare('INSERT INTO actor_person_bindings VALUES (?,?)').run(actorId,personId);
    return personId;
  }
  personForActor(actorId: string): string | undefined {
    const row = this.db.prepare('SELECT person_id FROM actor_person_bindings WHERE actor_id=?').get(actorId);
    return row ? String(row.person_id) : undefined;
  }
  configurePersons(persons: readonly PrimaryPerson[]): void {
    const keys = new Set<string>();
    for (const person of persons) {
      if (!person || typeof person.id !== 'string' || !person.id.trim() || person.id.length>512 || !Array.isArray(person.bindings)) throw new Error('人物配置无效。');
      for (const binding of person.bindings) {
        const r = binding?.route;
        if (!r || ![r.channel,r.accountId,r.roomId,binding.senderId].every(v=>typeof v==='string' && v.length>0 && v.length<=512) || !['group','private'].includes(r.roomType)) throw new Error('人物绑定无效。');
        const key=JSON.stringify([r.channel,r.accountId,r.roomType,r.roomId,binding.senderId]);
        if(keys.has(key)) throw new Error('人物绑定不能重复。'); keys.add(key);
      }
    }
    this.atomic(()=>{
      this.db.exec('DROP INDEX active_person_profile');
      this.db.exec('DELETE FROM person_bindings');
      for (const person of persons) {
        this.ensurePerson(person.id);
        for(const b of person.bindings) this.db.prepare('INSERT INTO person_bindings VALUES (?,?,?,?,?,?)').run(b.route.channel,b.route.accountId,b.route.roomType,b.route.roomId,b.senderId,person.id);
      }
      for(const a of this.db.prepare(`SELECT a.id,b.person_id FROM actors a LEFT JOIN rooms r ON r.id=a.room_id LEFT JOIN person_bindings b
        ON b.channel=r.channel AND b.account=r.account AND b.room_type=r.room_type AND b.room_id=r.external_chat_id AND b.sender_id=a.external_user_id`).all()) {
        const id=String(a.id); const previous=this.personForActor(id); const next=a.person_id==null?`actor:${id}`:String(a.person_id);
        this.ensurePerson(next);
        this.db.prepare('INSERT INTO actor_person_bindings VALUES (?,?) ON CONFLICT(actor_id) DO UPDATE SET person_id=excluded.person_id').run(id,next);
        if(previous===`actor:${id}` && next!==previous) {
          this.db.prepare('UPDATE memories SET person_id=? WHERE subject_actor_id=? AND person_id=?').run(next,id,previous);
          this.db.prepare('UPDATE person_profile_pending SET person_id=? WHERE person_id=? AND archived_revision IS NULL').run(next,previous);
          this.db.prepare('UPDATE person_fragments SET person_id=? WHERE person_id=?').run(next,previous);
          const old=this.profile(previous); const target=this.profile(next);
          const transferable=old.facts.filter(f=>!target.facts.some(current=>sameFact(current,f)));
          if(transferable.length) this.writeProfile({...target,facts:[...target.facts,...transferable]},null);
        }
      }
      const seen=new Set<string>();
      for(const row of this.db.prepare(`SELECT id,person_id,profile_field FROM memories WHERE person_id IS NOT NULL AND status='active'
        AND is_current=1 AND profile_field IS NOT NULL AND writer_actor_id=subject_actor_id ORDER BY updated_at DESC,rowid DESC`).all()) {
        const key=JSON.stringify([row.person_id,row.profile_field]);
        if(seen.has(key)) {
          this.db.prepare('UPDATE memories SET is_current=0 WHERE id=?').run(String(row.id));
          this.db.prepare("UPDATE memory_revisions SET status='superseded' WHERE memory_id=? AND status='active'").run(String(row.id));
        } else seen.add(key);
      }
      this.db.exec(`CREATE UNIQUE INDEX active_person_profile ON memories(person_id, profile_field)
        WHERE status='active' AND is_current=1 AND person_id IS NOT NULL AND profile_field IS NOT NULL AND writer_actor_id=subject_actor_id`);
    });
  }
  syncExplicitProfiles(): void {
    // Existing explicit records were migrated to archived facts once. New saves are pending.
    if (this.db.prepare("SELECT name FROM sqlite_master WHERE name='person_profile_pending'").get()) return;
    for(const r of this.db.prepare(`SELECT * FROM memories WHERE person_id IS NOT NULL AND profile_field IS NOT NULL
      AND writer_actor_id=subject_actor_id AND profile_source_self=1 AND source_message_id IS NOT NULL AND status='active' AND is_current=1
      ORDER BY updated_at,rowid`).all()) {
      const fact:ProfileFact={content:String(r.content),field:String(r.profile_field),sourceType:'self',messageIds:[String(r.source_message_id)],
        occurredAt:r.occurred_at==null?null:String(r.occurred_at),expiresAt:r.expires_at==null?null:String(r.expires_at)};
      const profile=this.profile(String(r.person_id));
      const current=profile.facts.find(f=>f.field===fact.field);
      if(!profile.facts.some(f=>sameFact(f,fact)) && (!current||this.evidenceSequence(fact.messageIds)>=this.evidenceSequence(current.messageIds))) {
        this.writeProfile({...profile,facts:[...profile.facts.filter(old=>old.field!==fact.field),fact]},null,true);
      }
    }
  }
  private checkpoint(conversationId: string): Record<string,unknown> {
    if(!this.db.prepare('SELECT id FROM conversations WHERE id=?').get(conversationId)) throw new Error('会话不存在。');
    this.db.prepare('INSERT OR IGNORE INTO auto_memory_checkpoints VALUES (?,0,0,NULL,NULL)').run(conversationId);
    return this.db.prepare('SELECT * FROM auto_memory_checkpoints WHERE conversation_id=?').get(conversationId)!;
  }
  private roomType(conversationId: string): 'group'|'private' {
    const row=this.db.prepare('SELECT r.room_type FROM conversations c JOIN rooms r ON r.id=c.room_id WHERE c.id=?').get(conversationId);
    if(!row) throw new Error('会话不存在。'); return row.room_type as 'group'|'private';
  }
  private job(row: Record<string,unknown>): AutoMemoryJob {
    const rolling=Boolean(this.db.prepare('SELECT 1 FROM auto_memory_context_jobs WHERE job_id=?').get(String(row.id)));
    return {id:String(row.id),conversationId:String(row.conversation_id),pipeline:(row.pipeline??'legacy') as AutoMemoryPipeline,reason:row.reason as AutoMemoryReason,status:row.status as AutoMemoryJob['status'],
      startSeq:Number(row.start_seq),endSeq:Number(row.end_seq),attempts:Number(row.attempts),
      messageIds:this.db.prepare(`SELECT message_id FROM ${row.pipeline==='materials'?'auto_memory_material_job_messages':rolling?'auto_memory_context_job_messages':'auto_memory_job_messages'} WHERE job_id=? ORDER BY ordinal`).all(String(row.id)).map(m=>String(m.message_id)),
      ...(row.lease_token==null?{}:{leaseToken:String(row.lease_token),leaseOwner:String(row.lease_owner),leaseUntil:Number(row.lease_until)}),
      ...(row.error==null?{}:{error:String(row.error)})};
  }
  private contextState(conversationId:string): Record<string,unknown> {
    this.checkpoint(conversationId);
    this.db.prepare(`INSERT OR IGNORE INTO conversation_context_state(conversation_id,summary)
      SELECT conversation_id,summary FROM auto_memory_checkpoints WHERE conversation_id=?`).run(conversationId);
    return this.db.prepare('SELECT * FROM conversation_context_state WHERE conversation_id=?').get(conversationId)!;
  }
  private contextBoundary(conversationId:string,beforeMessageId?:string): number | undefined {
    if(beforeMessageId===undefined) return undefined;
    const row=this.db.prepare('SELECT seq FROM conversation_context_messages WHERE message_id=? AND conversation_id=?').get(beforeMessageId,conversationId);
    if(!row) throw new Error('上下文边界消息必须属于当前会话且已可见。');
    return Number(row.seq);
  }
  private deferredContextIds(conversationId:string): Set<string> {
    return new Set(this.db.prepare(`SELECT message_id FROM auto_memory_job_messages jm
      JOIN auto_memory_jobs j ON j.id=jm.job_id JOIN auto_memory_job_deferrals d ON d.job_id=j.id WHERE j.conversation_id=? AND j.pipeline<>'materials'
      AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_context_job_messages covered JOIN auto_memory_jobs done ON done.id=covered.job_id
        WHERE covered.message_id=jm.message_id AND done.status='done')
      UNION SELECT message_id FROM auto_memory_context_job_messages jm
      JOIN auto_memory_jobs j ON j.id=jm.job_id JOIN auto_memory_job_deferrals d ON d.job_id=j.id WHERE j.conversation_id=? AND j.pipeline<>'materials'
      AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_context_job_messages covered JOIN auto_memory_jobs done ON done.id=covered.job_id
        WHERE covered.message_id=jm.message_id AND done.status='done')`)
      .all(conversationId,conversationId).map(row=>String(row.message_id)));
  }
  private hasMemoryV2(jobId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM memory_v2_jobs WHERE job_id=?').get(jobId));
  }
  private markMemoryV2(jobId: string): void {
    this.db.prepare('INSERT INTO memory_v2_jobs(job_id) VALUES(?)').run(jobId);
  }
  private reserveContextBatch(conversationId: string, beforeMessageId?: string, options: {
    pipeline?: AutoMemoryPipeline; recovery?: boolean; reason?: AutoMemoryReason; now?: number;
    preserveRecent?: boolean; modern?: boolean; recoveryEnd?: number;
  } = {}): AutoMemoryJob | undefined {
    const { pipeline = 'legacy', recovery = false, reason = 'capacity', now = Date.now(), modern = true } = options;
    const state=this.contextState(conversationId);
    const boundary=this.contextBoundary(conversationId,beforeMessageId);
    // A pending snapshot owns its whole immutable suffix. Repeated capacity signals
    // cannot queue overlapping work or silently retry a failed/unknown call.
    if(this.nextPending(conversationId,pipeline)) return undefined;
    if(pipeline==='compression'&&this.db.prepare(`SELECT 1 FROM auto_memory_jobs WHERE conversation_id=? AND pipeline='compression'
      AND status='failed' AND (instr(error,'[state_persistence]')>0 OR instr(error,'[diagnostic_persistence]')>0) LIMIT 1`).get(conversationId)) return undefined;
    const deferred=this.deferredContextIds(conversationId);
    const rebuild=pipeline==='compression'&&deferred.size>0&&this.db.prepare('SELECT message_id FROM conversation_context_messages WHERE conversation_id=? AND seq<=?')
      .all(conversationId,Number(state.cursor)).some(row=>deferred.has(String(row.message_id)));
    const rows = this.compressionRows(conversationId, rebuild ? 0 : Number(state.cursor),
      boundary ?? (options.recoveryEnd === undefined ? Number.MAX_SAFE_INTEGER : options.recoveryEnd + 1));
    const selected = options.preserveRecent ? rows.slice(0, selectCompressionBoundary(rows, now)) : rows;
    if(!selected.length) return undefined;
    if (pipeline === 'compression' && !recovery &&
      selected.at(-1)!.seq <= this.blockedCompressionThrough(conversationId, deferred)) return undefined;
    const ids = selected.map(row => row.id);
    const id = randomUUID();
    const start = selected.reduce((seq,row) => Math.min(seq, row.ingestSeq), Infinity);
    const end = selected.reduce((seq,row) => Math.max(seq, row.ingestSeq), 0);
    this.db.prepare(`INSERT INTO auto_memory_jobs(id,conversation_id,reason,status,start_seq,end_seq,created_at,pipeline) VALUES (?,?,?,'queued',?,?,?,?)`)
      .run(id,conversationId,reason,start,end,timestamp(),pipeline);
    if (pipeline === 'compression' && modern) this.markMemoryV2(id);
    this.db.prepare('INSERT INTO auto_memory_context_jobs VALUES (?,?,?,?,?)')
      .run(id,Number(state.revision),Number(state.cursor),Number(selected.at(-1)!.seq),rebuild||state.summary==null?null:String(state.summary));
    const insert = this.db.prepare('INSERT INTO auto_memory_context_job_messages VALUES (?,?,?)');
    ids.forEach((messageId,index)=>insert.run(id,messageId,index));
    return this.job(this.db.prepare('SELECT * FROM auto_memory_jobs WHERE id=?').get(id)!);
  }
  private compressionRows(conversationId: string, cursor: number, boundary = Number.MAX_SAFE_INTEGER) {
    return this.db.prepare(`SELECT c.seq,c.message_id,m.ingest_seq,m.role,length(m.text) AS text_length,m.created_at,m.sent_at,
        reply.input_message_id, active.status
      FROM conversation_context_messages c JOIN messages m ON m.id=c.message_id
      LEFT JOIN agent_runs reply ON m.role='assistant' AND reply.response_message_id=m.id
      LEFT JOIN agent_runs active ON m.role='user' AND active.input_message_id=m.id AND active.status='running'
      WHERE c.conversation_id=? AND c.seq>? AND c.seq<? ORDER BY c.seq`).all(conversationId, cursor, boundary).map(row => ({
        id: String(row.message_id), seq: Number(row.seq), ingestSeq: Number(row.ingest_seq), role: String(row.role),
        textLength: Number(row.text_length), createdAt: String(row.created_at),
        ...(row.sent_at == null ? {} : {sentAt: String(row.sent_at)}),
        ...(row.input_message_id == null ? {} : {replyToMessageId: String(row.input_message_id)}),
        ...(row.status == null ? {} : {runStatus: String(row.status)}),
      }));
  }
  private blockedCompressionThrough(conversationId: string, deferred: ReadonlySet<string>): number {
    if (!deferred.size) return 0;
    const rows = this.db.prepare(`SELECT r.attempt,c.end_cursor FROM auto_memory_recoveries r
      JOIN auto_memory_jobs j ON j.id=r.failed_job_id JOIN auto_memory_context_jobs c ON c.job_id=j.id
      WHERE j.conversation_id=? AND j.pipeline='compression' AND r.replacement_job_id IS NULL
        AND EXISTS (SELECT 1 FROM auto_memory_context_job_messages m WHERE m.job_id=j.id
          AND m.message_id IN (SELECT value FROM json_each(?)))`).all(conversationId,JSON.stringify([...deferred]));
    return rows.reduce((cursor,row) => Number(row.attempt)<3 ? Infinity : Math.max(cursor,Number(row.end_cursor)), 0);
  }
  reserveCompressionBatch(conversationId:string,beforeMessageId?:string,preserveRecent=false): AutoMemoryJob | undefined {
    return this.atomic(()=>this.reserveContextBatch(conversationId,beforeMessageId,{pipeline:'compression',preserveRecent}));
  }
  nextPeriodicCompressionAt(conversationId:string,policy?:CompressionSchedulePolicy,now=Date.now()): number | undefined {
    const intervalMs=policy?.intervalMs??DEFAULT_COMPRESSION_INTERVAL_MS;
    const idleMs=policy?.idleMs??DEFAULT_COMPRESSION_IDLE_MS;
    if(!Number.isSafeInteger(intervalMs)||intervalMs<=0) return undefined;
    if(!Number.isSafeInteger(idleMs)||idleMs<0) throw new Error('压缩空闲间隔无效。');
    if(this.nextPending(conversationId,'compression')) return undefined;
    if(this.db.prepare(`SELECT 1 FROM auto_memory_jobs WHERE conversation_id=? AND pipeline='compression'
      AND status='failed' AND (instr(error,'[state_persistence]')>0 OR instr(error,'[diagnostic_persistence]')>0) LIMIT 1`).get(conversationId)) return undefined;
    const stateRow=this.db.prepare('SELECT cursor FROM conversation_context_state WHERE conversation_id=?').get(conversationId);
    const cursor=stateRow?Number(stateRow.cursor):0;
    const deferred=this.deferredContextIds(conversationId);
    const rebuild=deferred.size>0&&this.db.prepare('SELECT message_id FROM conversation_context_messages WHERE conversation_id=? AND seq<=?')
      .all(conversationId,cursor).some(row=>deferred.has(String(row.message_id)));
    const startSeq=rebuild?0:cursor;
    const activity=this.db.prepare(`SELECT ROUND(MIN((julianday(CASE WHEN julianday(m.sent_at) IS NOT NULL THEN m.sent_at ELSE m.created_at END)-2440587.5)*86400000)) AS oldest,
      ROUND(MAX((julianday(CASE WHEN julianday(m.sent_at) IS NOT NULL THEN m.sent_at ELSE m.created_at END)-2440587.5)*86400000)) AS newest,MAX(c.seq) AS end_cursor
      FROM conversation_context_messages c JOIN messages m ON m.id=c.message_id
      WHERE c.conversation_id=? AND c.seq>?`).get(conversationId,startSeq);
    if (!activity || activity.end_cursor == null || activity.oldest == null || activity.newest == null) return undefined;
    const dueAt=Math.max(Number(activity.oldest)+intervalMs,Number(activity.newest)+idleMs);
    const blocked = this.blockedCompressionThrough(conversationId,deferred);
    if (Number(activity.end_cursor) <= blocked) return undefined;
    if(now<dueAt) return dueAt;
    const metadata=this.compressionRows(conversationId,startSeq);
    const cut = selectCompressionBoundary(metadata,now);
    if (cut > 0 && metadata[cut - 1]!.seq > blocked) return dueAt;
    const nextCutAt=metadata.reduce((earliest,row) => {
      const at = Date.parse(row.sentAt ?? row.createdAt) + CONTEXT_COMPACTION_LIMITS.recentMs + 1;
      return at > now ? Math.min(earliest,at) : earliest;
    }, Infinity);
    return Number.isFinite(nextCutAt) ? nextCutAt : undefined;
  }
  reserveCompressionIfDue(conversationId:string,now=Date.now(),policy?:CompressionSchedulePolicy): AutoMemoryJob | undefined {
    const dueAt=this.nextPeriodicCompressionAt(conversationId,policy,now);
    if(dueAt===undefined||!Number.isSafeInteger(now)||now<dueAt) return undefined;
    return this.atomic(()=>{
      const recheck=this.nextPeriodicCompressionAt(conversationId,policy,now);
      if(recheck===undefined||now<recheck) return undefined;
      return this.reserveContextBatch(conversationId,undefined,{pipeline:'compression',reason:'interval',now,preserveRecent:true});
    });
  }
  private materialState(conversationId:string): Record<string,unknown> {
    this.checkpoint(conversationId);
    if(this.db.prepare('INSERT OR IGNORE INTO auto_memory_material_state(conversation_id) VALUES (?)').run(conversationId).changes)
      this.advanceMaterialCheckpoint(conversationId);
    return this.db.prepare('SELECT * FROM auto_memory_material_state WHERE conversation_id=?').get(conversationId)!;
  }
  /** These two informational watermarks use ingest_seq; snapshot ordinals use visibility order. */
  materialSchedule(conversationId:string): {firstContentAt?:number;lastContentAt?:number;reservedSeq:number;completedSeq:number} {
    return this.atomic(()=>{
      const row=this.materialState(conversationId);
      return {reservedSeq:Number(row.reserved_seq),completedSeq:Number(row.completed_seq),
        ...(row.first_content_at==null?{}:{firstContentAt:Number(row.first_content_at),lastContentAt:Number(row.last_content_at)})};
    });
  }
  private activeMaterialPending(conversationId:string): {kind:'person'|'self';id:string;payload:Record<string,unknown>}[] {
    const people=this.db.prepare(`SELECT p.id,p.person_id,p.content,p.source_message_id,p.source_type,p.subject_json FROM person_profile_pending p
      JOIN messages m ON m.id=p.source_message_id WHERE m.conversation_id=? AND p.archived_revision IS NULL AND p.purpose='profile' ORDER BY p.rowid`)
      .all(conversationId).map(row=>({kind:'person' as const,id:String(row.id),payload:{id:String(row.id),personId:String(row.person_id),
        content:String(row.content),sourceMessageId:String(row.source_message_id),sourceType:String(row.source_type),
        ...(row.subject_json==null?{}:{subject:parse<ProfileSubjectEvidence>(row.subject_json)})}}));
    const self=this.db.prepare(`SELECT p.id,p.content,p.source_message_id FROM self_profile_pending p JOIN messages m ON m.id=p.source_message_id
      WHERE m.conversation_id=? AND p.archived_revision IS NULL
      AND NOT EXISTS(SELECT 1 FROM self_profile_reclassifications r WHERE r.pending_id=p.id) ORDER BY p.rowid`)
      .all(conversationId).map(row=>({kind:'self' as const,id:String(row.id),payload:{id:String(row.id),content:String(row.content),sourceMessageId:String(row.source_message_id)}}));
    return [...people,...self];
  }
  private materialBackfillPlan(conversationId:string,requested:Partial<MaterialBackfillLimits>={}) {
    if(!this.db.prepare('SELECT id FROM conversations WHERE id=?').get(conversationId)) throw new Error('会话不存在。');
    const limits:MaterialBackfillLimits={maxMessages:requested.maxMessages??100,maxBytes:requested.maxBytes??65536,maxPending:requested.maxPending??20};
    if(Object.values(limits).some(value=>!Number.isSafeInteger(value)||value<1)) throw new Error('回填批次限制必须为正整数。');
    const cutoffContextSeq=Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM conversation_context_messages WHERE conversation_id=?')
      .get(conversationId)!.seq);
    const visible=this.db.prepare(`SELECT c.message_id,
      (EXISTS(SELECT 1 FROM auto_memory_job_messages jm JOIN auto_memory_jobs j ON j.id=jm.job_id
        WHERE jm.message_id=c.message_id AND j.pipeline='legacy' AND j.status='done')
      OR EXISTS(SELECT 1 FROM auto_memory_context_job_messages jm JOIN auto_memory_jobs j ON j.id=jm.job_id
        WHERE jm.message_id=c.message_id AND j.pipeline='legacy' AND j.status='done')) AS legacy_done,
      EXISTS(SELECT 1 FROM auto_memory_material_job_messages jm WHERE jm.message_id=c.message_id) AS material_owned
      FROM conversation_context_messages c JOIN messages m ON m.id=c.message_id
      WHERE c.conversation_id=? AND c.seq<=? AND m.message_kind='chat' ORDER BY c.seq`).all(conversationId,cutoffContextSeq);
    const excluded={legacyDoneMessages:visible.filter(row=>Boolean(row.legacy_done)).length,
      materialMessages:visible.filter(row=>!row.legacy_done&&Boolean(row.material_owned)).length,materialPending:0};
    const messages=this.messages(visible.filter(row=>!row.legacy_done&&!row.material_owned).map(row=>String(row.message_id)));
    const pending=this.activeMaterialPending(conversationId).filter(item=>{
      const owned=this.db.prepare(`SELECT 1 FROM auto_memory_material_job_pending p JOIN auto_memory_jobs j ON j.id=p.job_id
        WHERE p.kind=? AND p.pending_id=? AND j.pipeline='materials' LIMIT 1`).get(item.kind,item.id);
      if(owned) excluded.materialPending++;
      return !owned;
    });
    const batches:{messages:AutoMemoryMessage[];pending:typeof pending;summary:MaterialBackfillBatch}[]=[];
    let currentMessages:AutoMemoryMessage[]=[],currentBytes=0;
    const addMessages=()=>{
      if(!currentMessages.length) return;
      const humanCount=currentMessages.filter(message=>message.role==='user').length;
      batches.push({messages:currentMessages,pending:[],summary:{ordinal:batches.length,messageCount:currentMessages.length,humanCount,
        assistantCount:currentMessages.length-humanCount,pendingCount:0,bytes:currentBytes,oversized:currentBytes>limits.maxBytes}});
      currentMessages=[];currentBytes=0;
    };
    for(const message of messages) {
      const bytes=Buffer.byteLength(JSON.stringify(message));
      if(currentMessages.length&&(currentMessages.length>=limits.maxMessages||currentBytes+bytes>limits.maxBytes)) addMessages();
      currentMessages.push(message);currentBytes+=bytes;
      if(bytes>limits.maxBytes) addMessages();
    }
    addMessages();
    // Keep queue batches independent: the live profile baseline is read only when
    // its batch reaches the front of the material lane.
    let currentPending:typeof pending=[];currentBytes=0;
    const addPending=()=>{
      if(!currentPending.length) return;
      batches.push({messages:[],pending:currentPending,summary:{ordinal:batches.length,messageCount:0,humanCount:0,assistantCount:0,
        pendingCount:currentPending.length,bytes:currentBytes,oversized:currentBytes>limits.maxBytes}});
      currentPending=[];currentBytes=0;
    };
    for(const item of pending) {
      const bytes=Buffer.byteLength(JSON.stringify(item.payload));
      if(currentPending.length&&(currentPending.length>=limits.maxPending||currentBytes+bytes>limits.maxBytes)) addPending();
      currentPending.push(item);currentBytes+=bytes;
      if(bytes>limits.maxBytes) addPending();
    }
    addPending();
    const planHash=hash(JSON.stringify({conversationId,cutoffContextSeq,limits,
      messages:messages.map(message=>({id:message.id,hash:hash(JSON.stringify(message))})),pending,batches:batches.map(batch=>batch.summary)}));
    const humanCount=messages.filter(message=>message.role==='user').length;
    const plan:MaterialBackfillPlan={conversationId,cutoffContextSeq,planHash,limits,messageCount:messages.length,humanCount,
      assistantCount:messages.length-humanCount,pendingCount:pending.length,personPendingCount:pending.filter(item=>item.kind==='person').length,
      selfPendingCount:pending.filter(item=>item.kind==='self').length,bytes:batches.reduce((total,batch)=>total+batch.summary.bytes,0),
      batchCount:batches.length,oversizedMessages:messages.filter(message=>Buffer.byteLength(JSON.stringify(message))>limits.maxBytes).length,
      excluded,batches:batches.map(batch=>batch.summary)};
    return {plan,batches};
  }
  /** A read-only, consistent snapshot; this never starts a timer or creates a queue row. */
  planMaterialBackfill(conversationId:string,limits:Partial<MaterialBackfillLimits>={}): MaterialBackfillPlan {
    return this.atomic(()=>this.materialBackfillPlan(conversationId,limits).plan);
  }
  reserveMaterialBackfill(conversationId:string,options:Partial<MaterialBackfillLimits>&{reason:string}): string | undefined {
    if(typeof options.reason!=='string'||!options.reason.trim()||options.reason.length>4000) throw new Error('回填原因无效。');
    return this.atomic(()=>{
      const {plan,batches}=this.materialBackfillPlan(conversationId,options);
      if(!batches.length) return undefined;
      const runId=randomUUID(),createdAt=timestamp();
      this.db.prepare('INSERT INTO material_backfill_runs VALUES (?,?,?,?,?,?,?)')
        .run(runId,conversationId,options.reason,plan.cutoffContextSeq,plan.planHash,JSON.stringify(plan),createdAt);
      const state=this.materialState(conversationId);
      let reservedSeq=Number(state.reserved_seq);
      for(const batch of batches) {
        const id=randomUUID(),start=batch.messages.reduce((value,message)=>Math.min(value,message.ingestSeq),batch.messages.length?Infinity:reservedSeq);
        const end=batch.messages.reduce((value,message)=>Math.max(value,message.ingestSeq),batch.messages.length?0:reservedSeq);
        this.db.prepare(`INSERT INTO auto_memory_jobs(id,conversation_id,reason,status,start_seq,end_seq,created_at,pipeline)
          VALUES (?,?,'backfill','queued',?,?,?,'materials')`).run(id,conversationId,start,end,createdAt);
        this.db.prepare('INSERT INTO auto_memory_material_jobs VALUES (?)').run(id);
        this.markMemoryV2(id);
        this.db.prepare('INSERT INTO material_backfill_jobs VALUES (?,?,?,?)').run(runId,id,batch.summary.ordinal,JSON.stringify(batch.summary));
        batch.messages.forEach((message,index)=>this.db.prepare('INSERT INTO auto_memory_material_job_messages VALUES (?,?,?)').run(id,message.id,index));
        for(const item of batch.pending) {
          const previous=this.db.prepare('SELECT * FROM auto_memory_material_observed_pending WHERE kind=? AND pending_id=?').get(item.kind,item.id);
          this.db.prepare('INSERT INTO material_backfill_pending_audit VALUES (?,?,?,?,?,?,?,?)').run(runId,id,item.kind,item.id,
            previous?.observed_at??null,previous?.assigned_job_id??null,previous?.blocked??null,createdAt);
          this.db.prepare('INSERT INTO auto_memory_material_job_pending VALUES (?,?,?,?)').run(id,item.kind,item.id,JSON.stringify(item.payload));
          this.db.prepare(`INSERT INTO auto_memory_material_observed_pending(kind,pending_id,conversation_id,observed_at,assigned_job_id,blocked)
            VALUES (?,?,?,?,?,0) ON CONFLICT(kind,pending_id) DO UPDATE SET assigned_job_id=excluded.assigned_job_id`)
            .run(item.kind,item.id,conversationId,Date.now(),id);
        }
        reservedSeq=Math.max(reservedSeq,end);
      }
      const observedSeq=Number(this.db.prepare('SELECT COALESCE(MAX(ingest_seq),0) AS seq FROM messages WHERE conversation_id=?').get(conversationId)!.seq);
      this.db.prepare(`UPDATE auto_memory_material_state SET observed_seq=MAX(observed_seq,?),reserved_seq=?,first_content_at=NULL,last_content_at=NULL
        WHERE conversation_id=?`).run(observedSeq,reservedSeq,conversationId);
      return runId;
    });
  }
  materialBackfillRun(runId:string): MaterialBackfillRun | undefined {
    return this.atomic(()=>{
      const row=this.db.prepare('SELECT * FROM material_backfill_runs WHERE id=?').get(runId);
      if(!row) return undefined;
      const plan=parse<MaterialBackfillPlan>(row.plan_json);
      const jobs=this.db.prepare(`SELECT b.*,j.status,j.attempts,j.error,
        EXISTS(SELECT 1 FROM auto_memory_job_deferrals d WHERE d.job_id=j.id) AS deferred,
        EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=j.id) AS retired,
        EXISTS(SELECT 1 FROM auto_memory_legacy_isolations i WHERE i.job_id=j.id) AS isolated
        FROM material_backfill_jobs b JOIN auto_memory_jobs j ON j.id=b.job_id WHERE b.run_id=? ORDER BY b.ordinal`).all(runId)
        .map(item=>({...parse<MaterialBackfillBatch>(item.batch_json),id:String(item.job_id),status:item.status as AutoMemoryJob['status'],
          attempts:Number(item.attempts),...(item.error==null?{}:{error:String(item.error)}),
          ...(item.deferred?{deferred:true}:{}),...(item.retired?{retired:true}:{}),...(item.isolated?{isolated:true}:{})}));
      const status={queued:0,running:0,failed:0,completed:0,deferred:0,retired:0,isolated:0};
      for(const job of jobs) status[job.isolated?'isolated':job.retired?'retired':job.deferred?'deferred':job.status==='done'?'completed':job.status]++;
      const retainedPending=Number(this.db.prepare(`SELECT COUNT(*) AS count FROM auto_memory_material_job_pending p JOIN material_backfill_jobs b ON b.job_id=p.job_id
        WHERE b.run_id=? AND ((p.kind='person' AND EXISTS(SELECT 1 FROM person_profile_pending live WHERE live.id=p.pending_id AND live.archived_revision IS NULL AND live.purpose='profile'))
          OR (p.kind='self' AND EXISTS(SELECT 1 FROM self_profile_pending live WHERE live.id=p.pending_id AND live.archived_revision IS NULL
            AND NOT EXISTS(SELECT 1 FROM self_profile_reclassifications r WHERE r.pending_id=live.id))))`).get(runId)!.count);
      return {...plan,runId,reason:String(row.reason),createdAt:String(row.created_at),jobIds:jobs.map(job=>job.id),jobs,status,
        remainingMessages:jobs.filter(job=>job.status!=='done').reduce((count,job)=>count+job.messageCount,0),
        remainingPending:jobs.filter(job=>job.status!=='done').reduce((count,job)=>count+job.pendingCount,0),retainedPending};
    });
  }
  listMaterialBackfillRuns(conversationId?:string,limit=100): MaterialBackfillRun[] {
    if(!Number.isSafeInteger(limit)||limit<1||limit>1000) throw new Error('回填查询数量无效。');
    return this.atomic(()=>this.db.prepare(`SELECT id FROM material_backfill_runs WHERE (? IS NULL OR conversation_id=?) ORDER BY rowid DESC LIMIT ?`)
      .all(conversationId??null,conversationId??null,limit).map(row=>this.materialBackfillRun(String(row.id))!));
  }
  private advanceMaterialCheckpoint(conversationId:string): void {
    // Coverage is append-only: completed jobs and their source links are retained.
    // Resume at the contiguous watermark; a later success must not skip a gap.
    let completed=Number(this.db.prepare('SELECT completed_seq FROM auto_memory_material_state WHERE conversation_id=?')
      .get(conversationId)?.completed_seq??0);
    for(const row of this.db.prepare(`SELECT m.ingest_seq,
      (EXISTS(SELECT 1 FROM auto_memory_material_legacy_messages l WHERE l.message_id=m.id AND l.disposition='done')
      OR EXISTS(SELECT 1 FROM auto_memory_material_job_messages jm JOIN auto_memory_jobs j ON j.id=jm.job_id
        WHERE jm.message_id=m.id AND j.status='done')) AS covered
      FROM messages m WHERE m.conversation_id=? AND m.role='user' AND m.message_kind='chat'
        AND m.ingest_seq>? ORDER BY m.ingest_seq`).iterate(conversationId,completed)) {
      if(!row.covered) break;
      completed=Number(row.ingest_seq);
    }
    this.db.prepare('UPDATE auto_memory_material_state SET completed_seq=? WHERE conversation_id=?').run(completed,conversationId);
  }
  private hasUnobservedMaterialPending(conversationId: string): boolean {
    return Boolean(
      this.db.prepare(`SELECT 1 FROM person_profile_pending p JOIN messages m ON m.id=p.source_message_id
        WHERE m.conversation_id=? AND p.archived_revision IS NULL AND p.purpose='profile'
        AND NOT EXISTS(SELECT 1 FROM auto_memory_material_observed_pending o WHERE o.kind='person' AND o.pending_id=p.id) LIMIT 1`).get(conversationId)
      || this.db.prepare(`SELECT 1 FROM self_profile_pending p JOIN messages m ON m.id=p.source_message_id
        WHERE m.conversation_id=? AND p.archived_revision IS NULL
        AND NOT EXISTS(SELECT 1 FROM self_profile_reclassifications r WHERE r.pending_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM auto_memory_material_observed_pending o WHERE o.kind='self' AND o.pending_id=p.id) LIMIT 1`).get(conversationId),
    );
  }
  hasQueuedLegacyJob(conversationId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM auto_memory_jobs j WHERE j.conversation_id=? AND j.pipeline='legacy' AND j.status<>'done'
      AND NOT EXISTS(SELECT 1 FROM auto_memory_job_deferrals d WHERE d.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_legacy_isolations i WHERE i.job_id=j.id) LIMIT 1`).get(conversationId));
  }
  private materialActivity(conversationId: string): MemoryScheduleActivity {
    const hasPending = Boolean(
      this.db.prepare(`SELECT 1 FROM person_profile_pending p JOIN messages m ON m.id=p.source_message_id
        LEFT JOIN auto_memory_material_observed_pending o ON o.kind='person' AND o.pending_id=p.id
        LEFT JOIN auto_memory_material_legacy_messages l ON l.message_id=p.source_message_id AND l.disposition='isolated'
        WHERE m.conversation_id=? AND p.archived_revision IS NULL AND p.purpose='profile'
          AND l.message_id IS NULL AND COALESCE(o.blocked,0)=0
          AND (o.assigned_job_id IS NULL OR EXISTS(SELECT 1 FROM auto_memory_jobs j WHERE j.id=o.assigned_job_id AND j.status='done'))
        LIMIT 1`).get(conversationId)
      || this.db.prepare(`SELECT 1 FROM self_profile_pending p JOIN messages m ON m.id=p.source_message_id
        LEFT JOIN auto_memory_material_observed_pending o ON o.kind='self' AND o.pending_id=p.id
        LEFT JOIN auto_memory_material_legacy_messages l ON l.message_id=p.source_message_id AND l.disposition='isolated'
        WHERE m.conversation_id=? AND p.archived_revision IS NULL
          AND NOT EXISTS(SELECT 1 FROM self_profile_reclassifications r WHERE r.pending_id=p.id)
          AND l.message_id IS NULL AND COALESCE(o.blocked,0)=0
          AND (o.assigned_job_id IS NULL OR EXISTS(SELECT 1 FROM auto_memory_jobs j WHERE j.id=o.assigned_job_id AND j.status='done'))
        LIMIT 1`).get(conversationId),
    );
    if (hasPending) return { hasPending: true, messageCount: 0 };
    const stats = this.db.prepare(`SELECT COUNT(*) AS msg_count
      FROM messages m WHERE m.conversation_id=? AND m.role='user' AND m.message_kind='chat'
      AND NOT EXISTS(SELECT 1 FROM auto_memory_material_legacy_messages l WHERE l.message_id=m.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_material_job_messages jm WHERE jm.message_id=m.id)`).get(conversationId);
    return { hasPending: false, messageCount: Number(stats?.msg_count ?? 0) };
  }
  nextWakeDelayMs(conversationId: string, now = Date.now(), schedule?: MemorySchedulePolicy, compressionPolicy?: CompressionSchedulePolicy): number {
    let earliest: number | undefined;
    const consider = (candidate: unknown) => {
      if (candidate == null) return;
      const value = Number(candidate);
      if (Number.isFinite(value)) earliest = earliest === undefined ? value : Math.min(earliest, value);
    };
    const mat = this.db.prepare('SELECT first_content_at,last_content_at FROM auto_memory_material_state WHERE conversation_id=?').get(conversationId);
    if (mat?.first_content_at != null && mat.last_content_at != null) {
      const window = { firstContentAt: Number(mat.first_content_at), lastContentAt: Number(mat.last_content_at) };
      consider(memoryScheduleNextAt(window, this.materialActivity(conversationId), schedule));
    }
    consider(this.nextPeriodicCompressionAt(conversationId, compressionPolicy, now));
    const rec = this.db.prepare(`SELECT MIN(r.due_at) AS due_at FROM auto_memory_recoveries r JOIN auto_memory_jobs j ON j.id=r.failed_job_id
      WHERE j.conversation_id=? AND r.replacement_job_id IS NULL AND r.attempt<3
      AND instr(COALESCE(j.error,''),'[state_persistence]')=0 AND instr(COALESCE(j.error,''),'[diagnostic_persistence]')=0`).get(conversationId);
    consider(rec?.due_at);
    const run = this.db.prepare(`SELECT MIN(j.lease_until) AS lease_until FROM auto_memory_jobs j
      WHERE (j.conversation_id=? OR j.pipeline='materials') AND j.status='running' AND j.lease_until IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM auto_memory_job_deferrals d WHERE d.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_legacy_isolations i WHERE i.job_id=j.id)`).get(conversationId);
    consider(run?.lease_until);
    return earliest === undefined ? 30_000 : Math.max(50, Math.min(30_000, earliest - now));
  }
  reserveMaterialsIfDue(conversationId:string,now=Date.now(),schedule?:MemorySchedulePolicy): AutoMemoryJob | undefined {
    // Validate even empty polls; invalid clocks cannot become persisted schedule state.
    noteMemoryContent(undefined,now);
    const existingState=this.db.prepare('SELECT observed_seq,first_content_at,last_content_at FROM auto_memory_material_state WHERE conversation_id=?').get(conversationId);
    if(existingState) {
      const highest=Number(this.db.prepare('SELECT COALESCE(MAX(ingest_seq),0) AS seq FROM messages WHERE conversation_id=?').get(conversationId)!.seq);
      const window=existingState.first_content_at==null?undefined:{firstContentAt:Number(existingState.first_content_at),lastContentAt:Number(existingState.last_content_at)};
      const idleReady=Boolean(window&&memoryScheduleDue(window,now,undefined,schedule));
      const reason=idleReady?memoryScheduleDue(window,now,this.materialActivity(conversationId),schedule):undefined;
      if(highest===Number(existingState.observed_seq)&&!reason&&!this.hasUnobservedMaterialPending(conversationId)) return undefined;
    }
    return this.atomic(()=>{
      const state=this.materialState(conversationId);
      const newHuman=this.db.prepare(`SELECT 1 FROM messages m WHERE m.conversation_id=? AND m.role='user' AND m.message_kind='chat'
        AND m.ingest_seq>? AND NOT EXISTS(SELECT 1 FROM auto_memory_material_legacy_messages l WHERE l.message_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM auto_memory_material_job_messages jm WHERE jm.message_id=m.id) LIMIT 1`)
        .get(conversationId,Number(state.observed_seq));
      const highest=Number(this.db.prepare('SELECT COALESCE(MAX(ingest_seq),0) AS seq FROM messages WHERE conversation_id=?').get(conversationId)!.seq);
      let newContent=Boolean(newHuman);
      const pending=this.activeMaterialPending(conversationId);
      for(const item of pending) {
        const blocked=Boolean(this.db.prepare(`SELECT 1 FROM auto_memory_material_legacy_messages WHERE message_id=? AND disposition='isolated'`)
          .get(String(item.payload.sourceMessageId)));
        const inserted=this.db.prepare(`INSERT OR IGNORE INTO auto_memory_material_observed_pending
          (kind,pending_id,conversation_id,observed_at,blocked) VALUES (?,?,?,?,?)`).run(item.kind,item.id,conversationId,now,blocked?1:0);
        if(inserted.changes&&!blocked) newContent=true;
      }
      let window=state.first_content_at==null?undefined:{firstContentAt:Number(state.first_content_at),lastContentAt:Number(state.last_content_at)};
      if(newContent) window=noteMemoryContent(window,now);
      if(highest!==Number(state.observed_seq)||newContent) {
        this.db.prepare('UPDATE auto_memory_material_state SET observed_seq=?,first_content_at=?,last_content_at=? WHERE conversation_id=?')
          .run(highest,window?.firstContentAt??null,window?.lastContentAt??null,conversationId);
      }
      const reason=memoryScheduleDue(window,now,this.materialActivity(conversationId),schedule);
      if(!reason) return undefined;
      // Membership, rather than a max end_seq, owns coverage. Late delivered AI messages
      // therefore remain eligible even when their ingest sequence is below reserved_seq.
      const members=this.db.prepare(`SELECT c.message_id,m.ingest_seq FROM conversation_context_messages c JOIN messages m ON m.id=c.message_id
        WHERE c.conversation_id=? AND NOT EXISTS(SELECT 1 FROM auto_memory_material_legacy_messages l WHERE l.message_id=c.message_id)
        AND NOT EXISTS(SELECT 1 FROM auto_memory_material_job_messages jm WHERE jm.message_id=c.message_id) ORDER BY c.seq`).all(conversationId);
      const captured=pending.filter(item=>Boolean(this.db.prepare(`SELECT 1 FROM auto_memory_material_observed_pending o
        WHERE kind=? AND pending_id=? AND blocked=0 AND (assigned_job_id IS NULL
          OR EXISTS(SELECT 1 FROM auto_memory_jobs j WHERE j.id=o.assigned_job_id AND j.status='done'))`).get(item.kind,item.id)));
      // Clear both clocks at reservation. Completion never touches this state, so
      // content arriving during execution owns the next window across restarts.
      this.db.prepare('UPDATE auto_memory_material_state SET first_content_at=NULL,last_content_at=NULL WHERE conversation_id=?').run(conversationId);
      if(!members.length&&!captured.length) return undefined;
      const id=randomUUID(),seqs=members.map(row=>Number(row.ingest_seq));
      const start=seqs.reduce((a,b)=>Math.min(a,b),seqs.length?Infinity:Number(state.reserved_seq));
      const end=seqs.reduce((a,b)=>Math.max(a,b),Number(state.reserved_seq));
      this.db.prepare(`INSERT INTO auto_memory_jobs(id,conversation_id,reason,status,start_seq,end_seq,created_at,pipeline)
        VALUES (?,?,?,'queued',?,?,?,'materials')`).run(id,conversationId,reason,start,end,timestamp());
      this.db.prepare('INSERT INTO auto_memory_material_jobs VALUES (?)').run(id);
      this.markMemoryV2(id);
      members.forEach((row,index)=>this.db.prepare('INSERT INTO auto_memory_material_job_messages VALUES (?,?,?)').run(id,String(row.message_id),index));
      for(const item of captured) {
        this.db.prepare('INSERT INTO auto_memory_material_job_pending VALUES (?,?,?,?)').run(id,item.kind,item.id,JSON.stringify(item.payload));
        this.db.prepare('UPDATE auto_memory_material_observed_pending SET assigned_job_id=? WHERE kind=? AND pending_id=?').run(id,item.kind,item.id);
      }
      this.db.prepare('UPDATE auto_memory_material_state SET reserved_seq=MAX(reserved_seq,?) WHERE conversation_id=?').run(end,conversationId);
      return this.job(this.db.prepare('SELECT * FROM auto_memory_jobs WHERE id=?').get(id)!);
    });
  }
  reserveBatch(conversationId: string, reason: AutoMemoryReason, batchSize=50, excludeMessageId?: string): AutoMemoryJob | undefined {
    if(!['count','capacity'].includes(reason)||!Number.isSafeInteger(batchSize)||batchSize<1) throw new Error('整理批次参数无效。');
    return this.atomic(()=>{
      if(reason==='capacity') return this.reserveContextBatch(conversationId,excludeMessageId);
      const checkpoint=this.checkpoint(conversationId); const roomType=this.roomType(conversationId);
      const before=excludeMessageId===undefined?undefined:this.db.prepare('SELECT ingest_seq FROM messages WHERE id=? AND conversation_id=?').get(excludeMessageId,conversationId);
      if(excludeMessageId!==undefined&&!before) throw new Error('整理边界消息必须属于当前会话。');
      const users=this.db.prepare(`SELECT m.id,m.ingest_seq,r.id AS run_id,r.status,r.response_message_id,d.status AS delivery_status,response.ingest_seq AS response_seq
        FROM messages m LEFT JOIN agent_runs r ON r.input_message_id=m.id LEFT JOIN messages response ON response.id=r.response_message_id
        LEFT JOIN deliveries d ON d.run_id=r.id WHERE m.conversation_id=? AND m.role='user' AND m.message_kind='chat' AND m.ingest_seq>?
        AND (? IS NULL OR m.ingest_seq<?) AND NOT EXISTS(SELECT 1 FROM auto_memory_job_messages assigned WHERE assigned.message_id=m.id)
        ORDER BY m.ingest_seq`).all(conversationId,Number(checkpoint.initial_seq),before?.ingest_seq??null,before?.ingest_seq??null);
      const eligible=roomType==='group'?users:users.filter(r=>r.status==='completed'&&r.delivery_status==='sent');
      if(reason==='count'&&eligible.length<batchSize) return undefined;
      const selected=eligible.slice(0,batchSize);
      if(!selected.length) return undefined;
      const members=new Map<string,number>();
      for(const row of selected) {
        members.set(String(row.id),Number(row.ingest_seq));
        if(row.status==='completed'&&row.delivery_status==='sent') members.set(String(row.response_message_id),Number(row.response_seq));
      }
      const ordered=[...members].sort((a,b)=>a[1]-b[1]); const id=randomUUID();
      this.db.prepare(`INSERT INTO auto_memory_jobs(id,conversation_id,reason,status,start_seq,end_seq,created_at) VALUES (?,?,?,'queued',?,?,?)`)
        .run(id,conversationId,reason,ordered[0]![1],ordered[ordered.length-1]![1],timestamp());
      ordered.forEach(([messageId],index)=>this.db.prepare('INSERT INTO auto_memory_job_messages VALUES (?,?,?)').run(id,messageId,index));
      return this.job(this.db.prepare('SELECT * FROM auto_memory_jobs WHERE id=?').get(id)!);
    });
  }
  claimNext(conversationId: string, options: {owner:string;leaseMs:number;now?:number;pipeline?:AutoMemoryPipeline;jobIds?:readonly string[]}): AutoMemoryJob | undefined {
    if(!options.owner||!Number.isSafeInteger(options.leaseMs)||options.leaseMs<1) throw new Error('整理租约无效。');
    const precheckCurrent=options.now??Date.now();
    const precheck=this.nextPending(conversationId,options.pipeline);
    if(!precheck||(options.jobIds!==undefined&&!options.jobIds.includes(String(precheck.id)))
      ||precheck.status==='failed'||(precheck.status==='running'&&Number(precheck.lease_until)>precheckCurrent)) return undefined;
    return this.atomic(()=>{
      const current=options.now??Date.now();
      let row=this.nextPending(conversationId,options.pipeline);
      while(row?.status==='running'&&Number(row.lease_until)<=current&&row.pipeline!=='legacy'
        &&(options.jobIds===undefined||options.jobIds.includes(String(row.id)))) {
        this.db.prepare("UPDATE auto_memory_jobs SET status='failed',error=?,lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE id=?")
          .run('[interrupted] phase=recover; 先前调用结果未知，原尝试永久关闭；恢复使用独立新任务。',String(row.id));
        this.registerRecovery(String(row.id),current);
        row=this.nextPending(conversationId,options.pipeline);
      }
      if(!row||(options.jobIds!==undefined&&!options.jobIds.includes(String(row.id)))||row.status==='failed'
        ||(row.status==='running'&&Number(row.lease_until)>current)) return undefined;
      if (row.status === 'running') {
        this.db.prepare("UPDATE auto_memory_jobs SET status='failed',error=?,lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE id=?")
          .run('[interrupted] phase=recover; 先前调用结果未知，固定批次和检查点保留，需显式重试。', String(row.id));
        return undefined;
      }
      // Materials share global person/self-profile baselines across rooms. Claim and
      // snapshot atomically only while no other materials lease can still commit.
      if (row.pipeline === 'materials' && this.db.prepare(`SELECT 1 FROM auto_memory_jobs
        WHERE pipeline='materials' AND status='running' AND lease_until>? AND id<>? LIMIT 1`).get(current,String(row.id))) return undefined;
      this.db.prepare(`UPDATE auto_memory_jobs SET status='running',attempts=attempts+1,lease_token=?,lease_owner=?,lease_until=?,error=NULL WHERE id=?`)
        .run(randomUUID(),options.owner,current+options.leaseMs,String(row.id));
      const job=this.job(this.db.prepare('SELECT * FROM auto_memory_jobs WHERE id=?').get(String(row.id))!);
      return job;
    });
  }
  private nextPending(conversationId:string,pipeline:AutoMemoryPipeline='legacy'): Record<string,unknown> | undefined {
    return this.db.prepare(`SELECT j.* FROM auto_memory_jobs j WHERE j.conversation_id=? AND j.pipeline=? AND j.status<>'done'
      AND (j.pipeline='legacy' OR j.status<>'failed')
      AND NOT EXISTS(SELECT 1 FROM auto_memory_job_deferrals d WHERE d.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_legacy_isolations i WHERE i.job_id=j.id) ORDER BY j.rowid LIMIT 1`).get(conversationId,pipeline);
  }
  private active(jobId:string,leaseToken:string): Record<string,unknown> {
    const row=this.db.prepare(`SELECT * FROM auto_memory_jobs WHERE id=? AND status='running' AND lease_token=? AND lease_until>?
      AND NOT EXISTS(SELECT 1 FROM auto_memory_job_deferrals d WHERE d.job_id=auto_memory_jobs.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=auto_memory_jobs.id)
      AND NOT EXISTS(SELECT 1 FROM auto_memory_legacy_isolations i WHERE i.job_id=auto_memory_jobs.id)`).get(jobId,leaseToken,Date.now());
    if(!row) throw new Error('整理租约已失效。'); return row;
  }
  private messages(ids: readonly string[]): AutoMemoryMessage[] {
    if (!ids.length) return [];
    // Stay below SQLite builds that retain the historical 999-variable limit.
    const chunkSize=400, uniqueIds=[...new Set(ids)], rowsById=new Map<string,Record<string,unknown>>();
    const imagesById=new Map<string,import('./image-context.js').MessageImage[]>();
    const contextById=new Map<string,string>();
    const referencesById=new Map<string,ContextReference[]>();
    const targetIds=new Set<string>();
    const baseSql=`SELECT m.*,q.quote_json,p.person_id,coalesce(coalesce(r_in.status,r_out.status),CASE WHEN cf.status='sent' THEN 'failed' WHEN rd.status='sent' THEN 'completed' END) AS run_status,coalesce(d.status,rd.status,cf.status) AS delivery_status,input.ingest_seq AS turn_input_seq,
        context.seq AS context_seq,a.external_user_id AS sender_id,inputa.external_user_id AS reply_sender_id,inputp.person_id AS reply_person_id,coalesce(r_in.input_message_id,r_out.input_message_id,rd.source_message_id,failed_task.message_id) AS input_message_id FROM messages m
        LEFT JOIN message_quotes q ON q.message_id=m.id
        LEFT JOIN actor_person_bindings p ON p.actor_id=m.actor_id
        LEFT JOIN agent_runs r_in ON m.role='user' AND r_in.input_message_id=m.id
        LEFT JOIN agent_runs r_out ON m.role='assistant' AND r_out.response_message_id=m.id
        LEFT JOIN research_deliveries rd ON rd.message_id=m.id
        LEFT JOIN channel_task_failures cf ON cf.message_id=m.id LEFT JOIN channel_tasks failed_task ON failed_task.id=cf.task_id
        LEFT JOIN messages input ON input.id=coalesce(r_in.input_message_id,r_out.input_message_id,rd.source_message_id,failed_task.message_id) LEFT JOIN deliveries d ON d.message_id=m.id
        LEFT JOIN actors a ON a.id=m.actor_id LEFT JOIN actors inputa ON inputa.id=input.actor_id
        LEFT JOIN actor_person_bindings inputp ON inputp.actor_id=input.actor_id
        LEFT JOIN conversation_context_messages context ON context.message_id=m.id WHERE m.id IN (`;
    for(let offset=0;offset<uniqueIds.length;offset+=chunkSize){
      const chunk=uniqueIds.slice(offset,offset+chunkSize),marks=chunk.map(()=>'?').join(',');
      for(const row of this.db.prepare(baseSql+marks+')').all(...chunk)){
        const key=String(row.id);
        // The old get() returned one row for a join with multiple matches.
        if(!rowsById.has(key))rowsById.set(key,row);
        if (row.quote_json != null) {
          const references = parseContextReferences(parseFrozen<unknown>(row.quote_json));
          if (!references) throw new MemoryStatePersistenceError('持久引用格式无效。');
          referencesById.set(key, references);
          for (const ref of references) if (ref.kind === 'message') targetIds.add(ref.messageId);
        }
      }
      for(const row of this.db.prepare(`SELECT message_id,metadata_json FROM message_images WHERE message_id IN (${marks}) ORDER BY message_id,ordinal`).all(...chunk)){
        const key=String(row.message_id),images=imagesById.get(key)??[];
        images.push(parse<import('./image-context.js').MessageImage>(row.metadata_json));imagesById.set(key,images);
      }
      for(const row of this.db.prepare(`SELECT message_id,mentioned_sender_ids_json FROM message_profile_context WHERE message_id IN (${marks})`).all(...chunk))
        contextById.set(String(row.message_id),String(row.mentioned_sender_ids_json));
    }
    const externalTargets=new Map<string,Record<string,unknown>>();
    const targetList=[...targetIds].filter(id => !rowsById.has(id));
    for(let offset=0;offset<targetList.length;offset+=chunkSize) {
      const chunk=targetList.slice(offset,offset+chunkSize),marks=chunk.map(()=>'?').join(',');
      const targets = this.db.prepare(`SELECT m.id,m.conversation_id,m.role,m.ingest_seq,COALESCE(m.sent_at,m.created_at) AS sent_at,
          speaker.person_id,recipient.person_id AS reply_person_id
        FROM messages m LEFT JOIN actor_person_bindings speaker ON speaker.actor_id=m.actor_id
        LEFT JOIN agent_runs r ON r.response_message_id=m.id LEFT JOIN messages source ON source.id=r.input_message_id
        LEFT JOIN actor_person_bindings recipient ON recipient.actor_id=source.actor_id
        WHERE m.message_kind='chat' AND m.id IN (${marks})`).all(...chunk);
      for (const row of targets) externalTargets.set(String(row.id),row);
    }
    return ids.map(id=>{
      const r=rowsById.get(id)!;
      const images=imagesById.get(id)??[];
      const context=contextById.get(id);
      const contextReferences=(referencesById.get(id)??[]).map(reference => {
        if (reference.kind !== 'message') return reference;
        const target = rowsById.get(reference.messageId) ?? externalTargets.get(reference.messageId);
        if (target?.conversation_id !== r.conversation_id || Number(target?.ingest_seq) >= Number(r.ingest_seq)) {
          return {kind:'missing',reason:'not_visible'} satisfies ContextReference;
        }
        if (!target || rowsById.has(reference.messageId)) return reference;
        return {...reference, origin:{role:String(target.role),sentAt:String(target.sent_at),
          ...messagePeople({role:String(target.role),personId:target.person_id == null ? undefined : String(target.person_id),
            replyToPersonId:target.reply_person_id == null ? undefined : String(target.reply_person_id)})}};
      });
      return {id:String(r.id),conversationId:String(r.conversation_id),role:r.role as 'user'|'assistant',text:String(r.text),ingestSeq:Number(r.ingest_seq),createdAt:String(r.created_at),
        ...(contextReferences.length?{contextReferences}:{}),
        ...(images.length?{images}:{}),
        ...(context===undefined?{}:{mentionedSenderIds:parse<string[]>(context)}),
        ...(r.image_failure==null?{}:{imageFailure:String(r.image_failure)}),
        ...(r.turn_input_seq==null?{}:{turnInputSeq:Number(r.turn_input_seq)}),
        ...(r.context_seq==null?{}:{contextSeq:Number(r.context_seq)}),
        ...(r.sender_id==null?{}:{senderId:String(r.sender_id)}),...(r.sender_name==null?{}:{senderName:String(r.sender_name)}),
        ...(r.role!=='assistant'||r.input_message_id==null?{}:{replyToMessageId:String(r.input_message_id),
          ...(r.reply_sender_id==null?{}:{replyToSenderId:String(r.reply_sender_id)}),
          ...(r.reply_person_id==null?{}:{replyToPersonId:String(r.reply_person_id)})}),
        ...(r.actor_id==null?{}:{actorId:String(r.actor_id)}),...(r.person_id==null?{}:{personId:String(r.person_id)}),...(r.sent_at==null?{}:{sentAt:String(r.sent_at)}),
        ...(r.run_status==null?{}:{runStatus:String(r.run_status)}),...(r.delivery_status==null?{}:{deliveryStatus:String(r.delivery_status)})};
    });
  }
  profile(personId:string): PersonProfile {
    const person=this.db.prepare('SELECT revision FROM persons WHERE id=?').get(personId);
    if(!person) throw new Error('人物不存在。');
    const baseVersion=Number(person.revision); const row=this.db.prepare('SELECT facts_json FROM person_profile_revisions WHERE person_id=? AND revision=?').get(personId,baseVersion);
    const facts=row?parse<ProfileFact[]>(row.facts_json):[];
    const at=timestamp();
    const pending = this.pendingTableReady()
      ? this.db.prepare("SELECT id,content,source_message_id,source_type,subject_json FROM person_profile_pending WHERE person_id=? AND archived_revision IS NULL AND purpose='profile' ORDER BY rowid").all(personId)
        .map(row=>({id:String(row.id),content:String(row.content),sourceMessageId:String(row.source_message_id),sourceType:row.source_type as ProfileFact['sourceType'],
          ...(row.subject_json==null?{}:{subject:parse<ProfileSubjectEvidence>(row.subject_json)})})) : [];
    return {personId,baseVersion,facts:facts.filter(f=>!f.expiresAt||f.expiresAt>at),pending};
  }
  profileForActors(currentActorId:string,mentionedActorIds:readonly string[]=[]): PersonProfile[] {
    const people=new Set([currentActorId,...mentionedActorIds].map(id=>this.personForActor(id)).filter((id):id is string=>id!==undefined));
    return [...people].map(id=>this.profile(id));
  }
  private profileObservationSnapshot(personId: string): ProfileObservation[] {
    const now = timestamp();
    const rows = this.db.prepare(`SELECT id,person_id,content,source_ids_json,created_at,updated_at,expires_at,status,revision
      FROM profile_observations WHERE person_id=? AND status='open' AND expires_at>? ORDER BY created_at,id LIMIT ?`)
      .all(personId, now, PERSON_PROFILE_OBSERVATION_LIMITS.maxActive).map(row=>{
        const sourceIds=parseFrozen<string[]>(row.source_ids_json);
        if(!Array.isArray(sourceIds)||sourceIds.some(id=>typeof id!=='string')||new Set(sourceIds).size!==sourceIds.length) {
          throw new MemoryStatePersistenceError('待观察来源记录结构损坏。');
        }
        return {row,sourceIds};
      });
    const messages=new Map(this.messages([...new Set(rows.flatMap(item=>item.sourceIds))]).map(message=>[message.id,message]));
    return rows.flatMap(({row,sourceIds})=>{
        const verified = sourceIds.flatMap(id=>{const message=messages.get(id);return message&&message.role==='user'&&message.personId===personId?[message]:[];});
        if (!verified.length) return [];
        const ordered = [...verified].sort((left,right)=>Date.parse(left.createdAt)-Date.parse(right.createdAt)||left.ingestSeq-right.ingestSeq);
        const sceneIds:string[]=[];
        let lastAt=Number.NaN,lastConversation:string|undefined;
        for(const message of ordered) {
          const messageAt=Date.parse(message.createdAt);
          if(!Number.isFinite(lastAt)||message.conversationId!==lastConversation||messageAt-lastAt>=PROFILE_OBSERVATION_SCENE_GAP_MS) sceneIds.push(`${message.conversationId}:${message.id}`);
          if(!Number.isFinite(lastAt)||messageAt>lastAt) {lastAt=messageAt;lastConversation=message.conversationId;}
        }
        const latest=ordered.at(-1)!;
        return [{ id:String(row.id),personId:String(row.person_id),content:String(row.content),sourceIds:verified.map(message=>message.id),
          createdAt:String(row.created_at),updatedAt:String(row.updated_at),expiresAt:String(row.expires_at),
          status:'open' as const,revision:Number(row.revision),sceneIds,lastEvidenceAt:latest.createdAt,lastSceneConversationId:latest.conversationId }];
      });
  }
  profileSubjectCandidates(conversationId: string): ProfileSubjectCandidate[] {
    return this.db.prepare(`SELECT b.person_id,a.external_user_id,
      (SELECT sender_name FROM messages m WHERE m.actor_id=a.id AND m.sender_name IS NOT NULL ORDER BY ingest_seq DESC LIMIT 1) AS name
      FROM actors a JOIN conversations c ON c.room_id=a.room_id JOIN actor_person_bindings b ON b.actor_id=a.id
      WHERE c.id=? ORDER BY a.id`).all(conversationId).map(row=>({personId:String(row.person_id),senderId:String(row.external_user_id),
        ...(row.name==null?{}:{name:String(row.name)})}));
  }
  roomRules(conversationId:string): {key:string;content:string}[] {
    if(this.roomType(conversationId)!=='group') return [];
    return this.db.prepare(`SELECT rule_key,content FROM room_rule_revisions v WHERE conversation_id=?
      AND revision=(SELECT max(revision) FROM room_rule_revisions n WHERE n.conversation_id=v.conversation_id AND n.rule_key=v.rule_key)
      ORDER BY created_at,rule_key`).all(conversationId).map(r=>({key:String(r.rule_key),content:String(r.content)}));
  }
  /** File identity shares the in-process fair gate even across distinct config/store objects. */
  materialLockKey(): string | undefined {
    const file=this.db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get()?.file;
    return file ? String(file) : undefined;
  }
  /** Stable lineage through expired/revised notes; never equate wall time with coverage. */
  summaryCorrections(conversationId:string,cutoffContextSeq:number): SummaryCorrections {
    const rows=this.db.prepare(`SELECT v.memory_id,v.revision,v.content,v.source_message_id,
      a.subject_actor_ids_json,a.excluded_actor_ids_json,a.corrected_message_ids_json
      FROM memory_fact_attributions a JOIN memory_revisions v ON v.memory_id=a.memory_id AND v.revision=a.revision
      JOIN memories m ON m.id=v.memory_id
      JOIN conversation_context_messages c ON c.message_id=v.source_message_id AND c.conversation_id=m.conversation_id
      WHERE m.conversation_id=? AND m.status='active' AND a.kind='correction' AND c.seq<=?
      ORDER BY c.seq,v.memory_id,v.revision`).all(conversationId,cutoffContextSeq);
    const corrections:SummaryCorrections['corrections']=rows.map(row=>({memoryId:String(row.memory_id),revision:Number(row.revision),
      content:String(row.content),source:this.messages([String(row.source_message_id)])[0]!,
      subjectActorIds:parse<string[]>(row.subject_actor_ids_json),excludedActorIds:parse<string[]>(row.excluded_actor_ids_json),
      correctedMessages:this.messages(parse<string[]>(row.corrected_message_ids_json).filter(id=>Boolean(this.db.prepare(
        'SELECT 1 FROM conversation_context_messages WHERE conversation_id=? AND message_id=? AND seq<=?').get(conversationId,id,cutoffContextSeq))))}));
    // Hash only evidence, attribution and revision. Delivery status, timestamps and
    // unrelated new messages must not invalidate a previously corrected summary.
    const identity=(message:AutoMemoryMessage)=>({id:message.id,text:message.text,actorId:message.actorId,senderId:message.senderId,role:message.role});
    return {hash:hash(JSON.stringify({conversationId,corrections:corrections.map(item=>({...item,
      source:identity(item.source),correctedMessages:item.correctedMessages.map(identity)}))})),corrections};
  }
  taskInput(job:AutoMemoryJob): AutoMemoryTaskInput {
    if(!job.leaseToken) throw new Error('整理任务尚未领取。');
    const row=this.active(job.id,job.leaseToken);
    if(row.input_json!==null) {
      const input=parseFrozen<AutoMemoryTaskInput>(row.input_json);
      if(!input||typeof input!=='object'||Array.isArray(input)||!Array.isArray(input.messages)||!Array.isArray(input.profiles)
        ||!['private','group'].includes(input.roomType)||!input.job||typeof input.job!=='object'
        ||input.messages.some(message=>!message||typeof message.id!=='string'||typeof message.createdAt!=='string'||!Number.isSafeInteger(message.ingestSeq))
        ||input.profiles.some(profile=>!profile||typeof profile.personId!=='string'||!Array.isArray(profile.facts))
        ||(input.profileSources!==undefined&&!Array.isArray(input.profileSources))
        ||(input.selfProfile!==undefined&&(!input.selfProfile||!Array.isArray(input.selfProfile.pending)))) {
        throw new MemoryStatePersistenceError('冻结整理输入结构损坏。');
      }
      return {...input,job:this.job(row)};
    }
    const modern=this.hasMemoryV2(job.id);
    const canonical=this.job(row); const messages=this.messages(canonical.messageIds); const cp=this.checkpoint(canonical.conversationId);
    const contextJob=this.db.prepare('SELECT * FROM auto_memory_context_jobs WHERE job_id=?').get(job.id);
    const previousSummary=contextJob?contextJob.previous_summary:cp.summary;
    if(canonical.pipeline==='compression') {
      const baseRevision=Number(contextJob?.base_revision??0);
      const versionRow=modern&&previousSummary!=null?this.db.prepare('SELECT structure_json FROM context_summary_versions WHERE conversation_id=? AND revision=?')
        .get(canonical.conversationId,baseRevision):undefined;
      const input:AutoMemoryTaskInput={pipeline:'compression',contextProtocol:1,extractionProtocol:2,profileProtocol:2,
        ...(modern ? { memoryVersion: 2 as const,
          ...(versionRow ? { previousContextSummary: parseFrozen<NonNullable<AutoMemoryTaskInput['previousContextSummary']>>(String(versionRow.structure_json))! } : {}) } : {}),
        job:canonical,roomType:this.roomType(canonical.conversationId),messages,profiles:[],
        ...(previousSummary==null?{}:{previousSummary:String(previousSummary)})};
      this.db.prepare('UPDATE auto_memory_jobs SET input_json=? WHERE id=? AND lease_token=?').run(JSON.stringify(input),job.id,job.leaseToken);
      return input;
    }
    const materialPending=canonical.pipeline==='materials'?this.db.prepare('SELECT kind,payload_json FROM auto_memory_material_job_pending WHERE job_id=? ORDER BY rowid')
      .all(job.id).map(item=>({kind:String(item.kind),payload:parse<PersonProfilePending & {personId?:string}>(item.payload_json)})):[];
    const people=new Set(messages.flatMap(m=>m.personId?[m.personId]:[]));
    if(canonical.pipeline==='materials') {
      for(const item of materialPending) if(item.kind==='person'&&item.payload.personId) people.add(item.payload.personId);
    } else for (const pending of this.db.prepare(`SELECT DISTINCT p.person_id FROM person_profile_pending p
      JOIN messages source ON source.id=p.source_message_id
      WHERE source.conversation_id=? AND source.ingest_seq<=? AND p.archived_revision IS NULL AND p.purpose='profile'`)
      .all(canonical.conversationId,canonical.endSeq)) people.add(String(pending.person_id));
    let profiles=[...people].map(personId=>this.profile(personId));
    if(canonical.pipeline==='materials') profiles=profiles.map(profile=>({...profile,pending:materialPending
      .filter(item=>item.kind==='person'&&item.payload.personId===profile.personId).map(item=>{
        const {personId:_,...pending}=item.payload;return pending;
      })}));
    const profileFragments: NonNullable<AutoMemoryTaskInput['profileFragments']> = [];
    let fragmentBytes = 0;
    if (people.size > 0 && this.db.prepare('SELECT 1 FROM person_fragments LIMIT 1').get()) {
      for (const personId of people) for (const fragment of this.db.prepare(`SELECT id,content,source_type FROM person_fragments
        WHERE person_id=? ORDER BY rowid DESC LIMIT 200`).all(personId)) {
        const item = { personId, content: String(fragment.content), sourceType: fragment.source_type as ProfileFact['sourceType'],
          messageIds: this.db.prepare('SELECT message_id FROM person_fragment_messages WHERE fragment_id=? ORDER BY message_id')
            .all(String(fragment.id)).map(row => String(row.message_id)) };
        const bytes = Buffer.byteLength(JSON.stringify(item));
        if (fragmentBytes + bytes > 12000) continue;
        fragmentBytes += bytes; profileFragments.push(item);
      }
    }
    const excludedProfileSourceIds = [...this.excludedProfileSources([...new Set([
      ...messages.map(message => message.id), ...profiles.flatMap(profile => [...profile.facts.flatMap(fact => fact.messageIds),
        ...(profile.pending ?? []).map(pending => pending.sourceMessageId)]),
      ...profileFragments.flatMap(fragment => fragment.messageIds),
    ])])];
    const excluded = new Set(excludedProfileSourceIds);
    profiles = profiles.map(profile => ({ ...profile, pending: (profile.pending ?? []).filter(pending => !excluded.has(pending.sourceMessageId)) }));
    for (let i = profileFragments.length - 1; i >= 0; i--) {
      if (profileFragments[i]!.messageIds.some(id => excluded.has(id))) profileFragments.splice(i, 1);
    }
    const profileSources=this.messages([...new Set([...profiles.flatMap(p=>(p.pending??[]).map(item=>item.sourceMessageId)),
      ...profiles.flatMap(profile => profile.facts.flatMap(fact => fact.messageIds)),
      ...profileFragments.flatMap(fragment => fragment.messageIds)])]);
    const deferredRanges=canonical.pipeline==='materials'?[]:this.deferredRanges(canonical.conversationId);
    const selfProfile=this.selfProfile.snapshot();
    if(canonical.pipeline==='materials') selfProfile.pending=materialPending.filter(item=>item.kind==='self').map(item=>({
      id:item.payload.id,content:item.payload.content,sourceMessageId:item.payload.sourceMessageId}));
    const input:AutoMemoryTaskInput={...(modern ? { memoryVersion: 2 as const } : {}),...(canonical.pipeline==='materials'?{pipeline:'materials' as const,extractionProtocol:2 as const,profileBaselineProtocol:1 as const,
      materialsProtocol:3 as const,profileProposalProtocol:'delta-v1' as const,profileAttributionProtocol:1 as const,selfProfileProtocol:2 as const,profileSubjects:this.profileSubjectCandidates(canonical.conversationId)}
      :contextJob?{contextProtocol:1 as const,extractionProtocol:2 as const}:{}),profileProtocol:2,profileSources,profileFragments,
      ...(excludedProfileSourceIds.length?{excludedProfileSourceIds}:{}),...(deferredRanges.length?{deferredRanges}:{}),roomRules:this.roomRules(canonical.conversationId),
      job:canonical,roomType:this.roomType(canonical.conversationId),messages,profiles,selfProfile,
      ...(canonical.pipeline==='materials'||previousSummary==null?{}:{previousSummary:String(previousSummary)})};
    if(input.memoryVersion===2) input.profileObservations=profiles.flatMap(profile=>this.profileObservationSnapshot(profile.personId));
    if(canonical.pipeline==='materials') {
      input.recoveryProfileFactSources=profiles.flatMap(profile=>{
        const revision=this.db.prepare('SELECT facts_json FROM person_profile_revisions WHERE person_id=? AND revision=?')
          .get(profile.personId,profile.baseVersion);
        const originalFacts=revision?parseFrozen<ProfileFact[]>(revision.facts_json):[];
        return profile.facts.map(fact=>({personId:profile.personId,fact,
          messageIds:this.db.prepare(`SELECT m.id FROM person_profile_revision_sources s JOIN messages m ON m.id=s.message_id
            WHERE s.person_id=? AND s.revision=? AND s.fact_index=? ORDER BY m.created_at DESC,m.ingest_seq DESC LIMIT 1`)
            .all(profile.personId,profile.baseVersion,originalFacts.findIndex(original=>sameFact(original,fact))).map(row=>String(row.id))}));
      });
      const confirmations=this.messages(input.recoveryProfileFactSources.flatMap(fact=>fact.messageIds));
      input.profileSources=[...new Map([...profileSources,...confirmations].map(message=>[message.id,message])).values()];
    }
    if(canonical.pipeline==='materials'&&this.db.prepare('SELECT 1 FROM auto_memory_recoveries WHERE replacement_job_id=?').get(job.id)) {
      const pendingSourceIds=[...profiles.flatMap(profile=>(profile.pending??[]).map(pending=>pending.sourceMessageId)),...selfProfile.pending.map(pending=>pending.sourceMessageId)];
      const earliest=[...messages,...this.messages(pendingSourceIds)].reduce((time,message)=>Math.min(time,Date.parse(message.createdAt)),Infinity);
      const baselineIds=new Set([...profiles.flatMap(profile=>profile.facts.flatMap(fact=>fact.messageIds)),
        ...(input.recoveryProfileFactSources??[]).flatMap(fact=>fact.messageIds),
        ...this.db.prepare(`SELECT DISTINCT s.message_id FROM self_profile_update_sources s JOIN self_profile_updates u ON u.id=s.update_id
          WHERE u.revision=?`).all(selfProfile.baseVersion).map(row=>String(row.message_id))]);
      const people=new Set(profiles.map(profile=>profile.personId));
      const originals=new Set(messages.map(message=>message.id));
      const reviewIds=this.db.prepare(`SELECT m.id,p.person_id FROM messages m LEFT JOIN actor_person_bindings p ON p.actor_id=m.actor_id
        WHERE m.role='user' AND m.message_kind='chat' AND m.conversation_id=? AND m.created_at>=? ORDER BY m.created_at,m.ingest_seq`)
        .all(canonical.conversationId,Number.isFinite(earliest)?new Date(earliest).toISOString():timestamp())
        .filter(row=>!originals.has(String(row.id))&&(people.has(String(row.person_id))||baselineIds.has(String(row.id))));
      const review=this.messages([...new Set([...reviewIds.map(row=>String(row.id)),...baselineIds])]);
      input.recoveryReviewMessages=review.filter(message=>baselineIds.has(message.id)||Date.parse(message.createdAt)>=earliest)
        .sort((a,b)=>Date.parse(a.createdAt)-Date.parse(b.createdAt)||a.ingestSeq-b.ingestSeq);
    }
    if(input.materialsProtocol===3) {
      const done=this.completedMaterialComponents(job.id);
      input.completedComponents=done.map(row=>String(row.component));
      input.completedMaterialMessageIds=[...new Set(done.flatMap(row=>parseFrozen<string[]>(row.message_ids_json)))];
    }
    this.db.prepare('UPDATE auto_memory_jobs SET input_json=? WHERE id=? AND lease_token=?').run(JSON.stringify(input),job.id,job.leaseToken);
    return input;
  }
  /** Resolve preserved legacy purpose rows, including archived rows, before reusing profile evidence. */
  assertProfileEvidenceCurrent(input: AutoMemoryTaskInput, extract?: Pick<ValidatedExtract, 'profiles'> & Partial<Pick<ValidatedExtract, 'fragments'|'profileObservations'>>): void {
    const ids = new Set([
      ...input.messages.map(message => message.id), ...(input.profileSources ?? []).map(message => message.id),
      ...(input.profileFragments ?? []).flatMap(fragment => fragment.messageIds),
      ...input.profiles.flatMap(profile => [...profile.facts.flatMap(fact => fact.messageIds),
        ...(profile.pending ?? []).map(pending => pending.sourceMessageId)]),
      ...(extract?.profiles ?? []).flatMap(profile => profile.facts.flatMap(fact => fact.messageIds)),
      ...(extract?.fragments ?? []).flatMap(fragment => fragment.messageIds),
      ...(extract?.profileObservations ?? []).flatMap(operation => operation.sourceIds),
    ]);
    const excluded = this.excludedProfileSources([...ids]);
    if ((input.profileFragments ?? []).some(fragment => fragment.messageIds.some(id => excluded.has(id)))
      || input.profiles.some(profile => (profile.pending ?? []).some(pending => excluded.has(pending.sourceMessageId)))
      || (extract?.fragments ?? []).some(fragment => fragment.messageIds.some(id => excluded.has(id)))
      || (extract?.profileObservations ?? []).some(operation => operation.sourceIds.some(id => excluded.has(id)))
      || (extract?.profiles ?? []).some(profile => profile.facts.some(fact =>
        !input.profiles.find(baseline => baseline.personId === profile.personId)?.facts.some(old => sameFact(old, fact))
        && fact.messageIds.some(id => excluded.has(id))))) throw new ObsoletePersonalMemoryError();
  }
  private excludedProfileSources(ids: readonly string[]): Set<string> {
    const statement = this.db.prepare("SELECT 1 FROM person_profile_pending WHERE purpose='memory' AND source_message_id=? LIMIT 1");
    return new Set(ids.filter(id => statement.get(id) !== undefined));
  }
  addProfilePending(personId:string,sourceMessageId:string,content:string,sourceType:ProfileFact['sourceType']='third_party',
    options: { allowThirdParty?: boolean; subject?: Omit<ProfileSubjectEvidence,'messageId'|'factQuote'>; mentionedSenderIds?: readonly string[] } = {}): void {
    if(typeof content!=='string'||!content.trim()||[...content].length>4000||!['self','third_party','inference'].includes(sourceType)) throw new MemoryError('待整理人物内容无效。');
    this.atomic(()=>{
      const source=this.db.prepare("SELECT actor_id,conversation_id FROM messages WHERE id=? AND role='user' AND actor_id IS NOT NULL").get(sourceMessageId);
      if ('purpose' in options) throw new MemoryError('待整理人物资料仅支持画像。');
      const samePerson = source && this.personForActor(String(source.actor_id))===personId;
      const sameRoom = source && this.db.prepare(`SELECT a.id FROM actors a JOIN actor_person_bindings b ON b.actor_id=a.id
        JOIN conversations c ON c.room_id=a.room_id WHERE c.id=? AND b.person_id=? LIMIT 1`).get(String(source.conversation_id),personId);
      if(!source||(!samePerson&&!(options.allowThirdParty===true&&sourceType==='third_party'&&sameRoom))) throw new MemoryError('待整理资料必须属于实际发送者或同房间明确第三方。');
      const message=this.messages([sourceMessageId])[0]!;
      if(options.mentionedSenderIds) message.mentionedSenderIds=[...options.mentionedSenderIds];
      const candidates=this.profileSubjectCandidates(String(source.conversation_id));
      let evidence:ProfileSubjectEvidence|undefined;
      try {
        if(options.subject||!samePerson) {
          const located=options.subject?{...options.subject,messageId:sourceMessageId,factQuote:options.subject.subjectQuote}
            :inferPersonProfileEvidence(message,message.text,candidates,personId);
          const subject=resolveProfileSubject(located,message,candidates);
          if(subject.personId!==personId||(sourceType==='self'&&subject.sourceType!=='self')) throw new MemoryError('画像对象与实际描述人物不一致。');
          // Keep only the target token for authorized third-party updates. The
          // original message remains the source; pending content may be a summary.
          if(!samePerson) evidence={...located,factQuote:located.subjectQuote};
        }
      } catch(error) {throw new MemoryError(error instanceof Error?error.message:'画像对象无法确认。');}
      const profile=this.profile(personId);
      if((profile.pending??[]).some(item=>item.sourceMessageId===sourceMessageId&&item.content===content&&item.sourceType===sourceType)) return;
      const pending=profile.pending??[];
      if(pending.length>=100||pending.reduce((bytes,item)=>bytes+Buffer.byteLength(item.content),0)+Buffer.byteLength(content)>12000
        ||Buffer.byteLength(JSON.stringify({personId,baseVersion:profile.baseVersion,pending:[...pending,{id:randomUUID(),content,sourceMessageId,sourceType}]}))>20000) throw new MemoryError('待整理人物画像容量已满，请等待归档或缩短内容。');
      this.db.prepare('INSERT INTO person_profile_pending(id,person_id,content,source_message_id,source_type,created_at,purpose,subject_json) VALUES (?,?,?,?,?,?,?,?)')
        .run(randomUUID(),personId,content,sourceMessageId,sourceType,timestamp(),'profile',evidence?JSON.stringify(evidence):null);
    });
  }
  /** Local operator review only; never exposed as a conversation tool. */
  reviewProfile(personId:string,expectedVersion:number,retainedFactIndexes:readonly number[],
    rewrites:readonly {factIndex:number;content:string}[]=[]): {
    beforeVersion:number;afterVersion:number;beforeCount:number;afterCount:number;
  } {
    return this.atomic(()=>{
      if(!Number.isSafeInteger(expectedVersion)||expectedVersion<0||!Array.isArray(retainedFactIndexes)
        ||retainedFactIndexes.some(index=>!Number.isSafeInteger(index)||index<0)
        ||new Set(retainedFactIndexes).size!==retainedFactIndexes.length) throw new Error('画像审阅版本或保留索引无效。');
      const person=this.db.prepare('SELECT revision FROM persons WHERE id=?').get(personId);
      if(!person) throw new Error('人物不存在。');
      const beforeVersion=Number(person.revision);
      if(beforeVersion!==expectedVersion) throw new Error('人物画像版本冲突，请重读后重试。');
      const row=this.db.prepare('SELECT facts_json FROM person_profile_revisions WHERE person_id=? AND revision=?').get(personId,beforeVersion);
      if(!row) throw new Error('完整人物画像基线不存在。');
      const before=parse<ProfileFact[]>(row.facts_json);
      if(retainedFactIndexes.some(index=>index>=before.length)) throw new Error('画像审阅保留索引超出完整基线。');
      if(!Array.isArray(rewrites)||rewrites.some(item=>!item||Object.keys(item).some(key=>!['factIndex','content'].includes(key))
        ||!retainedFactIndexes.includes(item.factIndex)||typeof item.content!=='string'||!item.content.trim()
        ||[...item.content].length>120)||new Set(rewrites.map(item=>item.factIndex)).size!==rewrites.length) {
        throw new Error('画像审阅归纳条目无效，只能改写已保留的原事实。');
      }
      if(this.db.prepare("SELECT 1 FROM auto_memory_jobs WHERE pipeline='materials' AND status IN ('queued','running') LIMIT 1").get()) {
        throw new Error('存在待处理或运行中的资料任务，不能审阅画像。');
      }
      const pendingRecovery=this.db.prepare(`SELECT 1 FROM auto_memory_jobs j LEFT JOIN auto_memory_recoveries r ON r.failed_job_id=j.id
        WHERE j.pipeline='materials' AND j.status='failed'
        AND instr(COALESCE(j.error,''),'[state_persistence]')=0 AND instr(COALESCE(j.error,''),'[diagnostic_persistence]')=0
        AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements t WHERE t.job_id=j.id)
        AND NOT EXISTS(SELECT 1 FROM auto_memory_legacy_isolations t WHERE t.job_id=j.id)
        AND (r.failed_job_id IS NULL OR (r.replacement_job_id IS NULL AND r.attempt<3)) LIMIT 1`).get();
      if(pendingRecovery) throw new Error('存在等待自动恢复的资料任务，不能审阅画像。');
      const retained=new Set(retainedFactIndexes);
      const replacements=new Map(rewrites.map(item=>[item.factIndex,item.content]));
      const facts=mergeProfileFacts(before.flatMap((fact,index)=>retained.has(index)
        ?[{...fact,content:replacements.get(index)??fact.content}]:[]));
      this.writeProfile({personId,baseVersion:beforeVersion,facts},null);
      // Rewording changes the content key, but not the original provenance or
      // chronology. Keep supplementary confirmations as well as primary IDs.
      before.forEach((fact,index)=>{
        if(!retained.has(index)) return;
        const next=facts.findIndex(item=>sameFactContent(item,{...fact,content:replacements.get(index)??fact.content}));
        this.db.prepare(`INSERT OR IGNORE INTO person_profile_revision_sources(person_id,revision,fact_index,message_id)
          SELECT person_id,?,?,message_id FROM person_profile_revision_sources
          WHERE person_id=? AND revision=? AND fact_index=?`)
          .run(beforeVersion+1,next,personId,beforeVersion,index);
      });
      return {beforeVersion,afterVersion:beforeVersion+1,beforeCount:before.length,afterCount:facts.length};
    });
  }
  private writeProfile(profile:PersonProfile,jobId:string|null,legacyMigration=false): void {
    const facts=mergeProfileFacts(profile.facts);
    if(legacyMigration&&Number(this.db.prepare('PRAGMA user_version').get()?.user_version)>=6) throw new Error('历史画像迁移阶段无效。');
    if(!legacyMigration) assertProfileCapacity({...profile,baseVersion:profile.baseVersion+1,facts});
    const previousRow=legacyMigration?undefined:this.db.prepare('SELECT facts_json FROM person_profile_revisions WHERE person_id=? AND revision=?')
      .get(profile.personId,profile.baseVersion);
    const previousFacts=previousRow?parse<ProfileFact[]>(previousRow.facts_json):[];
    const revision=profile.baseVersion+1;
    if(this.db.prepare('UPDATE persons SET revision=? WHERE id=? AND revision=?').run(revision,profile.personId,profile.baseVersion).changes!==1) throw new Error('人物画像版本冲突，请重读后重试。');
    this.db.prepare('INSERT INTO person_profile_revisions VALUES (?,?,?,?,?)').run(profile.personId,revision,JSON.stringify(facts),jobId,timestamp());
    if(!legacyMigration) facts.forEach((fact,index)=>{
      const sources=new Set(fact.messageIds);
      previousFacts.forEach((old,oldIndex)=>{
        // A single message may contain unrelated facts. Only identical facts inherit
        // supplementary evidence; rewrites keep their prior evidence in the old revision.
        if(sameFactContent(old,fact)) {
          old.messageIds.forEach(messageId=>sources.add(messageId));
          for(const row of this.db.prepare('SELECT message_id FROM person_profile_revision_sources WHERE person_id=? AND revision=? AND fact_index=?')
            .all(profile.personId,profile.baseVersion,oldIndex)) sources.add(String(row.message_id));
        }
      });
      sources.forEach(messageId=>this.db.prepare('INSERT OR IGNORE INTO person_profile_revision_sources VALUES (?,?,?,?)')
        .run(profile.personId,revision,index,messageId));
    });
  }
  private evidenceSequence(ids:readonly string[]):number {
    return ids.reduce((highest,id)=>Math.max(highest,Number(this.db.prepare('SELECT ingest_seq FROM messages WHERE id=?').get(id)?.ingest_seq??0)),0);
  }
  private commitProfileObservations(profile: PersonProfile, input: AutoMemoryTaskInput, operations: ProfileObservationOperation[]): void {
    const { personId } = profile;
    const now=new Date();
    const at=now.toISOString(),expires=new Date(now.getTime()+PERSON_PROFILE_OBSERVATION_LIMITS.expiresAfterMs).toISOString();
    this.db.prepare("UPDATE profile_observations SET status='expired',updated_at=?,revision=revision+1 WHERE person_id=? AND status='open' AND expires_at<=?")
      .run(at,personId,at);
    if(!operations.length) return;
    const current=new Map((input.profileObservations??[]).map(item=>[item.id,item]));
    const sourceMessages=new Map(this.messages([...new Set(operations.flatMap(operation=>operation.sourceIds))]).map(message=>[message.id,message]));
    const proposedContents=[...new Set(operations.flatMap(operation=>operation.kind==='observe'?[normalizeProfileObservationContent(operation.content)]:[]))];
    const terminal=proposedContents.length?this.db.prepare(`SELECT content FROM profile_observations WHERE person_id=?
      AND status IN ('promoted','dismissed') AND content IN (${proposedContents.map(()=>'?').join(',')})`)
      .all(personId,...proposedContents).map(row=>String(row.content)):[];
    for(const operation of operations) {
      const sources=operation.sourceIds.map(id=>sourceMessages.get(id));
      if(sources.some(message=>!message||!isVerifiedOwnProfileSource(message,personId,input.job.conversationId)
        ||input.excludedProfileSourceIds?.includes(message.id))) {
        throw new Error('待观察来源在提交前已失效。');
      }
      if(operation.kind==='observe') {
        if(terminal.some(content=>sameObservationContent(content,operation.content))) continue;
        const existing=this.db.prepare("SELECT id,content,revision,source_ids_json FROM profile_observations WHERE person_id=? AND status='open' AND expires_at>? ORDER BY created_at LIMIT ?")
          .all(personId,at,PERSON_PROFILE_OBSERVATION_LIMITS.maxActive)
          .find(row=>sameObservationContent(String(row.content),operation.content));
        if(existing) {
          const old=parseFrozen<string[]>(existing.source_ids_json); const merged=[...new Set([...old,...operation.sourceIds])];
          if(merged.length!==old.length) this.db.prepare('UPDATE profile_observations SET source_ids_json=?,updated_at=?,expires_at=?,revision=revision+1 WHERE id=? AND revision=? AND status=\'open\'')
            .run(JSON.stringify(merged),at,expires,String(existing.id),Number(existing.revision));
          continue;
        }
        const count=Number(this.db.prepare("SELECT count(*) AS count FROM profile_observations WHERE person_id=? AND status='open' AND expires_at>?").get(personId,at)?.count??0);
        if(count>=PERSON_PROFILE_OBSERVATION_LIMITS.maxActive) continue;
        this.db.prepare(`INSERT INTO profile_observations(id,person_id,content,source_ids_json,created_at,updated_at,expires_at,status,revision)
          VALUES (?,?,?,?,?,?,?,'open',1)`).run(randomUUID(),personId,normalizeProfileObservationContent(operation.content),JSON.stringify(operation.sourceIds),at,at,expires);
        continue;
      }
      if (operation.kind === 'denyInference') continue;
      const baseline=current.get(operation.observationId);
      const row=this.db.prepare('SELECT person_id,source_ids_json,status,revision FROM profile_observations WHERE id=?').get(operation.observationId);
      if(!baseline||!row||String(row.person_id)!==personId||String(row.status)!=='open'||Number(row.revision)!==baseline.revision) {
        throw new Error('待观察版本冲突，请重读后重试。');
      }
      const sourceIds=[...new Set([...baseline.sourceIds,...operation.sourceIds])];
      const accepted = operation.kind === 'support' && profile.facts.some(fact => fact.sourceType === 'inference'
        && sourceIds.every(id => fact.messageIds.includes(id)));
      const status = operation.kind === 'confirm' || accepted ? 'promoted' : operation.kind === 'support' ? 'open' : 'dismissed';
      const content=baseline.content;
      const result=this.db.prepare('UPDATE profile_observations SET content=?,source_ids_json=?,updated_at=?,expires_at=?,status=?,revision=revision+1 WHERE id=? AND revision=? AND status=\'open\'')
        .run(content,JSON.stringify(sourceIds),at,expires,status,operation.observationId,baseline.revision);
      if(result.changes!==1) throw new Error('待观察版本冲突，请重读后重试。');
    }
  }
  commit(jobId:string,leaseToken:string,extract:ValidatedExtract,selfBudget?:number,component?:{key:string;messageIds:string[]}): void {
    this.atomic(()=>{
      const row=this.active(jobId,leaseToken); const job=this.job(row); const capturedInput=this.taskInput(job);
      const modernCompression = job.pipeline === 'compression' && this.hasMemoryV2(jobId);
      if (modernCompression !== (job.pipeline === 'compression' && capturedInput.memoryVersion === 2)) {
        throw new MemoryStatePersistenceError('压缩协议与原预约不一致。');
      }
      if (!modernCompression && (extract.contextSummary !== undefined || extract.retiredTopics !== undefined)) {
        throw new Error('只有新版压缩任务能提交结构化摘要和退场话题。');
      }
      if (capturedInput.memoryVersion === 2 && job.pipeline === 'materials' && (component?.key.startsWith('messages:') || extract.topics?.length)) {
        throw new Error('新版资料任务只整理人物和 AI 画像。');
      }
      if(component && (capturedInput.materialsProtocol!==3 || job.pipeline!=='materials')) throw new Error('组件提交协议无效。');
      if(component && this.completedMaterialComponents(jobId).some(row=>row.component===component.key)) return;
      if(component) {
        if(!Array.isArray(component.messageIds)||new Set(component.messageIds).size!==component.messageIds.length) throw new Error('组件来源范围无效。');
        if(component.key.startsWith('messages:')) {
          if(component.key!=='messages:'+hash(JSON.stringify(component.messageIds))) throw new Error('组件来源标识无效。');
          const done=new Set(this.completedMaterialComponents(jobId).flatMap(row=>parseFrozen<string[]>(row.message_ids_json)));
          if(component.messageIds.some(id=>done.has(id))) throw new Error('已成功的消息组件不能重复提交。');
        } else if(component.messageIds.length) throw new Error('画像组件不能提交消息覆盖。');
      }
      const input=component?{...capturedInput, ...(component.key.startsWith('profile:')?{mode:'profiles' as const}:{}), profiles: component.key.startsWith('profile:')
        ? capturedInput.profiles.filter(profile=>component.key==='profile:'+profile.personId):[],
        profileObservations: component.key.startsWith('profile:')
          ? (capturedInput.profileObservations??[]).filter(item=>component.key==='profile:'+item.personId) : []}:capturedInput;
      if(component) {
        const person=input.profiles[0];
        const sourceIds=new Set(person ? [...person.facts.flatMap(fact=>fact.messageIds),...(person.pending??[]).map(item=>item.sourceMessageId),
          ...(input.recoveryProfileFactSources??[]).filter(item=>item.personId===person.personId).flatMap(item=>item.messageIds)]
          : component.key==='self' ? [...(input.selfProfile?.pending??[]).map(item=>item.sourceMessageId),
            ...(extract.selfProfile?.updates??[]).map(item=>item.messageId)] : component.messageIds);
        input.messages=input.messages.filter(message=>sourceIds.has(message.id)||person&&message.personId===person.personId);
        input.profileSources=(input.profileSources??[]).filter(message=>sourceIds.has(message.id));
        input.profileFragments=(input.profileFragments??[]).filter(fragment=>fragment.personId===person?.personId);
        if(input.recoveryReviewMessages) input.recoveryReviewMessages=input.recoveryReviewMessages.filter(message=>sourceIds.has(message.id)||person&&message.personId===person.personId);
      }
      if(component && (component.key.startsWith('profile:') ? input.profiles.length!==1 || extract.profiles.length!==1
        || extract.profiles[0]!.personId!==input.profiles[0]!.personId || extract.topics.length>0 || extract.selfProfile!==undefined
        : component.key==='self' ? extract.profiles.length>0 || extract.topics.length>0 || extract.selfProfile===undefined || extract.profileObservations!==undefined
        : !component.key.startsWith('messages:') || extract.profiles.length>0 || extract.selfProfile!==undefined || extract.profileObservations!==undefined)) throw new Error('组件提交目标无效。');
      assertCurrentMemoryProtocol(input); assertProfileProtocol(input); assertCurrentMemoryProtocol(extract); this.assertProfileEvidenceCurrent(input,extract); const owned=new Set(job.messageIds);
      assertLiveProfileProtocol(input);
      if([...(input.profileSources??[]),...input.messages,...(input.materialsProtocol===3?input.recoveryReviewMessages??[]:[])].some(m=>m.actorId!==undefined&&this.personForActor(m.actorId)!==m.personId)) throw new Error('人物绑定版本冲突，请重读后重试。');
      const first=this.nextPending(job.conversationId,job.pipeline);
      if(first?.id!==jobId) throw new Error('同房间整理必须按批次顺序提交。');
      if(!Array.isArray(extract.topics)||!Array.isArray(extract.fragments)||!Array.isArray(extract.profiles)) throw new Error('整理产物结构无效。');
      if(job.pipeline==='compression'&&(input.pipeline!=='compression'||extract.topics.length||extract.fragments.length||extract.profiles.length
        ||extract.selfProfile!==undefined)) throw new Error('上下文压缩只能提交续聊摘要和完成回执。');
      if (modernCompression) {
        if(!extract.contextSummary||extract.continuationSummary!==undefined||!Array.isArray(extract.retiredTopics)) throw new Error('新版压缩必须提交结构化摘要和归档回执。');
        const known=new Set([...(input.previousContextSummary?.items.flatMap(item=>item.messageIds)??[]),...input.messages.map(message=>message.id)]);
        validateCompressionOutput(extract.contextSummary, extract.retiredTopics, known, {
          counts:extract.retiredTopicCounts, steps:extract.processedRanges?.length ?? 0,
        });
        const ids = [...new Set([...extract.contextSummary.items, ...extract.retiredTopics].flatMap(item=>item.messageIds))];
        const matched = this.db.prepare(`SELECT COUNT(*) AS n FROM conversation_context_messages c
          JOIN auto_memory_context_jobs j ON j.job_id=? AND c.seq<=j.end_cursor
          WHERE c.conversation_id=? AND c.message_id IN (SELECT value FROM json_each(?))`)
          .get(job.id, job.conversationId, JSON.stringify(ids));
        if (Number(matched?.n) !== ids.length) throw new Error('结构化摘要来源不在当前会话的压缩边界内。');
      }
      if(job.pipeline==='materials'&&(input.pipeline!=='materials'||extract.continuationSummary!==undefined))
        throw new Error('资料整理不能提交上下文压缩摘要。');
      const sourceRooms = new Map([...input.messages,...(input.profileSources??[])].map(message=>[message.id,message.conversationId]));
      const evidence=(ids:string[],sourceType?:string,personId?:string)=>{
        const sources = new Map(input.messages.map(message => [message.id,message]));
        if(!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length||ids.some(id=>!owned.has(id))) throw new Error('整理证据必须属于固定批次。');
        if(sourceType!==undefined&&!['self','third_party','inference'].includes(sourceType)) throw new Error('证据类型无效。');
        if(sourceType!==undefined&&ids.some(id=>sources.get(id)?.role!=='user')) throw new Error('Bot回复不能作为人物事实的原始证据。');
        if(sourceType==='self'&&ids.some(id=>sources.get(id)?.personId!==personId)) throw new Error('自述证据身份不匹配。');
      };
      const content=(s:string)=>{if(typeof s!=='string'||!s.trim()||s.length>32000) throw new Error('整理正文无效。');};
      if(!Array.isArray(extract.ignoredMessageIds)||new Set(extract.ignoredMessageIds).size!==extract.ignoredMessageIds.length
        ||extract.ignoredMessageIds.some(id=>!input.messages.some(m=>m.id===id&&m.role==='user'))) throw new Error('无价值消息归属无效。');
      if (input.extractionProtocol === 2) {
        if (!this.db.prepare('SELECT 1 FROM auto_memory_context_jobs WHERE job_id=?').get(job.id)
          && !this.db.prepare('SELECT 1 FROM auto_memory_material_jobs WHERE job_id=?').get(job.id)) throw new Error('范围整理协议必须对应固定快照。');
        if (extract.ignoredMessageIds.length || extract.fragments.length) throw new Error('新整理协议不接受逐条覆盖清单或人物事件片段。');
        if(job.pipeline==='materials'&&job.messageIds.length===0) {
          if(!Array.isArray(extract.processedRanges)||extract.processedRanges.length) throw new Error('空消息快照只能提交空完成回执。');
        } else if(!component) assertProcessedRanges(extract.processedRanges, job.messageIds.length);
        else if(component.key.startsWith('messages:')) {
          const positions=component.messageIds.map(id=>job.messageIds.indexOf(id));
          if(!positions.length||positions.some(index=>index<0)||!Array.isArray(extract.processedRanges)
            ||extract.processedRanges.length!==1||extract.processedRanges[0]!.startOrdinal!==positions[0]
            ||extract.processedRanges[0]!.endOrdinal!==positions.at(-1)
            ||positions.some((value,index)=>value!==positions[0]!+index)) throw new Error('组件来源范围无效。');
        }
      } else {
        const covered=new Set([...extract.ignoredMessageIds,...extract.topics.flatMap(t=>t.messageIds),...extract.fragments.flatMap(f=>f.messageIds)]);
        if(input.messages.some(m=>m.role==='user'&&!covered.has(m.id))) throw new Error('整理结果未覆盖所有真人消息。');
      }
      if(input.pipeline==='materials') { /* Materials never update conversation context. */ }
      else if(modernCompression) content(renderContextSummary(extract.contextSummary!));
      else if(input.roomType==='private'||input.contextProtocol===1) content(extract.continuationSummary!);
      else if(extract.continuationSummary!==undefined) throw new Error('群聊不能提交私聊续聊摘要。');
      const topicIds=extract.topics.map(topic=>{
        content(topic.summary);
        if (input.extractionProtocol === 2) {
          if (topic.messageIds.length || [...topic.summary].length > COMPACT_TOPIC_LIMITS.characters) throw new Error('Topic只能包含有界摘要，来源范围由程序记录。');
          assertMemorySourceRange(topic.sourceRange!, job.messageIds.length);
          if (!extract.processedRanges!.some(range => range.startOrdinal === topic.sourceRange!.startOrdinal
            && range.endOrdinal === topic.sourceRange!.endOrdinal)) throw new Error('Topic来源没有对应的整理完成回执。');
        } else evidence(topic.messageIds);
        const id=randomUUID();
        if (topic.messageIds.some(messageId=>sourceRooms.get(messageId)!==job.conversationId)) throw new Error('Topic来源必须属于当前会话。');
        this.db.prepare('INSERT INTO memory_topics(id,conversation_id,job_id,summary,content_hash,created_at) VALUES (?,?,?,?,?,?)').run(id,job.conversationId,jobId,topic.summary,hash(topic.summary),timestamp());
        if (input.extractionProtocol === 2) this.db.prepare('INSERT INTO memory_topic_scopes VALUES (?,?,?)')
          .run(id,topic.sourceRange!.startOrdinal,topic.sourceRange!.endOrdinal);
        else topic.messageIds.forEach(messageId=>this.db.prepare('INSERT INTO memory_topic_messages VALUES (?,?)').run(id,messageId));
        return id;
      });
      for(const fragment of extract.fragments) {
        if(!['self','third_party','inference'].includes(fragment.sourceType)) throw new Error('证据类型无效。');
        content(fragment.content);evidence(fragment.messageIds,fragment.sourceType,fragment.personId);
        if(input.roomType==='private' && ![...(input.profiles.find(profile=>profile.personId===fragment.personId)?.facts??[]),
          ...extract.profiles.filter(profile=>profile.personId===fragment.personId).flatMap(profile=>profile.facts)]
          .some(fact=>sameFactContent(fact,fragment)&&fragment.messageIds.every(id=>fact.messageIds.includes(id)))) {
          throw new Error('私聊人物片段只能保存稳定画像证据。');
        }
        if(!input.profiles.some(p=>p.personId===fragment.personId)) throw new Error('人物片段目标不属于本批次人物。');
        if(fragment.topicIndex!==undefined&&(!Number.isSafeInteger(fragment.topicIndex)||!topicIds[fragment.topicIndex])) throw new Error('人物片段Topic关联无效。');
        const existing = this.db.prepare('SELECT id,content FROM person_fragments WHERE person_id=? AND source_type=?')
          .all(fragment.personId,fragment.sourceType).find(row => String(row.content).normalize('NFKC').trim() === fragment.content.normalize('NFKC').trim());
        const id = existing ? String(existing.id) : randomUUID();
        if (!existing) this.db.prepare('INSERT INTO person_fragments VALUES (?,?,?,?,?,?,?)').run(id,fragment.personId,jobId,fragment.topicIndex===undefined?null:topicIds[fragment.topicIndex]!,fragment.content,fragment.sourceType,timestamp());
        fragment.messageIds.forEach(messageId=>this.db.prepare('INSERT OR IGNORE INTO person_fragment_messages VALUES (?,?)').run(id,messageId));
      }
      const updated=new Set<string>();
      for(const profile of extract.profiles) {
        if(updated.has(profile.personId)||!Array.isArray(profile.facts)) throw new Error('人物画像产物无效。'); updated.add(profile.personId);
        const baseline=input.profiles.find(p=>p.personId===profile.personId);
        if(!baseline||baseline.baseVersion!==profile.baseVersion) throw new Error('人物画像输入版本不匹配。');
        const observationOperations=extract.profileObservations??[];
        if (input.memoryVersion === 2 && observationOperations.length) validateProfileObservationOperations(observationOperations, input);
        else if(observationOperations.length) throw new Error('旧任务不能提交待观察操作。');
        validateProfileUpdates(profile,baseline,input,observationOperations);
        const captured=baseline.pending??[];
        const priorIds = new Set([...(input.profileFragments ?? []).filter(fragment => fragment.personId === profile.personId).flatMap(fragment => fragment.messageIds),
          ...baseline.facts.flatMap(old => old.messageIds)]);
        const priorMessages = priorIds.size ? this.messages([...priorIds]) : [];
        const allowed=new Map([...input.messages,...(input.materialsProtocol===3?materialProfileSources(input,baseline).values():[]),...(input.profileSources??[]).filter(message=>captured.some(item=>item.sourceMessageId===message.id)||priorIds.has(message.id)),
          ...priorMessages].map(message=>[message.id,message]));
        const observedIds=new Set((input.profileObservations??[]).filter(item=>item.personId===profile.personId&&item.status==='open').flatMap(item=>item.sourceIds));
        const observedMessages=new Map(this.messages([...observedIds]).map(message=>[message.id,message]));
        for(const fact of profile.facts) {
          content(fact.content);
          if(!['self','third_party','inference'].includes(fact.sourceType)||!Array.isArray(fact.messageIds)) throw new Error('画像事实证据无效。');
          const inherited=baseline.facts.some(old=>sameFact(old,fact));
          if(!inherited) {
            assertProfileEvidenceStrength(fact,baseline,input);
            if(fact.field!==undefined) throw new Error('新画像事实不能输出旧分类字段。');
          }
          if(!fact.messageIds.length||new Set(fact.messageIds).size!==fact.messageIds.length
            ||fact.messageIds.some(id=>(!allowed.has(id)&&(!observedIds.has(id)||observedMessages.get(id)?.role!=='user'||observedMessages.get(id)?.personId!==profile.personId))
              ||(allowed.has(id)&&allowed.get(id)!.role!=='user'))
            ||(fact.sourceType==='self'&&fact.messageIds.some(id=>!allowed.has(id)||allowed.get(id)!.personId!==profile.personId))) throw new Error('人物画像必须引用有效真人来源，且自述必须属于本人。');
          if(input.memoryVersion===2 && fact.sourceType==='inference' && !inherited) {
            const scenes=Math.max(0,...(input.profileObservations??[]).filter(item=>item.personId===profile.personId&&item.status==='open'
              && item.sourceIds.every(id=>fact.messageIds.includes(id))
              && observationOperations.some(operation=>operation.kind==='support' && operation.observationId===item.id
                && operation.sourceIds.every(id=>fact.messageIds.includes(id))))
              .map(item=>observationSceneCount(item,fact.messageIds,input.messages)));
            if(scenes<2||fact.messageIds.some(id=>allowed.has(id)&&allowed.get(id)!.personId!==profile.personId)) {
              throw new Error('推断画像必须由两个独立场景的本人原文支持。');
            }
          }
        }
        const current=this.profile(profile.personId);
        if(current.baseVersion!==baseline.baseVersion||JSON.stringify(current.facts)!==JSON.stringify(baseline.facts)) throw new Error('人物画像版本冲突，请重读后重试。');
        const pendingResults=validateProfilePendingResults(profile,baseline,input);
        for(const result of pendingResults) {
          const capturedItem=baseline.pending!.find(item=>item.id===result.pendingId)!;
          const live=current.pending?.find(item=>item.id===result.pendingId);
          if(!live||!samePending(capturedItem,live)) throw new Error('只能处理本次捕获且未经改变的人物待整理条目。');
        }
        // Validate the deduplicated final result, not just each model chunk.
        const normalizedFacts=mergeProfileFacts(profile.facts);
        assertProfileCapacity({...profile,facts:normalizedFacts});
        const previousRow=this.db.prepare('SELECT facts_json FROM person_profile_revisions WHERE person_id=? AND revision=?')
          .get(profile.personId,profile.baseVersion);
        const previousFacts=previousRow?mergeProfileFacts(parseFrozen<ProfileFact[]>(previousRow.facts_json)):[];
        const hasFactChanges=normalizedFacts.length!==previousFacts.length
          ||normalizedFacts.some((fact,index)=>!sameFact(fact,previousFacts[index]!)||(fact.field??null)!==(previousFacts[index]!.field??null));
        const hasPendingMutation=pendingResults.some(result=>result.status!=='deferred');
        const hasSubjectUpdates=(profile.updates??[]).some(update=>update.evidence.length>0);
        const hasProfileMutation=hasFactChanges||hasPendingMutation||hasSubjectUpdates;
        for(const operation of observationOperations) if(operation.kind==='confirm'||operation.kind==='correct') {
          if(!profile.facts.some(fact=>fact.sourceType==='self'&&operation.sourceIds.every(id=>fact.messageIds.includes(id)))) {
            throw new Error('本人确认或纠正必须在同一提交中形成有当前本人原文支持的明确画像。');
          }
        }
        if (input.memoryVersion === 2) this.commitProfileObservations(profile, input, observationOperations);
        if(!hasProfileMutation) continue;
        this.writeProfile(profile,jobId);
        if(input.materialsProtocol===3 && hasProfileMutation) {
          // Pure baseline consolidation changes wording, but keeps the baseline's
          // confirmed chronology. Locate sources in the full stored revision;
          // the visible baseline may have filtered expired facts out of its array.
          const previous=this.db.prepare('SELECT facts_json FROM person_profile_revisions WHERE person_id=? AND revision=?')
            .get(profile.personId,profile.baseVersion);
          const previousFacts=previous?parseFrozen<ProfileFact[]>(previous.facts_json):[];
          for(const update of profile.updates??[]) if(update.evidence.length===0) {
            const target=normalizedFacts.findIndex(fact=>sameFactContent(fact,profile.facts[update.factIndex]!));
            for(const index of update.baselineFactIndexes??[]) {
              const original=previousFacts.findIndex(fact=>sameFact(fact,baseline.facts[index]!));
              if(original<0||target<0) throw new MemoryStatePersistenceError('画像基线来源关联与完整旧版本不一致。');
              this.db.prepare(`INSERT OR IGNORE INTO person_profile_revision_sources(person_id,revision,fact_index,message_id)
                SELECT person_id,?,?,message_id FROM person_profile_revision_sources
                WHERE person_id=? AND revision=? AND fact_index=?`)
                .run(profile.baseVersion+1,target,profile.personId,profile.baseVersion,original);
            }
          }
        }
        const evidenceSources=new Map([...input.messages,...(input.profileSources??[]),...(input.materialsProtocol===3?input.recoveryReviewMessages??[]:[])].map(message=>[message.id,message]));
        for(const update of hasProfileMutation ? profile.updates??[] : []) for(const evidence of update.evidence) {
          const source=evidenceSources.get(evidence.messageId)!;
          const target=normalizedFacts.findIndex(fact=>sameFactContent(fact,profile.facts[update.factIndex]!));
          this.db.prepare('INSERT OR IGNORE INTO person_profile_subject_updates VALUES (?,?,?,?,?,?,?)')
            .run(profile.personId,profile.baseVersion+1,target,evidence.messageId,source.personId!,
              JSON.stringify({messageId:evidence.messageId,subjectKind:evidence.subjectKind}),timestamp());
        }
        for(const result of hasProfileMutation ? pendingResults : []) {
          const capturedItem=baseline.pending!.find(item=>item.id===result.pendingId)!;
          const mergedFact=result.status==='merged'?profile.facts[result.factIndex]:undefined;
          const normalizedIndex=mergedFact?normalizedFacts.findIndex(fact=>sameFactContent(fact,mergedFact)):null;
          this.db.prepare(`INSERT INTO person_profile_pending_results
            (job_id,pending_id,person_id,source_message_id,source_type,content_hash,outcome,profile_revision,fact_index,replacement_message_id,reason,created_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(jobId,capturedItem.id,profile.personId,capturedItem.sourceMessageId,capturedItem.sourceType,hash(capturedItem.content),result.status,
            profile.baseVersion+1,normalizedIndex,result.status==='superseded'?result.replacementMessageId:null,result.status==='not_profile'?result.reason:null,timestamp());
          if(result.status==='merged') this.db.prepare('INSERT OR IGNORE INTO person_profile_revision_sources VALUES (?,?,?,?)')
            .run(profile.personId,profile.baseVersion+1,normalizedIndex!,capturedItem.sourceMessageId);
          if(result.status==='merged'&&capturedItem.subject) {
            const speaker=evidenceSources.get(capturedItem.sourceMessageId)!;
            this.db.prepare('INSERT OR IGNORE INTO person_profile_subject_updates VALUES (?,?,?,?,?,?,?)')
              .run(profile.personId,profile.baseVersion+1,normalizedIndex!,capturedItem.sourceMessageId,speaker.personId!,
                JSON.stringify({messageId:capturedItem.sourceMessageId,subjectKind:capturedItem.subject.subjectKind}),timestamp());
          }
          if(result.status!=='deferred') {
            // Internal acknowledged-queue cleanup only. Original messages, revisions and the receipt remain.
            const removed=this.db.prepare("DELETE FROM person_profile_pending WHERE id=? AND person_id=? AND archived_revision IS NULL AND purpose='profile'")
              .run(capturedItem.id,profile.personId);
            if(removed.changes!==1) throw new Error('人物待整理队列发生并发变更。');
          }
        }
      }
      if(input.profiles.some(profile=>(profileCapacity(profile).needsConsolidation||profileCapacity(profile).exceedsLimits||(profile.pending?.length??0)>0)
        &&!updated.has(profile.personId))) throw new Error('本批次遗漏了需要收敛或处理待整理条目的人物画像。');
      if (extract.selfProfile !== undefined) {
        if (input.selfProfile === undefined) throw new Error('自我档案产物缺少已捕获的输入快照。');
        this.selfProfile.commit(input.selfProfile, extract.selfProfile, input.messages, selfBudget, jobId,input.recoveryReviewMessages!==undefined);
      }
      // Check again after all writes; the transaction rolls everything back if the lease expired.
      this.active(jobId,leaseToken);
      if(component) {
        this.db.prepare(`INSERT INTO auto_memory_component_results VALUES (?,?,?,?,?,?)
          ON CONFLICT(job_id,component) DO UPDATE SET status='done',error=NULL,message_ids_json=excluded.message_ids_json`)
          .run(jobId,component.key,'done',null,timestamp(),JSON.stringify(component.messageIds));
        return;
      }
      const contextJob=this.db.prepare('SELECT * FROM auto_memory_context_jobs WHERE job_id=?').get(jobId);
      if(contextJob) {
        const state=this.contextState(job.conversationId);
        if(Number(state.revision)!==Number(contextJob.base_revision)||Number(state.cursor)!==Number(contextJob.start_cursor))
          throw new Error('续聊摘要输入版本冲突。');
        if (extract.retiredTopics?.length) stageRetiredTopics(this.db, input, extract.retiredTopics, Number(contextJob.end_cursor));
        const deferred=this.deferredContextIds(job.conversationId);
        const gap=deferred.size>0&&this.db.prepare('SELECT seq,message_id FROM conversation_context_messages WHERE conversation_id=? AND seq<=? ORDER BY seq')
          .all(job.conversationId,Number(contextJob.end_cursor)).find(row=>deferred.has(String(row.message_id))&&!owned.has(String(row.message_id)));
        const completed=gap?Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM conversation_context_messages WHERE conversation_id=? AND seq<?')
          .get(job.conversationId,Number(gap.seq))!.seq):Number(contextJob.end_cursor);
        const nextRevision=Number(state.revision)+1;
        const summary=modernCompression
          ? renderContextSummary(extract.contextSummary!) : extract.continuationSummary!;
        this.db.prepare('UPDATE conversation_context_state SET cursor=?,completed_seq=?,revision=?,summary=?,summary_correction_hash=? WHERE conversation_id=?')
          .run(Number(contextJob.end_cursor),completed,nextRevision,summary,input.summaryCorrections?.hash??null,job.conversationId);
        if(modernCompression) this.db.prepare('INSERT INTO context_summary_versions VALUES (?,?,?)')
          .run(job.conversationId,nextRevision,JSON.stringify(extract.contextSummary));
      }
      this.db.prepare("UPDATE auto_memory_jobs SET status='done',completed_at=?,lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE id=?").run(timestamp(),jobId);
      if(job.pipeline==='materials') {
        this.advanceMaterialCheckpoint(job.conversationId);
        return;
      }
      if(job.pipeline==='compression') return;
      const checkpoint=this.checkpoint(job.conversationId);
      const pending=this.db.prepare(`SELECT MIN(m.ingest_seq) AS seq FROM messages m WHERE m.conversation_id=? AND m.role='user'
        AND m.message_kind='chat' AND m.ingest_seq>? AND NOT EXISTS(SELECT 1 FROM auto_memory_job_messages jm
          JOIN auto_memory_jobs j ON j.id=jm.job_id WHERE jm.message_id=m.id AND j.status='done')`).get(job.conversationId,Number(checkpoint.initial_seq));
      const highestDone=Number(this.db.prepare("SELECT MAX(end_seq) AS seq FROM auto_memory_jobs WHERE conversation_id=? AND status='done'").get(job.conversationId)?.seq??checkpoint.initial_seq);
      const completedSeq=Number(this.db.prepare(`SELECT COALESCE(MAX(ingest_seq),?) AS seq FROM messages WHERE conversation_id=?
        AND ingest_seq<=? AND (? IS NULL OR ingest_seq<?)`)
        .get(Number(checkpoint.initial_seq),job.conversationId,highestDone,pending?.seq??null,pending?.seq??null)?.seq);
      this.db.prepare(`UPDATE auto_memory_checkpoints SET completed_seq=MAX(completed_seq,?),summary=COALESCE(?,summary),
        summary_job_id=CASE WHEN ? IS NULL THEN summary_job_id ELSE ? END WHERE conversation_id=?`)
        .run(completedSeq,extract.continuationSummary??null,extract.continuationSummary??null,jobId,job.conversationId);
      if(!contextJob&&extract.continuationSummary!==undefined) this.db.prepare(`UPDATE conversation_context_state SET summary=?
        WHERE conversation_id=? AND revision=0`).run(extract.continuationSummary,job.conversationId);
    });
  }
  topicArchiveStatus() {
    const pending = this.db.prepare(`SELECT conversation_id AS conversationId, COUNT(*) AS count,
      MIN(created_at) AS oldest FROM memory_topic_outbox WHERE topic_id IS NULL GROUP BY conversation_id`).all();
    const legacyReview = this.db.prepare(`WITH unassigned AS (
      SELECT j.conversation_id, j.id, cm.ordinal,
        cm.ordinal - row_number() OVER (PARTITION BY j.id ORDER BY cm.ordinal) AS span
      FROM auto_memory_jobs j JOIN auto_memory_context_job_messages cm ON cm.job_id=j.id
      WHERE j.pipeline='compression' AND j.status='done'
        AND NOT EXISTS (SELECT 1 FROM memory_v2_jobs v WHERE v.job_id=j.id)
        AND NOT EXISTS (SELECT 1 FROM auto_memory_material_legacy_messages l WHERE l.message_id=cm.message_id)
        AND NOT EXISTS (SELECT 1 FROM auto_memory_material_job_messages m WHERE m.message_id=cm.message_id
          AND NOT EXISTS (SELECT 1 FROM memory_v2_jobs v WHERE v.job_id=m.job_id))
    ) SELECT conversation_id AS conversationId, id AS jobId, MIN(ordinal) AS startOrdinal, MAX(ordinal) AS endOrdinal
      FROM unassigned GROUP BY conversation_id,id,span ORDER BY conversation_id,id,startOrdinal`).all();
    return { pending, legacyReview };
  }
  flushTopicArchive(conversationId: string): boolean {
    return flushRetiredTopics(this.db, conversationId);
  }
  materialComponentDone(jobId:string,component:string): boolean {
    return this.completedMaterialComponents(jobId).some(row=>row.component===component);
  }
  private completedMaterialComponents(jobId:string) {
    const prior=this.db.prepare('SELECT root_job_id FROM auto_memory_recoveries WHERE replacement_job_id=?').get(jobId);
    const root=prior?String(prior.root_job_id):jobId;
    return this.db.prepare(`SELECT c.* FROM auto_memory_component_results c WHERE c.status='done'
      AND (c.job_id=? OR c.job_id=? OR c.job_id IN (SELECT replacement_job_id FROM auto_memory_recoveries WHERE root_job_id=?))`)
      .all(jobId,root,root);
  }
  recordMaterialComponentFailure(jobId:string,leaseToken:string,component:string,error:string): void {
    this.atomic(()=>{
      const job=this.active(jobId,leaseToken);
      if(job.pipeline!=='materials') throw new Error('组件失败仅适用于资料任务。');
      this.db.prepare(`INSERT INTO auto_memory_component_results VALUES (?,?,?,?,?,?)
        ON CONFLICT(job_id,component) DO UPDATE SET error=excluded.error WHERE status='failed'`)
        .run(jobId,component,'failed',error,timestamp(),'[]');
    });
  }
  finishMaterialComponents(jobId:string,leaseToken:string): boolean {
    return this.atomic(()=>{
      const row=this.active(jobId,leaseToken), job=this.job(row), input=this.taskInput(job);
      if(input.materialsProtocol!==3) throw new Error('组件完成协议无效。');
      const done=this.completedMaterialComponents(jobId), keys=new Set(done.map(row=>String(row.component)));
      const messageIds=new Set(done.flatMap(row=>parseFrozen<string[]>(row.message_ids_json)));
      const failures=this.db.prepare("SELECT component,error FROM auto_memory_component_results WHERE job_id=? AND status='failed'").all(jobId)
        .filter(row=>!keys.has(String(row.component)));
      const complete=(input.memoryVersion===2 || job.messageIds.every(id=>messageIds.has(id)))
        &&input.profiles.every(profile=>keys.has('profile:'+profile.personId))
        &&(!input.selfProfile?.pending.length||keys.has('self'))&&failures.length===0;
      if(!complete) {
        const error='资料组件未全部完成；成功组件已独立保存，失败来源与pending保留。'+failures.map(row=>` ${String(row.component)}: ${String(row.error)}`).join('');
        this.db.prepare("UPDATE auto_memory_jobs SET status='failed',error=?,lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE id=?").run(error,jobId);
        this.registerRecovery(jobId,Date.now());
      } else {
        if (input.memoryVersion === 2 && job.messageIds.length) {
          this.db.prepare(`INSERT INTO auto_memory_component_results VALUES (?,'coverage','done',NULL,?,?)`)
            .run(jobId, timestamp(), JSON.stringify(job.messageIds));
        }
        this.db.prepare("UPDATE auto_memory_jobs SET status='done',completed_at=?,lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE id=?").run(timestamp(),jobId);
        this.advanceMaterialCheckpoint(job.conversationId);
      }
      return complete;
    });
  }
  fail(jobId:string,leaseToken:string,error:string): void {
    this.atomic(()=>{
      const row=this.db.prepare('SELECT * FROM auto_memory_jobs WHERE id=?').get(jobId);
      if(row?.status==='failed'&&this.recoveryInfo(jobId)) return;
      if(row?.status!=='running'||row.lease_token!==leaseToken) throw new Error('整理租约已失效。');
      this.db.prepare("UPDATE auto_memory_jobs SET status='failed',error=?,lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE id=?").run(error,jobId);
      this.registerRecovery(jobId,Date.now());});
  }
  private registerRecovery(jobId:string,now:number): void {
    const row=this.db.prepare(`SELECT status,pipeline,error,
      EXISTS(SELECT 1 FROM auto_memory_recoveries WHERE failed_job_id=j.id) AS registered,
      EXISTS(SELECT 1 FROM auto_memory_job_deferrals WHERE job_id=j.id) AS deferred
      FROM auto_memory_jobs j WHERE id=?`).get(jobId);
    if(!row||row.status!=='failed'||!['materials','compression'].includes(String(row.pipeline))) return;
    if(row.registered&&row.deferred) return;
    if(/\[(?:state|diagnostic)_persistence\]/.test(String(row.error))) return;
    if(this.db.prepare(`SELECT 1 FROM auto_memory_job_retirements WHERE job_id=? UNION ALL
      SELECT 1 FROM auto_memory_legacy_isolations WHERE job_id=?`).get(jobId,jobId)) return;
    if(!row.registered) {
      const prior=this.db.prepare('SELECT root_job_id,attempt FROM auto_memory_recoveries WHERE replacement_job_id=?').get(jobId);
      const attempt=prior?Number(prior.attempt)+1:0;
      const delay=[60000,300000,1800000][Math.min(attempt,2)]!;
      this.db.prepare(`INSERT OR IGNORE INTO auto_memory_recoveries
        (failed_job_id,root_job_id,attempt,due_at,created_at) VALUES (?,?,?,?,?)`)
        .run(jobId,prior?String(prior.root_job_id):jobId,attempt,now+delay,timestamp());
    }
    if(!row.deferred) {
      // Frozen bodies are needed only once to complete the original failure's audit.
      const frozen=this.db.prepare('SELECT input_json,progress_json FROM auto_memory_jobs WHERE id=?').get(jobId)!;
      this.db.prepare(`INSERT OR IGNORE INTO auto_memory_job_deferrals(job_id,reason,created_at,input_hash,progress_hash) VALUES (?,?,?,?,?)`)
        .run(jobId,'自动记忆失败缺口；原尝试关闭，新任务按持久退避独立恢复，最多三次。',timestamp(),
          frozen.input_json==null?null:hash(String(frozen.input_json)),frozen.progress_json==null?null:hash(String(frozen.progress_json)));
    }
  }
  recoveryInfo(jobId:string): {rootJobId:string;attempt:number;dueAt:number;replacementJobId?:string;exhausted:boolean;manualReason?:string}|undefined {
    const row=this.db.prepare('SELECT * FROM auto_memory_recoveries WHERE failed_job_id=?').get(jobId);
    return row?{rootJobId:String(row.root_job_id),attempt:Number(row.attempt),dueAt:Number(row.due_at),
      ...(row.replacement_job_id==null?{}:{replacementJobId:String(row.replacement_job_id)}),exhausted:Number(row.attempt)>=3,
      ...(row.manual_reason==null?{}:{manualReason:String(row.manual_reason)})}:undefined;
  }
  /** Explicitly authorize one fresh attempt without resetting the exhausted automatic budget. */
  recover(jobId:string,reason:string): string {
    if(typeof reason!=='string'||!reason.trim()||reason.length>4000) throw new Error('恢复授权原因无效。');
    return this.atomic(()=>{
      const row=this.db.prepare("SELECT * FROM auto_memory_jobs WHERE id=? AND status='failed' AND pipeline IN ('materials','compression')").get(jobId);
      if(!row) throw new Error('只能恢复资料或压缩流水线的失败任务。');
      this.registerRecovery(jobId,Date.now());
      const recovery=this.recoveryInfo(jobId);
      if(!recovery||recovery.replacementJobId||/\[(?:state|diagnostic)_persistence\]/.test(String(row.error))) throw new Error('该失败尝试已有替代任务或不允许恢复；请检查最新失败任务及持久状态。');
      const jobs=this.reserveRecoveryJobs(String(row.conversation_id),Date.now(),{jobId,reason});
      if(!jobs.length) throw new Error('流水线仍有待执行任务，请完成后再授权恢复。');
      return jobs[0]!;
    });
  }
  /** Each replacement is a new, immutable attempt; no old progress or late model output is reused. */
  reserveRecoveryJobs(conversationId:string,now=Date.now(),authorization?:{jobId:string;reason:string}): string[] {
    if(!Number.isSafeInteger(now)||now<0) throw new Error('恢复时钟无效。');
    if(!authorization) {
      const hasUnregistered=this.db.prepare(`SELECT 1 FROM auto_memory_jobs j WHERE j.conversation_id=?
        AND j.pipeline IN ('materials','compression') AND j.status='failed'
        AND (NOT EXISTS(SELECT 1 FROM auto_memory_recoveries r WHERE r.failed_job_id=j.id)
          OR NOT EXISTS(SELECT 1 FROM auto_memory_job_deferrals d WHERE d.job_id=j.id)) LIMIT 1`).get(conversationId);
      const hasDue=this.db.prepare(`SELECT 1 FROM auto_memory_recoveries r JOIN auto_memory_jobs j ON j.id=r.failed_job_id
        WHERE j.conversation_id=? AND r.replacement_job_id IS NULL
        AND instr(COALESCE(j.error,''),'[state_persistence]')=0 AND instr(COALESCE(j.error,''),'[diagnostic_persistence]')=0
        AND r.attempt<3 AND r.due_at<=? LIMIT 1`).get(conversationId,now);
      if(!hasUnregistered&&!hasDue) return [];
    }
    return this.atomic(()=>{
      for(const row of this.db.prepare(`SELECT j.id FROM auto_memory_jobs j WHERE j.conversation_id=?
        AND j.pipeline IN ('materials','compression') AND j.status='failed'
        AND (NOT EXISTS(SELECT 1 FROM auto_memory_recoveries r WHERE r.failed_job_id=j.id)
          OR NOT EXISTS(SELECT 1 FROM auto_memory_job_deferrals d WHERE d.job_id=j.id))`).all(conversationId)) this.registerRecovery(String(row.id),now);
      const result:string[]=[];
      for(const failure of this.db.prepare(`SELECT r.*,j.pipeline FROM auto_memory_recoveries r JOIN auto_memory_jobs j ON j.id=r.failed_job_id
        WHERE j.conversation_id=? AND r.replacement_job_id IS NULL
        AND instr(COALESCE(j.error,''),'[state_persistence]')=0 AND instr(COALESCE(j.error,''),'[diagnostic_persistence]')=0
        AND ((? IS NULL AND r.attempt<3 AND r.due_at<=?) OR r.failed_job_id=?) ORDER BY r.due_at,j.rowid`)
        .all(conversationId,authorization?.jobId??null,now,authorization?.jobId??null)) {
        let id:string|undefined;
        if(failure.pipeline==='compression') {
          const modern = this.hasMemoryV2(String(failure.root_job_id));
          const original = this.db.prepare('SELECT end_cursor FROM auto_memory_context_jobs WHERE job_id=?').get(String(failure.root_job_id));
          if (!original) throw new MemoryStatePersistenceError('缺少压缩任务的冻结边界。');
          const recoveryEnd = Math.max(Number(original.end_cursor), Number(this.contextState(conversationId).cursor));
          id=this.reserveContextBatch(conversationId, undefined, { pipeline:'compression', recovery:true, modern, now, recoveryEnd })?.id;
          if(!id) continue;
        } else {
          const original=this.job(this.db.prepare('SELECT * FROM auto_memory_jobs WHERE id=?').get(String(failure.root_job_id))!);
          // Replay original membership in visibility order; later evidence is read-only review context.
          const members=this.messages(original.messageIds).sort((a,b)=>(a.contextSeq??a.ingestSeq)-(b.contextSeq??b.ingestSeq));
          id=randomUUID();
          this.db.prepare(`INSERT INTO auto_memory_jobs(id,conversation_id,reason,status,start_seq,end_seq,created_at,pipeline)
            VALUES (?,?,'backfill','queued',?,?,?,'materials')`).run(id,conversationId,original.startSeq,original.endSeq,timestamp());
          this.db.prepare('INSERT INTO auto_memory_material_jobs VALUES (?)').run(id);
          if (this.hasMemoryV2(original.id)) this.markMemoryV2(id);
          members.forEach((message,index)=>this.db.prepare('INSERT INTO auto_memory_material_job_messages VALUES (?,?,?)').run(id!,message.id,index));
          const captured=this.db.prepare('SELECT kind,pending_id FROM auto_memory_material_job_pending WHERE job_id=?').all(original.id);
          for(const pending of this.activeMaterialPending(conversationId).filter(item=>captured.some(old=>old.kind===item.kind&&old.pending_id===item.id))) {
            if(this.db.prepare(`SELECT 1 FROM auto_memory_material_job_pending p JOIN auto_memory_jobs j ON j.id=p.job_id
              WHERE p.kind=? AND p.pending_id=? AND j.status IN ('queued','running') LIMIT 1`).get(pending.kind,pending.id)) continue;
            this.db.prepare('INSERT INTO auto_memory_material_job_pending VALUES (?,?,?,?)').run(id,pending.kind,pending.id,JSON.stringify(pending.payload));
            this.db.prepare(`INSERT INTO auto_memory_material_observed_pending(kind,pending_id,conversation_id,observed_at,assigned_job_id,blocked)
              VALUES (?,?,?,?,?,0) ON CONFLICT(kind,pending_id) DO UPDATE SET assigned_job_id=excluded.assigned_job_id`)
              .run(pending.kind,pending.id,conversationId,now,id);
          }
        }
        this.db.prepare('UPDATE auto_memory_recoveries SET replacement_job_id=? WHERE failed_job_id=?').run(id,String(failure.failed_job_id));
        if(authorization) this.db.prepare('UPDATE auto_memory_recoveries SET manual_reason=?,manual_at=? WHERE failed_job_id=?')
          .run(authorization.reason,timestamp(),String(failure.failed_job_id));
        result.push(id);
      }
      return result;
    });
  }
  /** Only exhausted live profile-capacity recovery may leave FIFO automatically; never mark it done. */
  deferCapacityFailure(jobId:string,leaseToken:string,error:string): void {
    this.atomic(()=>{
      const row=this.active(jobId,leaseToken);
      const input=row.input_json==null?undefined:parse<AutoMemoryTaskInput>(row.input_json);
      const progress=row.progress_json==null?undefined:parse<{capacityRecovery?:{version?:number}}>(row.progress_json);
      if(row.pipeline!=='materials'||!input||input.profileAttributionProtocol!==1||input.selfProfileProtocol!==2
        ||progress?.capacityRecovery?.version!==1||!error.includes('[profile_refinement]')) throw new Error('只能自动搁置已保留现场的画像容量提炼任务。');
      const reason='人物画像容量提炼未完成；自动搁置，保留原文、旧画像、pending、固定输入及进度，后续资料批次可继续。';
      this.db.prepare("UPDATE auto_memory_jobs SET status='failed',error=?,lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE id=?")
        .run(error,jobId);
      this.db.prepare('INSERT INTO auto_memory_job_deferrals(job_id,reason,created_at,input_hash,progress_hash) VALUES (?,?,?,?,?)')
        .run(jobId,reason,timestamp(),hash(String(row.input_json)),hash(String(row.progress_json)));
      this.registerRecovery(jobId,Date.now());
    });
  }
  /** Only a rejected fresh model proposal may release materials FIFO; never alter its frozen evidence. */
  deferProposalFailure(jobId:string,leaseToken:string,rejection:MemoryProposalRejectedError,error:string): void {
    if(!(rejection instanceof MemoryProposalRejectedError)) throw new Error('只能自动搁置明确拒绝的模型提案。');
    this.atomic(()=>{
      const row=this.active(jobId,leaseToken);
      const input=row.input_json==null?undefined:parse<AutoMemoryTaskInput>(row.input_json);
      if(row.pipeline!=='materials'||input?.pipeline!=='materials'||input.extractionProtocol!==2) {
        throw new Error('只能自动搁置当前资料任务的模型提案。');
      }
      assertCurrentMemoryProtocol(input);assertLiveProfileProtocol(input);
      const reason='本次模型结构、对象或证据提案被拒绝；自动搁置，保留原文、旧画像、pending、固定输入及进度，后续资料批次可继续。';
      this.db.prepare("UPDATE auto_memory_jobs SET status='failed',error=?,lease_token=NULL,lease_owner=NULL,lease_until=NULL WHERE id=?")
        .run(error,jobId);
      this.db.prepare('INSERT INTO auto_memory_job_deferrals(job_id,reason,created_at,input_hash,progress_hash) VALUES (?,?,?,?,?)')
        .run(jobId,reason,timestamp(),hash(String(row.input_json)),row.progress_json==null?null:hash(String(row.progress_json)));
      this.registerRecovery(jobId,Date.now());
    });
  }
  retry(jobId:string): void {
    this.atomic(()=>{
      if(this.db.prepare('SELECT 1 FROM auto_memory_legacy_isolations WHERE job_id=?').get(jobId)) throw new Error('已隔离的旧整理任务不能重试。');
      const frozen = this.db.prepare('SELECT input_json,error FROM auto_memory_jobs WHERE id=?').get(jobId);
      if(frozen?.input_json) assertLiveProfileProtocol(parse<AutoMemoryTaskInput>(frozen.input_json));
      if (frozen?.input_json && String(frozen.error).includes('[profile_conflict]')
        && parse<AutoMemoryTaskInput>(frozen.input_json).extractionProtocol === 2) {
        throw new Error('范围整理任务的版本冲突不能按旧输入重试；请先保留并搁置该任务，再创建新快照。');
      }
      if(this.db.prepare('SELECT job_id FROM auto_memory_job_retirements WHERE job_id=?').get(jobId)) throw new Error('已退役的整理任务不能重试。');
      if(this.db.prepare('SELECT job_id FROM auto_memory_job_deferrals WHERE job_id=?').get(jobId)) throw new Error('已搁置的整理任务不能重试。');
      if(this.db.prepare("UPDATE auto_memory_jobs SET status='queued',error=NULL WHERE id=? AND status='failed'").run(jobId).changes!==1) throw new Error('任务不处于失败状态。');
    });
  }
  defer(jobId:string,reason:string): void {
    if(typeof reason!=='string'||!reason.trim()||reason.length>4000) throw new Error('整理搁置原因无效。');
    this.atomic(()=>{
      if(this.db.prepare('SELECT job_id FROM auto_memory_job_retirements WHERE job_id=?').get(jobId)) throw new Error('已退役的整理任务不能搁置。');
      const row=this.db.prepare('SELECT * FROM auto_memory_jobs WHERE id=?').get(jobId);
      if(!row||row.status!=='failed'||row.lease_token!=null||row.lease_owner!=null||row.lease_until!=null) throw new Error('只能搁置无租约的失败整理任务。');
      const existing=this.db.prepare('SELECT reason FROM auto_memory_job_deferrals WHERE job_id=?').get(jobId);
      if(existing) {
        if(existing.reason!==reason) throw new Error('整理任务已搁置，不能改写原搁置原因。');
        return;
      }
      this.db.prepare('INSERT INTO auto_memory_job_deferrals(job_id,reason,created_at,input_hash,progress_hash) VALUES (?,?,?,?,?)')
        .run(jobId,reason,timestamp(),row.input_json==null?null:hash(String(row.input_json)),row.progress_json==null?null:hash(String(row.progress_json)));
    });
  }
  /** Retire only the legacy executor; the first rolling snapshot still owns all original messages. */
  retireLegacyCountJobs(conversationId:string,reason:string): string[] {
    if(typeof reason!=='string'||!reason.trim()||reason.length>4000) throw new Error('整理退役原因无效。');
    return this.atomic(()=>{
      if(!this.db.prepare('SELECT id FROM conversations WHERE id=?').get(conversationId)) throw new Error('会话不存在。');
      const rows=this.db.prepare(`SELECT j.* FROM auto_memory_jobs j WHERE j.conversation_id=? AND j.reason='count' AND j.status<>'done'
        AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=j.id) ORDER BY j.rowid`).all(conversationId);
      if(!rows.length) return [];
      if(rows.some(row=>!['queued','failed'].includes(String(row.status))||row.lease_token!=null||row.lease_owner!=null||row.lease_until!=null)
        ||this.db.prepare("SELECT 1 FROM auto_memory_jobs WHERE conversation_id=? AND status='running'").get(conversationId))
        throw new Error('旧 count 退役要求任务均为无租约的 queued/failed，且会话没有运行中的整理任务。');
      const state=this.db.prepare('SELECT cursor,revision FROM conversation_context_state WHERE conversation_id=?').get(conversationId);
      if((state&&(Number(state.cursor)!==0||Number(state.revision)!==0))
        ||this.db.prepare(`SELECT 1 FROM auto_memory_context_jobs cj JOIN auto_memory_jobs j ON j.id=cj.job_id
          WHERE j.conversation_id=?`).get(conversationId))
        throw new Error('旧 count 只能在首次 rolling 快照创建前退役。');
      const createdAt=timestamp();
      for(const row of rows) this.db.prepare(`INSERT INTO auto_memory_job_retirements(job_id,reason,created_at,input_hash,progress_hash)
        VALUES (?,?,?,?,?)`).run(String(row.id),reason,createdAt,row.input_json==null?null:hash(String(row.input_json)),
          row.progress_json==null?null:hash(String(row.progress_json)));
      return rows.map(row=>String(row.id));
    });
  }
  deferredRanges(conversationId:string): {startSeq:number;endSeq:number}[] {
    const missing=this.deferredContextIds(conversationId);
    return this.db.prepare(`SELECT j.id,j.start_seq,j.end_seq FROM auto_memory_jobs j JOIN auto_memory_job_deferrals d ON d.job_id=j.id
      WHERE j.conversation_id=? AND j.pipeline<>'materials' AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=j.id)
      ORDER BY j.start_seq,j.rowid`).all(conversationId)
      .filter(row=>this.job(this.db.prepare('SELECT * FROM auto_memory_jobs WHERE id=?').get(String(row.id))!).messageIds.some(id=>missing.has(id)))
      .map(row=>({startSeq:Number(row.start_seq),endSeq:Number(row.end_seq)}));
  }
  renewLease(jobId:string,leaseToken:string,leaseMs:number):void {
    if(!Number.isSafeInteger(leaseMs)||leaseMs<1) throw new Error('整理租约时长无效。');
    this.atomic(()=>{this.active(jobId,leaseToken);this.db.prepare('UPDATE auto_memory_jobs SET lease_until=? WHERE id=?').run(Date.now()+leaseMs,jobId);});
  }
  saveProgress(jobId:string,leaseToken:string,progress:unknown):void {
    const serialized=JSON.stringify(progress);
    if(serialized===undefined) throw new Error('整理进度必须可序列化。');
    this.atomic(()=>{this.active(jobId,leaseToken);this.db.prepare('UPDATE auto_memory_jobs SET progress_json=? WHERE id=?').run(serialized,jobId);});
  }
  loadProgress(jobId:string,leaseToken:string):unknown {
    const row=this.active(jobId,leaseToken);
    if(row.progress_json==null) return undefined;
    const progress=parseFrozen<unknown>(row.progress_json);
    if(!progress||typeof progress!=='object'||Array.isArray(progress)) throw new MemoryStatePersistenceError('后台整理检查点结构损坏。');
    return progress;
  }
  clearProgress(jobId:string,leaseToken:string):void {
    this.atomic(()=>{this.active(jobId,leaseToken);this.db.prepare('UPDATE auto_memory_jobs SET progress_json=NULL,input_json=NULL WHERE id=?').run(jobId);});
  }
  pendingConversations(): string[] {
    return this.db.prepare(`SELECT c.id AS conversation_id FROM conversations c WHERE
      EXISTS(SELECT 1 FROM auto_memory_jobs j WHERE j.conversation_id=c.id AND j.status IN ('queued','running')
        AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=j.id)
        AND NOT EXISTS(SELECT 1 FROM auto_memory_legacy_isolations i WHERE i.job_id=j.id)
        AND NOT EXISTS(SELECT 1 FROM auto_memory_job_deferrals d WHERE d.job_id=j.id))
      OR EXISTS(SELECT 1 FROM auto_memory_jobs j WHERE j.conversation_id=c.id AND j.pipeline IN ('materials','compression') AND j.status='failed'
        AND NOT EXISTS(SELECT 1 FROM auto_memory_legacy_isolations i WHERE i.job_id=j.id)
        AND NOT EXISTS(SELECT 1 FROM auto_memory_job_retirements r WHERE r.job_id=j.id)
        AND (NOT EXISTS(SELECT 1 FROM auto_memory_recoveries r WHERE r.failed_job_id=j.id)
          OR EXISTS(SELECT 1 FROM auto_memory_recoveries r WHERE r.failed_job_id=j.id AND r.replacement_job_id IS NULL AND r.attempt<3)))
      OR EXISTS(SELECT 1 FROM auto_memory_material_state s WHERE s.conversation_id=c.id AND s.first_content_at IS NOT NULL)
      OR EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=c.id AND m.role='user' AND m.message_kind='chat'
        AND m.ingest_seq>COALESCE((SELECT observed_seq FROM auto_memory_material_state s WHERE s.conversation_id=c.id),0)
        AND NOT EXISTS(SELECT 1 FROM auto_memory_material_legacy_messages l WHERE l.message_id=m.id)
        AND NOT EXISTS(SELECT 1 FROM auto_memory_material_job_messages jm WHERE jm.message_id=m.id))
      OR EXISTS(SELECT 1 FROM person_profile_pending p JOIN messages m ON m.id=p.source_message_id
        WHERE m.conversation_id=c.id AND p.archived_revision IS NULL AND p.purpose='profile'
        AND NOT EXISTS(SELECT 1 FROM auto_memory_material_observed_pending o WHERE o.kind='person' AND o.pending_id=p.id))
      OR EXISTS(SELECT 1 FROM self_profile_pending p JOIN messages m ON m.id=p.source_message_id
        WHERE m.conversation_id=c.id AND p.archived_revision IS NULL
        AND NOT EXISTS(SELECT 1 FROM self_profile_reclassifications r WHERE r.pending_id=p.id)
        AND NOT EXISTS(SELECT 1 FROM auto_memory_material_observed_pending o WHERE o.kind='self' AND o.pending_id=p.id))`)
      .all().map(r=>String(r.conversation_id));
  }
  listJobs(limit=100): {id:string;conversationId:string;pipeline:AutoMemoryPipeline;status:string;reason:string;attempts:number;error:string|null;deferred?:true;deferredReason?:string;retired?:true;retiredReason?:string;isolated?:true;isolatedReason?:string;recovery?:ReturnType<AutoMemoryStore['recoveryInfo']>}[] {
    if(!Number.isSafeInteger(limit)||limit<1||limit>1000) throw new Error('任务查询数量无效。');
    return this.db.prepare(`SELECT j.id,j.conversation_id,j.pipeline,j.status,j.reason,j.attempts,j.error,d.reason AS deferred_reason,r.reason AS retired_reason,i.reason AS isolated_reason,
      rec.root_job_id AS rec_root_job_id,rec.attempt AS rec_attempt,rec.due_at AS rec_due_at,rec.replacement_job_id AS rec_replacement_job_id,rec.manual_reason AS rec_manual_reason
      FROM auto_memory_jobs j LEFT JOIN auto_memory_job_deferrals d ON d.job_id=j.id
      LEFT JOIN auto_memory_job_retirements r ON r.job_id=j.id LEFT JOIN auto_memory_legacy_isolations i ON i.job_id=j.id
      LEFT JOIN auto_memory_recoveries rec ON rec.failed_job_id=j.id ORDER BY j.rowid DESC LIMIT ?`).all(limit)
      .map(r=>({id:String(r.id),conversationId:String(r.conversation_id),pipeline:r.pipeline as AutoMemoryPipeline,
        status:String(r.status),reason:String(r.reason),attempts:Number(r.attempts),error:r.error==null?null:String(r.error),
        ...(r.rec_root_job_id==null?{}:{recovery:{rootJobId:String(r.rec_root_job_id),attempt:Number(r.rec_attempt),dueAt:Number(r.rec_due_at),
          ...(r.rec_replacement_job_id==null?{}:{replacementJobId:String(r.rec_replacement_job_id)}),exhausted:Number(r.rec_attempt)>=3,
          ...(r.rec_manual_reason==null?{}:{manualReason:String(r.rec_manual_reason)})}}),
        ...(r.deferred_reason==null?{}:{deferred:true as const,deferredReason:String(r.deferred_reason)}),
        ...(r.retired_reason==null?{}:{retired:true as const,retiredReason:String(r.retired_reason)}),
        ...(r.isolated_reason==null?{}:{isolated:true as const,isolatedReason:String(r.isolated_reason)})}));
  }
  status(conversationId:string,pipeline?:AutoMemoryPipeline,jobIds?:readonly string[]): {queued:number;running:number;failed:number;deferred:number;retired?:number;isolated?:number;completed:number;checkpoint:number;summary?:string} {
    const cp=this.checkpoint(conversationId);const result:ReturnType<AutoMemoryStore['status']>={queued:0,running:0,failed:0,deferred:0,completed:0,checkpoint:Number(cp.completed_seq),...(cp.summary==null?{}:{summary:String(cp.summary)})};
    const context=this.db.prepare(`SELECT s.* FROM conversation_context_state s WHERE s.conversation_id=?
      AND EXISTS(SELECT 1 FROM auto_memory_context_jobs cj JOIN auto_memory_jobs j ON j.id=cj.job_id WHERE j.conversation_id=s.conversation_id)`).get(conversationId);
    if(context&&pipeline!=='materials') {result.checkpoint=Number(context.completed_seq); if(context.summary!=null) result.summary=String(context.summary);}
    if(pipeline==='materials') {result.checkpoint=this.materialSchedule(conversationId).completedSeq;delete result.summary;}
    for(const r of this.db.prepare(`SELECT CASE WHEN i.job_id IS NOT NULL THEN 'isolated' WHEN r.job_id IS NOT NULL THEN 'retired' WHEN d.job_id IS NOT NULL THEN 'deferred' ELSE j.status END AS status,COUNT(*) AS count
      FROM auto_memory_jobs j LEFT JOIN auto_memory_job_deferrals d ON d.job_id=j.id
      LEFT JOIN auto_memory_job_retirements r ON r.job_id=j.id LEFT JOIN auto_memory_legacy_isolations i ON i.job_id=j.id
      WHERE j.conversation_id=? AND (? IS NULL OR j.pipeline=?)
      AND (? IS NULL OR j.id IN (SELECT value FROM json_each(?))) GROUP BY 1`)
      .all(conversationId,pipeline??null,pipeline??null,jobIds===undefined?null:JSON.stringify(jobIds),jobIds===undefined?null:JSON.stringify(jobIds))) {
      const key=r.status==='done'?'completed':r.status as 'queued'|'running'|'failed'|'deferred'|'retired'|'isolated';result[key]=Number(r.count);
    } return result;
  }
  contextAfterCheckpoint(conversationId:string,excludeMessageId?:string): AutoMemoryMessage[] {
    return this.conversationContext(conversationId,excludeMessageId).messages;
  }
  private activeContextRows(conversationId: string, beforeMessageId?: string) {
    const state=this.contextState(conversationId),boundary=this.contextBoundary(conversationId,beforeMessageId);
    // If a caller asks for an older boundary than the committed summary, the
    // complete raw prefix is the only valid projection for that boundary.
    const canUseSummary=boundary===undefined||Number(state.cursor)<boundary;
    const cursor=canUseSummary?Number(state.cursor):0;
    const deferred=this.deferredContextIds(conversationId);
    const rows=this.db.prepare(`SELECT message_id,seq FROM conversation_context_messages WHERE conversation_id=?
      AND seq>? AND seq<? ORDER BY seq`).all(conversationId,cursor,boundary??Number.MAX_SAFE_INTEGER);
    // Query deferred old sources by primary key, rather than scanning the
    // already summarized prefix. Newer deferred sources are already in rows.
    if(deferred.size&&cursor>0) rows.push(...this.db.prepare(`SELECT message_id,seq FROM conversation_context_messages
      WHERE message_id IN (SELECT value FROM json_each(?)) AND conversation_id=? AND seq<=? AND seq<?`)
      .all(JSON.stringify([...deferred]),conversationId,cursor,boundary??Number.MAX_SAFE_INTEGER));
    rows.sort((a,b)=>Number(a.seq)-Number(b.seq));
    return {state,canUseSummary,cursor,rows};
  }
  conversationContext(conversationId:string,beforeMessageId?:string): {
    summary?:string; contextSummary?:AutoMemoryTaskInput['previousContextSummary']; checkpoint:number; summaryCursor:number; summaryVersion:number;
    messages:AutoMemoryMessage[]; deferredRanges?:{startSeq:number;endSeq:number}[];
  } {
    return this.atomic(()=>{
      const {state,canUseSummary,cursor,rows}=this.activeContextRows(conversationId,beforeMessageId);
      const ranges=this.deferredRanges(conversationId);
      const structure=canUseSummary?this.db.prepare('SELECT structure_json FROM context_summary_versions WHERE conversation_id=? AND revision=?')
        .get(conversationId,Number(state.revision)):undefined;
      return {checkpoint:canUseSummary?Number(state.completed_seq):0,summaryCursor:cursor,summaryVersion:canUseSummary?Number(state.revision):0,
        ...(canUseSummary&&state.summary!=null?{summary:String(state.summary)}:{}),
        ...(structure?{contextSummary:parseFrozen<NonNullable<AutoMemoryTaskInput['previousContextSummary']>>(String(structure.structure_json))!}:{}),
        messages:this.messages(rows.map(row=>String(row.message_id))),...(ranges.length?{deferredRanges:ranges}:{})};
    });
  }
  private topic(row:Record<string,unknown>):TopicRecord {
    const scope = this.db.prepare('SELECT start_ordinal,end_ordinal FROM memory_topic_scopes WHERE topic_id=?').get(String(row.id));
    return {id:String(row.id),conversationId:String(row.conversation_id),jobId:String(row.job_id),summary:String(row.summary),version:Number(row.version),contentHash:String(row.content_hash),
      ...(row.created_at != null ? { createdAt: String(row.created_at) } : {}),
      ...(scope ? { sourceRange: { startOrdinal: Number(scope.start_ordinal), endOrdinal: Number(scope.end_ordinal) } } : {}),
      messageIds:this.db.prepare('SELECT message_id FROM memory_topic_messages WHERE topic_id=?').all(String(row.id)).map(r=>String(r.message_id))};
  }
  /** A range is coarse provenance, not evidence that every message supports the Topic. */
  topicTouchesSources(topic: TopicRecord, messageIds: readonly string[]): boolean {
    if (!messageIds.length) return false;
    if (!topic.sourceRange) return topic.messageIds.some(id => messageIds.includes(id));
    return Boolean(this.db.prepare(`SELECT 1 FROM (SELECT * FROM auto_memory_context_job_messages UNION ALL SELECT * FROM auto_memory_material_job_messages) jm
      WHERE jm.job_id=? AND jm.ordinal BETWEEN ? AND ? AND jm.message_id IN (SELECT value FROM json_each(?)) LIMIT 1`)
      .get(topic.jobId, topic.sourceRange.startOrdinal, topic.sourceRange.endOrdinal, JSON.stringify(messageIds)));
  }
  activeContextMessageIds(conversationId: string, beforeMessageId?: string): string[] {
    return this.atomic(() => this.activeContextRows(conversationId, beforeMessageId).rows.map(row => String(row.message_id)));
  }
  topicInActiveContext(topic: Pick<TopicRecord, 'jobId' | 'sourceRange' | 'messageIds'>, activeMessageIds: ReadonlySet<string>): boolean {
    if (!activeMessageIds.size) return false;
    if (!topic.sourceRange) {
      return topic.messageIds.length > 0 && topic.messageIds.every(id => activeMessageIds.has(id));
    }
    const rows = this.db.prepare(`SELECT jm.message_id FROM (
      SELECT job_id, message_id, ordinal FROM auto_memory_context_job_messages
      UNION ALL
      SELECT job_id, message_id, ordinal FROM auto_memory_material_job_messages
    ) jm WHERE jm.job_id=? AND jm.ordinal BETWEEN ? AND ?`)
      .all(topic.jobId, topic.sourceRange.startOrdinal, topic.sourceRange.endOrdinal);
    return rows.length > 0 && rows.every(row => activeMessageIds.has(String(row.message_id)));
  }
  /** Historical scopes are retrieval context, not proof that each member supports a claim. */
  topicSources(conversationId: string, topicId: string, beforeMessageId: string): string[] {
    const boundary = this.contextBoundary(conversationId, beforeMessageId);
    if (boundary === undefined) return [];
    const sources = this.db.prepare(`WITH target AS (
        SELECT id,job_id FROM memory_topics WHERE conversation_id=? AND id=?
      ), members AS (
        SELECT mt.message_id FROM target t JOIN memory_topic_messages mt ON mt.topic_id=t.id
        UNION ALL
        SELECT jm.message_id FROM target t JOIN memory_topic_scopes s ON s.topic_id=t.id
        JOIN auto_memory_context_job_messages jm ON jm.job_id=t.job_id AND jm.ordinal BETWEEN s.start_ordinal AND s.end_ordinal
        UNION ALL
        SELECT jm.message_id FROM target t JOIN memory_topic_scopes s ON s.topic_id=t.id
        JOIN auto_memory_material_job_messages jm ON jm.job_id=t.job_id AND jm.ordinal BETWEEN s.start_ordinal AND s.end_ordinal
      ) SELECT members.message_id, visible.seq FROM members LEFT JOIN conversation_context_messages visible
        ON visible.message_id=members.message_id AND visible.conversation_id=?`)
      .all(conversationId,topicId,conversationId);
    if (sources.some(row => row.seq == null || Number(row.seq) >= boundary)) return [];
    return sources.map(row => String(row.message_id));
  }
  searchTopics(conversationId: string, query: { text: string; limit?: number; excludeActiveContextMessageIds?: readonly string[]; beforeMessageId?: string }):
    { status: 'ready'; topics: (TopicRecord & { score: number })[] } {
    const limit = query.limit ?? 5;
    if (typeof query.text !== 'string' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Topic查询参数无效。');
    const raw = rawMemoryWords(query.text.slice(0, 8000));
    const nonStop = [...new Set(raw.filter(word => !STOP_WORDS.has(word)))];
    if (!nonStop.length) return { status: 'ready', topics: [] };
    const significant = nonStop.filter(word => [...word].length >= 2);
    const words = (significant.length ? significant : nonStop).slice(0, 24);
    const match = words.map(word => `"${word.replaceAll('"', '""')}"`).join(' OR ');
    const candidateLimit = Math.min(100, Math.max(limit * 4, 20));
    const activeSet = query.excludeActiveContextMessageIds?.length ? new Set(query.excludeActiveContextMessageIds) : undefined;
    // Scope candidates before ranking and limiting; Topic facts retain only evidence from this room.
    const rawCandidates = this.db.prepare(`SELECT t.*,bm25(memory_topic_fts) AS lexical_score
      FROM memory_topic_fts JOIN memory_topics t ON t.id=memory_topic_fts.topic_id
      WHERE t.conversation_id=? AND memory_topic_fts MATCH ?
      ORDER BY lexical_score,t.id LIMIT ?`).all(conversationId, match, candidateLimit)
      .map(row => ({ ...this.topic(row), score: -Number(row.lexical_score) }));
    const candidates = rawCandidates.filter(topic => {
      if (!query.beforeMessageId) return !activeSet || !this.topicInActiveContext(topic, activeSet);
      const ids = this.topicSources(conversationId, topic.id, query.beforeMessageId);
      return ids.length > 0 && (!activeSet || !ids.every(id => activeSet.has(id)));
    });
    if (!candidates.length) return { status: 'ready', topics: [] };
    const topicCount = words.length >= 5
      ? Number(this.db.prepare('SELECT COUNT(*) AS count FROM memory_topics WHERE conversation_id=?').get(conversationId)?.count ?? 0)
      : 0;
    const topScore = candidates[0]!.score;
    const lexical = candidates.filter(topic => {
      const tokens = new Set(memoryWords(topic.summary));
      const matched = words.filter(word => tokens.has(word)).length;
      if (topScore > 0.05 && topic.score < topScore * 0.25 && matched < 2) return false;
      if (words.length >= 5 && topicCount >= 4 && matched < 2 && topic.score < 1.0) return false;
      return true;
    }).slice(0, limit);
    if (query.beforeMessageId) return { status: 'ready', topics: lexical };
    const topics = lexical.map(topic => {
      if (topic.sourceRange) return { ...topic, facts: [] };
      const facts = this.db.prepare(`SELECT DISTINCT f.id,f.person_id,f.content,f.source_type FROM person_fragments f
        JOIN person_fragment_messages fm ON fm.fragment_id=f.id JOIN memory_topic_messages tm ON tm.message_id=fm.message_id
        JOIN memory_topics scoped ON scoped.id=tm.topic_id WHERE scoped.id=? AND scoped.conversation_id=?
        ORDER BY f.created_at DESC,f.id LIMIT 5`).all(topic.id,conversationId).map(row => ({
          personId: String(row.person_id), content: String(row.content), sourceType: row.source_type as ProfileFact['sourceType'],
          messageIds: this.db.prepare(`SELECT fm.message_id FROM person_fragment_messages fm
            JOIN memory_topic_messages tm ON tm.message_id=fm.message_id WHERE fm.fragment_id=? AND tm.topic_id=? ORDER BY fm.message_id`)
            .all(String(row.id),topic.id).map(message => String(message.message_id)),
        }));
      return { ...topic, facts };
    });
    return { status: 'ready', topics };
  }
}
