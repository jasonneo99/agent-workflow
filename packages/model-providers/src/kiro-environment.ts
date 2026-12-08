import { codexCliChildEnvironment } from './codex-cli-environment.js';

/** Saved-login locations and platform essentials only. This does not grant
 * filesystem isolation or turn a saved login into a task-scoped credential. */
export function kiroChildEnvironment(parent: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const environment = codexCliChildEnvironment(parent, platform);
  delete environment.CODEX_HOME;
  for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'] as const) {
    const value = parent[key] ?? (platform === 'win32'
      ? Object.entries(parent).find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1]
      : undefined);
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}
