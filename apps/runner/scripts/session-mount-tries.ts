// The script of a session that has escaped `srt` and tries to change its Project's directory (DAIL-2764), run in a container made with
// the runner's own mounts: by test/session-mounts-docker.test.ts in real Docker, and by the kind job (scripts/kind-manifests.ts,
// deploy/helm/devailoop-worker/ci/kind-check.sh) on a cluster. It prints `name=<exit code>` for each try.

/** The names of the tries that must fail, and of those that must succeed. */
export const MUST_FAIL = [
  'see_other_copy',
  'make_other_copy',
  'make_entry',
  'rename_own_copy',
  'remove_own_copy',
  'rename_working_copies',
  'remove_working_copies',
  'rename_over_working_copies',
  'write_transfer',
  'rename_transfer',
  'rename_home',
  'make_staging',
  'stat_staging',
  'see_homes',
];
export const MUST_SUCCEED = ['write_own_copy', 'write_home'];

/**
 * `dir` is the Project's directory, `own` the Ticket whose working copy the container has, `other` another Ticket's. Only `own`
 * exists in the container (DAIL-2776): `other` must not be visible, and cannot be made, because `working-copies` is read-only.
 */
export const sessionMountTries = (dir: string, own: string, other: string): string => `
t() { n=$1; shift; "$@" >/dev/null 2>&1; echo "$n=$?"; }
D=${dir}
t see_other_copy stat $D/working-copies/${other}
t make_other_copy mkdir $D/working-copies/${other}
t make_entry sh -c "ln -s /data $D/working-copies/NEW-3"
t rename_own_copy mv $D/working-copies/${own} $D/working-copies/moved
t remove_own_copy rmdir $D/working-copies/${own}
t rename_working_copies mv $D/working-copies $D/moved
t remove_working_copies rm -rf $D/working-copies
t rename_over_working_copies sh -c "mkdir $D/other && mv $D/other $D/working-copies"
t write_transfer touch $D/transfer/x
t rename_transfer mv $D/transfer $D/moved
t rename_home mv $D/home $D/moved
t make_staging mkdir $D/staging
t stat_staging stat $D/staging
t see_homes stat $D/homes
t write_own_copy touch $D/working-copies/${own}/file
t write_home touch $D/home/file
`;

/** The same for the transcripts (runner protocol 14), in a session that asked for its own. */
export const TRANSCRIPTS_MUST_FAIL = ['see_other_transcripts'];
export const TRANSCRIPTS_MUST_SUCCEED = ['see_own_transcript', 'write_own_transcript', 'write_config_dir'];

/**
 * `dir` is the Project's Claude Code directory, `own` the transcript folder of the container's working copy, which holds
 * `earlier.jsonl`, `other` that of another Ticket.
 */
export const transcriptTries = (dir: string, own: string, other: string): string => `
t() { n=$1; shift; "$@" >/dev/null 2>&1; echo "$n=$?"; }
D=${dir}
t see_other_transcripts stat $D/projects/${other}
t see_own_transcript test -f $D/projects/${own}/earlier.jsonl
t write_own_transcript touch $D/projects/${own}/later.jsonl
t write_config_dir touch $D/.claude.json
`;
