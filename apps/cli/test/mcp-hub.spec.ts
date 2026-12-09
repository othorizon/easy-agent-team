import { describe, expect, it } from 'vitest';
import {
  coerceArgValue,
  formatCallOutput,
  parseArgPairs,
  parseJsonObjectArg,
  parseToolRef,
} from '../src/commands/mcp.js';
import { formatMcpStatus, formatToolHints } from '../src/commands/search.js';

describe('eat mcp CLI helpers', () => {
  it('parses <server>/<tool> references', () => {
    expect(parseToolRef('sentry/list_issues')).toEqual({ server: 'sentry', tool: 'list_issues' });
    expect(parseToolRef('a/b/c')).toEqual({ server: 'a', tool: 'b/c' });
    expect(() => parseToolRef('no-slash')).toThrow();
    expect(() => parseToolRef('/leading')).toThrow();
    expect(() => parseToolRef('trailing/')).toThrow();
  });

  it('coerces --arg values according to schema and fallback heuristics', () => {
    const schema = {
      type: 'object',
      properties: {
        project: { type: 'string' },
        limit: { type: 'integer' },
        includeStack: { type: 'boolean' },
        tags: { type: 'array' },
      },
    };
    expect(
      parseArgPairs(
        ['project=123', 'limit=25', 'includeStack=true', 'tags=["prod","api"]'],
        schema,
      ),
    ).toEqual({
      project: '123',
      limit: 25,
      includeStack: true,
      tags: ['prod', 'api'],
    });
    expect(() => coerceArgValue('abc', { type: 'integer' })).toThrow();
    expect(() => coerceArgValue('yes', { type: 'boolean' })).toThrow();
    expect(coerceArgValue('42')).toBe(42);
    expect(coerceArgValue('false')).toBe(false);
    expect(coerceArgValue('{"a":1}')).toEqual({ a: 1 });
    expect(coerceArgValue('hello')).toBe('hello');
  });

  it('validates JSON object arguments', () => {
    expect(parseJsonObjectArg('{"a":1}', 'args')).toEqual({ a: 1 });
    expect(() => parseJsonObjectArg('[1,2]', 'args')).toThrow();
    expect(() => parseJsonObjectArg('bad json', 'args')).toThrow();
  });

  it('formats call output and tool metadata hints', () => {
    expect(
      formatCallOutput(
        {
          server: 'sentry',
          tool: 'list_issues',
          content: [{ type: 'text', text: 'issue #1' }],
          isError: false,
          durationMs: 12,
        },
        false,
      ),
    ).toBe('issue #1');

    expect(
      formatCallOutput(
        {
          server: 'sentry',
          tool: 'list_issues',
          content: [],
          structuredContent: { count: 2 },
          isError: false,
          durationMs: 12,
        },
        false,
      ),
    ).toContain('"count": 2');

    expect(formatToolHints({ readOnlyHint: true, idempotentHint: true })).toBe('[只读·幂等]');
    expect(formatToolHints({ destructiveHint: true })).toBe('[破坏性]');
    expect(formatMcpStatus(true, 'approved')).toBe('✓ 已授权');
    expect(formatMcpStatus(false, 'pending')).toBe('⏳ 待审批');
    expect(formatMcpStatus(false, 'none')).toBe('○ 未订阅');
  });
});
