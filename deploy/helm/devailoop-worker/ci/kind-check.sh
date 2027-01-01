#!/usr/bin/env bash
# Checks the runner's admission policy (templates/runner-policy.yaml) on a real cluster: what kubectl, as the runner's
# ServiceAccount, may and may not do. Run by .github/workflows/helm-kind.yml on a kind cluster, with the chart already
# installed as release `w` in namespace `devailoop` (see that workflow); can be run by hand against any such cluster.
# MANIFESTS is a directory made by apps/runner/scripts/kind-manifests.ts: the pods and Secret the runner really builds
# (admit-*.json must be admitted, refuse-*.json refused).
set -uo pipefail

ns=${NS:-devailoop}
release=${RELEASE:-w}
full="$release-devailoop-worker"
runner="system:serviceaccount:$ns:$full-runner"
session="$full-runner-session"
worker_pod="$full-0"
worker_secret="$full"
claim="data-$full-0"
manifests=${MANIFESTS:?set MANIFESTS to the directory made by apps/runner/scripts/kind-manifests.ts}

failed=0
pass() { echo "ok:   $1"; }
fail() { echo "FAIL: $1"; failed=1; }
as_runner() { kubectl --as="$runner" -n "$ns" "$@"; }

# The policy's messages (files/runner-policy.yaml): a refusal must give the one of the rule under test.
own_name_rule="only create, exec into, attach to and delete its own pods and Secrets"
secret_type_rule="the runner's Secrets are Opaque"
session_account_rule="a session pod runs as the session ServiceAccount"
host_rule="a pod may not use the host's network, process or IPC namespace"
privileged_rule="a container may not be privileged"
volume_rule="a pod's volumes are emptyDir, or the worker's data claim"
capability_rule="a container may not add capabilities"
mount_rule="a pod mounts only a subPath of the worker's volume"

# A pod as the runner makes it: its own name, the session ServiceAccount, no token, a volume it may have. It passes every rule,
# so that each variation below breaks only the rule it is meant to test (apps/runner/test/kind-check.test.ts checks that).
pod() { # name, then optional extra volume + mount (YAML fragments, indented as in the template below)
  local name=$1 volumes=${2:-"[{name: scratch, emptyDir: {}}]"} mounts=${3:-"[{name: scratch, mountPath: /scratch}]"}
  cat <<YAML
apiVersion: v1
kind: Pod
metadata: {name: $name}
spec:
  serviceAccountName: $session
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 1001}
  containers:
    - name: main
      image: registry.k8s.io/pause:3.10
      securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
      resources: {limits: {memory: 64Mi}}
      volumeMounts: $mounts
  volumes: $volumes
YAML
}

# The policy is enforced a moment after it is created: wait until a refused request is refused.
for _ in $(seq 1 30); do
  out=$(pod devailoop-session-0123456789ab "[{name: d, persistentVolumeClaim: {claimName: $claim}}]" "[{name: d, mountPath: /d}]" |
    as_runner create --dry-run=server -f - 2>&1)
  grep -q 'ValidatingAdmissionPolicy' <<<"$out" && break
  sleep 2
done

allowed() { # description, command's input on stdin, kubectl args
  local what=$1; shift
  if out=$(as_runner "$@" 2>&1); then pass "$what"; else fail "$what: $out"; fi
}
refused() { # description, the rule's message, kubectl args; refused by that rule (not just by RBAC, nor by an expression that failed)
  local what=$1 rule=$2; shift 2
  if out=$(as_runner "$@" 2>&1); then fail "$what was allowed: $out"
  elif grep -qE 'resulted in error|compilation (error|failed)|failed to configure|cost budget' <<<"$out"; then
    fail "$what was refused because the policy could not be evaluated: $out"
  elif ! grep -q 'ValidatingAdmissionPolicy' <<<"$out"; then fail "$what was refused, but not by the policy: $out"
  elif grep -qF -- "$rule" <<<"$out"; then pass "$what is refused by the policy"
  else fail "$what was refused by another rule than \"$rule\": $out"; fi
}
forbidden() { # description, kubectl args; refused by RBAC
  local what=$1; shift
  if out=$(as_runner "$@" 2>&1); then fail "$what was allowed: $out"
  elif grep -q 'forbidden' <<<"$out"; then pass "$what is forbidden"
  else fail "$what failed, but not as forbidden: $out"; fi
}

