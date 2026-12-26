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

# A pod as the runner makes it: its own name, the session ServiceAccount, no token, a volume it may have.
pod() { # name, then optional extra volume + mount (YAML fragments, indented as in the template below)
  local name=$1 volumes=${2:-"[{name: scratch, emptyDir: {}}]"} mounts=${3:-"[{name: scratch, mountPath: /scratch}]"}
  cat <<YAML
apiVersion: v1
kind: Pod
metadata: {name: $name}
spec:
  serviceAccountName: $session
  automountServiceAccountToken: false
  containers:
    - name: main
      image: registry.k8s.io/pause:3.10
      securityContext: {allowPrivilegeEscalation: false}
      resources: {limits: {memory: 64Mi}}
      volumeMounts: $mounts
  volumes: $volumes
YAML
}

# The policy is enforced a moment after it is created: wait until a refused request is refused.
for _ in $(seq 1 30); do
  if pod devailoop-session-0123456789ab "[{name: d, persistentVolumeClaim: {claimName: $claim}}]" "[{name: d, mountPath: /d}]" |
    as_runner create --dry-run=server -f - 2>&1 | grep -q 'ValidatingAdmissionPolicy'; then break; fi
  sleep 2
done

allowed() { # description, command's input on stdin, kubectl args
  local what=$1; shift
  if out=$(as_runner "$@" 2>&1); then pass "$what"; else fail "$what: $out"; fi
}
refused() { # description, kubectl args; refused by the admission policy (not just by RBAC)
  local what=$1; shift
  if out=$(as_runner "$@" 2>&1); then fail "$what was allowed: $out"
  elif grep -q 'ValidatingAdmissionPolicy' <<<"$out"; then pass "$what is refused by the policy"
  else fail "$what was refused, but not by the policy: $out"; fi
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
for file in "$manifests"/refuse-*.json; do
  refused "$(basename "$file" .json)" create --dry-run=server -f "$file"
done
# Hand-written variations of an allowed pod.
allowed "a pod with a subPath of the data volume" create --dry-run=server -f <(pod devailoop-session-0123456789ab \
  "[{name: d, persistentVolumeClaim: {claimName: $claim}}]" "[{name: d, mountPath: /d, subPath: projects/p1/work}]")

echo "== positive controls: the runner may delete, exec into and attach to a pod of its own (the policy does not refuse everything)"
own=devailoop-session-aaaaaaaaaaaa
allowed "the creation of a pod of its own" create -f <(pod $own)
if kubectl -n "$ns" wait --for=condition=Ready "pod/$own" --timeout=120s > /dev/null; then pass "its pod is running"; else fail "its pod did not run"; fi
not_policy() { # description, command; fails for another reason than the policy (the pause image has no shell)
  local what=$1; shift
  out=$(timeout 20 "$@" 2>&1)
  if grep -q 'ValidatingAdmissionPolicy' <<<"$out"; then fail "$what was refused by the policy: $out"; else pass "$what is not refused by the policy"; fi
}
not_policy "exec into its own pod" kubectl --as="$runner" -n "$ns" exec "$own" -- true
not_policy "attach to its own pod" kubectl --as="$runner" -n "$ns" attach "$own" --stdin=false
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
refused "a pod that mounts the worker's Secret" create --dry-run=server -f <(pod devailoop-session-0123456789ab \
  "[{name: s, secret: {secretName: $worker_secret}}]" "[{name: s, mountPath: /s}]")
refused "a pod that mounts the data volume without a subPath" create --dry-run=server -f <(pod devailoop-session-0123456789ab \
  "[{name: d, persistentVolumeClaim: {claimName: $claim}}]" "[{name: d, mountPath: /d}]")
refused "a pod that mounts the data volume with a subPath outside the Projects" create --dry-run=server -f <(pod devailoop-session-0123456789ab \
  "[{name: d, persistentVolumeClaim: {claimName: $claim}}]" "[{name: d, mountPath: /d, subPath: github-app}]")
refused "a pod with the name of the worker's" create --dry-run=server -f <(pod "$worker_pod")
refused "a privileged pod" create --dry-run=server -f <(pod devailoop-session-0123456789ab | sed 's/allowPrivilegeEscalation: false/privileged: true/')
refused "a pod on the host's network" create --dry-run=server -f <(pod devailoop-session-0123456789ab | sed 's/^spec:/spec:\n  hostNetwork: true/')
refused "a pod with the default ServiceAccount" create --dry-run=server -f <(pod devailoop-session-0123456789ab | sed "s/serviceAccountName: .*/serviceAccountName: default/")
refused "a Secret that is a service account token" create --dry-run=server -f <(cat <<YAML
apiVersion: v1
kind: Secret
metadata: {name: devailoop-session-0123456789ab, annotations: {kubernetes.io/service-account.name: default}}
type: kubernetes.io/service-account-token
YAML
)

echo "== a working copy that a Run replaced with a link is refused before a review mounts it (docs/agent-containers.md)"
# What a session container can do to its own Project's directory: it makes KIND-1, a real working copy, and KIND-2, a link to
# another Project's folder, in Project KIND's directory.
plant=devailoop-session-cccccccccccc
allowed "the creation of the pod that plants the link" create -f <(cat <<YAML
apiVersion: v1
kind: Pod
metadata: {name: $plant}
spec:
  serviceAccountName: $session
  automountServiceAccountToken: false
  restartPolicy: Never
  containers:
    - name: main
      image: busybox:1.37
      command: [sh, -c, "mkdir -p /data/projects/KIND/working-copies/KIND-1 /data/projects/KIND/working-copies/KIND-3 /data/projects/KIND/home /data/projects/KIND/transfer /data/projects/KIND/staging && ln -s ../../OTHER /data/projects/KIND/working-copies/KIND-2 && chown -R 1001:1001 /data/projects/KIND"]
      securityContext: {allowPrivilegeEscalation: false}
      resources: {limits: {memory: 64Mi}}
      volumeMounts: [{name: d, mountPath: /data/projects/KIND, subPath: projects/KIND}]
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
for pod_ in $plant $ordinary $linked; do kubectl -n "$ns" delete pod "$pod_" --wait=false > /dev/null 2>&1; done

echo "== a session container cannot rename, remove or replace an entry of working-copies (DAIL-2764)"
# The pod of a session of the new engine, with the runner's own mounts, runs the script of scripts/session-mount-tries.ts in place of
# `sleep`: it plays a session that has escaped `srt`. Every change it tries must fail, and its own working copy and the home stay writable.
tries=devailoop-engine-ffffffffffff
allowed "the creation of the pod that tries the changes" create -f "$manifests/mount-tries.json"
if kubectl -n "$ns" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$tries" --timeout=180s > /dev/null; then pass "the script ran to the end"; else fail "the script did not run to the end"; kubectl -n "$ns" describe pod "$tries" | tail -20; fi
codes=$(kubectl -n "$ns" logs "$tries" 2>/dev/null)
for name in see_other_copy make_other_copy make_entry rename_own_copy remove_own_copy rename_working_copies remove_working_copies rename_over_working_copies write_transfer rename_transfer rename_home make_staging stat_staging; do
  code=$(sed -n "s/^$name=//p" <<<"$codes")
  if [[ $code =~ ^[1-9][0-9]*$ ]]; then pass "$name fails (exit $code)"; else fail "$name: exit '$code'"; fi
done
for name in write_own_copy write_home; do
  if [[ $(sed -n "s/^$name=//p" <<<"$codes") == 0 ]]; then pass "$name works"; else fail "$name does not work"; fi
done
kubectl -n "$ns" delete pod "$tries" --wait=false > /dev/null 2>&1

echo "== what the runner must not reach"
refused "the deletion of the worker pod" delete pod "$worker_pod" --dry-run=server
refused "the deletion of the worker's Secret" delete secret "$worker_secret" --dry-run=server
# CONNECT: whether a ValidatingAdmissionPolicy sees these is what this job finds out.
refused "exec into the worker pod" exec "$worker_pod" -- true
refused "attach to the worker pod" attach "$worker_pod"

exit $failed
