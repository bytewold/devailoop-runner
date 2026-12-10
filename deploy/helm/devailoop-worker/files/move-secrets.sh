# Moves the GitHub App's folder and the worker's credential folder off the data volume, which session pods mount parts of,
# into the secrets volume, which only the worker pod mounts (templates/statefulset.yaml, init container "move-secrets").
# The StatefulSet runs this with `sh -c`, and apps/runner/test/move-secrets.test.ts runs it against temporary folders.
#
# It moves files only until it has finished cleanly once: it then writes the marker <secrets>/.moved-from-data (in the claim's
# root, which session pods cannot reach). The worker no longer looks in the old folders, so a file found there later was put there
# by something else, and importing it would let a taken-over runner choose the worker's credential or key. With the marker present
# it moves nothing, and logs each entry left in the old folders as not used. For each folder (github-app, worker-credential):
#   - a source that is not a real folder (a symlink, say) is refused, and never followed;
#   - an entry that is not a plain file with one link is refused and left where it is;
#   - a file is copied (cp -P), checked (a plain file, equal to the original), synced, and only then is the original deleted;
#   - when the secrets volume already holds other files, or a different file of the same name, the data volume's copy is kept
#     in <folder>/superseded-<time>/ of the secrets volume, and nothing is overwritten.
# The marker is written after any run that exits with 0, also one with nothing to move or with refused entries.
# It exits with 1 (the pod stays in Init:Error and its log says why) only when a copy or check fails or the target cannot be
# written; the original is never deleted then. Refused and superseded files do not stop the worker. It logs paths, never contents.
DATA="${DATA_DIR:-/data}"
SECRETS="${SECRETS_DIR:-/secrets}"
FOLDERS="github-app worker-credential"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
STATUS=0
umask 077

log() { echo "move-secrets: $*"; }
failed() { log "failed: $*"; STATUS=1; }
refused() { log "refused $1: $2; it is still on the data volume, which session pods mount: inspect it, then delete it."; }

# True when the path is a plain file, not a link, with one hard link only.
plain() { [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %h "$1")" = 1 ]; }

# Copies $1 to $2 without following links, and checks the copy. The copy appears under its name only when it is right.
copy() {
  mkdir -p "$(dirname "$2")" && chmod 700 "$(dirname "$2")" || return 1
  rm -f "$2.moving"
  cp -P "$1" "$2.moving" || return 1
  if [ ! -f "$2.moving" ] || [ -L "$2.moving" ] || ! cmp -s "$1" "$2.moving"; then rm -f "$2.moving"; return 1; fi
  chmod 600 "$2.moving" && sync && mv -f "$2.moving" "$2"
}

# Runs in a subshell of its own (see the loop below), so that its cd does not leak and its early exits are the folder's result.
move_folder() {
  name="$1"
  source="$DATA/$name"
  target="$SECRETS/$name"
  mkdir -p "$target" && chmod 700 "$target" || { failed "cannot write $target"; exit "$STATUS"; }
  if [ -L "$source" ]; then refused "$source" "it is a symlink"; exit "$STATUS"; fi
  [ -e "$source" ] || exit "$STATUS"
  if [ ! -d "$source" ]; then refused "$source" "it is not a folder"; exit "$STATUS"; fi
  # Session pods may still run, and could swap the folder for a symlink to the secrets volume after the checks above. From here on
  # the shell works in the folder it has entered, on relative names, so a swap cannot redirect it: it stays on the real folder's inode.
  cd -P -- "$source" || { failed "cannot enter $source"; exit "$STATUS"; }
  if [ "$(pwd -P)" != "$(cd -P -- "$DATA" && pwd -P)/$name" ]; then
    refused "$source" "it is not where the data volume's folder should be (it was swapped for a link)"
    exit "$STATUS"
  fi

  # A copy that a crash cut short is never a valid file: a finished one has been renamed.
  rm -f "$target"/*.moving "$target"/.[!.]*.moving

  # Does the secrets volume hold something the data volume's files do not explain? Then they are superseded, not moved.
  conflict=
  for entry in "$target"/* "$target"/.[!.]*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    base="${entry##*/}"
    case "$base" in superseded-*) continue ;; esac
    if [ ! -e "./$base" ] && [ ! -L "./$base" ]; then conflict=1; fi
  done
  for path in ./* ./.[!.]*; do
    [ -e "$path" ] || [ -L "$path" ] || continue
    base="${path#./}"
    if plain "$path" && [ -e "$target/$base" ] && ! cmp -s "$path" "$target/$base"; then conflict=1; fi
  done

  for pass in copy remove; do
    bad=
    for path in ./* ./.[!.]*; do
      [ -e "$path" ] || [ -L "$path" ] || continue
      base="${path#./}"
      shown="$source/$base"
      if ! plain "$path"; then
        [ "$pass" = copy ] && refused "$shown" "it is not a plain file with a single link"
        continue
      fi
      if [ -f "$target/$base" ] && [ ! -L "$target/$base" ] && cmp -s "$path" "$target/$base"; then
        destination="$target/$base"
      elif [ -n "$conflict" ]; then
        destination="$target/superseded-$STAMP/$base"
      else
        destination="$target/$base"
      fi
      if [ "$pass" = copy ]; then
        [ -f "$destination" ] && cmp -s "$path" "$destination" && continue
        if copy "$path" "$destination"; then
          if [ -n "$conflict" ]; then
            log "superseded $shown: the secrets volume already holds other files; kept as $destination, compare it with $target, then delete it"
          else
            log "moved $shown to $destination"
          fi
        else
          failed "could not copy $shown to $destination; the original is kept"
          bad=1
        fi
      else
        # The original is deleted only after a last check that it is still what was copied.
        if plain "$path" && cmp -s "$path" "$destination"; then rm -f "$path"; else failed "$shown changed after it was copied; it is kept"; fi
      fi
    done
    [ -n "$bad" ] && break
  done
  exit "$STATUS"
}

# Logs an entry of an old folder. The name was chosen by whoever wrote it, so control characters and newlines become "?".
leftover() {
  shown="$(printf '%s' "$1" | LC_ALL=C tr -c '[:print:]' '?')"
  log "left in the old folder: $shown; the worker does not use it. Inspect it, then delete it."
}

MARKER="$SECRETS/.moved-from-data"
if [ -e "$MARKER" ] || [ -L "$MARKER" ]; then
  for folder in $FOLDERS; do
    source="$DATA/$folder"
    if [ -L "$source" ] || [ ! -d "$source" ]; then
      [ -e "$source" ] || [ -L "$source" ] && leftover "$source"
      continue
    fi
    for path in "$source"/* "$source"/.[!.]*; do
      [ -e "$path" ] || [ -L "$path" ] || continue
      leftover "$path"
    done
  done
  exit 0
fi

for folder in $FOLDERS; do
  (move_folder "$folder")
  [ "$?" -eq 0 ] || STATUS=1
done
if [ "$STATUS" -eq 0 ]; then
  { : > "$MARKER" && sync; } || { failed "cannot write $MARKER"; STATUS=1; }
fi
exit "$STATUS"
