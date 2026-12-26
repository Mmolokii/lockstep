# 0011. Store the file tree as nodes with a deleted flag, and resolve conflicts when reading it

- **Status:** Accepted
- **Date:** 2026-12-26
- **Milestone:** M6a (#83; built in #84 and #85)

## Context

A project's files and folders live in one Y.Doc, the tree document ([ADR 0005](0005-one-ydoc-per-file-plus-tree-doc.md)). Several people can change it at once, or while offline. One renames a file as another deletes it, or two people move folders into each other.

Yjs guarantees that everyone ends up with the same data. It doesn't guarantee that the data is a sensible tree. We need rules that give everyone the same tree, never lose a file silently, and can be tested.

A file's text is in its own document, keyed by file ID. Nothing here can damage it.

## Options considered

I tried each layout with two Yjs 13.6.33 documents that were edited apart and then merged.

| Layout | Rename + rename | Rename + move | Rename + delete |
|---|---|---|---|
| A. Path → metadata | **The file appears twice** | Same problem | Same problem |
| B. ID → one plain record | One wins | **One change is lost** | The rename undoes the delete |
| C. ID → nested `Y.Map`, delete removes the key | One wins | Both apply | Deleted, and the rename is lost |
| **D. ID → nested `Y.Map`, delete sets a flag** | One wins | Both apply | Deleted, and the new name is kept for a restore |

- **A** is what BUILD_PROMPT §5.6 sketched. A rename there is a delete plus an insert, so two renames make two entries.
- **C** is close, but a deleted entry is gone from the tree, so there's nothing to restore.
- **D** never removes an entry, so the tree document grows with every file ever created. An entry is small, and deleting the project removes everything.

## Decision

**Option D.** The tree document has a `Y.Map` called `nodes`, from node ID (a UUID) to a nested `Y.Map`:

| Field | Meaning |
|---|---|
| `name` | The file or folder's own name, not a path |
| `parent` | The folder's ID, or `null` at the top level |
| `dir` | Whether it's a folder. Never changes |
| `deleted` | `true` once deleted. Restoring removes it |

**What people see is worked out from that data by one pure function.** Every client runs the same function on the same data, so everyone sees the same tree. Clients never write "repairs" back. Two clients repairing the same problem at once would create a new conflict.

### The rules

1. **Delete beats rename and move.** *Ana renames `a.ts` to `b.ts` while Ben deletes it.* It's deleted. If someone restores it, it's called `b.ts`.
2. **A rename and a move both apply.** *Ana renames `a.ts` to `b.ts` while Ben moves it to `src`.* It becomes `src/b.ts`.
3. **Two renames, or two moves: one wins, the same one for everybody.** Yjs picks it by client ID, not by time, so the UI must not promise that the latest change wins.
4. **Deleting a folder deletes everything the person could see in it.** Something added at the same moment by someone else survives, and moves up to the nearest folder that still exists. *Ana deletes `src` while Ben creates `src/new.ts`.* `new.ts` appears at the top level.
5. **A loop of folders is cut at the lowest node ID, which moves to the top level.** *Ana moves `lib` into `src` while Ben moves `src` into `lib`.* One of them moves to the top level, with the other inside it.
6. **Same name in one folder: the lowest node ID keeps it, and the others show a number.** *Ana and Ben both create `a.ts`.* The folder shows `a.ts` and `a (2).ts`. Names are compared ignoring case and Unicode form, because a project exported to macOS or Windows would otherwise lose a file. The number is only displayed: the stored name doesn't change.

A person's own actions are checked first. The UI refuses to move a folder into itself or to use a name already taken. The rules are for changes that each looked fine on their own.

**Editing a file while someone deletes it:** the edits are saved in the file's own document. The editor should say the file was deleted and offer to restore it.

## Consequences

- #84 validates names before writing them. The function must also cope with invalid entries, because an editor can send any update and the server doesn't read the tree.
- **#85's property test checks four things:** all clients see the same tree; every file that isn't deleted appears exactly once; no two paths are equal; no loops.
- I ran a throwaway version of that test: 5,000 random sessions with three people. All four held. 87 sessions ended with a folder loop in the data, 3,323 with an item in a deleted folder, and 4,923 with a numbered name.
- A numbered name can change when the other file is renamed or deleted. Links and open tabs must use the ID, not the path.
- Deleting a file doesn't erase its text. Permanent erasure comes with deleting the project (#79).
- **How we'd know this was wrong:** people are surprised by files moving to the top level, or by deletes winning over their renames, in feedback sessions.
