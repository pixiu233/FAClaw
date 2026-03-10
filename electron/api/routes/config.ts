import fs, { constants } from 'fs';
import { access, mkdir, readFile } from 'fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import path from 'path';
import type { HostApiContext } from '../context';
import { sendJson } from '../route-utils';

const OPENCLAW_DIR = join(homedir(), '.openclaw');
const CONFIG_FILE = join(OPENCLAW_DIR, 'openclaw.json');
const CACHE_TTL_MS = 30_000;

let configCache: { data: unknown; ts: number } | null = null;

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function ensureConfigDir(): Promise<void> {
  const configDir = path.dirname(CONFIG_FILE);
  if (!(await fileExists(configDir))) {
    await mkdir(configDir, { recursive: true });
  }
}

async function readOpenClawConfigFile(): Promise<Record<string, any>> {
  await ensureConfigDir();

  if (!(await fileExists(CONFIG_FILE))) {
    throw new Error('OpenClaw config not found');
  }

  try {
    const content = await readFile(CONFIG_FILE, 'utf-8');
    return JSON.parse(content) as Record<string, unknown>;
  } catch (error) {
    console.error('Failed to read OpenClaw config:', error);
    throw error;
  }
}

interface SessionStatus {
  lastActive: number | null;
  totalTokens: number;
  contextTokens: number;
  sessionCount: number;
  todayAvgResponseMs: number;
  messageCount: number;
  weeklyResponseMs: number[];
  weeklyTokens: number[];
}

function getAgentSessionStatus(agentId: string): SessionStatus {
  const result: SessionStatus = {
    lastActive: null,
    totalTokens: 0,
    contextTokens: 0,
    sessionCount: 0,
    todayAvgResponseMs: 0,
    messageCount: 0,
    weeklyResponseMs: [],
    weeklyTokens: [],
  };

  const sessionsDir = path.join(OPENCLAW_DIR, `agents/${agentId}/sessions`);
  const today = new Date().toISOString().slice(0, 10);

  const weekDates: string[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    weekDates.push(d.toISOString().slice(0, 10));
  }

  const dailyResponseTimes: Record<string, number[]> = {};
  const dailyTokens: Record<string, number> = {};

  for (const d of weekDates) {
    dailyResponseTimes[d] = [];
    dailyTokens[d] = 0;
  }

  let files: string[];
  try {
    const allFiles = fs
      .readdirSync(sessionsDir)
      .filter((f) => f.endsWith('.jsonl') && !f.includes('.deleted.'));
    const cutoff = Date.now() - 7 * 86400000;
    files = allFiles.filter((f) => {
      try {
        return fs.statSync(path.join(sessionsDir, f)).mtimeMs >= cutoff;
      } catch {
        return false;
      }
    });
  } catch {
    return result;
  }

  const sessionKeys = new Set<string>();

  for (const file of files) {
    const filePath = path.join(sessionsDir, file);
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf-8');
    } catch {
      continue;
    }

    const lines = content.trim().split('\n');
    const messages: { role: string; ts: string; stopReason?: string }[] = [];

    for (const line of lines) {
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }

      if (entry.sessionKey) {
        sessionKeys.add(entry.sessionKey as string);
      }

      if (entry.type === 'message' && entry.message) {
        const msg = entry.message as Record<string, unknown>;
        if (msg.role === 'assistant' && msg.usage) {
          const usage = msg.usage as Record<string, number>;
          result.totalTokens += usage.input || 0;
          result.totalTokens += usage.output || 0;
          result.messageCount += 1;

          if (entry.timestamp) {
            const msgDate = (entry.timestamp as string).slice(0, 10);
            if (dailyTokens[msgDate] !== undefined) {
              dailyTokens[msgDate] += (usage.input || 0) + (usage.output || 0);
            }
          }
        }

        if (entry.timestamp) {
          const ts = new Date(entry.timestamp as string).getTime();
          if (!result.lastActive || ts > result.lastActive) {
            result.lastActive = ts;
          }
          messages.push({
            role: msg.role as string,
            ts: entry.timestamp as string,
            stopReason: msg.stopReason as string | undefined,
          });
        }
      }
    }

    let lastUserTs: string | null = null;
    for (const msg of messages) {
      if (msg.role === 'user') {
        lastUserTs = msg.ts;
      } else if (msg.role === 'assistant' && msg.stopReason === 'stop' && lastUserTs) {
        const msgDate = lastUserTs.slice(0, 10);
        if (dailyResponseTimes[msgDate]) {
          const diffMs = new Date(msg.ts).getTime() - new Date(lastUserTs).getTime();
          if (diffMs > 0 && diffMs < 600000) {
            dailyResponseTimes[msgDate].push(diffMs);
          }
        }
        lastUserTs = null;
      }
    }
  }

  result.sessionCount = sessionKeys.size || files.length;
  const todayTimes = dailyResponseTimes[today] || [];
  if (todayTimes.length > 0) {
    result.todayAvgResponseMs = Math.round(
      todayTimes.reduce((a, b) => a + b, 0) / todayTimes.length
    );
  }

  result.weeklyResponseMs = weekDates.map((d) => {
    const times = dailyResponseTimes[d];
    if (!times || times.length === 0) return 0;
    return Math.round(times.reduce((a, b) => a + b, 0) / times.length);
  });

  result.weeklyTokens = weekDates.map((d) => dailyTokens[d] || 0);

  return result;
}