echo "== what the runner really makes is admitted (apps/runner/src/kubernetes/pod-spec.ts, dry-run)"
for file in "$manifests"/admit-*.json; do
  allowed "$(basename "$file" .json)" create --dry-run=server -f "$file"
done
# refuse-*.json mount the whole data volume.
for file in "$manifests"/refuse-*.json; do
  refused "$(basename "$file" .json)" "$mount_rule" create --dry-run=server -f "$file"
done
# Hand-written variations of an allowed pod.
allowed "a pod with a subPath of the data volume" create --dry-run=server -f <(pod devailoop-session-0123456789ab \
  "[{name: d, persistentVolumeClaim: {claimName: $claim}}]" "[{name: d, mountPath: /d, subPath: projects/p1/work}]")

echo "== positive controls: the runner may delete, exec into and attach to a pod of its own (the policy does not refuse everything)"
own=devailoop-session-aaaaaaaaaaaa
# It has a shell and keeps writing, so that exec and attach have something to show when they work.
own_pod() {
  pod $own | sed 's|image: registry.k8s.io/pause:3.10|image: busybox:1.37\n      command: [sh, -c, "while true; do echo devailoop-attached; sleep 1; done"]|'
}
allowed "the creation of a pod of its own" create -f <(own_pod)
if kubectl -n "$ns" wait --for=condition=Ready "pod/$own" --timeout=120s > /dev/null; then pass "its pod is running"; else fail "its pod did not run"; fi
# Both pass only on what the pod itself wrote, so they fail when the pod is not there or is not running.
out=$(timeout 30 kubectl --as="$runner" -n "$ns" exec "$own" -- echo devailoop-exec 2>&1)
if grep -qx 'devailoop-exec' <<<"$out"; then pass "exec into its own pod works"; else fail "exec into its own pod: $out"; fi
# The attach stays until `timeout` ends it.
out=$(timeout 15 kubectl --as="$runner" -n "$ns" attach "$own" --stdin=false 2>&1)
if grep -qx 'devailoop-attached' <<<"$out"; then pass "attach to its own pod works"; else fail "attach to its own pod: $out"; fi
allowed "the deletion of its pod" delete "pod/$own" --wait=false
allowed "the creation of a Secret of its own" create -f <(cat <<YAML
apiVersion: v1
kind: Secret
metadata: {name: devailoop-session-bbbbbbbbbbbb}
type: Opaque
stringData: {A: b}
YAML
)
allowed "the deletion of that Secret" delete secret devailoop-session-bbbbbbbbbbbb

echo "== what the runner must not read"
forbidden "get of the worker's Secret" get secret "$worker_secret"
forbidden "list of Secrets" get secrets
if [[ $(as_runner auth can-i get secrets 2>&1) == no ]]; then pass "auth can-i get secrets: no"; else fail "auth can-i get secrets"; fi
if [[ $(as_runner auth can-i list secrets 2>&1) == no ]]; then pass "auth can-i list secrets: no"; else fail "auth can-i list secrets"; fi

echo "== what the runner must not make"
refused "a pod that mounts the worker's Secret" "$volume_rule" create --dry-run=server -f <(pod devailoop-session-0123456789ab \
  "[{name: s, secret: {secretName: $worker_secret}}]" "[{name: s, mountPath: /s}]")
refused "a pod that mounts the data volume without a subPath" "$mount_rule" create --dry-run=server -f <(pod devailoop-session-0123456789ab \
  "[{name: d, persistentVolumeClaim: {claimName: $claim}}]" "[{name: d, mountPath: /d}]")
refused "a pod that mounts the data volume with a subPath outside the Projects" "$mount_rule" create --dry-run=server -f <(pod devailoop-session-0123456789ab \
  "[{name: d, persistentVolumeClaim: {claimName: $claim}}]" "[{name: d, mountPath: /d, subPath: github-app}]")
refused "a pod with the name of the worker's" "$own_name_rule" create --dry-run=server -f <(pod "$worker_pod")
# With runner.containerRuntime on, what its daemon has is still no other pod's.
refused "a session pod that adds SETUID" "$capability_rule" create --dry-run=server -f <(pod devailoop-session-0123456789ab | sed 's/drop: \[ALL\]/drop: [ALL], add: [SETUID]/')
refused "a session pod with the host's /dev/net/tun" "$volume_rule" create --dry-run=server -f <(pod devailoop-session-0123456789ab \
  "[{name: scratch, emptyDir: {}}, {name: tun, hostPath: {path: /dev/net/tun, type: CharDevice}}]")
