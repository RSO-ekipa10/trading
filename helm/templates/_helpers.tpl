{{/* Restricted security context shared by the containers. */}}
{{- define "trading.containerSecurityContext" -}}
readOnlyRootFilesystem: true
allowPrivilegeEscalation: false
capabilities:
  drop: ["ALL"]
{{- end -}}

{{/* Pod-level security context; the argument is the uid and gid the Pod runs as. */}}
{{- define "trading.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: {{ . }}
runAsGroup: {{ . }}
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{/* Port names and numbers of the Service and the container, as YAML to read back with fromYaml. */}}
{{- define "trading.ports" -}}
http: {{ .Values.service.port }}
internal: {{ .Values.service.internalPort }}
grpc: {{ .Values.service.grpcPort }}
{{- end -}}

{{/* The NetworkPolicy admits other callers to each port, the metrics port included, so no two may share one. The service refuses that as well. */}}
{{- define "trading.checkPorts" -}}
{{- $ports := append (values (include "trading.ports" . | fromYaml)) (.Values.metrics.port | float64) -}}
{{- if ne (len $ports) (len (uniq $ports)) -}}
{{- fail "service.port, service.internalPort, service.grpcPort and metrics.port must differ: the NetworkPolicy admits other callers to each" -}}
{{- end -}}
{{- end -}}

{{/* The spans go to the port in tracing.endpoint, and the NetworkPolicy opens one. With another they would be lost without a word. */}}
{{- define "trading.checkTracingPort" -}}
{{- $url := urlParse .Values.tracing.endpoint -}}
{{- $port := trimPrefix ":" (regexFind ":[0-9]+$" $url.host) | default (ternary "443" "80" (eq $url.scheme "https")) -}}
{{- if ne $port (toString .Values.networkPolicy.egress.tempo.port) -}}
{{- fail (printf "networkPolicy.egress.tempo.port must be the port of tracing.endpoint, %s" $port) -}}
{{- end -}}
{{- end -}}

{{/* One HTTP probe on the public port; the argument is an entry of .Values.probes. */}}
{{- define "trading.httpProbe" -}}
httpGet:
  path: {{ .path }}
  port: http
periodSeconds: {{ .periodSeconds }}
timeoutSeconds: {{ .timeoutSeconds }}
failureThreshold: {{ .failureThreshold }}
{{- end -}}

{{/* The internal endpoints each admit one calling service, so the three client ids must differ. The service refuses to start otherwise, and a schema cannot compare keys. */}}
{{- define "trading.checkClientIds" -}}
{{- $env := .Values.env -}}
{{- $ids := list -}}
{{- range $name, $fallback := dict "MARKETS_CLIENT_ID" "markets" "PAYMENTS_CLIENT_ID" "payments" "MARKET_MAKER_CLIENT_ID" "market-maker" -}}
{{- $ids = append $ids (default $fallback (trim (default "" (get $env $name)))) -}}
{{- end -}}
{{- if ne (len $ids) (len (uniq $ids)) -}}
{{- fail "env.MARKETS_CLIENT_ID, env.PAYMENTS_CLIENT_ID and env.MARKET_MAKER_CLIENT_ID must differ: each internal endpoint admits one client" -}}
{{- end -}}
{{- end -}}

{{/* Every object of the release carries the release name. */}}
{{- define "trading.fullname" -}}
{{- trimSuffix "-" (trunc 63 .Release.Name) -}}
{{- end -}}

{{/* Selector labels are immutable once a Deployment exists: do not change them after the first install. */}}
{{- define "trading.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "trading.labels" -}}
{{ include "trading.selectorLabels" . }}
app.kubernetes.io/version: {{ trimSuffix "-" (trunc 63 .Values.image.tag) | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{/* The ConfigMap of the runtime file; it is kept apart from the environment ConfigMap, whose change restarts the Pods. */}}
{{- define "trading.runtimeConfigMap" -}}
{{ include "trading.fullname" . }}-runtime
{{- end -}}

{{/* Where that ConfigMap is mounted. The service reads RUNTIME_CONFIG_FILE, the one file in it. */}}
{{- define "trading.runtimeDir" -}}
/etc/trading/runtime
{{- end -}}

{{- define "trading.runtimeFile" -}}
{{ include "trading.runtimeDir" . }}/runtime.env
{{- end -}}
