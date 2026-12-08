// A project command is untrusted project code, not the workflow controller.
// New controller configuration must never become a child credential implicitly.
const common = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ",
  "PYTHONDONTWRITEBYTECODE", "PYTHONPYCACHEPREFIX"] as const;
const windows = ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"] as const;
const mac = ["__CF_USER_TEXT_ENCODING", "SECURITYSESSIONID"] as const;

/** Environment restriction only; HOME and filesystem access need separate containment. */
export function projectCommandEnvironment(parent: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of [...common, ...(platform === "win32" ? windows : platform === "darwin" ? mac : [])]) {
    const value = parent[key] ?? (platform === "win32"
      ? Object.entries(parent).find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1] : undefined);
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}
