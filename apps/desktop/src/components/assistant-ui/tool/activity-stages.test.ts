import { describe, expect, it } from 'vitest'

import {
  classifyToolStage,
  groupConsecutiveStages,
  parseMcpToolIdentity,
  summarizeTurnActivity
} from './activity-stages'
import type { ToolCallLike } from './run-summary'

describe('parseMcpToolIdentity', () => {
  it('parses connector tool names', () => {
    const id = parseMcpToolIdentity('connectors__linear__list_issues')

    expect(id).toEqual({
      action: 'list issues',
      displayName: 'Linear',
      kind: 'connector',
      server: 'linear'
    })
  })

  it('parses double-underscore MCP tool names', () => {
    const id = parseMcpToolIdentity('mcp__github__create_pull_request')

    expect(id).toEqual({
      action: 'create pull request',
      displayName: 'GitHub',
      kind: 'mcp',
      server: 'github'
    })
  })

  it('parses single-underscore MCP tool names', () => {
    const id = parseMcpToolIdentity('mcp_postgres_query')

    expect(id).toEqual({
      action: 'query',
      displayName: 'Postgres',
      kind: 'mcp',
      server: 'postgres'
    })
  })

  it('extracts canonical server slug from bridged tool_call labels', () => {
    const id = parseMcpToolIdentity('tool_call', {
      hermes_tool_labels: [
        {
          app: 'GitHub',
          kind: 'mcp',
          name: 'mcp__github__list_issues',
          text: 'List issues'
        }
      ]
    })

    expect(id).toEqual({
      action: 'list issues',
      displayName: 'GitHub',
      kind: 'mcp',
      server: 'github'
    })
  })

  it('returns null for built-in non-MCP tools', () => {
    expect(parseMcpToolIdentity('read_file')).toBeNull()
    expect(parseMcpToolIdentity('terminal')).toBeNull()
    expect(parseMcpToolIdentity('memory')).toBeNull()
  })
})

describe('classifyToolStage', () => {
  it('classifies tools into semantic stages', () => {
    expect(classifyToolStage('read_file')).toBe('explore')
    expect(classifyToolStage('search_files')).toBe('explore')
    expect(classifyToolStage('patch')).toBe('edit')
    expect(classifyToolStage('write_file')).toBe('edit')
    expect(classifyToolStage('terminal')).toBe('run')
    expect(classifyToolStage('web_search')).toBe('research')
    expect(classifyToolStage('memory')).toBe('memory')
    expect(classifyToolStage('hindsight_recall')).toBe('memory')
    expect(classifyToolStage('delegate_task')).toBe('delegate')
    expect(classifyToolStage('skill_view')).toBe('skill')
    expect(classifyToolStage('mcp__linear__list_issues')).toBe('mcp')
    expect(classifyToolStage('connectors__slack__post_message')).toBe('mcp')
  })
})

describe('groupConsecutiveStages', () => {
  it('groups consecutive calls of the same stage and splits different MCP servers', () => {
    const tools: ToolCallLike[] = [
      { toolCallId: '1', toolName: 'read_file', result: 'ok' },
      { toolCallId: '2', toolName: 'search_files', result: 'ok' },
      { toolCallId: '3', toolName: 'mcp__linear__list_issues', result: 'ok' },
      { toolCallId: '4', toolName: 'mcp__linear__get_issue', result: 'ok' },
      { toolCallId: '5', toolName: 'mcp__github__list_prs', result: 'err', isError: true },
      { toolCallId: '6', toolName: 'terminal' }
    ]

    const groups = groupConsecutiveStages(tools, true)

    expect(groups).toHaveLength(4)
    expect(groups[0]).toMatchObject({ stage: 'explore', startIndex: 0, endIndex: 1, live: false })
    expect(groups[1]).toMatchObject({
      stage: 'mcp',
      startIndex: 2,
      endIndex: 3,
      mcpIdentity: { server: 'linear', displayName: 'Linear' }
    })
    expect(groups[2]).toMatchObject({
      stage: 'mcp',
      startIndex: 4,
      endIndex: 4,
      failedCount: 1,
      mcpIdentity: { server: 'github', displayName: 'GitHub' }
    })
    expect(groups[3]).toMatchObject({ stage: 'run', startIndex: 5, endIndex: 5, live: true })
  })
})

describe('summarizeTurnActivity', () => {
  it('computes stage counts and failure totals', () => {
    const overview = summarizeTurnActivity([
      { toolCallId: '1', toolName: 'read_file', result: 'ok' },
      { toolCallId: '2', toolName: 'read_file', result: 'ok' },
      { toolCallId: '3', toolName: 'patch', result: 'ok' },
      { toolCallId: '4', toolName: 'memory', result: 'ok' },
      { toolCallId: '5', toolName: 'terminal', result: 'fail', isError: true }
    ])

    expect(overview.totalTools).toBe(5)
    expect(overview.failedCount).toBe(1)
    expect(overview.pills[0]).toMatchObject({ stage: 'explore', count: 2 })
    expect(overview.pills.map(s => s.stage)).toContain('memory')
  })
})
