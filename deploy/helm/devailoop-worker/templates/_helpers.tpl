{{- define "devailoop-worker.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 52 | trimSuffix "-" -}}
{{- end -}}

{{- define "devailoop-worker.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 52 | trimSuffix "-" -}}
{{- else if contains (include "devailoop-worker.name" .) .Release.Name -}}
{{- .Release.Name | trunc 52 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "devailoop-worker.name" .) | trunc 52 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "devailoop-worker.selectorLabels" -}}
app.kubernetes.io/name: {{ include "devailoop-worker.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "devailoop-worker.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "devailoop-worker.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/* The Secret the container reads its settings from: yours, or the one this chart makes. */}}
{{- define "devailoop-worker.secretName" -}}
{{- default (include "devailoop-worker.fullname" .) .Values.existingSecret -}}
{{- end -}}

{{/* The runner and BuildKit are separate pods of the same release; their names and the labels that select them. */}}
{{- define "devailoop-worker.runnerName" -}}
{{- printf "%s-runner" (include "devailoop-worker.fullname" .) -}}
{{- end -}}

{{/* The ServiceAccount of session pods, which has nothing: no token, no Role. */}}
{{- define "devailoop-worker.sessionAccount" -}}
{{- printf "%s-session" (include "devailoop-worker.runnerName" .) -}}
{{- end -}}

{{/* The admission policy and its binding are cluster-scoped: the namespace is in the name, so that two releases do not collide. */}}
{{- define "devailoop-worker.runnerPolicyName" -}}
{{- printf "%s-%s" (include "devailoop-worker.runnerName" .) .Release.Namespace | trunc 253 | trimSuffix "-" -}}
{{- end -}}

{{- define "devailoop-worker.buildkitName" -}}
{{- printf "%s-buildkitd" (include "devailoop-worker.fullname" .) -}}
{{- end -}}

{{- define "devailoop-worker.runnerSelectorLabels" -}}
app.kubernetes.io/name: {{ include "devailoop-worker.name" . }}-runner
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "devailoop-worker.buildkitSelectorLabels" -}}
app.kubernetes.io/name: {{ include "devailoop-worker.name" . }}-buildkitd
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* The worker's claim, which the StatefulSet makes from its volumeClaimTemplate "data" and the runner's session pods mount parts of. */}}
{{- define "devailoop-worker.dataClaim" -}}
{{- printf "data-%s-0" (include "devailoop-worker.fullname" .) -}}
{{- end -}}

{{/* True when the claim can be mounted from several nodes, so that session pods need not run on the worker's node. */}}
{{- define "devailoop-worker.sharedClaim" -}}
{{- if has "ReadWriteMany" .Values.persistence.accessModes }}true{{ end -}}
{{- end -}}

{{/* The runner image: the version, and the digest it is pinned by. */}}
{{- define "devailoop-worker.runnerImage" -}}
{{- $i := .Values.runner.image -}}
{{- printf "%s:%s" $i.repository $i.tag -}}{{- if $i.digest }}@{{ $i.digest }}{{ end -}}
{{- end -}}

{{/* The Secret with the registry's credentials: yours, or the one this chart makes. */}}
{{- define "devailoop-worker.runnerSecretName" -}}
{{- default (include "devailoop-worker.runnerName" .) .Values.runner.registry.existingSecret -}}
{{- end -}}

{{/*
What the runner and BuildKit trust beyond the authorities of their images, as PEM text: runner.registry.ca (the
registry's) and runner.mirrorCa (the mirrors', which BuildKit trusts for every registry it reaches). Empty with neither.
*/}}
{{- define "devailoop-worker.trustedCa" -}}
{{- $r := .Values.runner -}}
{{- compact (list (trim ($r.registry.ca | default "")) (trim ($r.mirrorCa | default ""))) | join "\n" -}}
{{- end -}}

{{/* The registry host the runner pushes to; refuses a release that has none or half a login. */}}
{{- define "devailoop-worker.runnerRegistry" -}}
{{- $r := .Values.runner -}}
{{- if and (not $r.registry.existingSecret) (ne (not (not $r.registry.username)) (not (not $r.registry.password))) }}{{ fail "Set both runner.registry.username and runner.registry.password, or neither." }}{{ end -}}
{{- if and (regexMatch "^v?[0-9]+[.][0-9]+[.][0-9]+" $r.image.tag) (not (semverCompare ">=0.6.0-0" $r.image.tag)) }}{{ fail (printf "runner.image.tag is %s, which predates buildctl (image builds on Kubernetes): use a runner release of 0.6.0 or later, or a main-<sha> / dev build (docs/kubernetes-worker.md, \"Installing the runner with the chart\")" $r.image.tag) }}{{ end -}}
{{- if and (regexMatch "^v?[0-9]+[.][0-9]+[.][0-9]+" $r.image.tag) (not (semverCompare ">=0.8.0-0" $r.image.tag)) }}{{ fail (printf "runner.image.tag is %s, which predates the runner's limited Role (it lists Secrets at start, which the Role no longer allows, and makes pods with the default ServiceAccount): use a runner release of 0.8.0 or later, or a main-<sha> / dev build (docs/kubernetes-worker.md, \"Upgrading a release that has the runner\")" $r.image.tag) }}{{ end -}}
{{- if and (not $r.registry.existingSecret) (not $r.registry.username) (not $r.registry.allowAnonymous) }}{{ fail "runner.registry.username and runner.registry.password are required: without a login the runner pushes anonymously, and anyone who reaches the registry can replace its images. Set runner.registry.existingSecret, or runner.registry.allowAnonymous=true for a registry that only the runner and BuildKit reach (docs/kubernetes-worker.md, \"Registry paths and logins\")" }}{{ end -}}
{{- required "runner.registry.host is required with runner.enabled: the registry that holds the images the runner builds (devailoop-agent-base and the Environments), such as registry.example.com" $r.registry.host -}}
{{- end -}}

{{/* The path of the images under the registry: the release's own unless set, so that releases sharing a registry do not share names. */}}
{{- define "devailoop-worker.runnerRegistryPath" -}}
{{- .Values.runner.registry.path | default (printf "devailoop/%s" .Release.Name) -}}
{{- end -}}

{{/* The claim holding the runner's record of the images it built. */}}
{{- define "devailoop-worker.runnerStateClaim" -}}
{{- printf "%s-state" (include "devailoop-worker.runnerName" .) -}}
{{- end -}}

{{/* The claim holding the GitHub App's key and the worker's credential, mounted in the worker pod only. */}}
{{- define "devailoop-worker.secretsClaim" -}}
{{- printf "%s-secrets" (include "devailoop-worker.fullname" .) -}}
{{- end -}}

{{/* The claim holding the repository mirrors, mounted in the worker pod only. */}}
{{- define "devailoop-worker.mirrorsClaim" -}}
{{- printf "%s-mirrors" (include "devailoop-worker.fullname" .) -}}
{{- end -}}

{{/*
The cluster's DNS pods, the only peer any policy opens port 53 to: the kube-dns label in kube-system (CoreDNS and kube-dns
both carry it). Not every pod of every namespace, so a pod someone labels elsewhere gets no queries.
*/}}
{{- define "devailoop-worker.dnsPeer" -}}
namespaceSelector:
  matchLabels:
    kubernetes.io/metadata.name: kube-system
podSelector:
  matchLabels:
    k8s-app: kube-dns
{{- end }}

{{/*
The container runtime's daemon image while runner.containerRuntime is on, "" while it is off, with the checks of its
settings. The admission policy gives this one image rights no other pod has, so it is named by digest; and the daemon's API
has no login, so the NetworkPolicies are required.
*/}}
{{- define "devailoop-worker.runtimeImage" -}}
{{- $runtime := .Values.runner.containerRuntime | default dict -}}
{{- if $runtime.enabled -}}
{{- if not .Values.runner.enabled }}{{ fail "runner.containerRuntime.enabled needs runner.enabled: true" }}{{ end -}}
{{- if not .Values.runner.networkPolicy.enabled }}{{ fail "runner.containerRuntime.enabled needs runner.networkPolicy.enabled: true: the runtime's Docker API has no login, and only the policies keep other pods from it" }}{{ end -}}
{{- $image := toString ($runtime.image | default "") -}}
{{- if not (regexMatch "^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$" $image) }}{{ fail "runner.containerRuntime.image must name a rootless Docker image by digest (name@sha256:...)" }}{{ end -}}
{{- $image -}}
{{- end -}}
{{- end }}
