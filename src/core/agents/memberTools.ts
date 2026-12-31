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

export function memberName(name: unknown): name is 'ask_member' | 'reply_member' {
  return name === 'ask_member' || name === 'reply_member';
}
