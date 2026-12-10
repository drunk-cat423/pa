import {join} from 'node:path';
import type {PaConfig} from './config.js';
import type {ChannelRoute,DeliveryResult,OutboundMessage} from './channel-types.js';
import {ConversationStore} from './store.js';
import {MemoryError} from './memory-types.js';
import type {ReminderToolContext,ReminderToolName} from './reminder-tools.js';
import type {ReminderInput,ReminderRecurrence,ReminderUpdatePatch,WorkItem} from './work-ledger-types.js';
import {requestTimeData} from './request-time.js';
import {routeKey,safeMentionText} from './channel-utils.js';

const MAX_TIMER_DELAY_MS = 24 * 60 * 60 * 1000;
const PURGE_INTERVAL_MS = 3_600_000;
const RECURRENCE_LABELS: Record<ReminderRecurrence, string> = {
  once: '默认提醒一次',
  daily: '每天重复',
  weekdays: '每个工作日重复',
  weekly: '每周重复',
  monthly: '每月重复',
};
const publicItem=(w:WorkItem)=>({id:w.id,goal:w.goal,remindAt:w.remindAt,timeZone:w.timezone,recurrence:w.recurrence,
  roomType:w.sourceRoute.roomType,
  status:w.status==='completed' ? (w.notificationStatus?{queued:'awaiting_delivery',sending:'sending',uncertain:'delivery_uncertain',rejected:'delivery_rejected',sent:'sent'}[w.notificationStatus]:'delivery_unconfirmed') : w.status,
  ...(w.notificationStatus?{notificationStatus:w.notificationStatus}:{}),version:w.version});
const displayTime=(iso:string)=>requestTimeData(new Date(iso)).currentTime.replace('T',' ').replace('+08:00','');
// Only the separately supplied, trusted sender can become a QQ @ target.
const safeText=safeMentionText;

/** The clock and transport are ordinary program work; no model/runtime is imported. */
export class ReminderService {
  prepare(): void { this.storage(); }
  private store:ConversationStore|undefined;
  private closed=false;
  private started=false;
  private timer:ReturnType<typeof setTimeout>|undefined;
  private polling=false;
  private fatal:unknown;
  private lastPurgeAt:number|undefined;
  private readonly sending=new Map<string,Promise<void>>();
  constructor(private readonly config:Pick<PaConfig,'dataDir'>,
    private readonly allowedRoutes:()=>readonly ChannelRoute[],
    private readonly enqueueOutput:(route:ChannelRoute,operation:()=>Promise<void>)=>Promise<void>,
    private readonly send:(message:OutboundMessage)=>Promise<DeliveryResult>,
    private readonly onError:(error:unknown)=>void,
    private readonly now:()=>number=Date.now, private readonly mayRun:()=>boolean=()=>true) {}

  private storage():ConversationStore {
    if(this.closed)throw new MemoryError('提醒服务已经关闭。');
    if(this.fatal)throw this.fatal;
    return this.store??=new ConversationStore(join(this.config.dataDir,'pa.sqlite'));
  }

  context(conversationId:string,sourceMessageId:string):ReminderToolContext {
    return {execute:(name,params)=>this.execute(conversationId,sourceMessageId,name,params)};
  }

