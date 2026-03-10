import os, { homedir } from 'os';
import path, { join } from 'path';

const home = os.homedir();

const OPENCLAW_DIR = join(homedir(), '.openclaw');
export const OPENCLAW_CONFIG_PATH = join(OPENCLAW_DIR, 'openclaw.json');
export const OPENCLAW_AGENTS_DIR = path.join(OPENCLAW_DIR, 'agents');

function uniquePaths(paths: Array<string | undefined>): string[] {
  return Array.from(
    new Set(paths.filter((value): value is string => Boolean(value && value.trim())))
  );
}
