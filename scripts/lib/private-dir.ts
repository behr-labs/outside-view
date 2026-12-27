// Where this machine keeps outside-view's private files: secrets.json (secret
// references), access.json (who may sign in), config.json (the USER_CONFIG
// settings) and terms.txt (the private-terms list). They sit outside the repo, so a worktree or a fresh
// clone finds them too, and they are never tracked here.
//
// The folder is $XDG_CONFIG_HOME/outside-view, or ~/.config/outside-view when
// XDG_CONFIG_HOME is unset. Pure, so it can be tested without a filesystem.

export function privateDir(env: Readonly<Record<string, string | undefined>>, home: string): string {
  const xdg = env.XDG_CONFIG_HOME?.trim() ?? "";
  const base = xdg !== "" ? xdg : `${home.replace(/\/+$/, "")}/.config`;
  return `${base.replace(/\/+$/, "")}/outside-view`;
}
