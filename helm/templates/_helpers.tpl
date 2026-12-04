{{/* Name of every object of the release. */}}
{{- define "trading.fullname" -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Labels that select the Pods. Never change them after the first install: selectors are immutable. */}}
{{- define "trading.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Labels on every object. */}}
{{- define "trading.labels" -}}
{{ include "trading.selectorLabels" . }}
app.kubernetes.io/version: {{ .Values.image.tag | trunc 63 | trimSuffix "-" | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{/* The three client ids of the internal port must differ, as the service insists at start (a schema cannot compare keys). */}}
{{- define "trading.checkClientIds" -}}
{{- $env := .Values.env -}}
{{- $ids := list (default "markets" (trim (default "" $env.MARKETS_CLIENT_ID))) (default "payments" (trim (default "" $env.PAYMENTS_CLIENT_ID))) (default "market-maker" (trim (default "" $env.MARKET_MAKER_CLIENT_ID))) -}}
{{- if ne (len $ids) (len (uniq $ids)) -}}
{{- fail "env.MARKETS_CLIENT_ID, env.PAYMENTS_CLIENT_ID and env.MARKET_MAKER_CLIENT_ID must differ: each internal endpoint admits one client" -}}
{{- end -}}
{{- end -}}

{{/* Restricted security context of every container. */}}
{{- define "trading.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: ["ALL"]
{{- end -}}
