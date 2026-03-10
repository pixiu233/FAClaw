/**
 * Bots Page
 * Display and manage AI agents/bots
 */
import { AgentCard, type AgentCardAgent } from '@/components/bots/agent-card';
import { LoadingSpinner } from '@/components/common/LoadingSpinner';
import { Button } from '@/components/ui/button';
import { type Agent, useBotsStore } from '@/stores/bots';
import { useGatewayStore } from '@/stores/gateway';
import { AlertCircle, Bot, RefreshCw } from 'lucide-react';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

export function Bots() {
  const { t } = useTranslation('bots');
  const gatewayStatus = useGatewayStore((state) => state.status);
  const isGatewayRunning = gatewayStatus.state === 'running';
  const gatewayPort = gatewayStatus.port || 18789;

  const { agents, loading, error, fetchAgents } = useBotsStore();

  useEffect(() => {
    fetchAgents();
  }, [fetchAgents]);

  const agentCardT = (key: string) => {
    const dict: Record<string, string> = {
      'agent.openChat': '打开聊天',
      'agent.model': '模型',
      'agent.platform': '平台',
      'agent.sessionCount': '会话数',
      'agent.messageCount': '消息数',
      'agent.tokenUsage': 'Token 用量',
      'agent.totalTokenTip': '总 Token',
      'agent.lastActive': '最近活跃',
      'agent.todayAvgResponse': '今日平均响应',
      'agent.todayAvgResponseTip': '今日平均响应时延',
      'agent.stats': '统计',
      'agent.status.working': '工作中',
      'agent.status.online': '在线',
      'agent.status.idle': '空闲',
      'agent.status.offline': '离线',
      'common.justNow': '刚刚',
      'common.minutesAgo': '分钟前',
      'common.hoursAgo': '小时前',
      'common.daysAgo': '天前',
    };

    if (dict[key]) return dict[key];
    // 兜底：尝试从 bots 命名空间取值，否则返回 key 本身
    return t(key, key);
  };

  const toAgentCardAgent = (agent: Agent): AgentCardAgent => ({
    id: agent.id,
    name: agent.name,
    emoji: agent.emoji,
    model: agent.model,
    platforms: agent.platforms || [],
    session: agent.session
      ? {
        lastActive: agent.session.lastActive ?? null,
        totalTokens: agent.session.totalTokens ?? 0,
        contextTokens: 0,
        sessionCount: agent.session.sessionCount ?? 0,
        todayAvgResponseMs: agent.session.todayAvgResponseMs ?? 0,
        messageCount: agent.session.messageCount ?? 0,
        weeklyResponseMs: agent.session.weeklyResponseMs ?? [],
        weeklyTokens: agent.session.weeklyTokens ?? [],
      }
      : undefined,
  });

  if (loading) {
    return (
      <div className="flex flex-col -m-6 dark:bg-background min-h-[calc(100vh-2.5rem)] items-center justify-center">
        <LoadingSpinner size="lg" />
      </div>
    );
  }

  return (
    <div className="flex flex-col -m-6 dark:bg-background h-[calc(100vh-2.5rem)] overflow-hidden">
      <div className="w-full max-w-5xl mx-auto flex flex-col h-full p-10 pt-16">
        {/* Header */}
        <div className="flex flex-col md:flex-row md:items-start justify-between mb-12 shrink-0 gap-4">
          <div>
            <h1 className="text-5xl md:text-6xl font-serif text-foreground mb-3 font-normal tracking-tight" style={{ fontFamily: 'Georgia, Cambria, "Times New Roman", Times, serif' }}>
              {t('title', 'Bots')}
            </h1>
            <p className="text-[17px] text-foreground/80 font-medium">
              {t('subtitle', 'View and manage your AI agents')}
            </p>
          </div>

          <div className="flex items-center gap-3 md:mt-2">
            <Button
              variant="outline"
              onClick={() => void fetchAgents()}
              className="h-9 text-[13px] font-medium rounded-full px-4 border-black/10 dark:border-white/10 bg-transparent hover:bg-black/5 dark:hover:bg-white/5 shadow-none text-foreground/80 hover:text-foreground transition-colors"
            >
              <RefreshCw className="h-3.5 w-3.5 mr-2" />
              {t('refresh', 'Refresh')}
            </Button>
          </div>
        </div>

        {/* Content Area */}
        <div className="flex-1 overflow-y-auto pr-2 pb-10 min-h-0 -mr-2">
          {/* Gateway Warning */}
          {!isGatewayRunning && (
            <div className="mb-8 p-4 rounded-xl border border-yellow-500/50 bg-yellow-500/10 flex items-center gap-3">
              <AlertCircle className="h-5 w-5 text-yellow-600 dark:text-yellow-400" />
              <span className="text-yellow-700 dark:text-yellow-400 text-sm font-medium">
                {t('gatewayWarning', 'Gateway is not running. Some features may not work.')}
              </span>
            </div>
          )}

          {/* Error Display */}
          {error && (
            <div className="mb-8 p-4 rounded-xl border border-destructive/50 bg-destructive/10 flex items-center gap-3">
              <AlertCircle className="h-5 w-5 text-destructive" />
              <span className="text-destructive text-sm font-medium">
                {error}
              </span>
            </div>
          )}

          {/* Agents List */}
          {agents.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
              {agents.map((agent) => (
                <AgentCard
                  key={agent.id}
                  agent={toAgentCardAgent(agent)}
                  gatewayPort={gatewayPort}
                  t={agentCardT}
                  agentState={gatewayStatus.state}
                />
              ))}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-20 text-center">
              <div className="h-16 w-16 rounded-full bg-black/5 dark:bg-white/5 flex items-center justify-center mb-4">
                <Bot className="h-8 w-8 text-muted-foreground/50" />
              </div>
              <h3 className="text-lg font-semibold text-foreground mb-2">
                {t('noBotsTitle', 'No Bots Found')}
              </h3>
              <p className="text-[14px] text-muted-foreground max-w-md">
                {t('noBotsDesc', 'You haven\'t created any AI agents yet. Agents will appear here once configured.')}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default Bots;
