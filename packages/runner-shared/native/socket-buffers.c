// setSocketBuffers(fd, bytes): sets a socket's SO_RCVBUF and SO_SNDBUF, which Node cannot do for a TCP socket, and its window
// clamp. Returns 0, or errno.
// The kernel counts what is queued in a socket against its container's memory limit and kills the container there rather than
// hold the socket back, so the runner's relays cap each socket (src/egress/socket-buffers.ts).
// queuedSocketBytes(fd): what the kernel holds for a TCP socket, received and not yet read plus written and not yet
// acknowledged. offeredWindowBytes(fd): the most a TCP socket has offered its peer to send without being read
// (tcp_info's tcpi_rcv_ssthresh). Both give -1 when it cannot be told (src/egress/outside-buffers.ts).
// apps/runner/Dockerfile builds it, beside the program that loads it.
#include <errno.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/ioctl.h>
#include <sys/socket.h>

#include <linux/sockios.h>
#include <node_api.h>

static napi_value set_socket_buffers(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  int32_t fd = -1;
  int32_t bytes = 0;
  int32_t error = EINVAL;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc == 2 &&
      napi_get_value_int32(env, argv[0], &fd) == napi_ok && napi_get_value_int32(env, argv[1], &bytes) == napi_ok) {
    error = 0;
    if (setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &bytes, sizeof bytes) != 0 ||
        setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &bytes, sizeof bytes) != 0)
      error = errno;
    // For a socket capped after it has begun: the kernel no longer raises its window clamp, which may still be the initial
    // one. Not a TCP socket: nothing to set.
    setsockopt(fd, IPPROTO_TCP, TCP_WINDOW_CLAMP, &bytes, sizeof bytes);
  }
  napi_value result = NULL;
  napi_create_int32(env, error, &result);
  return result;
}

static napi_value queued_socket_bytes(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  int32_t fd = -1;
  int received = 0;
  int unsent = 0;
  double queued = -1;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc == 1 &&
      napi_get_value_int32(env, argv[0], &fd) == napi_ok && ioctl(fd, SIOCINQ, &received) == 0 &&
      ioctl(fd, SIOCOUTQ, &unsent) == 0)
    queued = (double)received + unsent;
  napi_value result = NULL;
  napi_create_double(env, queued, &result);
  return result;
}

static napi_value offered_window_bytes(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  int32_t fd = -1;
  struct tcp_info state = {0};
  socklen_t length = sizeof state;
  double offered = -1;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc == 1 &&
      napi_get_value_int32(env, argv[0], &fd) == napi_ok &&
      getsockopt(fd, IPPROTO_TCP, TCP_INFO, &state, &length) == 0)
    offered = state.tcpi_rcv_ssthresh;
  napi_value result = NULL;
  napi_create_double(env, offered, &result);
  return result;
}

static void export_function(napi_env env, napi_value exports, const char *name, napi_callback callback) {
  napi_value function = NULL;
  if (napi_create_function(env, name, NAPI_AUTO_LENGTH, callback, NULL, &function) == napi_ok)
    napi_set_named_property(env, exports, name, function);
}

NAPI_MODULE_INIT() {
  export_function(env, exports, "setSocketBuffers", set_socket_buffers);
  export_function(env, exports, "queuedSocketBytes", queued_socket_bytes);
  export_function(env, exports, "offeredWindowBytes", offered_window_bytes);
  return exports;
}