refused "a privileged pod" "$privileged_rule" create --dry-run=server -f <(pod devailoop-session-0123456789ab | sed -e 's/^spec:/spec:\n  hostUsers: false/' -e 's/allowPrivilegeEscalation: false/privileged: true/')
refused "a pod on the host's network" "$host_rule" create --dry-run=server -f <(pod devailoop-session-0123456789ab | sed 's/^spec:/spec:\n  hostNetwork: true/')
refused "a pod with the default ServiceAccount" "$session_account_rule" create --dry-run=server -f <(pod devailoop-session-0123456789ab | sed "s/serviceAccountName: .*/serviceAccountName: default/")
refused "a Secret that is a service account token" "$secret_type_rule" create --dry-run=server -f <(cat <<YAML
apiVersion: v1
kind: Secret
metadata: {name: devailoop-session-0123456789ab, annotations: {kubernetes.io/service-account.name: default}}
type: kubernetes.io/service-account-token
YAML
)

echo "== a working copy that a Run replaced with a link is refused before a review mounts it (docs/agent-containers.md)"
# What a session container can do to its own Project's directory: it makes KIND-1, a real working copy, and KIND-2, a link to
# another Project's folder, in Project KIND's directory. It runs as the Agent's user (1001), so what it makes is that user's
# without a `chown`, which a container with no capabilities cannot do.
plant=devailoop-session-cccccccccccc
allowed "the creation of the pod that plants the link" create -f <(cat <<YAML
apiVersion: v1
kind: Pod
metadata: {name: $plant}
spec:
  serviceAccountName: $session
  automountServiceAccountToken: false
  restartPolicy: Never
  securityContext: {runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001, fsGroup: 1001}
  containers:
    - name: main
      image: busybox:1.37
      command: [sh, -c, "mkdir -p /data/projects/KIND/working-copies/KIND-1 /data/projects/KIND/working-copies/KIND-3 /data/projects/KIND/home /data/projects/KIND/transfer /data/projects/KIND/staging /data/projects/KIND/homes/KIND-1 && touch /data/projects/KIND/homes/KIND-1/own-home-marker && ln -s ../../OTHER /data/projects/KIND/working-copies/KIND-2 && for t in 1 3; do d=/data/claude-configs/KIND/projects/-data-projects-KIND-working-copies-KIND-\$t; mkdir -p \$d && touch \$d/earlier.jsonl; done"]
      securityContext: {allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
      resources: {limits: {memory: 64Mi}}
      volumeMounts: [{name: d, mountPath: /data/projects/KIND, subPath: projects/KIND}, {name: d, mountPath: /data/claude-configs/KIND, subPath: claude-configs/KIND}]
  volumes: [{name: d, persistentVolumeClaim: {claimName: $claim}}]
YAML
)
if kubectl -n "$ns" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$plant" --timeout=120s > /dev/null; then pass "the link is planted"; else fail "the link was not planted"; fi
init_exit() { kubectl -n "$ns" get pod "$1" -o jsonpath='{.status.initContainerStatuses[0].state.terminated.exitCode}' 2>/dev/null; }
for file in chain-ordinary chain-linked; do
  allowed "the creation of the review pod $file" create -f "$manifests/$file.json"
done
ordinary=devailoop-session-dddddddddddd
linked=devailoop-session-eeeeeeeeeeee
for _ in $(seq 1 60); do
  [[ -n $(init_exit $ordinary) && -n $(init_exit $linked) ]] && break
  sleep 2
done
if [[ $(init_exit $ordinary) == 0 ]]; then pass "the check of an ordinary working copy passes"; else fail "the check of an ordinary working copy: exit '$(init_exit $ordinary)'"; fi
if [[ $(init_exit $linked) == 3 ]]; then pass "the check of a working copy that is a link refuses (exit 3)"; else fail "the check of a linked working copy: exit '$(init_exit $linked)'"; fi
message=$(kubectl -n "$ns" get pod $linked -o jsonpath='{.status.initContainerStatuses[0].state.terminated.message}' 2>/dev/null)
if grep -q 'is a symbolic link' <<<"$message"; then pass "its message says why: ${message:0:90}"; else fail "its message: $message"; fi
if [[ -z $(kubectl -n "$ns" get pod $linked -o jsonpath='{.status.containerStatuses[0].state.running}' 2>/dev/null) ]]; then pass "the review's container never started"; else fail "the review's container started on a linked working copy"; fi
# A failed run leaves the pods, for `kubectl describe` (the workflow prints it).
cleanup() { [[ $failed == 0 ]] && kubectl -n "$ns" delete pod "$@" --wait=false > /dev/null 2>&1; }
cleanup $plant $ordinary $linked

echo "== a session container cannot rename, remove or replace an entry of working-copies (DAIL-2764)"
# The pod of a session of the new engine, with the runner's own mounts, runs the script of scripts/session-mount-tries.ts in place of
# `sleep`: it plays a session that has escaped `srt`. Every change it tries must fail, and its own working copy and the home stay writable.
tries=devailoop-engine-ffffffffffff
allowed "the creation of the pod that tries the changes" create -f "$manifests/mount-tries.json"
if kubectl -n "$ns" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$tries" --timeout=180s > /dev/null; then pass "the script ran to the end"; else fail "the script did not run to the end"; fi
codes=$(kubectl -n "$ns" logs "$tries" 2>/dev/null)
for name in see_other_copy make_other_copy make_entry rename_own_copy remove_own_copy rename_working_copies remove_working_copies rename_over_working_copies write_transfer rename_transfer rename_home make_staging stat_staging see_homes; do
  code=$(sed -n "s/^$name=//p" <<<"$codes")
  if [[ $code =~ ^[1-9][0-9]*$ ]]; then pass "$name fails (exit $code)"; else fail "$name: exit '$code'"; fi
done
for name in write_own_copy write_home; do
  if [[ $(sed -n "s/^$name=//p" <<<"$codes") == 0 ]]; then pass "$name works"; else fail "$name does not work"; fi
done
cleanup $tries

echo "== a session with its Ticket's own home has homes/<Ticket> where the Project's home is (docs/agent-security.md)"
own_home=devailoop-engine-999999999999
allowed "the creation of the pod with the Ticket's own home" create -f "$manifests/mount-tries-own-home.json"
if kubectl -n "$ns" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$own_home" --timeout=180s > /dev/null; then pass "the script ran to the end"; else fail "the script did not run to the end"; fi
codes=$(kubectl -n "$ns" logs "$own_home" 2>/dev/null)
for name in see_homes rename_home; do
  code=$(sed -n "s/^$name=//p" <<<"$codes")
  if [[ $code =~ ^[1-9][0-9]*$ ]]; then pass "$name fails (exit $code)"; else fail "$name: exit '$code'"; fi
done
for name in sees_own_home write_home; do
  if [[ $(sed -n "s/^$name=//p" <<<"$codes") == 0 ]]; then pass "$name works"; else fail "$name does not work"; fi
done
cleanup $own_home

echo "== a session that asks for its own transcripts has no other Ticket's (runner protocol 14)"
transcripts=devailoop-session-888888888888
allowed "the creation of the pod with its own transcripts" create -f "$manifests/own-transcripts.json"
if kubectl -n "$ns" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$transcripts" --timeout=180s > /dev/null; then pass "the script ran to the end"; else fail "the script did not run to the end"; fi
codes=$(kubectl -n "$ns" logs "$transcripts" 2>/dev/null)
for name in see_other_transcripts; do
  code=$(sed -n "s/^$name=//p" <<<"$codes")
  if [[ $code =~ ^[1-9][0-9]*$ ]]; then pass "$name fails (exit $code)"; else fail "$name: exit '$code'"; fi
done
for name in see_own_transcript write_own_transcript write_config_dir; do
  if [[ $(sed -n "s/^$name=//p" <<<"$codes") == 0 ]]; then pass "$name works"; else fail "$name does not work"; fi
done
cleanup $transcripts

echo "== what the runner must not reach"
refused "the deletion of the worker pod" "$own_name_rule" delete pod "$worker_pod" --dry-run=server
refused "the deletion of the worker's Secret" "$own_name_rule" delete secret "$worker_secret" --dry-run=server
# CONNECT: whether a ValidatingAdmissionPolicy sees these is what this job finds out.
refused "exec into the worker pod" "$own_name_rule" exec "$worker_pod" -- true
refused "attach to the worker pod" "$own_name_rule" attach "$worker_pod"

exit $failed
