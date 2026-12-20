import * as Sentry from '@sentry/node';
import type { ModelProvider } from '@future-agi/omega-core';

export type Log = (event: string, fields?: Record<string, unknown>) => void;

export function initTracing(dsn: string) {
  Sentry.init({
    dsn,
    tracesSampleRate: 1,
    defaultIntegrations: false,
    tracePropagationTargets: [],
    dataCollection: { userInfo: false, genAI: { inputs: false, outputs: false } },
    beforeSend: () => null,
  });
}

export async function flushTracing() {
  return Sentry.flush(5_000);
}

export function agentSpan<T>(agent: string, runId: string, execute: () => Promise<T>) {
  return Sentry.startSpan({
    name: `invoke_agent ${agent}`,
    op: 'gen_ai.invoke_agent',
    attributes: {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': agent,
      'gen_ai.pipeline.name': 'night-shift-trace-crew',
      'night_shift.run_id': runId,
    },
  }, execute);
}

export function toolSpan<T>(name: string, log: Log, execute: () => T) {
  return Sentry.startSpan({
    name: `execute_tool ${name}`,
    op: 'gen_ai.execute_tool',
    attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': name },
  }, span => {
    log('tool.start', { tool: name });
    try {
      const result = execute();
      log('tool.done', { tool: name });
      return result;
    } catch (error) {
      span.setAttribute('error.type', 'tool_failed');
      log('tool.error', { tool: name });
      throw error;
    }
  });
}

type OllamaReply = {
  model: string;
  message: { content: string };
  prompt_eval_count?: number;
  eval_count?: number;
  done_reason?: string;
  load_duration?: number;
};

export function localModel(model: string, port: number, runId: string, log: Log): ModelProvider {
  if (!/^[\w.-]+(?::[\w.-]+)?$/.test(model) || /cloud/i.test(model)) {
    throw new Error('Expected a local Ollama model tag');
  }
  return {
    id: 'ollama-local',
    supports: ['text'],
    billing: 'free',
    honorsMaxOutputTokens: true,
    async generate(request) {
      const agent = request.agent.name;
      return agentSpan(agent, runId, () => Sentry.startSpan({
        name: `chat ${model}`,
        op: 'gen_ai.chat',
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.agent.name': agent,
          'gen_ai.provider.name': 'ollama',
          'gen_ai.request.model': model,
        },
      }, async span => {
        const start = performance.now();
        log('model.start', { agent, model });
        try {
          const response = await fetch(`http://127.0.0.1:${port}/api/chat`, {
            method: 'POST',
            redirect: 'error',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(90_000),
            body: JSON.stringify({
              model, stream: false, think: false, keep_alive: 0,
              messages: request.messages.map(({ role, content }) => ({ role, content })),
              format: {
                type: 'object',
                properties: { summary: { type: 'string' } },
                required: ['summary'],
                additionalProperties: false,
              },
              options: { num_ctx: 4096, num_predict: 240, num_thread: 4, num_gpu: 0, temperature: 0 },
            }),
          });
          if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
          const result = await response.json() as OllamaReply;
          const inputTokens = result.prompt_eval_count;
          const outputTokens = result.eval_count;
          span.setAttributes({
            'gen_ai.response.model': model,
            'gen_ai.usage.input_tokens': inputTokens,
            'gen_ai.usage.output_tokens': outputTokens,
          });
          log('model.response', {
            agent, model, inputTokens, outputTokens, durationMs: Math.round(performance.now() - start),
            loadMs: Math.round((result.load_duration ?? 0) / 1e6), capped: result.done_reason === 'length',
            providerChargeUsd: 0,
          });
          const answer = JSON.parse(result.message.content) as { summary?: unknown };
          if (result.done_reason === 'length' || typeof answer.summary !== 'string' || !answer.summary.trim() || answer.summary.length > 600) {
            throw new Error('Invalid Ollama summary');
          }
          log('model.done', { agent, model });
          return { content: answer.summary.trim(), usage: { inputTokens, outputTokens } };
        } catch (error) {
          span.setAttribute('error.type', 'ollama_call_failed');
          log('model.error', { agent, model, durationMs: Math.round(performance.now() - start) });
          throw error;
        }
      }));
    },
  };
}