interface GroupChat {
  groupId: string;
  agents: { id: string; emoji: string; name: string }[];
  channel: string;
}

function getGroupChats(
  agentIds: string[],
  agentMap: Record<string, { emoji: string; name: string }>,
  _feishuAgentIds: string[],
  sessionsMap: Map<string, Record<string, unknown>>
): GroupChat[] {
  const groupAgents: Record<string, { agents: Set<string>; channel: string }> = {};

  for (const agentId of agentIds) {
    try {
      const sessions = sessionsMap.get(agentId);
      if (!sessions) continue;

      for (const key of Object.keys(sessions)) {
        const feishuGroup = key.match(/^agent:[^:]+:feishu:group:(.+)$/);
        const discordGroup = key.match(/^agent:[^:]+:discord:channel:(.+)$/);
        const telegramGroup = key.match(/^agent:[^:]+:telegram:group:(.+)$/);
        const whatsappGroup = key.match(/^agent:[^:]+:whatsapp:group:(.+)$/);

        if (feishuGroup) {
          const gid = `feishu:${feishuGroup[1]}`;
          if (!groupAgents[gid]) groupAgents[gid] = { agents: new Set(), channel: 'feishu' };
          groupAgents[gid].agents.add(agentId);
        }
        if (discordGroup) {
          const gid = `discord:${discordGroup[1]}`;
          if (!groupAgents[gid]) groupAgents[gid] = { agents: new Set(), channel: 'discord' };
          groupAgents[gid].agents.add(agentId);
        }
        if (telegramGroup) {
          const gid = `telegram:${telegramGroup[1]}`;
          if (!groupAgents[gid]) groupAgents[gid] = { agents: new Set(), channel: 'telegram' };
          groupAgents[gid].agents.add(agentId);
        }
        if (whatsappGroup) {
          const gid = `whatsapp:${whatsappGroup[1]}`;
          if (!groupAgents[gid]) groupAgents[gid] = { agents: new Set(), channel: 'whatsapp' };
          groupAgents[gid].agents.add(agentId);
        }
      }
    } catch {
      // Ignore errors for individual agents
    }
  }

  return Object.entries(groupAgents)
    .filter(([, v]) => v.agents.size > 0)
    .map(([groupId, v]) => ({
      groupId,
      channel: v.channel,
      agents: Array.from(v.agents).map((id) => ({
        id,
        emoji: agentMap[id]?.emoji || '🤖',
        name: agentMap[id]?.name || id,
      })),
    }));
}

