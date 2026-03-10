/**
 * Bots State Store
 * Manages AI agents/bots state
 */
import { hostApiFetch } from '@/lib/host-api';
import { create } from 'zustand';

export type AgentStatus = 'active' | 'inactive' | 'unknown';

export interface Agent {
  id: string;
  name: string;
  emoji: string;
  model: string;
  status?: AgentStatus;
  platforms: {
    name: string;
    accountId?: string;
    appId?: string;
    botOpenId?: string;
    botUserId?: string;
  }[];
  session: {
    lastActive: number | null;
    totalTokens: number;
    sessionCount: number;
    messageCount: number;
    todayAvgResponseMs: number;
    weeklyResponseMs: number[];
    weeklyTokens: number[];
  };
}

interface BotsState {
  agents: Agent[];
  loading: boolean;
  error: string | null;

  // Actions
  fetchAgents: () => Promise<void>;
  setAgents: (agents: Agent[]) => void;
  clearError: () => void;
}

export const useBotsStore = create<BotsState>((set) => ({
  agents: [],
  loading: false,
  error: null,

  fetchAgents: async () => {
    set({ loading: true, error: null });
    try {
      const result = await hostApiFetch<{
        success?: boolean;
        agents?: Agent[];
        error?: string;
      }>('/api/config');

      if (result?.success === false) {
        set({ error: result.error || 'Failed to fetch config', loading: false });
        return;
      }

      const agents = Array.isArray(result?.agents) ? result.agents : result?.agents || [];
      set({ agents, loading: false });
    } catch (err) {
      set({ error: String(err), loading: false });
    }
  },

  setAgents: (agents) => set({ agents }),
  clearError: () => set({ error: null }),
}));
