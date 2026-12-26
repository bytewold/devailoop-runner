# Sourced by bash through BASH_ENV (set by the runner when the port forward is on). Starts devailoop-ports, which makes the sidecar's
# published ports (DEVAILOOP_RUNTIME_PORTS, 40000-40099) reachable at 127.0.0.1, once for each sandboxed command.
# It does nothing outside the sandbox (the sandbox's network has no route; the agent container's has), when the forward is not on
# (no variable, no socket), or when a listener is already there. Nothing is printed unless the listener is not ready in time.
# After a failed attempt it exports DEVAILOOP_PORTS_TRIED, so a nested bash of the same command neither waits nor prints again.
# DEVAILOOP_PORTS_ROUTE_FILE and DEVAILOOP_PORTS_BIN are for tests only.
_dp_ports=${DEVAILOOP_RUNTIME_PORTS:-}
_dp_socket=${DEVAILOOP_PORTS_SOCKET:-/run/devailoop-runtime/ports.sock}
if [ -n "$_dp_ports" ] && [ -z "${DEVAILOOP_PORTS_TRIED:-}" ] && [ -S "$_dp_socket" ]; then
  _dp_routes=0
  _dp_line=
  while IFS= read -r _dp_line; do _dp_routes=$((_dp_routes + 1)); done < "${DEVAILOOP_PORTS_ROUTE_FILE:-/proc/net/route}" 2>/dev/null
  if [ "$_dp_routes" -le 1 ]; then
    _dp_hex=$(printf '%04X' "${_dp_ports%%-*}")
    _dp_up() { grep -qi " 0100007F:$_dp_hex .* 0A " /proc/net/tcp 2>/dev/null; }
    if ! _dp_up; then
      # A subshell inside a subshell, so the listener is no job of this shell: a script's bare `wait` must not wait for it.
      (DEVAILOOP_RUNTIME_PORTS=$_dp_ports DEVAILOOP_PORTS_SOCKET=$_dp_socket "${DEVAILOOP_PORTS_BIN:-/usr/local/bin/devailoop-ports}" </dev/null >/dev/null 2>&1 &)
      _dp_tries=0
      while ! _dp_up && [ "$_dp_tries" -lt 20 ]; do
        _dp_tries=$((_dp_tries + 1))
        sleep 0.1
      done
      if ! _dp_up; then
        echo "devailoop-ports: the port forward did not start in time; published ports are not reachable at 127.0.0.1 (run the client in a container)" >&2
        export DEVAILOOP_PORTS_TRIED=1
      fi
      unset _dp_tries
    fi
    unset -f _dp_up
    unset _dp_hex
  fi
  unset _dp_routes _dp_line
fi
unset _dp_ports _dp_socket
