import { connectorTitle, connectorToolName, toolLabels } from '@/lib/connector-tools'
import { brandFor } from '@/lib/mcp-brands'

import { isFileEditTool, toolCallFailed } from './fallback-model'
import { isMemoryTool } from './memory-activity'
import type { ToolCallLike } from './run-summary'

export type ActivityStage =
  | 'delegate'
  | 'edit'
  | 'explore'
  | 'mcp'
  | 'memory'
  | 'research'
  | 'run'
  | 'skill'
  | 'tool'

export interface McpToolIdentity {
  action: string
  displayName: string
  kind: 'connector' | 'mcp'
  server: string
}

export interface ActivityStageMeta {
  icon: string
  noun: [string, string]
  past: string
  present: string
  shortLabel: string
}

export const ACTIVITY_STAGE_META: Record<ActivityStage, ActivityStageMeta> = {
  delegate: { icon: 'organization', noun: ['agent', 'agents'], past: 'Delegated', present: 'Delegating', shortLabel: 'delegated' },
  edit: { icon: 'edit', noun: ['file', 'files'], past: 'Edited', present: 'Editing', shortLabel: 'edited' },
  explore: { icon: 'search', noun: ['file', 'files'], past: 'Explored', present: 'Exploring', shortLabel: 'explored' },
  mcp: { icon: 'plug', noun: ['action', 'actions'], past: 'Called', present: 'Calling', shortLabel: 'connected' },
  memory: { icon: 'brain', noun: ['memory', 'memories'], past: 'Updated', present: 'Updating', shortLabel: 'memory' },
  research: { icon: 'globe', noun: ['source', 'sources'], past: 'Researched', present: 'Researching', shortLabel: 'researched' },
  run: { icon: 'terminal', noun: ['command', 'commands'], past: 'Ran', present: 'Running', shortLabel: 'ran' },
  skill: { icon: 'book', noun: ['skill', 'skills'], past: 'Loaded', present: 'Loading', shortLabel: 'skills' },
  tool: { icon: 'tools', noun: ['tool', 'tools'], past: 'Used', present: 'Using', shortLabel: 'tools' }
}

const KNOWN_MCP_PREFIXES = [
  'google_calendar',
  'google_drive',
  'google_sheets',
  'google_docs',
  'hugging_face',
  'unreal_engine',
  'github',
  'gitlab',
  'linear',
  'notion',
  'slack',
  'figma',
  'jira',
  'stripe',
  'supabase',
  'postgres',
  'postgresql',
  'sentry',
  'discord',
  'vercel',
  'netlify',
  'airtable',
  'asana',
  'atlassian',
  'datadog',
  'gmail',
  'intercom',
  'n8n',
  'paypal',
  'spotify',
  'square',
  'telegram',
  'todoist',
  'webflow',
  'youtube',
  'zapier'
]

/**
 * Parse a tool call into a connector or MCP server identity when applicable.
 * Supports:
 * - `connectors__<slug>__<action>`
 * - `mcp__<server>__<action>` (double-underscore convention)
 * - `mcp_<server>_<action>` (Hermes MCP bridge prefix)
 * - bridged `toolLabels(args)` entries
 */
export function parseMcpToolIdentity(toolName: string, args?: unknown): McpToolIdentity | null {
  const connector = connectorToolName(toolName)

  if (connector) {
    return {
      action: connector.action,
      displayName: connectorTitle(connector.connector),
      kind: 'connector',
      server: connector.connector.toLowerCase()
    }
  }

  const doubleUnderscore = /^mcp__([a-z0-9_-]+)__(.+)$/i.exec(toolName)

  if (doubleUnderscore) {
    const server = doubleUnderscore[1]!.toLowerCase()
    const action = doubleUnderscore[2]!.replace(/_/g, ' ').trim()

    return {
      action,
      displayName: connectorTitle(server),
      kind: 'mcp',
      server
    }
  }

  if (/^mcp_/i.test(toolName)) {
    const rest = toolName.slice(4)
    const lowerRest = rest.toLowerCase()

    // Check known multi-word or brand server prefixes first (e.g. mcp_google_calendar_list_events).
    for (const prefix of KNOWN_MCP_PREFIXES) {
      if (lowerRest.startsWith(`${prefix}_`) && lowerRest.length > prefix.length + 1) {
        const server = prefix.replace(/_/g, '-')
        const action = rest.slice(prefix.length + 1).replace(/_/g, ' ').trim()

        return {
          action,
          displayName: connectorTitle(brandFor(prefix) ? prefix : server),
          kind: 'mcp',
          server: brandFor(prefix) ? prefix : server
        }
      }
    }

    const firstSep = rest.indexOf('_')

    if (firstSep > 0 && firstSep < rest.length - 1) {
      const server = rest.slice(0, firstSep).toLowerCase()
      const action = rest.slice(firstSep + 1).replace(/_/g, ' ').trim()

      return {
        action,
        displayName: connectorTitle(server),
        kind: 'mcp',
        server
      }
    }

    if (rest) {
      const server = rest.toLowerCase()

      return {
        action: '',
        displayName: connectorTitle(server),
        kind: 'mcp',
        server
      }
    }
  }

  const labels = toolLabels(args as never)
  const firstLabel = labels.find(label => label.kind === 'connector' || label.kind === 'mcp')

  if (firstLabel) {
    const parsedFromLabel = parseMcpToolIdentity(firstLabel.name)

    if (parsedFromLabel) {
      return {
        ...parsedFromLabel,
        kind: firstLabel.kind === 'connector' ? 'connector' : parsedFromLabel.kind
      }
    }

    const server = firstLabel.name.toLowerCase()

    return {
      action: '',
      displayName: connectorTitle(server),
      kind: firstLabel.kind === 'connector' ? 'connector' : 'mcp',
      server
    }
  }

  return null
}

