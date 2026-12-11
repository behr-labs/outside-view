// Pure logic for the commit message scan: which lines of a message file can reach the commit. No I/O, so it
// can be unit tested.
//
// Git drops comment lines from a message only in cleanup mode "strip". That is its default only when it
// opened the editor, and the file then also holds git's own commented notes (the branch, untracked and
// unstaged paths, sometimes the author), which are no part of the commit. Without the editor (-m, -F, -C,
// --no-edit) the default mode keeps comment lines, and so do the modes "whitespace", "verbatim" and
// "scissors".
//
// Rules: with no editor every line is scanned, whatever the mode, because git's notes are not in the file
// then. After an edit, comment lines are left out only when the configured mode is unset, "default" or
// "strip" and the comment string is known. A scissors line never ends the scan: git cuts there only in some
// modes, and in the others the text below it is committed.
//
// Limit: a hook cannot see a --cleanup option given on the command line, so after an edit the configured
// mode is taken to be the one in effect. A comment line kept that way is not seen here. The scan before a
// push (check-neutral.ts --push) reads the commits as git stored them and has no such gap.

export interface MessageOrigin {
  /** GIT_EDITOR as the hook sees it. Git sets it to ":" for the hook when it opened no editor. */
  readonly gitEditor: string | undefined;
  /** commit.cleanup in git's config, or undefined when it is not set. */
  readonly cleanup: string | undefined;
  /** The core.commentChar or core.commentString in effect, or undefined when neither is set. */
  readonly commentString: string | undefined;
}

const DEFAULT_COMMENT_STRING = "#";

/** The start of the lines git drops, or undefined when it keeps every line or the start is not known. */
function droppedLinePrefix(origin: MessageOrigin): string | undefined {
  if (origin.gitEditor === ":") {
    return undefined;
  }
  if (origin.cleanup !== undefined && origin.cleanup !== "default" && origin.cleanup !== "strip") {
    return undefined;
  }
  const comment = origin.commentString ?? DEFAULT_COMMENT_STRING;
  // With "auto" git picks the character for each message, so it is not known here. Git refuses an empty one.
  if (comment === "" || comment.toLowerCase() === "auto") {
    return undefined;
  }
  return comment;
}

/** Returns the text of a commit message file without the lines git is known to drop. */
export function committedLines(text: string, origin: MessageOrigin): string {
  const prefix = droppedLinePrefix(origin);
  if (prefix === undefined) {
    return text;
  }
  return text
    .split("\n")
    .filter((line) => !line.startsWith(prefix))
    .join("\n");
}