function getFeishuUserOpenIds(
  agentIds: string[],
  sessionsMap: Map<string, Record<string, unknown>>
): Record<string, string> {
  const map: Record<string, string> = {};

  for (const agentId of agentIds) {
    try {
      const sessions = sessionsMap.get(agentId);
      if (!sessions) continue;

      let best: { openId: string; updatedAt: number } | null = null;

      for (const [key, val] of Object.entries(sessions)) {
        const m = key.match(/^agent:[^:]+:feishu:direct:(ou_[a-f0-9]+)$/);
        if (m) {
          const updatedAt = (val as { updatedAt?: number }).updatedAt || 0;
          if (!best || updatedAt > best.updatedAt) {
            best = { openId: m[1], updatedAt };
          }
        }
      }

      if (best) map[agentId] = best.openId;
    } catch {
      // Ignore errors
    }
  }

  return map;
}

function getChannelDirectPeerIds(
  agentIds: string[],
  sessionsMap: Map<string, Record<string, unknown>>,
  channel: string
): Record<string, string> {
  const map: Record<string, string> = {};
  const pattern = new RegExp(`^agent:[^:]+:${channel}:direct:(.+)$`);

  for (const agentId of agentIds) {
    try {
      const sessions = sessionsMap.get(agentId);
      if (!sessions) continue;

      let best: { peerId: string; updatedAt: number } | null = null;

      for (const [key, val] of Object.entries(sessions)) {
        const m = key.match(pattern);
        if (m) {
          const updatedAt = (val as { updatedAt?: number }).updatedAt || 0;
          if (!best || updatedAt > best.updatedAt) {
            best = { peerId: m[1], updatedAt };
          }
        }
      }

      if (best) map[agentId] = best.peerId;
    } catch {
      // Ignore errors
    }
  }

  return map;
}

function readIdentityName(agentId: string, agentDir?: string, workspace?: string): string | null {
  const candidates = [
    agentDir ? path.join(agentDir, 'IDENTITY.md') : null,
    workspace ? path.join(workspace, 'IDENTITY.md') : null,
    path.join(OPENCLAW_DIR, `agents/${agentId}/agent/IDENTITY.md`),
    path.join(OPENCLAW_DIR, `workspace-${agentId}/IDENTITY.md`),
    agentId === 'main' ? path.join(OPENCLAW_DIR, 'workspace/IDENTITY.md') : null,
  ].filter(Boolean) as string[];

  for (const p of candidates) {
    try {
      const content = fs.readFileSync(p, 'utf-8');
      const match = content.match(/\*\*Name:\*\*\s*(.+)/);
      if (match) {
        const name = match[1].trim();
        if (name && !name.startsWith('_') && !name.startsWith('(')) return name;
      }
    } catch {
      // Ignore read errors
    }
  }

  return null;
}

const normalizeModelRef = (value: any, fallback: string): string => {
  const pick = (v: any): string | null => {
    if (typeof v === 'string') {
      const s = v.trim();
      return s.length > 0 ? s : null;
    }
    return null;
  };

  const direct = pick(value);
  if (direct) return direct;

  if (value && typeof value === 'object') {
    const primary = pick(value.primary);
    if (primary) return primary;
    const def = pick(value.default);
    if (def) return def;
  }

  const fb = pick(fallback);
  return fb || 'unknown';
};

