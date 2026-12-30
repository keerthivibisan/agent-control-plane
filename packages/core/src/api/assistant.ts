import {
  LEAD_CHAT_BUDGET_TOKENS,
  LEAD_CHAT_IDLE_MS,
  LEAD_CHAT_TOOL_ANSWER_BYTES,
  LeadChatEndReasonSchema,
  LeadChatMessageRequestSchema,
  LeadChatModeRequestSchema,
  LeadChatModeSchema,
  LeadChatProposalDtoSchema,
  LeadChatProposalKindSchema,
  LeadChatProposalStateSchema,
  LeadChatSessionDtoSchema,
  LeadChatSessionStatusSchema,
  LeadChatStartRequestSchema,
  LeadChatStreamEventSchema,
  MAX_LEAD_CHAT_MESSAGE,
} from './lead-chat.js';
import type {
  LeadChatEndReason,
  LeadChatMessageRequest,
  LeadChatMode,
  LeadChatModeRequest,
  LeadChatProposalDto,
  LeadChatProposalKind,
  LeadChatProposalState,
  LeadChatSessionDto,
  LeadChatSessionStatus,
  LeadChatStartRequest,
  LeadChatStreamEvent,
} from './lead-chat.js';

/**
 * The project assistant's API names (ADR-0035), kept as aliases of the lead chat's (ADR-0047,
 * `./lead-chat.ts`) for 0.7.0; removed with the `/assistant` routes in 0.8.0. Each is the same
 * schema object, so the two names can never disagree.
 */

export const AssistantModeSchema = LeadChatModeSchema;
export type AssistantMode = LeadChatMode;
export const MAX_ASSISTANT_MESSAGE = MAX_LEAD_CHAT_MESSAGE;
export const ASSISTANT_BUDGET_TOKENS = LEAD_CHAT_BUDGET_TOKENS;
export const ASSISTANT_IDLE_MS = LEAD_CHAT_IDLE_MS;
export const ASSISTANT_TOOL_ANSWER_BYTES = LEAD_CHAT_TOOL_ANSWER_BYTES;
export const AssistantStartRequestSchema = LeadChatStartRequestSchema;
export type AssistantStartRequest = LeadChatStartRequest;
export const AssistantSessionStatusSchema = LeadChatSessionStatusSchema;
export type AssistantSessionStatus = LeadChatSessionStatus;
export const AssistantSessionDtoSchema = LeadChatSessionDtoSchema;
export type AssistantSessionDto = LeadChatSessionDto;
export const AssistantMessageRequestSchema = LeadChatMessageRequestSchema;
export type AssistantMessageRequest = LeadChatMessageRequest;
export const AssistantModeRequestSchema = LeadChatModeRequestSchema;
export type AssistantModeRequest = LeadChatModeRequest;
export const AssistantProposalStateSchema = LeadChatProposalStateSchema;
export type AssistantProposalState = LeadChatProposalState;
export const AssistantProposalKindSchema = LeadChatProposalKindSchema;
export type AssistantProposalKind = LeadChatProposalKind;
export const AssistantProposalDtoSchema = LeadChatProposalDtoSchema;
export type AssistantProposalDto = LeadChatProposalDto;
export const AssistantEndReasonSchema = LeadChatEndReasonSchema;
export type AssistantEndReason = LeadChatEndReason;
export const AssistantStreamEventSchema = LeadChatStreamEventSchema;
export type AssistantStreamEvent = LeadChatStreamEvent;
