import type { ChannelRoute } from './channel-types.js';

export type ReminderRecurrence = 'once' | 'daily' | 'weekdays' | 'weekly' | 'monthly';
export interface ReminderInput { key: string; goal: string; remindAt: string; timezone: 'Asia/Shanghai'; recurrence?: ReminderRecurrence }
export interface ReminderUpdatePatch { remindAt?: string; goal?: string; recurrence?: ReminderRecurrence }
export interface ReminderListOptions { offset?: number; limit?: number; scope?: 'current' | 'all' }
export interface ReminderHistoryItem {
  notificationId: string; workId: string; goal: string; remindAt: string; sentAt: string;
  recurrence: ReminderRecurrence; roomType: ChannelRoute['roomType'];
}
export type WorkStatus = 'scheduled' | 'running' | 'waiting_user' | 'cancel_requested' | 'cancelled' | 'completed';
export interface WorkItem {
  id: string; ownerPersonId: string; kind: 'reminder'; goal: string; originMessageId: string;
  sourceConversationId: string; sourceRoute: ChannelRoute; status: WorkStatus; version: number;
  remindAt: string; timezone: 'Asia/Shanghai'; recurrence: ReminderRecurrence; createdAt: string; updatedAt: string;
  notificationStatus?: WorkNotification['status'];
}
export interface ReminderLease {
  workId: string; version: number; attempt: number; token: string; goal: string;
  route: ChannelRoute; ownerPersonId: string;
}
export interface WorkNotification {
  id: string; workId: string; eventSeq: number; route: ChannelRoute; text: string;
  senderId: string; remindAt: string; status: 'queued'|'sending'|'sent'|'rejected'|'uncertain';
}
export type NotificationOutcome = 'sent' | 'rejected' | 'uncertain';
