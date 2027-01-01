import type { MemberName } from '../types';

// Installed only for interactive work, with the same private server as ask_user.
export const memberInstructions = 'Use ask_member only for facts from a teammate, never permission or user decisions. ' +
  'For an incoming Harness question use reply_member with its question_id before continuing. ' +
  'If you need clarification ask the sender with clarifies set to the incoming ID. ' +
  'Pending means answer incoming questions first. Your own result can arrive with the reply receipt. Only ask again if the result explicitly permits one retry.';
export const memberTools = [{
  name: 'ask_member', description: memberInstructions +
    ' To query another open or closed project chat (facts only, read-only, no task delegation), pass its number in chat (e.g. 2 for #2). ' +
    'Member may be omitted when chat is set. Options and clarifies are not used across chats.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['question'],
    properties: {
      chat: { type: 'integer', minimum: 1, description: 'Optional chat number in this project (e.g. 2 for #2), including closed chats if the user gave a number. Omit to ask a teammate in this chat. Cross-chat asks are read-only fact lookups. Never delegate work or edits.' },
      member: { type: 'string', description: 'Teammate ID (e.g. claude or codex). Required in this chat, optional when chat is set (may match your own ID in another chat).' }, question: { type: 'string' },
      options: { type: 'array', items: { type: 'string' } }, multiSelect: { type: 'boolean' },
      allowOther: { type: 'boolean' }, clarifies: { type: 'string' },
    },
  },
}, {
  name: 'reply_member', description: 'Answer a specific incoming fact request. Return exact option labels, or free text where allowed.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['question_id', 'answer'],
    properties: { question_id: { type: 'string' }, answer: {
      anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 1 }],
    } },
  },
}];

const jobs = [{
  name: 'hand_over',
  description: 'Only for an explicit desktop user request to have another chat work, answer in person or stop. Omit chat to inspect open candidates or set fresh to create a new chat for a handoff. When judging a failed job, use task to retry that job or take to handle it here. Use ask_member to look up facts in another chat. If the user asks for a live answer or the record lacks the requested fact, use mode: ask. For dependent work, use when: later first, then check the record with ask_member before asking in person. Never send an unfinished sentence. To stop another chat, use mode: stop with only the chat number given by the user. If missing, ask first. Use their selected chat or numeric reply to stop it without asking again. A change of task is a normal handover. Use result for the outcome of work already underway. Never include confidential answers.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    when: { type: 'string', enum: ['later'], description: 'User specified a sequence: queue this chat and task now. It will NOT start until you release it. With mine in a final decision, release is automatic after your work succeeds.' },
    start: { type: 'boolean', description: 'Only for work previously lined up with when: later. Use true with chat (optional updated task) after all prerequisites and reviews pass. Use false with chat only to cancel at the user’s request. Omit otherwise.' },
    fresh: { type: 'boolean', description: 'Create one new chat to continue work. Supply name and a self-contained handoff in task, omit chat. When merging, first collect the other handoff with after: go.' },
    name: { type: 'string', description: 'Short name of the new chat, only with fresh: true.' },
    chat: { type: 'integer', minimum: 1 },
    task: { type: 'string', maxLength: 4000, description: 'What that chat should do. It reports back and asks you questions through its own report_back, so never tell it to use ask_member for that.' },
    member: { type: 'string', description: 'Only when the user named a member.' },
    why: { type: 'string', description: 'Required if you chose an existing chat number the user did not give.' },
    mode: { type: 'string', enum: ['do', 'result', 'draft', 'settle', 'ask', 'stop'], description: 'ask requests a read-only answer in the existing session with chat, task (question), optional member. stop cancels earlier work and queued messages (chat only). do (default) is work to be done. result only collects what that chat was already doing. draft waits for the user. settle is a read-only proposal. To finalize use do.' },
    theirs: { type: 'boolean', description: 'Required only when finalizing after a counter-proposal. Use true to accept their order, false to keep yours.' },
    mine: { type: 'string', maxLength: 4000, description: 'Only when finalizing. Your separate share. Assign each file to exactly one chat.' },
    after: { type: 'string', enum: ['go', 'tell'], description: 'go only if the user said what this chat does next. Being told when it is done is tell.' },
    once: { type: 'boolean', description: 'Set when the user forbids retries.' },
    take: { type: 'boolean', description: 'Withdraw before work starts or, when judging a failure, take over here.' },
  } },
}, {
  name: 'report_back',
  description: 'Report done or blocked, ask the sender a question, answer one, or accept a supplement (same) or transfer (swap) when invited. Never include confidential answers.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['status', 'text'], properties: {
    status: { type: 'string', enum: ['done', 'blocked', 'question', 'agree', 'counter', 'answer', 'same', 'swap'] },
    text: { type: 'string', maxLength: 4000 }, files: { type: 'array', items: { type: 'string' } },
  } },
}];

export const basicNames: MemberName[] = ['ask_member', 'reply_member'];
export function offered(names: MemberName[] = basicNames) {
  return [...memberTools, ...jobs].filter(t => names.some(name => name === t.name));
}

export function memberName(name: unknown, names: MemberName[] = basicNames): name is MemberName {
  return names.some(n => n === name);
}
