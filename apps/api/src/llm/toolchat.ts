import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { Attachment } from '@studio/shared';
import { attachmentBlock } from '../lib/attachments.js';
import { HttpError } from '../lib/http.js';
import { callModel, describeLlmError, textOf, type CallContext } from './call.js';

type Block = Anthropic.Beta.Messages.BetaContentBlockParam;
export type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
export type ToolParam = Anthropic.Beta.Messages.BetaTool;

export const toolSchema = (s: z.ZodType) => {
  const j = z.toJSONSchema(s) as Record<string, unknown>;
  delete j.$schema;
  return j as ToolParam['input_schema'];
};

/** Adds what the filmmaker said. After a failed call it joins the message still unanswered. */
export function withUserMessage(
  messages: MessageParam[],
  text: string,
  attachments: (Attachment & { small?: boolean })[],
): MessageParam[] {
  // Attachment blocks become real pictures, PDFs or text right before the call.
  const add = [{ type: 'text', text }, ...attachments.map(attachmentBlock)] as unknown as Block[];
  const last = messages.at(-1);
  return last?.role === 'user'
    ? messages.with(-1, { ...last, content: [...(last.content as Block[]), ...add] })
    : [...messages, { role: 'user', content: add }];
}

/** What a tool says back, with any pictures the model should see. */
export type ToolAnswer = string | { text: string; show: (Attachment & { small?: boolean })[] };

/** Calls the model until it stops using tools. A tool that throws is told to the model. */
export async function toolChat(
  call: CallContext,
  o: {
    system: string;
    tools: ToolParam[];
    messages: MessageParam[];
    maxSteps: number;
    /** After each answer and each round of tools; `reply` is what to show, if anything. */
    save: (messages: MessageParam[], reply?: string) => void;
    run: (tool: string, input: unknown) => ToolAnswer | Promise<ToolAnswer>;
  },
): Promise<void> {
  const messages = [...o.messages];
  for (let step = 0; step < o.maxSteps; step++) {
    let msg;
    try {
      msg = await callModel(call, {
        max_tokens: 16000,
        system: o.system,
        tools: o.tools,
        messages,
      });
    } catch (e) {
      throw new HttpError(502, { code: 'LLM_FAILED', message: describeLlmError(e) });
    }
    if (msg.stop_reason === 'refusal') {
      o.save(messages, 'The model declined this request.');
      return;
    }
    const content = (msg.content as unknown as Block[]).filter(
      (b) => msg.stop_reason !== 'max_tokens' || b.type !== 'tool_use',
    );
    if (content.length) messages.push({ role: 'assistant', content });
    o.save(messages, textOf(msg).trim());
    if (msg.stop_reason !== 'tool_use') return;

    const results: Block[] = [];
    const show: Block[] = [];
    for (const b of content) {
      if (b.type !== 'tool_use') continue;
      let out: string;
      let isError = false;
      try {
        const answer = await o.run(b.name, b.input);
        out = typeof answer === 'string' ? answer : answer.text;
        if (typeof answer !== 'string')
          show.push(...(answer.show.map(attachmentBlock) as unknown as Block[]));
      } catch (e) {
        isError = true;
        out =
          e instanceof z.ZodError
            ? `Invalid input: ${e.issues.map((x) => x.message).join('; ')}`
            : e instanceof HttpError
              ? ((e.detail as { message?: string }).message ?? e.message)
              : (e as Error).message;
      }
      results.push({
        type: 'tool_result',
        tool_use_id: b.id,
        content: out,
        ...(isError && { is_error: true }),
      });
    }
    messages.push({ role: 'user', content: [...results, ...show] });
    o.save(messages);
  }
}
