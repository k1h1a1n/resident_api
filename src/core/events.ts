import type { ChatMessage, Complaint, SosAlert, Visitor } from '@rm/shared/domain';

/**
 * In-process domain events (EventEmitter2). Services publish them; the dev simulation and
 * other cross-cutting listeners react without the services depending on them.
 */
export const DomainEvent = {
  VisitorCreated: 'visitor.created',
  SosRaised: 'sos.raised',
  ComplaintCreated: 'complaint.created',
  ChatMessageSent: 'chat.message.sent',
  ChatTyping: 'chat.typing.in',
  PollRoomJoined: 'poll.room.joined',
} as const;

export interface VisitorCreatedEvent {
  visitor: Visitor;
  societyId: string;
  wingName: string;
}

export interface SosRaisedEvent {
  alert: SosAlert;
  societyId: string;
  /** Raised from the dev controls: nobody auto-acknowledges it. */
  simulated: boolean;
}

export interface ComplaintCreatedEvent {
  complaint: Complaint;
  societyId: string;
}

export interface ChatMessageSentEvent {
  message: ChatMessage;
  societyId: string;
  conversationType: 'DIRECT' | 'GROUP';
  memberIds: string[];
}

export interface ChatTypingInEvent {
  userId: string;
  conversationId: string;
  typing: boolean;
}

export interface PollRoomJoinedEvent {
  pollId: string;
  societyId: string;
}