  private execute(conversationId:string,sourceMessageId:string,name:ReminderToolName,params:unknown):unknown {
    if(!params||typeof params!=='object'||Array.isArray(params))throw new MemoryError('提醒参数必须是对象。');
    const p=params as Record<string,unknown>,ledger=this.storage().workLedger;
    const keys={
      create_reminder:['key','goal','remindAt','timezone','recurrence'],
      list_reminders:['offset','limit','scope','includeRecentSent'],
      get_reminder:['id'],
      update_reminder:['id','remindAt','goal','recurrence'],
      cancel_reminder:['id'],
    }[name];
    if(!keys||Object.keys(p).some(k=>!keys.includes(k)))throw new MemoryError('提醒参数包含未允许字段。');
    if(name==='create_reminder') {
      const input={key:p.key,goal:p.goal,remindAt:p.remindAt,timezone:p.timezone,...(p.recurrence!==undefined?{recurrence:p.recurrence}:{})} as ReminderInput;
      const work=ledger.createReminder(conversationId,sourceMessageId,input);
      if(this.started)this.kick();
      if(work.status!=='scheduled'&&work.status!=='running')
        return {...publicItem(work),saved:false,confirmation:'该提醒已经处理或取消，本次没有重新安排。'};
      return {...publicItem(work),saved:true,confirmation:`已安排：北京时间 ${displayTime(work.remindAt)}，在原${work.sourceRoute.roomType==='group'?'群聊':'私聊'}提醒你「${safeText(work.goal)}」。${RECURRENCE_LABELS[work.recurrence]}。`};
    }
    if(name==='list_reminders') {
      const offset=p.offset??0,limit=p.limit??20;
      if(!Number.isSafeInteger(offset)||Number(offset)<0||Number(offset)>1_000_000||!Number.isSafeInteger(limit)||Number(limit)<1||Number(limit)>20)
        throw new MemoryError('提醒列表范围无效。');
      if(p.scope!==undefined && p.scope!=='current' && p.scope!=='all') throw new MemoryError('提醒查询范围无效。');
      if(p.includeRecentSent!==undefined && typeof p.includeRecentSent!=='boolean') throw new MemoryError('提醒参数无效。');
      const scope = p.scope as 'current'|'all'|undefined;
      const all=ledger.listReminders(conversationId,sourceMessageId,{offset:Number(offset),limit:Number(limit)+1,...(scope?{scope}:{})});
      return {items:all.slice(0,Number(limit)).map(publicItem),scope:scope==='all'?'本人所有会话中可见的提醒':'本人且当前场景可见的提醒',more:all.length>Number(limit),
        ...(all.length>Number(limit)?{nextOffset:Number(offset)+Number(limit)}:{}),
        ...(p.includeRecentSent===true?{recentSent:ledger.listRecentSent(conversationId,sourceMessageId,{...(scope?{scope}:{}),now:this.now(),limit:20})}:{})};
    }
    if(typeof p.id!=='string'||!p.id.trim()||p.id.length>100)throw new MemoryError('提醒编号无效。');
    const work=ledger.getReminder(conversationId,sourceMessageId,p.id);
    if(name==='get_reminder')return publicItem(work);
    if(name==='update_reminder') {
      const patch: ReminderUpdatePatch = {
        ...(p.remindAt!==undefined?{remindAt:p.remindAt as string}:{}),
        ...(p.goal!==undefined?{goal:p.goal as string}:{}),
        ...(p.recurrence!==undefined?{recurrence:p.recurrence as ReminderRecurrence}:{}),
      };
      const updated=ledger.updateReminder(conversationId,sourceMessageId,p.id,work.version,patch);
      if(this.started)this.kick();
      return {...publicItem(updated),updated:true,confirmation:`已更新提醒：北京时间 ${displayTime(updated.remindAt)}，在原${updated.sourceRoute.roomType==='group'?'群聊':'私聊'}提醒你「${safeText(updated.goal)}」。${RECURRENCE_LABELS[updated.recurrence]}。`};
    }
    const cancelled=ledger.cancelReminder(conversationId,sourceMessageId,p.id,work.version);
    if(this.started)this.kick();
    const accepted=['cancelled','cancel_requested'].includes(cancelled.status);
    return {...publicItem(cancelled),cancelled:accepted,confirmation:accepted?'已取消这项提醒，不再安排后续发送。':'通知已经开始发送或已有结果，不能撤回；不会自动重复发送。'};
  }

  start():void {
    if(this.closed||this.started)return;
    this.storage();
    this.started=true;
    this.poll();
  }

  wake():void {
    if(!this.started||this.closed||this.fatal)return;
    this.scheduleNext(0);
  }

  kick():void {
    this.wake();
  }

  private nextPurgeDelayMs(at:number):number {
    if(this.lastPurgeAt===undefined)return PURGE_INTERVAL_MS;
    if(at<this.lastPurgeAt)return 50;
    return Math.max(50,PURGE_INTERVAL_MS-(at-this.lastPurgeAt));
  }