export async function handleConfigRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  _ctx: HostApiContext
): Promise<boolean> {
  if (url.pathname !== '/api/config') {
    return false;
  }

  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return true;
  }

  // Check cache
  if (configCache && Date.now() - configCache.ts < CACHE_TTL_MS) {
    sendJson(res, 200, configCache.data);
    return true;
  }
  console.log('CONFIG_FILE', CONFIG_FILE);

  try {
    const config = await readOpenClawConfigFile();

    const defaults = config.agents?.defaults || {};
    console.log('defaults', defaults);
    const defaultModel =
      typeof defaults.model === 'string' ? defaults.model : defaults.model?.primary || 'unknown';
    const fallbacks = typeof defaults.model === 'object' ? defaults.model?.fallbacks || [] : [];

    let agentList: {
      id: string;
      name?: string;
      model?: string;
      agentDir?: string;
      workspace?: string;
      identity?: { emoji?: string };
    }[] = config.agents?.list || [];
    const bindings = config.bindings || [];
    const channels = config.channels || {};
    const feishuAccounts = channels.feishu?.accounts || {};

    // Auto-discover agents from ~/.openclaw/agents/ when agents.list is empty
    if (agentList.length === 0) {
      try {
        const agentsDir = path.join(OPENCLAW_DIR, 'agents');
        const dirs = fs.readdirSync(agentsDir, { withFileTypes: true });
        agentList = dirs
          .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
          .map((d) => ({ id: d.name }));
      } catch {
        // Ignore errors
      }

      if (agentList.length === 0) {
        agentList = [{ id: 'main' }];
      }
    }

    // Pre-load all sessions.json files
    const agentIds = agentList.map((a) => a.id);
    const sessionsMap = new Map<string, Record<string, unknown>>();

    for (const agentId of agentIds) {
      try {
        const sessionsPath = path.join(OPENCLAW_DIR, `agents/${agentId}/sessions/sessions.json`);
        const rawSessions = fs.readFileSync(sessionsPath, 'utf-8');
        sessionsMap.set(agentId, JSON.parse(rawSessions));
      } catch {
        // Ignore errors - agent might not have sessions
      }
    }

    // Get feishu user open IDs
    const feishuUserOpenIds = getFeishuUserOpenIds(agentIds, sessionsMap);

    const enabledChannelNames: string[] = Object.entries(channels)
      .filter(
        ([, cfg]) =>
          cfg && typeof cfg === 'object' && (cfg as { enabled?: boolean }).enabled !== false
      )
      .map(([channelName]) => channelName);

    const boundChannelNames: string[] = Array.from(
      new Set(
        bindings
          .map((b: { match?: { channel?: string } }) => b.match?.channel)
          .filter((v: any): v is string => typeof v === 'string' && v.length > 0)
      )
    );

    const discoverChannelNames: string[] = Array.from(
      new Set([...enabledChannelNames, ...boundChannelNames])
    );

    const directPeerIdsByChannel: Record<string, Record<string, string>> = {};
    for (const channelName of discoverChannelNames) {
      if (channelName === 'feishu') continue;
      directPeerIdsByChannel[channelName] = getChannelDirectPeerIds(
        agentIds,
        sessionsMap,
        channelName
      );
    }

    const discordDmAllowFrom = channels.discord?.dm?.allowFrom || [];

    // Build agent details
    const agents = agentList.map((agent) => {
      const id = agent.id;
      const identityName = readIdentityName(id, agent.agentDir, agent.workspace);
      const name = identityName || agent.name || id;
      const emoji = agent.identity?.emoji || '🤖';
      const model = normalizeModelRef(agent.model, defaultModel);
      const platforms: {
        name: string;
        accountId?: string;
        appId?: string;
        botOpenId?: string;
        botUserId?: string;
      }[] = [];

      const addPlatform = (platform: {
        name: string;
        accountId?: string;
        appId?: string;
        botOpenId?: string;
        botUserId?: string;
      }) => {
        if (!platform?.name) return;
        const exists = platforms.some(
          (p) => p.name === platform.name && (p.accountId || '') === (platform.accountId || '')
        );
        if (!exists) platforms.push(platform);
      };

      // Check feishu binding
      const feishuBinding = bindings.find(
        (b: { agentId?: string; match?: { channel?: string } }) =>
          b.agentId === id && b.match?.channel === 'feishu'
      );

      if (feishuBinding) {
        const accountId = feishuBinding.match?.accountId || id;
        const acc = feishuAccounts[accountId];
        const appId = acc?.appId;
        const userOpenId = feishuUserOpenIds[id] || null;
        addPlatform({
          name: 'feishu',
          accountId,
          appId,
          ...(userOpenId && { botOpenId: userOpenId }),
        });
      }

      // If no explicit binding, check if there's a feishu account matching this agent id
      if (!feishuBinding && feishuAccounts[id]) {
        const acc = feishuAccounts[id];
        const appId = acc?.appId;
        const userOpenId = feishuUserOpenIds[id] || null;
        addPlatform({
          name: 'feishu',
          accountId: id,
          appId,
          ...(userOpenId && { botOpenId: userOpenId }),
        });
      }

      // Main agent: default bind all unexplicitly bound channels
      if (id === 'main') {
        const hasFeishu = platforms.some((p) => p.name === 'feishu');
        if (!hasFeishu && channels.feishu && channels.feishu.enabled !== false) {
          const acc = feishuAccounts['main'];
          const appId = acc?.appId || channels.feishu?.appId;
          const userOpenId = feishuUserOpenIds['main'] || null;
          addPlatform({
            name: 'feishu',
            accountId: 'main',
            appId,
            ...(userOpenId && { botOpenId: userOpenId }),
          });
        }

        // Main agent shows all enabled channels (feishu already handled)
        for (const channelName of enabledChannelNames) {
          if (channelName === 'feishu') continue;
          const botUserId =
            directPeerIdsByChannel[channelName]?.[id] ||
            (channelName === 'discord' ? discordDmAllowFrom[0] || null : null);
          addPlatform({ name: channelName, ...(botUserId && { botUserId }) });
        }
      }

      // Non-main agents: show explicit bindings
      if (id !== 'main') {
        const seenBindingChannels = new Set<string>();
        for (const binding of bindings) {
          if (binding?.agentId !== id) continue;
          const channelName = binding?.match?.channel;
          if (!channelName || channelName === 'feishu') continue;
          if (seenBindingChannels.has(channelName)) continue;
          seenBindingChannels.add(channelName);
          const botUserId = directPeerIdsByChannel[channelName]?.[id] || null;
          const accountId =
            typeof binding?.match?.accountId === 'string' ? binding.match.accountId : undefined;
          addPlatform({
            name: channelName,
            ...(accountId && { accountId }),
            ...(botUserId && { botUserId }),
          });
        }
      }

      return { id, name, emoji, model, platforms };
    });

    // Add session status to each agent
    const agentsWithStatus = agents.map((agent) => ({
      ...agent,
      session: getAgentSessionStatus(agent.id),
    }));

    // Build agent map for group chats
    const agentMap: Record<string, { emoji: string; name: string }> = {};
    for (const a of agentsWithStatus) {
      agentMap[a.id] = { emoji: a.emoji, name: a.name };
    }

    // Get group chats
    const feishuAgentIds = agentsWithStatus
      .filter((a) => a.platforms.some((p) => p.name === 'feishu'))
      .map((a) => a.id);
    const groupChats = getGroupChats(agentIds, agentMap, feishuAgentIds, sessionsMap);

    // Get auth provider IDs
    const authProviderIds = new Set<string>();
    if (config.auth?.profiles) {
      for (const profileKey of Object.keys(config.auth.profiles)) {
        const profile = config.auth.profiles[profileKey];
        const providerId = profile?.provider || profileKey.split(':')[0];
        if (providerId) authProviderIds.add(providerId);
      }
    }

    // Extract model providers
    let providers = Object.entries(config.models?.providers || {}).map(
      ([providerId, provider]: [string, unknown]) => {
        const providerData = provider as {
          models?: Array<{
            id: string;
            name?: string;
            contextWindow?: number;
            maxTokens?: number;
            reasoning?: boolean;
            input?: number;
          }>;
        };
        const models = (providerData.models || []).map((m) => ({
          id: m.id,
          name: m.name || m.id,
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          reasoning: m.reasoning,
          input: m.input,
        }));

        const usedBy = agentsWithStatus
          .filter((a) => typeof a.model === 'string' && a.model.startsWith(`${providerId}/`))
          .map((a) => ({ id: a.id, emoji: a.emoji, name: a.name }));

        return {
          id: providerId,
          api: (provider as { api?: string }).api,
          accessMode: authProviderIds.has(providerId) ? 'auth' : 'api_key',
          models,
          usedBy,
        };
      }
    );

    // Merge auth.profiles + agents/defaults inferred provider/model
    const providerModels: Record<string, { id: string; name?: string }[]> = {};

    const ensureProvider = (providerId: string) => {
      if (providerId && !providerModels[providerId]) {
        providerModels[providerId] = [];
      }
    };

    const addModelRef = (modelKey?: string, alias?: string) => {
      if (!modelKey || typeof modelKey !== 'string') return;
      const slashIdx = modelKey.indexOf('/');
      if (slashIdx <= 0 || slashIdx >= modelKey.length - 1) return;
      const providerId = modelKey.slice(0, slashIdx);
      const modelId = modelKey.slice(slashIdx + 1);
      ensureProvider(providerId);
      if (!providerModels[providerId].some((m) => m.id === modelId)) {
        providerModels[providerId].push({ id: modelId, ...(alias && { name: alias }) });
      }
    };

    // Extract provider names from auth.profiles
    for (const providerId of authProviderIds) {
      ensureProvider(providerId);
    }

    // Extract model list from agents.defaults.models
    const defaultsModels = config.agents?.defaults?.models || {};
    for (const modelKey of Object.keys(defaultsModels)) {
      const alias = (defaultsModels[modelKey] as { alias?: string })?.alias;
      addModelRef(modelKey, alias);
    }

    // From main model and fallback models
    addModelRef(defaultModel);
    for (const fallback of fallbacks) {
      addModelRef(fallback);
    }

    // From each agent's current model
    for (const agent of agentsWithStatus) {
      addModelRef(agent.model);
    }

    for (const [providerId, inferredModels] of Object.entries(providerModels)) {
      let target = providers.find((p) => p.id === providerId);
      if (!target) {
        const usedBy = agentsWithStatus
          .filter((a) => typeof a.model === 'string' && a.model.startsWith(`${providerId}/`))
          .map((a) => ({ id: a.id, emoji: a.emoji, name: a.name }));
        target = {
          id: providerId,
          api: undefined,
          accessMode: authProviderIds.has(providerId) ? 'auth' : 'api_key',
          models: [],
          usedBy,
        };
        providers.push(target);
      }

      target.accessMode = authProviderIds.has(providerId) ? 'auth' : target.accessMode || 'api_key';

      for (const m of inferredModels) {
        const exists = target.models.find((x) => x.id === m.id);
        if (!exists) {
          target.models.push({
            id: m.id,
            name: m.name || m.id,
            contextWindow: undefined,
            maxTokens: undefined,
            reasoning: undefined,
            input: undefined,
          });
        } else if (!exists.name) {
          exists.name = m.name || exists.id;
        }
      }
    }

    const data = {
      agents: agentsWithStatus,
      providers,
      defaults: { model: defaultModel, fallbacks },
      gateway: {
        port: config.gateway?.port || 18789,
        token: config.gateway?.auth?.token || '',
        host: config.gateway?.host || config.gateway?.hostname || '',
      },
      groupChats,
    };

    configCache = { data, ts: Date.now() };
    sendJson(res, 200, data);
    return true;
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    sendJson(res, 500, { error: errorMessage });
    return true;
  }
}