export function classifyToolStage(toolName: string, args?: unknown): ActivityStage {
  if (isMemoryTool(toolName)) {
    return 'memory'
  }

  if (parseMcpToolIdentity(toolName, args)) {
    return 'mcp'
  }

  if (isFileEditTool(toolName)) {
    return 'edit'
  }

  switch (toolName) {
    case 'read_file':
    case 'search_files':
    case 'list_files':
      return 'explore'
    case 'web_search':
    case 'web_extract':
    case 'session_search':
    case 'session_search_recall':
      return 'research'
    case 'terminal':
    case 'execute_code':
      return 'run'
    case 'skill_view':
    case 'skills_list':
    case 'skill_manage':
      return 'skill'
    case 'delegate_task':
      return 'delegate'
    default:
      if (toolName.startsWith('browser_')) {
        return 'research'
      }

      return 'tool'
  }
}

export interface ActivityStageGroup {
  endIndex: number
  failedCount: number
  icon: string
  live: boolean
  mcpIdentity?: McpToolIdentity
  stage: ActivityStage
  startIndex: number
  summary: string
  tools: readonly ToolCallLike[]
}

function stageGroupSummary(
  stage: ActivityStage,
  count: number,
  live: boolean,
  mcpIdentity?: McpToolIdentity
): string {
  if (stage === 'mcp' && mcpIdentity) {
    const noun = count === 1 ? 'action' : 'actions'

    return live ? `${mcpIdentity.displayName} · running ${count} ${noun}` : `${mcpIdentity.displayName} · ${count} ${noun}`
  }

  const meta = ACTIVITY_STAGE_META[stage]
  const verb = live ? meta.present : meta.past
  const noun = meta.noun[count === 1 ? 0 : 1]

  return `${verb} ${count} ${noun}`
}

/**
 * Partition consecutive tool calls inside a run into semantic stage sub-groups.
 * Consecutive calls of the same stage (and same MCP server for `mcp`) merge into
 * one group; singletons stay length-1 so callers can render them flat without a
 * redundant wrapper.
 */
export function groupConsecutiveStages(tools: readonly ToolCallLike[], runLive: boolean): ActivityStageGroup[] {
  const groups: {
    endIndex: number
    mcpIdentity?: McpToolIdentity
    stage: ActivityStage
    startIndex: number
    tools: ToolCallLike[]
  }[] = []

  tools.forEach((tool, index) => {
    const stage = classifyToolStage(tool.toolName, tool.args)
    const mcpIdentity = stage === 'mcp' ? (parseMcpToolIdentity(tool.toolName, tool.args) ?? undefined) : undefined
    const prev = groups.at(-1)
    const sameGroup =
      prev &&
      prev.stage === stage &&
      (stage !== 'mcp' || prev.mcpIdentity?.server === mcpIdentity?.server)

    if (sameGroup) {
      prev.endIndex = index
      prev.tools.push(tool)
    } else {
      groups.push({
        endIndex: index,
        mcpIdentity,
        stage,
        startIndex: index,
        tools: [tool]
      })
    }
  })

  return groups.map((group, groupIndex) => {
    const isLast = groupIndex === groups.length - 1
    const hasPending = group.tools.some(tool => tool.result === undefined && tool.completedAt === undefined)
    const live = runLive && (hasPending || isLast)
    const failedCount = group.tools.filter(toolCallFailed).length

    return {
      endIndex: group.endIndex,
      failedCount,
      icon: ACTIVITY_STAGE_META[group.stage].icon,
      live,
      mcpIdentity: group.mcpIdentity,
      stage: group.stage,
      startIndex: group.startIndex,
      summary: stageGroupSummary(group.stage, group.tools.length, live, group.mcpIdentity),
      tools: group.tools
    }
  })
}

export interface TurnActivityPill {
  count: number
  label: string
  stage: ActivityStage
}

export interface TurnActivityOverview {
  failedCount: number
  pills: readonly TurnActivityPill[]
  totalTools: number
}

const OVERVIEW_STAGE_ORDER: readonly ActivityStage[] = [
  'explore',
  'research',
  'edit',
  'run',
  'mcp',
  'memory',
  'skill',
  'delegate',
  'tool'
]

/** Compact category breakdown shown on the collapsed/expanded TurnWorkSummary header. */
export function summarizeTurnActivity(tools: readonly ToolCallLike[]): TurnActivityOverview {
  const counts = new Map<ActivityStage, number>()
  let failedCount = 0

  for (const tool of tools) {
    const stage = classifyToolStage(tool.toolName, tool.args)
    counts.set(stage, (counts.get(stage) ?? 0) + 1)

    if (toolCallFailed(tool)) {
      failedCount += 1
    }
  }

  const pills: TurnActivityPill[] = []

  for (const stage of OVERVIEW_STAGE_ORDER) {
    const count = counts.get(stage) ?? 0

    if (count > 0) {
      pills.push({
        count,
        label: `${count} ${ACTIVITY_STAGE_META[stage].shortLabel}`,
        stage
      })
    }
  }

  return {
    failedCount,
    pills: pills.slice(0, 4),
    totalTools: tools.length
  }
}