  private scheduleNext(overrideDelayMs?:number):void {
    clearTimeout(this.timer);
    this.timer=undefined;
    if(!this.started||this.closed||this.fatal)return;
    let delay:number|null=overrideDelayMs??null;
    if(overrideDelayMs===undefined) {
      if(!this.mayRun()) delay=30_000;
      else {
        try {
          const at=this.now(),ledger=this.storage().workLedger;
          const workDelay=ledger.nextWakeDelayMs(at,this.sending.size===0);
          const purgeDelay=ledger.hasRetentionRows()?this.nextPurgeDelayMs(at):null;
          if(workDelay!==null&&purgeDelay!==null) delay=Math.min(workDelay,purgeDelay,MAX_TIMER_DELAY_MS);
          else if(workDelay!==null) delay=Math.min(workDelay,MAX_TIMER_DELAY_MS);
          else if(purgeDelay!==null) delay=Math.min(purgeDelay,MAX_TIMER_DELAY_MS);
          else delay=null;
        } catch(error) { this.fail(error); return; }
      }
    }
    if(delay===null)return;
    this.timer=setTimeout(()=>{this.timer=undefined;this.poll();},delay);
    this.timer.unref();
  }

  /** Bounded local work; the network operations proceed separately per room. */
  poll():void {
    if (!this.mayRun()) { if(this.started)this.scheduleNext(); return; }
    if(this.closed||this.fatal||this.polling)return;
    this.polling=true;
    try {
      const ledger=this.storage().workLedger,at=this.now(),routes=this.allowedRoutes();
      // Do not expire our own live sends. Transport has its own bounded timeout.
      if(!this.sending.size) {
        ledger.recoverAfterRestart(at);
      }
      if(this.lastPurgeAt===undefined||at-this.lastPurgeAt>=PURGE_INTERVAL_MS||at<this.lastPurgeAt) {
        ledger.purgeExpiredReceipts(at);
        this.lastPurgeAt=at;
      }
      for(let i=0;i<20;i++) {
        const lease=ledger.claimDue(at,routes);if(!lease)break;
        ledger.completeReminder(lease,at,routes);
      }
      for(const notice of ledger.listPendingNotifications(100, at)) {
        if(this.sending.size>=2)break;
        const key=routeKey(notice.route);if(this.sending.has(key))continue;
        const pending=Promise.resolve().then(()=>this.enqueueOutput(notice.route,async()=>{
          if(this.closed||this.fatal)return; // Still queued, so a restart can discover it.
          let current;
          try {current=ledger.beginNotification(notice.id,this.now(),this.allowedRoutes());}
          catch(error) {
            if(error instanceof MemoryError&&['通知不处于可发送状态。','提醒已取消或状态不可通知。','通知不存在。'].includes(error.message))return;
            throw error;
          }
          if(current.status!=='sending')return;
          const late=this.now()-Date.parse(current.remindAt)>=60_000;
          const text=safeText(current.text)+(late?`\n原定北京时间 ${displayTime(current.remindAt)}，现补提醒一次。`:'');
          let outcome:DeliveryResult;
          try {outcome=await this.send({route:current.route,deliveryMode:'active',plainText:true,text,
            ...(current.route.roomType==='group'?{mentionSenderId:current.senderId}:{})});}
          catch {outcome={status:'uncertain'};}
          ledger.ackNotification(current.id,outcome.status,this.now(),outcome.status==='sent'?outcome.externalMessageId:undefined);
        })).catch(error=>this.fail(error)).finally(()=>{this.sending.delete(key);if(this.started)this.wake();});
        this.sending.set(key,pending);
      }
    }catch(error){this.fail(error);}finally{this.polling=false;if(this.started)this.scheduleNext();}
  }

  private fail(error:unknown):void {this.fatal=error;this.started=false;clearTimeout(this.timer);this.timer=undefined;this.onError(error);}
  info(){return {started:this.started,sending:this.sending.size,failed:Boolean(this.fatal)};}
  async wait():Promise<void>{await Promise.all([...this.sending.values()]);}
  async close():Promise<void>{this.closed=true;this.started=false;clearTimeout(this.timer);this.timer=undefined;await this.wait();this.store?.close();this.store=undefined;}
}
